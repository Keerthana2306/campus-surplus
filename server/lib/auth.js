import { randomBytes } from "node:crypto";
import { isCampusEmail, normalizeEmail } from "./domain.js";
import { supabase, supabaseAdmin } from "./supabase.js";
import { inTransaction, pool } from "./db.js";

async function isThrottled(key) {
  const { rows } = await pool.query("SELECT public.throttle_locked($1) AS locked", [key]);
  return rows[0].locked;
}

async function recordFailure(key) {
  await pool.query("SELECT public.throttle_hit($1, 5, 900)", [key]);
}

async function reserveAuthProvisioning(email, purpose) {
  const nonce = randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO public.auth_provisioning (email, provisioning_nonce, purpose, expires_at)
     VALUES ($1, $2, $3, now() + interval '10 minutes')`,
    [email, nonce, purpose]
  );
  return nonce;
}

async function removeAuthProvisioning(email, nonce) {
  await pool.query(
    "DELETE FROM public.auth_provisioning WHERE email = $1 AND provisioning_nonce = $2",
    [email, nonce]
  );
}

async function createProvisionedAuthUser(email, purpose, password) {
  const nonce = await reserveAuthProvisioning(email, purpose);
  try {
    const { data, error } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      app_metadata: { provisioned: true },
      user_metadata: { provisioning_nonce: nonce }
    });
    if (error) throw error;
    return { user: data.user, nonce };
  } catch (error) {
    await removeAuthProvisioning(email, nonce);
    throw error;
  }
}

export async function signIn(email, password, expectedRole) {
  const normalized = normalizeEmail(email);
  const key = `signin:${normalized}`;
  if (await isThrottled(key)) return { error: true };
  const { data, error } = await supabase.auth.signInWithPassword({ email: normalized, password });
  if (error || !data.user) {
    await recordFailure(key);
    return { error: true };
  }
  const { rows } = await pool.query("SELECT role, status FROM public.profiles WHERE id = $1", [data.user.id]);
  if (!rows[0] || rows[0].status !== "active" || rows[0].role !== expectedRole) {
    await recordFailure(key);
    return { error: true, session: data.session };
  }
  await pool.query("DELETE FROM public.auth_throttle WHERE throttle_key = $1", [key]);
  return { session: data.session, role: rows[0].role };
}

export async function registerStudent(email, password) {
  const normalized = normalizeEmail(email);
  const key = `signup:${normalized}`;
  if (await isThrottled(key)) return { error: true };
  if (!isCampusEmail(normalized)) {
    await recordFailure(key);
    return { error: true };
  }
  const { error } = await supabase.auth.signUp({ email: normalized, password });
  if (error) {
    await recordFailure(key);
    return { error: true };
  }
  await pool.query("DELETE FROM public.auth_throttle WHERE throttle_key = $1", [key]);
  return { error: false };
}

export async function confirmStudentSignup(tokenHash, type) {
  if (typeof tokenHash !== "string" || type !== "email") return { error: true };
  const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
  if (error || !data.user || !data.session) return { error: true };
  const email = normalizeEmail(data.user.email);
  if (!isCampusEmail(email) || !data.user.email_confirmed_at) return { error: true };
  await pool.query(
    `INSERT INTO public.profiles (id, email, display_name, role, status)
     VALUES ($1, $2, $3, 'student_faculty', 'active')
     ON CONFLICT (id) DO NOTHING`,
    [data.user.id, email, email.split("@")[0]]
  );
  return { session: data.session };
}

export async function confirmPasswordReset(tokenHash, type) {
  if (typeof tokenHash !== "string" || type !== "recovery") return { error: true };
  const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
  if (error || !data.user || !data.session) return { error: true };
  return { session: data.session };
}

export async function updatePassword(accessToken, refreshToken, password) {
  if (typeof password !== "string" || password.length < 12) throw new Error("Password must be at least 12 characters.");
  const { createClient } = await import("@supabase/supabase-js");
  const { env } = await import("./env.js");
  const client = createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
  });
  const { error: sessionError } = await client.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
  if (sessionError) throw sessionError;
  const { error } = await client.auth.updateUser({ password });
  if (error) throw error;
}

export async function createStaffAccount({ email, displayName, role, outletIds = [], centreId = null }) {
  const normalized = normalizeEmail(email);
  if (!["coordinator", "admin", "centre"].includes(role)) throw new Error("Invalid provisioned role");
  if (!normalized || !displayName?.trim()) throw new Error("Email and display name are required");
  const { user, nonce } = await createProvisionedAuthUser(normalized, "staff");
  try {
    await inTransaction(async (client) => {
      await client.query(
        "INSERT INTO public.profiles (id, email, display_name, role, status) VALUES ($1, $2, $3, $4, 'active')",
        [user.id, normalized, displayName.trim(), role]
      );
      if (role === "coordinator") {
        if (!outletIds.length) throw new Error("At least one outlet assignment is required");
        const { rowCount } = await client.query(
          "INSERT INTO public.coordinator_outlets (profile_id, outlet_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING",
          [user.id, outletIds]
        );
        if (rowCount !== outletIds.length) throw new Error("An assigned outlet does not exist");
      }
      if (role === "centre") {
        if (!centreId) throw new Error("A centre assignment is required");
        const { rowCount } = await client.query(
          "INSERT INTO public.centre_users (profile_id, centre_id) SELECT $1, id FROM public.centres WHERE id = $2 AND approved = true",
          [user.id, centreId]
        );
        if (!rowCount) throw new Error("The selected centre is not approved");
      }
    });
    await removeAuthProvisioning(normalized, nonce);
    const { data: link, error: linkError } = await supabaseAdmin.auth.admin.generateLink({ type: "recovery", email: normalized });
    if (linkError) throw linkError;
    const hashedToken = link.properties?.hashed_token;
    if (!hashedToken) throw new Error("Supabase did not return a password setup token");
    return { userId: user.id, hashedToken };
  } catch (error) {
    const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(user.id);
    await removeAuthProvisioning(normalized, nonce);
    if (deleteError) throw new AggregateError([error, deleteError], "Account provisioning failed and the Auth user could not be removed");
    throw error;
  }
}

export async function createFirstAdmin({ email, displayName, password }) {
  const normalized = normalizeEmail(email);
  if (!normalized || !displayName?.trim() || typeof password !== "string" || password.length < 12) {
    throw new Error("Valid account details and a 12-character password are required");
  }
  const nonce = randomBytes(32).toString("hex");
  await inTransaction(async (client) => {
    await client.query("DELETE FROM public.auth_provisioning WHERE expires_at <= now()");
    const { rows } = await client.query("SELECT 1 FROM public.profiles WHERE role = 'admin' LIMIT 1");
    if (rows.length) throw new Error("An administrator already exists.");
    await client.query(
      `INSERT INTO public.auth_provisioning (email, provisioning_nonce, purpose, expires_at)
       VALUES ($1, $2, 'first_admin', now() + interval '10 minutes')`,
      [normalized, nonce]
    );
  });
  let userId;
  try {
    const { data, error } = await supabaseAdmin.auth.admin.createUser({
      email: normalized,
      password,
      email_confirm: true,
      app_metadata: { provisioned: true },
      user_metadata: { provisioning_nonce: nonce }
    });
    if (error) throw error;
    userId = data.user.id;
    await inTransaction(async (client) => {
      const { rowCount } = await client.query(
        `SELECT 1 FROM public.auth_provisioning
         WHERE email = $1 AND provisioning_nonce = $2
           AND purpose = 'first_admin' AND expires_at > now()
         FOR UPDATE`,
        [normalized, nonce]
      );
      if (!rowCount) throw new Error("Administrator provisioning reservation expired");
      await client.query(
        "INSERT INTO public.profiles (id, email, display_name, role, status) VALUES ($1, $2, $3, 'admin', 'active')",
        [userId, normalized, displayName.trim()]
      );
    });
    return { userId };
  } catch (error) {
    let cleanupError;
    if (userId) {
      const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(userId);
      cleanupError = deleteError || undefined;
    }
    try {
      await removeAuthProvisioning(normalized, nonce);
    } catch (errorDuringCleanup) {
      cleanupError ||= errorDuringCleanup;
    }
    if (cleanupError) throw new AggregateError([error, cleanupError], "Administrator bootstrap failed and cleanup was incomplete");
    throw error;
  }
}
