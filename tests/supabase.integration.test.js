import "dotenv/config";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createClient } from "@supabase/supabase-js";
import request from "supertest";

const projectUrl = process.env.TEST_SUPABASE_URL;
const testDbUrl = process.env.TEST_DATABASE_URL;
const testSecret = process.env.TEST_SUPABASE_SECRET_KEY;
const safe = Boolean(
  projectUrl &&
  testDbUrl &&
  testSecret &&
  process.env.SUPABASE_PUBLISHABLE_KEY &&
  process.env.CSRF_SECRET &&
  process.env.SETUP_TOKEN &&
  process.env.PUBLIC_ORIGIN &&
  process.env.SUPABASE_URL === projectUrl &&
  process.env.DATABASE_URL === testDbUrl &&
  process.env.DIRECT_DATABASE_URL &&
  new URL(process.env.DIRECT_DATABASE_URL).username.includes(new URL(projectUrl).hostname.split(".")[0])
);
const integration = { skip: safe ? false : "Separate test Supabase project credentials are not configured or URLs do not match." };

async function createProvisionedUser(admin, email, password) {
  const { pool } = await import("../server/lib/db.js");
  const normalizedEmail = email.trim().toLowerCase();
  const nonce = randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO public.auth_provisioning (email, provisioning_nonce, purpose, expires_at)
     VALUES ($1, $2, 'staff', now() + interval '10 minutes')`,
    [normalizedEmail, nonce]
  );
  try {
    const { data, error } = await admin.auth.admin.createUser({
      email: normalizedEmail,
      password,
      email_confirm: true,
      app_metadata: { provisioned: true },
      user_metadata: { provisioning_nonce: nonce }
    });
    assert.ifError(error);
    return { user: data.user, email: normalizedEmail, nonce };
  } catch (error) {
    await pool.query(
      "DELETE FROM public.auth_provisioning WHERE email = $1 AND provisioning_nonce = $2",
      [normalizedEmail, nonce]
    );
    throw error;
  }
}

after(async () => {
  if (safe) {
    const { pool } = await import("../server/lib/db.js");
    await pool.end();
  }
});

test("database migrations are idempotent on the test project", integration, () => {
  execFileSync(process.execPath, ["scripts/migrate.js"], { stdio: "pipe", env: process.env });
  execFileSync(process.execPath, ["scripts/migrate.js"], { stdio: "pipe", env: process.env });
});

test("health check reports the test database and current migration", integration, async () => {
  const { app } = await import("../server/app.js");
  const response = await request(app).get("/healthz");
  assert.equal(response.status, 200);
  assert.equal(response.body.status, "ok");
  assert.equal(response.body.database, "ok");
  assert.equal(response.body.migrationVersion, "009");
});

test("auth domain trigger rejects unprovisioned domains and permits provisioned staff", integration, async () => {
  const admin = createClient(projectUrl, testSecret, { auth: { persistSession: false } });
  const randomPart = randomUUID();
  const deniedEmail = `guard-${randomPart}@example.invalid`;
  const denied = await admin.auth.admin.createUser({
    email: deniedEmail,
    password: `Temp-${randomUUID()}-Long!`,
    email_confirm: true,
    user_metadata: { role: "admin", provisioning_nonce: randomBytes(32).toString("hex") }
  });
  assert.ok(denied.error);
  const publicClient = createClient(projectUrl, process.env.SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false } });
  const publicSignup = await publicClient.auth.signUp({
    email: `signup-${randomUUID()}@gmail.com`,
    password: `Temp-${randomUUID()}-Long!`,
    options: { data: { role: "admin", provisioning_nonce: randomBytes(32).toString("hex") } }
  });
  assert.ok(publicSignup.error);

  const provisionedStaff = await createProvisionedUser(
    admin,
    ` Staff-${randomPart}@Example.invalid `,
    `Temp-${randomUUID()}-Long!`
  );
  try {
    assert.equal(provisionedStaff.user.email, provisionedStaff.email);
    const { pool } = await import("../server/lib/db.js");
    const { rows } = await pool.query(
      "SELECT consumed_at IS NOT NULL AS consumed FROM public.auth_provisioning WHERE email = $1 AND provisioning_nonce = $2",
      [provisionedStaff.email, provisionedStaff.nonce]
    );
    assert.equal(rows[0]?.consumed, true);
  } finally {
    const { pool } = await import("../server/lib/db.js");
    await admin.auth.admin.deleteUser(provisionedStaff.user.id);
    await pool.query(
      "DELETE FROM public.auth_provisioning WHERE email = $1 AND provisioning_nonce = $2",
      [provisionedStaff.email, provisionedStaff.nonce]
    );
  }
});

test("throttle locks after five failed events", integration, async () => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: testDbUrl });
  const key = `integration:${randomUUID()}`;
  await client.connect();
  try {
    for (let hit = 1; hit <= 4; hit += 1) {
      const { rows } = await client.query("SELECT public.throttle_hit($1, 5, 900) AS allowed", [key]);
      assert.equal(rows[0].allowed, true);
    }
    const fifth = await client.query("SELECT public.throttle_hit($1, 5, 900) AS allowed", [key]);
    assert.equal(fifth.rows[0].allowed, false);
    const locked = await client.query("SELECT public.throttle_locked($1) AS locked", [key]);
    assert.equal(locked.rows[0].locked, true);
  } finally {
    await client.query("DELETE FROM public.auth_throttle WHERE throttle_key = $1", [key]);
    await client.end();
  }
});

test("publishable key cannot read public tables", integration, async () => {
  const client = createClient(projectUrl, process.env.SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false } });
  const { data, error } = await client.from("outlets").select("id").limit(1);
  assert.ok(error || data.length === 0);
});

test("wrong role, outlet, and centre assignments are denied", integration, async () => {
  const { requireCentreAccess, requireOutletAccess, requireRole } = await import("../server/middleware/security.js");
  const { pool } = await import("../server/lib/db.js");
  const admin = createClient(projectUrl, testSecret, { auth: { persistSession: false } });
  const suffix = randomUUID();
  const createdUsers = [];
  const createdCentres = [];
  const invoke = async (middleware, req) => {
    let statusCode = 200;
    let nextCalled = false;
    const res = {
      status(code) { statusCode = code; return this; },
      render() { return this; }
    };
    await middleware(req, res, () => { nextCalled = true; });
    return { statusCode, nextCalled };
  };
  try {
    const coordinator = await createProvisionedUser(
      admin,
      `coordinator-${suffix}@example.invalid`,
      `Temp-${randomUUID()}-Long!`
    );
    createdUsers.push(coordinator);
    await pool.query(
      "INSERT INTO public.profiles (id, email, display_name, role, status) VALUES ($1, $2, 'Test Coordinator', 'coordinator', 'active')",
      [coordinator.user.id, coordinator.email]
    );
    await pool.query("DELETE FROM public.auth_provisioning WHERE email = $1 AND provisioning_nonce = $2", [coordinator.email, coordinator.nonce]);

    const centreUser = await createProvisionedUser(
      admin,
      `centre-${suffix}@example.invalid`,
      `Temp-${randomUUID()}-Long!`
    );
    createdUsers.push(centreUser);
    await pool.query(
      "INSERT INTO public.profiles (id, email, display_name, role, status) VALUES ($1, $2, 'Test Centre', 'centre', 'active')",
      [centreUser.user.id, centreUser.email]
    );
    await pool.query("DELETE FROM public.auth_provisioning WHERE email = $1 AND provisioning_nonce = $2", [centreUser.email, centreUser.nonce]);

    const outlets = await pool.query("SELECT id FROM public.outlets ORDER BY name LIMIT 2");
    assert.equal(outlets.rows.length, 2, "seeded outlets must be migrated");
    await pool.query("INSERT INTO public.coordinator_outlets (profile_id, outlet_id) VALUES ($1, $2)", [coordinator.user.id, outlets.rows[0].id]);
    const wrongOutlet = await invoke(requireOutletAccess("outletId"), {
      user: coordinator.user,
      profile: { id: coordinator.user.id, role: "coordinator", status: "active" },
      params: { outletId: outlets.rows[1].id }
    });
    assert.equal(wrongOutlet.statusCode, 403);

    const assignedCentre = await pool.query(
      "INSERT INTO public.centres (name, approved) VALUES ($1, true) RETURNING id",
      [`Test Centre A ${suffix}`]
    );
    createdCentres.push(assignedCentre.rows[0].id);
    const unassignedCentre = await pool.query(
      "INSERT INTO public.centres (name, approved) VALUES ($1, true) RETURNING id",
      [`Test Centre B ${suffix}`]
    );
    createdCentres.push(unassignedCentre.rows[0].id);
    await pool.query("INSERT INTO public.centre_users (profile_id, centre_id) VALUES ($1, $2)", [centreUser.user.id, assignedCentre.rows[0].id]);
    const wrongCentre = await invoke(requireCentreAccess("centreId"), {
      user: centreUser.user,
      profile: { id: centreUser.user.id, role: "centre", status: "active" },
      params: { centreId: unassignedCentre.rows[0].id }
    });
    assert.equal(wrongCentre.statusCode, 403);

    const wrongRole = await invoke(requireRole("admin"), {
      user: coordinator.user,
      profile: { id: coordinator.user.id, role: "coordinator", status: "active" }
    });
    assert.equal(wrongRole.statusCode, 403);
  } finally {
    for (const created of createdUsers) {
      await admin.auth.admin.deleteUser(created.user.id);
      await pool.query(
        "DELETE FROM public.auth_provisioning WHERE email = $1 AND provisioning_nonce = $2",
        [created.email, created.nonce]
      );
    }
    for (const centreId of createdCentres) await pool.query("DELETE FROM public.centres WHERE id = $1", [centreId]);
  }
});

test("first-admin bootstrap provisions before Auth and closes setup", integration, async () => {
  const admin = createClient(projectUrl, testSecret, { auth: { persistSession: false } });
  const { pool } = await import("../server/lib/db.js");
  const { app } = await import("../server/app.js");
  const { createFirstAdmin } = await import("../server/lib/auth.js");
  const existingAdmin = await pool.query("SELECT 1 FROM public.profiles WHERE role = 'admin' LIMIT 1");
  if (existingAdmin.rows.length) {
    const response = await request(app).get(`/setup?token=${encodeURIComponent(process.env.SETUP_TOKEN)}`);
    assert.equal(response.status, 404);
    return;
  }
  const setupPage = await request(app).get(`/setup?token=${encodeURIComponent(process.env.SETUP_TOKEN)}`);
  assert.equal(setupPage.status, 200);
  const email = `bootstrap-${randomUUID()}@example.invalid`;
  let createdUserId;
  try {
    const result = await createFirstAdmin({
      email,
      displayName: "Test Bootstrap",
      password: `Temp-${randomUUID()}-Long!`
    });
    createdUserId = result.userId;
    const { rows } = await pool.query(
      `SELECT ap.consumed_at IS NOT NULL AS consumed,
              EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = $2 AND p.role = 'admin') AS profile_created
       FROM public.auth_provisioning ap
       WHERE ap.email = $1 AND ap.purpose = 'first_admin'`,
      [email, createdUserId]
    );
    assert.equal(rows[0]?.consumed, true);
    assert.equal(rows[0]?.profile_created, true);
    const response = await request(app).get(`/setup?token=${encodeURIComponent(process.env.SETUP_TOKEN)}`);
    assert.equal(response.status, 404);
  } finally {
    if (createdUserId) await admin.auth.admin.deleteUser(createdUserId);
    await pool.query(
      "DELETE FROM public.auth_provisioning WHERE email = $1 AND purpose = 'first_admin'",
      [email]
    );
  }
});
