import "dotenv/config";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

test("auth domain trigger rejects unprovisioned domains and permits provisioned staff", integration, async () => {
  const admin = createClient(projectUrl, testSecret, { auth: { persistSession: false } });
  const randomPart = randomUUID();
  const deniedEmail = `guard-${randomPart}@example.invalid`;
  const denied = await admin.auth.admin.createUser({
    email: deniedEmail,
    password: `Temp-${randomUUID()}-Long!`,
    email_confirm: true
  });
  assert.ok(denied.error);

  const staffEmail = `staff-${randomPart}@example.invalid`;
  const staff = await admin.auth.admin.createUser({
    email: staffEmail,
    password: `Temp-${randomUUID()}-Long!`,
    email_confirm: true,
    app_metadata: { provisioned: true }
  });
  assert.ifError(staff.error);
  try {
    assert.equal(staff.data.user.email, staffEmail);
  } finally {
    await admin.auth.admin.deleteUser(staff.data.user.id);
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
    const coordinator = await admin.auth.admin.createUser({
      email: `coordinator-${suffix}@example.invalid`,
      password: `Temp-${randomUUID()}-Long!`,
      email_confirm: true,
      app_metadata: { provisioned: true }
    });
    assert.ifError(coordinator.error);
    createdUsers.push(coordinator.data.user.id);
    await pool.query(
      "INSERT INTO public.profiles (id, email, display_name, role, status) VALUES ($1, $2, 'Test Coordinator', 'coordinator', 'active')",
      [coordinator.data.user.id, coordinator.data.user.email]
    );

    const centreUser = await admin.auth.admin.createUser({
      email: `centre-${suffix}@example.invalid`,
      password: `Temp-${randomUUID()}-Long!`,
      email_confirm: true,
      app_metadata: { provisioned: true }
    });
    assert.ifError(centreUser.error);
    createdUsers.push(centreUser.data.user.id);
    await pool.query(
      "INSERT INTO public.profiles (id, email, display_name, role, status) VALUES ($1, $2, 'Test Centre', 'centre', 'active')",
      [centreUser.data.user.id, centreUser.data.user.email]
    );

    const outlets = await pool.query("SELECT id FROM public.outlets ORDER BY name LIMIT 2");
    assert.equal(outlets.rows.length, 2, "seeded outlets must be migrated");
    await pool.query("INSERT INTO public.coordinator_outlets (profile_id, outlet_id) VALUES ($1, $2)", [coordinator.data.user.id, outlets.rows[0].id]);
    const wrongOutlet = await invoke(requireOutletAccess("outletId"), {
      user: coordinator.data.user,
      profile: { id: coordinator.data.user.id, role: "coordinator", status: "active" },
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
    await pool.query("INSERT INTO public.centre_users (profile_id, centre_id) VALUES ($1, $2)", [centreUser.data.user.id, assignedCentre.rows[0].id]);
    const wrongCentre = await invoke(requireCentreAccess("centreId"), {
      user: centreUser.data.user,
      profile: { id: centreUser.data.user.id, role: "centre", status: "active" },
      params: { centreId: unassignedCentre.rows[0].id }
    });
    assert.equal(wrongCentre.statusCode, 403);

    const wrongRole = await invoke(requireRole("admin"), {
      user: coordinator.data.user,
      profile: { id: coordinator.data.user.id, role: "coordinator", status: "active" }
    });
    assert.equal(wrongRole.statusCode, 403);
  } finally {
    for (const userId of createdUsers) await admin.auth.admin.deleteUser(userId);
    for (const centreId of createdCentres) await pool.query("DELETE FROM public.centres WHERE id = $1", [centreId]);
  }
});

test("first-admin setup is disabled once an admin profile exists", integration, async () => {
  const admin = createClient(projectUrl, testSecret, { auth: { persistSession: false } });
  const { pool } = await import("../server/lib/db.js");
  const { app } = await import("../server/app.js");
  const email = `bootstrap-${randomUUID()}@example.invalid`;
  const created = await admin.auth.admin.createUser({
    email,
    password: `Temp-${randomUUID()}-Long!`,
    email_confirm: true,
    app_metadata: { provisioned: true }
  });
  assert.ifError(created.error);
  try {
    await pool.query(
      "INSERT INTO public.profiles (id, email, display_name, role, status) VALUES ($1, $2, 'Test Bootstrap', 'admin', 'active')",
      [created.data.user.id, email]
    );
    const response = await request(app).get(`/setup?token=${encodeURIComponent(process.env.SETUP_TOKEN)}`);
    assert.equal(response.status, 404);
  } finally {
    await admin.auth.admin.deleteUser(created.data.user.id);
  }
});
