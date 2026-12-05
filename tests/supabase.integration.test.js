import "dotenv/config";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createClient } from "@supabase/supabase-js";
import request from "supertest";

process.env.NODE_ENV = "test";
process.env.PUBLIC_ORIGIN = "http://localhost:3000";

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
  assert.equal(response.body.migrationVersion, "011");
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
  for (const table of ["outlets", "menu_items", "food_listings", "reservations", "donation_offers", "donation_responses", "donation_dispositions"]) {
    const { data, error } = await client.from(table).select("id").limit(1);
    assert.ok(error || data.length === 0, `publishable key should not read ${table}`);
  }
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

test("one outlet completes admin setup, posting, reservation, release, and pickup", integration, async () => {
  const adminClient = createClient(projectUrl, testSecret, { auth: { persistSession: false } });
  const { pool } = await import("../server/lib/db.js");
  const { app } = await import("../server/app.js");
  const suffix = randomUUID();
  const password = `Temp-${randomUUID()}-Long!`;
  const users = [];
  let outletId;
  let itemId;
  let listingId;
  let previousSchedule;
  let coordinatorUserId;
  let studentUserId;
  let mainPickupCode;
  const adminEmail = `workflow-admin-${suffix}@example.invalid`;
  const coordinatorEmail = `workflow-coordinator-${suffix}@example.invalid`;
  const studentEmail = `workflow-student-${suffix}@bmsit.in`;
  const pickupThrottleKey = () => `pickup:${coordinatorUserId}:${outletId}`;

  async function signedInAgent(role, email) {
    const agent = request.agent(app);
    const page = await agent.get(`/signin/${role}`);
    assert.equal(page.status, 200);
    const csrfCookie = page.headers["set-cookie"].find((cookie) => cookie.startsWith("csrf="));
    assert.ok(csrfCookie);
    const csrf = decodeURIComponent(csrfCookie.slice(5).split(";")[0]);
    const response = await agent
      .post(`/signin/${role}`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ email, password, _csrf: csrf });
    assert.equal(response.status, 302);
    return { agent, csrf };
  }

  try {
    const outlet = await pool.query(
      `SELECT o.id, s.posting_start, s.reservation_cutoff, s.latest_pickup, s.closing_time
       FROM public.outlets o JOIN public.outlet_settings s ON s.outlet_id = o.id
       WHERE o.name = 'Food Court'`
    );
    assert.equal(outlet.rows.length, 1);
    outletId = outlet.rows[0].id;
    previousSchedule = outlet.rows[0];

    const adminAccount = await createProvisionedUser(
      adminClient,
      adminEmail,
      password
    );
    users.push(adminAccount);
    await pool.query(
      `INSERT INTO public.profiles (id, email, display_name, role, status)
       VALUES ($1, $2, 'Workflow Admin', 'admin', 'active')`,
      [adminAccount.user.id, adminAccount.email]
    );
    await pool.query(
      "DELETE FROM public.auth_provisioning WHERE email = $1 AND provisioning_nonce = $2",
      [adminAccount.email, adminAccount.nonce]
    );

    const coordinator = await createProvisionedUser(adminClient, coordinatorEmail, password);
    users.push(coordinator);
    coordinatorUserId = coordinator.user.id;
    await pool.query(
      `INSERT INTO public.profiles (id, email, display_name, role, status)
       VALUES ($1, $2, 'Workflow Coordinator', 'coordinator', 'active')`,
      [coordinator.user.id, coordinator.email]
    );
    await pool.query(
      "DELETE FROM public.auth_provisioning WHERE email = $1 AND provisioning_nonce = $2",
      [coordinator.email, coordinator.nonce]
    );

    const student = await adminClient.auth.admin.createUser({
      email: studentEmail,
      password,
      email_confirm: true
    });
    assert.ifError(student.error);
    studentUserId = student.data.user.id;
    users.push({ user: student.data.user, email: studentEmail, nonce: null });
    await pool.query(
      `INSERT INTO public.profiles (id, email, display_name, role, status)
       VALUES ($1, $2, 'Workflow Student', 'student_faculty', 'active')`,
      [studentUserId, studentEmail]
    );

    const adminSession = await signedInAgent("admin", adminEmail);
    const adminPage = await adminSession.agent.get("/admin/outlets");
    assert.equal(adminPage.status, 200);
    assert.match(adminPage.text, /Food Court/);
    const scheduleResponse = await adminSession.agent
      .post(`/admin/outlets/${outletId}/schedule`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({
        _csrf: adminSession.csrf,
        postingStart: "00:00",
        reservationCutoff: "23:58",
        latestPickup: "23:59",
        closingTime: "23:59"
      });
    assert.equal(scheduleResponse.status, 302);

    const itemName = `Campus meal ${suffix.slice(0, 8)}`;
    const menuResponse = await adminSession.agent
      .post(`/admin/outlets/${outletId}/menu`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: adminSession.csrf, name: itemName, normalPrice: "4.50", foodUseByTime: "23:59" });
    assert.equal(menuResponse.status, 302);
    const menuItem = await pool.query(
      "SELECT id, normal_price_paise FROM public.menu_items WHERE outlet_id = $1 AND name = $2",
      [outletId, itemName]
    );
    itemId = menuItem.rows[0].id;
    assert.equal(menuItem.rows[0].normal_price_paise, 450);

    const assignResponse = await adminSession.agent
      .post(`/admin/outlets/${outletId}/coordinators`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: adminSession.csrf, coordinatorIds: coordinatorUserId });
    assert.equal(assignResponse.status, 302);

    const coordinatorSession = await signedInAgent("coordinator", coordinatorEmail);
    const coordinatorPage = await coordinatorSession.agent.get("/coordinator/outlets");
    assert.equal(coordinatorPage.status, 200);
    const postingFormStart = coordinatorPage.text.indexOf(`action="/coordinator/outlets/${outletId}/listings"`);
    const formOpen = coordinatorPage.text.lastIndexOf("<form", postingFormStart);
    const formClose = coordinatorPage.text.indexOf("</form>", postingFormStart) + "</form>".length;
    const postingForm = coordinatorPage.text.slice(formOpen, formClose);
    assert.equal((postingForm.match(/<label/g) || []).length, 3);
    assert.match(postingForm, /name="itemId"/);
    assert.match(postingForm, /name="initialQuantity"/);
    assert.match(postingForm, /name="collectBy"/);
    assert.match(postingForm, /23:59/);

    const postResponse = await coordinatorSession.agent
      .post(`/coordinator/outlets/${outletId}/listings`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: coordinatorSession.csrf, itemId, initialQuantity: "5", collectBy: "23:59" });
    assert.equal(postResponse.status, 302);
    const listing = await pool.query(
      `SELECT id, initial_quantity, available_quantity, reservation_cutoff_at
       FROM public.food_listings WHERE outlet_id = $1 AND menu_item_id = $2`,
      [outletId, itemId]
    );
    listingId = listing.rows[0].id;
    assert.equal(listing.rows[0].initial_quantity, 5);
    assert.equal(listing.rows[0].available_quantity, 5);

    const markdownResponse = await coordinatorSession.agent
      .post(`/coordinator/outlets/${outletId}/listings/${listingId}/markdown`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: coordinatorSession.csrf, markdownPrice: "2.00" });
    assert.equal(markdownResponse.status, 302);

    const studentSession = await signedInAgent("student", studentEmail);
    const menuPage = await studentSession.agent.get("/menu");
    assert.equal(menuPage.status, 200);
    assert.match(menuPage.text, new RegExp(`${itemName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(menuPage.text, /5 of 5 available/);
    assert.match(menuPage.text, /₹2\.00/);
    const reservationResponse = await studentSession.agent
      .post("/reservations")
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: studentSession.csrf, listingId, quantity: "2" });
    assert.equal(reservationResponse.status, 200);
    assert.match(reservationResponse.text, /₹2\.00/);
    assert.match(reservationResponse.text, /₹4\.00/);
    mainPickupCode = reservationResponse.text.match(/class="pickup-code"[^>]*>([A-F0-9]{16})<\/p>/)?.[1];
    assert.ok(mainPickupCode);

    const mainReservation = await pool.query(
      `SELECT id, quantity, unit_price_paise
       FROM public.reservations
       WHERE listing_id = $1 AND student_profile_id = $2 AND status = 'confirmed'
       ORDER BY created_at LIMIT 1`,
      [listingId, studentUserId]
    );
    assert.equal(mainReservation.rows[0].quantity, 2);
    assert.equal(mainReservation.rows[0].unit_price_paise, 200);

    const markdownAgain = await coordinatorSession.agent
      .post(`/coordinator/outlets/${outletId}/listings/${listingId}/markdown`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: coordinatorSession.csrf, markdownPrice: "1.50" });
    assert.equal(markdownAgain.status, 302);
    const preservedPrice = await pool.query(
      "SELECT unit_price_paise FROM public.reservations WHERE id = $1",
      [mainReservation.rows[0].id]
    );
    assert.equal(preservedPrice.rows[0].unit_price_paise, 200);

    const secondReservationResponse = await studentSession.agent
      .post("/reservations")
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: studentSession.csrf, listingId, quantity: "1" });
    assert.equal(secondReservationResponse.status, 200);
    const secondReservation = await pool.query(
      `SELECT id FROM public.reservations
       WHERE listing_id = $1 AND student_profile_id = $2 AND status = 'confirmed'
       ORDER BY created_at DESC LIMIT 1`,
      [listingId, studentUserId]
    );
    assert.notEqual(secondReservation.rows[0].id, mainReservation.rows[0].id);
    const cancelResponse = await studentSession.agent
      .post(`/reservations/${secondReservation.rows[0].id}/cancel`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: studentSession.csrf });
    assert.equal(cancelResponse.status, 302);

    const expiringResponse = await studentSession.agent
      .post("/reservations")
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: studentSession.csrf, listingId, quantity: "1" });
    assert.equal(expiringResponse.status, 200);
    const expiringReservation = await pool.query(
      `SELECT id FROM public.reservations
       WHERE listing_id = $1 AND student_profile_id = $2 AND status = 'confirmed'
       ORDER BY created_at DESC LIMIT 1`,
      [listingId, studentUserId]
    );
    await pool.query(
      "UPDATE public.reservations SET pickup_deadline = now() - interval '1 minute' WHERE id = $1",
      [expiringReservation.rows[0].id]
    );
    await studentSession.agent.get("/menu");
    const expiredStatus = await pool.query(
      "SELECT status FROM public.reservations WHERE id = $1",
      [expiringReservation.rows[0].id]
    );
    assert.equal(expiredStatus.rows[0].status, "expired");

    const collected = await coordinatorSession.agent
      .post(`/coordinator/outlets/${outletId}/pickups/verify`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: coordinatorSession.csrf, pickupCode: mainPickupCode });
    assert.equal(collected.status, 200);
    assert.match(collected.text, /Pickup verified/);
    const collectedAgain = await coordinatorSession.agent
      .post(`/coordinator/outlets/${outletId}/pickups/verify`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: coordinatorSession.csrf, pickupCode: mainPickupCode });
    assert.equal(collectedAgain.status, 400);
    const collectedStatus = await pool.query(
      `SELECT status, pickup_verified_at IS NOT NULL AS verified
       FROM public.reservations WHERE id = $1`,
      [mainReservation.rows[0].id]
    );
    assert.equal(collectedStatus.rows[0].status, "collected");
    assert.equal(collectedStatus.rows[0].verified, true);

    await pool.query("UPDATE public.food_listings SET reservation_cutoff_at = now() - interval '1 minute' WHERE id = $1", [listingId]);
    const afterCutoff = await studentSession.agent
      .post("/reservations")
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: studentSession.csrf, listingId, quantity: "1" });
    assert.equal(afterCutoff.status, 409);

    const finalStock = await pool.query(
      "SELECT initial_quantity, available_quantity FROM public.food_listings WHERE id = $1",
      [listingId]
    );
    assert.equal(finalStock.rows[0].initial_quantity, 5);
    assert.equal(finalStock.rows[0].available_quantity, 3);
  } finally {
    if (listingId) {
      await pool.query("DELETE FROM public.reservations WHERE listing_id = $1", [listingId]);
      await pool.query("DELETE FROM public.food_listings WHERE id = $1", [listingId]);
    }
    if (itemId) await pool.query("DELETE FROM public.menu_items WHERE id = $1", [itemId]);
    if (outletId && previousSchedule) {
      await pool.query(
        `UPDATE public.outlet_settings
         SET posting_start = $2::time, reservation_cutoff = $3::time,
             latest_pickup = $4::time, closing_time = $5::time
         WHERE outlet_id = $1`,
        [
          outletId,
          previousSchedule.posting_start,
          previousSchedule.reservation_cutoff,
          previousSchedule.latest_pickup,
          previousSchedule.closing_time
        ]
      );
    }
    if (coordinatorUserId && outletId) {
      await pool.query(
        "DELETE FROM public.auth_throttle WHERE throttle_key = $1",
        [pickupThrottleKey()]
      );
    }
    for (const user of users) {
      await adminClient.auth.admin.deleteUser(user.user.id);
      if (user.nonce) {
        await pool.query(
          "DELETE FROM public.auth_provisioning WHERE email = $1 AND provisioning_nonce = $2",
          [user.email, user.nonce]
        );
      }
    }
  }
});

test("approved centres can accept once and closeout keeps kilograms separate from portions", integration, async () => {
  const adminClient = createClient(projectUrl, testSecret, { auth: { persistSession: false } });
  const { pool } = await import("../server/lib/db.js");
  const { app } = await import("../server/app.js");
  const suffix = randomUUID();
  const password = `Temp-${randomUUID()}-Long!`;
  const users = [];
  const centreIds = [];
  const menuItemIds = [];
  const listingIds = [];
  const offerIds = [];
  let outletId;

  async function signedInAgent(role, email) {
    const agent = request.agent(app);
    const page = await agent.get(`/signin/${role}`);
    assert.equal(page.status, 200);
    const csrfCookie = page.headers["set-cookie"].find((cookie) => cookie.startsWith("csrf="));
    assert.ok(csrfCookie);
    const csrf = decodeURIComponent(csrfCookie.slice(5).split(";")[0]);
    const response = await agent
      .post(`/signin/${role}`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ email, password, _csrf: csrf });
    assert.equal(response.status, 302);
    return { agent, csrf };
  }

  async function createStaff(email, displayName, role) {
    const account = await createProvisionedUser(adminClient, email, password);
    users.push(account);
    await pool.query(
      `INSERT INTO public.profiles (id, email, display_name, role, status)
       VALUES ($1, $2, $3, $4, 'active')`,
      [account.user.id, account.email, displayName, role]
    );
    await pool.query(
      "DELETE FROM public.auth_provisioning WHERE email = $1 AND provisioning_nonce = $2",
      [account.email, account.nonce]
    );
    return account.user.id;
  }

  try {
    const outlet = await pool.query("SELECT id FROM public.outlets WHERE name = 'Food Court'");
    outletId = outlet.rows[0].id;
    await createStaff(`donation-admin-${suffix}@example.invalid`, "Donation Admin", "admin");
    const coordinatorId = await createStaff(`donation-coordinator-${suffix}@example.invalid`, "Donation Coordinator", "coordinator");
    await pool.query(
      "INSERT INTO public.coordinator_outlets (profile_id, outlet_id) VALUES ($1, $2)",
      [coordinatorId, outletId]
    );

    const adminEmail = `donation-admin-${suffix}@example.invalid`;
    const coordinatorEmail = `donation-coordinator-${suffix}@example.invalid`;
    const adminSession = await signedInAgent("admin", adminEmail);
    const adminPage = await adminSession.agent.get("/admin/centres");
    assert.equal(adminPage.status, 200);
    for (const [label, name] of [["A", `Donation Centre A ${suffix}`], ["B", `Donation Centre B ${suffix}`]]) {
      const response = await adminSession.agent
        .post("/admin/centres")
        .set("Origin", process.env.PUBLIC_ORIGIN)
        .send({ _csrf: adminSession.csrf, name, approved: "on" });
      assert.equal(response.status, 302);
      const centre = await pool.query("SELECT id FROM public.centres WHERE name = $1 AND approved", [name]);
      assert.equal(centre.rows.length, 1);
      centreIds.push(centre.rows[0].id);
      const centreUserId = await createStaff(
        `donation-centre-${label}-${suffix}@example.invalid`,
        `Donation Centre ${label}`,
        "centre"
      );
      await pool.query(
        "INSERT INTO public.centre_users (profile_id, centre_id) VALUES ($1, $2)",
        [centreUserId, centre.rows[0].id]
      );
    }

    for (const itemName of [`Handoff meal ${suffix}`, `Discard meal ${suffix}`]) {
      const item = await pool.query(
        `INSERT INTO public.menu_items (outlet_id, name, normal_price_paise, food_use_by_time)
         VALUES ($1, $2, 300, '23:59') RETURNING id`,
        [outletId, itemName]
      );
      menuItemIds.push(item.rows[0].id);
      const listing = await pool.query(
        `INSERT INTO public.food_listings
           (outlet_id, menu_item_id, coordinator_profile_id, service_date, item_name,
            normal_price_paise, initial_quantity, available_quantity,
            reservation_cutoff_at, collect_by, food_use_by_at)
         VALUES ($1, $2, $3, (now() AT TIME ZONE 'Asia/Kolkata')::date, $4,
                 300, 3, 3, now() - interval '1 minute',
                 now() + interval '10 minutes', now() + interval '30 minutes')
         RETURNING id`,
        [outletId, item.rows[0].id, coordinatorId, itemName]
      );
      listingIds.push(listing.rows[0].id);
    }

    const coordinatorSession = await signedInAgent("coordinator", coordinatorEmail);
    const firstOfferResponse = await coordinatorSession.agent
      .post(`/coordinator/outlets/${outletId}/donations`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({
        _csrf: coordinatorSession.csrf,
        listingId: listingIds[0],
        measuredKilograms: "1.400"
      });
    assert.equal(firstOfferResponse.status, 302);
    assert.equal(firstOfferResponse.headers.location, "/coordinator/donations");
    const firstOffer = await pool.query("SELECT id FROM public.donation_offers WHERE listing_id = $1", [listingIds[0]]);
    offerIds.push(firstOffer.rows[0].id);

    const secondOfferResponse = await coordinatorSession.agent
      .post(`/coordinator/outlets/${outletId}/donations`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({
        _csrf: coordinatorSession.csrf,
        listingId: listingIds[1],
        measuredKilograms: "0.700"
      });
    assert.equal(secondOfferResponse.status, 302);
    const secondOffer = await pool.query("SELECT id FROM public.donation_offers WHERE listing_id = $1", [listingIds[1]]);
    offerIds.push(secondOffer.rows[0].id);

    const centreAEmail = `donation-centre-A-${suffix}@example.invalid`;
    const centreBEmail = `donation-centre-B-${suffix}@example.invalid`;
    const centreASession = await signedInAgent("centre", centreAEmail);
    const centreBSession = await signedInAgent("centre", centreBEmail);
    const centrePage = await centreASession.agent.get("/centre/donations");
    assert.equal(centrePage.status, 200);
    assert.match(centrePage.text, /1\.400 kg/);

    const decline = await centreBSession.agent
      .post(`/centre/donations/${offerIds[0]}/respond`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: centreBSession.csrf, decision: "declined" });
    assert.equal(decline.status, 302);
    const accept = await centreASession.agent
      .post(`/centre/donations/${offerIds[0]}/respond`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: centreASession.csrf, decision: "accepted" });
    assert.equal(accept.status, 302);
    const secondAcceptance = await centreBSession.agent
      .post(`/centre/donations/${offerIds[0]}/respond`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: centreBSession.csrf, decision: "accepted" });
    assert.equal(secondAcceptance.status, 409);

    const handoffPartOne = await coordinatorSession.agent
      .post(`/coordinator/outlets/${outletId}/donations/${offerIds[0]}/disposition`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: coordinatorSession.csrf, outcome: "handed_over", actualKilograms: "1.000" });
    assert.equal(handoffPartOne.status, 302);
    const handoffPartTwo = await coordinatorSession.agent
      .post(`/coordinator/outlets/${outletId}/donations/${offerIds[0]}/disposition`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: coordinatorSession.csrf, outcome: "handed_over", actualKilograms: "0.400" });
    assert.equal(handoffPartTwo.status, 302);

    const centreBDeclineSecond = await centreBSession.agent
      .post(`/centre/donations/${offerIds[1]}/respond`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: centreBSession.csrf, decision: "declined" });
    assert.equal(centreBDeclineSecond.status, 302);
    const disposed = await coordinatorSession.agent
      .post(`/coordinator/outlets/${outletId}/donations/${offerIds[1]}/disposition`)
      .set("Origin", process.env.PUBLIC_ORIGIN)
      .send({ _csrf: coordinatorSession.csrf, outcome: "discarded", actualKilograms: "0.700" });
    assert.equal(disposed.status, 302);

    const listingBalances = await pool.query(
      `SELECT l.initial_quantity, l.available_quantity, d.portions_offered
       FROM public.food_listings l
       JOIN public.donation_offers d ON d.listing_id = l.id
       WHERE l.id = ANY($1::uuid[])`,
      [listingIds]
    );
    assert.equal(listingBalances.rows.reduce((sum, row) => sum + row.initial_quantity, 0), 6);
    assert.equal(listingBalances.rows.reduce((sum, row) => sum + row.portions_offered, 0), 6);
    assert.equal(listingBalances.rows.reduce((sum, row) => sum + row.available_quantity, 0), 0);

    const activityPage = await adminSession.agent.get("/admin/activity");
    assert.equal(activityPage.status, 200);
    assert.match(activityPage.text, /Handoff meal/);
    assert.match(activityPage.text, /Discard meal/);
    assert.match(activityPage.text, /1\.400 kg/);
    assert.match(activityPage.text, /0\.700 kg/);
    const activity = await pool.query(
      `SELECT l.item_name, sum(dq.quantity_grams) FILTER (WHERE dq.outcome = 'handed_over') AS handed,
              sum(dq.quantity_grams) FILTER (WHERE dq.outcome = 'discarded') AS discarded
       FROM public.food_listings l
       JOIN public.donation_offers d ON d.listing_id = l.id
       JOIN public.donation_dispositions dq ON dq.offer_id = d.id
       WHERE l.id = ANY($1::uuid[])
       GROUP BY l.item_name`,
      [listingIds]
    );
    assert.equal(activity.rows.find((row) => row.item_name.startsWith("Handoff"))?.handed, "1400");
    assert.equal(activity.rows.find((row) => row.item_name.startsWith("Discard"))?.discarded, "700");
  } finally {
    if (offerIds.length) {
      await pool.query("DELETE FROM public.donation_dispositions WHERE offer_id = ANY($1::uuid[])", [offerIds]);
      await pool.query("DELETE FROM public.donation_responses WHERE offer_id = ANY($1::uuid[])", [offerIds]);
      await pool.query("DELETE FROM public.donation_offers WHERE id = ANY($1::uuid[])", [offerIds]);
    }
    if (listingIds.length) await pool.query("DELETE FROM public.food_listings WHERE id = ANY($1::uuid[])", [listingIds]);
    if (menuItemIds.length) await pool.query("DELETE FROM public.menu_items WHERE id = ANY($1::uuid[])", [menuItemIds]);
    for (const user of users) await adminClient.auth.admin.deleteUser(user.user.id);
    if (centreIds.length) await pool.query("DELETE FROM public.centres WHERE id = ANY($1::uuid[])", [centreIds]);
  }
});
