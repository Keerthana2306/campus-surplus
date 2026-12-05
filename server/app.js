import express from "express";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import nunjucks from "nunjucks";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { env } from "./lib/env.js";
import { pool } from "./lib/db.js";
import { supabaseAdmin } from "./lib/supabase.js";
import { createStaffAccount, createFirstAdmin, registerStudent, signIn, confirmStudentSignup, confirmPasswordReset, updatePassword } from "./lib/auth.js";
import { ACCESS_COOKIE, REFRESH_COOKIE, clearSessionCookies, setSessionCookies } from "./lib/session.js";
import { attachUser, requireAuth, requireRole, securityMiddleware } from "./middleware/security.js";

const directory = path.dirname(fileURLToPath(import.meta.url));
const publicDirectory = path.join(directory, "..", "public");
export const app = express();
app.set("trust proxy", 1);
nunjucks.configure(path.join(directory, "views"), { autoescape: true, express: app, noCache: env.NODE_ENV !== "production" });
app.set("view engine", "njk");
app.set("views", path.join(directory, "views"));
app.use(helmet({
  // Native form POSTs need a browser-supplied Origin for the CSRF check.
  // Send only the origin as the referrer, keeping setup tokens out of it.
  referrerPolicy: { policy: "strict-origin" },
  contentSecurityPolicy: { directives: { "script-src": ["'self'"], "style-src": ["'self'"] } }
}));
app.use(express.urlencoded({ extended: false, limit: "20kb" }));
app.use(express.json({ limit: "20kb" }));
app.use(cookieParser());
app.use(express.static(publicDirectory, { maxAge: env.NODE_ENV === "production" ? "1d" : 0 }));
app.use(securityMiddleware);
app.use(attachUser);

app.get("/", (_req, res) => res.render("home.njk", { title: "Campus Surplus" }));

const signinPages = [
  ["student", "student_faculty", "Student / faculty"],
  ["coordinator", "coordinator", "Coordinator"],
  ["admin", "admin", "Administrator"],
  ["centre", "centre", "Centre partner"]
];
for (const [slug, role, label] of signinPages) {
  app.get(`/signin/${slug}`, (_req, res) => res.render("signin.njk", { title: `Sign in · ${label}`, role, label }));
}

app.post("/signin/:role", async (req, res, next) => {
  try {
    const mapping = { student: "student_faculty", coordinator: "coordinator", admin: "admin", centre: "centre" };
    const expectedRole = mapping[req.params.role];
    if (!expectedRole) return res.status(404).render("errors/404.njk");
    const result = await signIn(req.body.email, req.body.password, expectedRole);
    if (result.error || result.role !== expectedRole) {
      if (result.session) await supabaseAdmin.auth.admin.signOut(result.session.access_token);
      clearSessionCookies(res);
      return res.status(401).render("signin.njk", { title: "Sign in", role: expectedRole, label: req.params.role, error: "Email or password is incorrect." });
    }
    setSessionCookies(res, result.session);
    res.redirect("/dashboard");
  } catch (error) {
    next(error);
  }
});

app.get("/signup", (_req, res) => res.render("signup.njk", { title: "Create student account", enabled: env.AUTH_EMAIL_ENABLED === "true" }));
app.post("/signup", async (req, res, next) => {
  if (env.AUTH_EMAIL_ENABLED !== "true") return res.status(403).render("signup.njk", { title: "Sign up", enabled: false });
  try {
    const password = req.body.password || "";
    if (password.length < 12) {
      return res.status(400).render("signup.njk", { title: "Sign up", enabled: true, error: "Password must be at least 12 characters." });
    }
    const result = await registerStudent(req.body.email, password);
    if (result.error) {
      return res.status(400).render("signup.njk", { title: "Sign up", enabled: true, error: "Unable to create account. Check your email and try again." });
    }
    res.render("signup-pending.njk", { title: "Check your email" });
  } catch (error) {
    next(error);
  }
});

app.get("/auth/confirm", async (req, res, next) => {
  try {
    if (req.query.type === "recovery") {
      const recovery = await confirmPasswordReset(req.query.token_hash, req.query.type);
      if (recovery.error) return res.status(400).render("auth-result.njk", { title: "Link unavailable", message: "This password link is invalid or expired. Request a new one." });
      setSessionCookies(res, recovery.session);
      return res.render("set-password.njk", { title: "Set a new password" });
    }
    const result = await confirmStudentSignup(req.query.token_hash, req.query.type);
    if (result.error) return res.status(400).render("auth-result.njk", { title: "Link unavailable", message: "This confirmation link is invalid or expired. Request a new one." });
    setSessionCookies(res, result.session);
    res.redirect("/dashboard");
  } catch (error) {
    next(error);
  }
});

app.post("/auth/update-password", async (req, res, next) => {
  try {
    await updatePassword(req.cookies[ACCESS_COOKIE], req.cookies[REFRESH_COOKIE], req.body.password);
    clearSessionCookies(res);
    res.render("auth-result.njk", { title: "Password updated", message: "Your password has been updated. You can now sign in." });
  } catch (error) {
    if (error.message === "Password must be at least 12 characters.") {
      return res.status(400).render("set-password.njk", { title: "Set a new password", error: error.message });
    }
    next(error);
  }
});

app.get("/forgot-password", (_req, res) => res.render("forgot-password.njk", { title: "Reset password" }));
app.post("/forgot-password", async (req, res, next) => {
  try {
    const { error } = await supabaseAdmin.auth.resetPasswordForEmail(String(req.body.email || "").trim().toLowerCase(), {
      redirectTo: `${env.PUBLIC_ORIGIN}/auth/confirm`
    });
    if (error) throw error;
    res.render("auth-result.njk", { title: "Check your email", message: "If an account exists for that email, a reset link has been sent." });
  } catch (error) {
    next(error);
  }
});

app.post("/logout", async (req, res, next) => {
  try {
    if (req.cookies[ACCESS_COOKIE]) {
      const { error } = await supabaseAdmin.auth.admin.signOut(req.cookies[ACCESS_COOKIE]);
      if (error) throw error;
    }
    clearSessionCookies(res);
    res.redirect("/");
  } catch (error) {
    next(error);
  }
});

app.get("/dashboard", requireAuth, (req, res) => {
  const routes = {
    student_faculty: { label: "Student / faculty", items: [{ id: "surplus", label: "Browse surplus" }, { id: "reservations", label: "My reservations" }] },
    coordinator: { label: "Coordinator", items: [{ id: "listings", label: "Manage listings" }, { id: "pickup", label: "Pickup activity" }] },
    admin: { label: "Administrator", items: [{ id: "people", label: "People & access" }, { id: "outlets", label: "Outlets" }, { id: "centres", label: "Centres" }] },
    centre: { label: "Centre partner", items: [{ id: "donations", label: "Incoming donations" }, { id: "history", label: "Collection history" }] }
  };
  const dashboard = routes[req.profile.role];
  if (!dashboard) return res.status(403).render("errors/403.njk");
  res.render("dashboard.njk", { title: dashboard.label, dashboard });
});
app.get("/dashboard/admin", requireRole("admin"), (_req, res) => res.redirect("/dashboard"));
app.get("/admin/users/new", requireRole("admin"), async (_req, res, next) => {
  try {
    const [outlets, centres] = await Promise.all([
      pool.query("SELECT id, name FROM public.outlets WHERE active = true ORDER BY name"),
      pool.query("SELECT id, name FROM public.centres WHERE approved = true ORDER BY name")
    ]);
    res.render("provision.njk", {
      title: "Provision an account",
      outlets: outlets.rows,
      centres: centres.rows
    });
  } catch (error) {
    next(error);
  }
});
app.post("/admin/provision", requireRole("admin"), async (req, res, next) => {
  try {
    const input = z.object({
      email: z.string().trim().email().transform((value) => value.toLowerCase()),
      displayName: z.string().trim().min(1).max(100),
      role: z.enum(["coordinator", "admin", "centre"]),
      centreId: z.string().uuid().optional().or(z.literal("")),
      outletIds: z.union([z.string().uuid(), z.array(z.string().uuid())]).optional()
    }).safeParse(req.body);
    if (!input.success) {
      return res.status(400).render("auth-result.njk", { title: "Check account details", message: "Enter a valid email, display name, account type and assignment." });
    }
    const { email, displayName, role, centreId } = input.data;
    const outletIds = Array.isArray(input.data.outletIds) ? input.data.outletIds : input.data.outletIds ? [input.data.outletIds] : [];
    if (role === "coordinator" && outletIds.length === 0) {
      return res.status(400).render("auth-result.njk", { title: "Assignment required", message: "Choose at least one outlet for a coordinator." });
    }
    if (role === "centre" && !centreId) {
      return res.status(400).render("auth-result.njk", { title: "Assignment required", message: "Choose an approved centre." });
    }
    const account = await createStaffAccount({ email, displayName, role, outletIds, centreId: centreId || null });
    const confirmUrl = `${env.PUBLIC_ORIGIN}/auth/confirm?token_hash=${encodeURIComponent(account.hashedToken)}&type=recovery`;
    res.render("provisioned.njk", { title: "Account created", email, confirmUrl });
  } catch (error) {
    next(error);
  }
});

app.get("/setup", async (req, res, next) => {
  try {
    if (req.query.token !== env.SETUP_TOKEN || await hasAdmin()) return res.status(404).render("errors/404.njk");
    res.render("setup.njk", { title: "Initial administrator setup", setupToken: env.SETUP_TOKEN });
  } catch (error) {
    next(error);
  }
});
app.post("/setup", async (req, res, next) => {
  try {
    if (req.body.setupToken !== env.SETUP_TOKEN || await hasAdmin()) return res.status(404).render("errors/404.njk");
    if (String(req.body.password || "").length < 12) {
      return res.status(400).render("setup.njk", { title: "Initial administrator setup", setupToken: env.SETUP_TOKEN, error: "Password must be at least 12 characters." });
    }
    await createFirstAdmin({
      email: req.body.email,
      displayName: req.body.displayName,
      password: req.body.password
    });
    res.render("auth-result.njk", { title: "Administrator created", message: "The administrator account is ready. Sign in with the password you just set." });
  } catch (error) {
    next(error);
  }
});

app.get("/healthz", async (_req, res, next) => {
  try {
    await pool.query("SELECT 1");
    const { rows } = await pool.query("SELECT max(version)::text AS version FROM public.schema_migrations");
    res.json({ status: "ok", database: "ok", migrationVersion: rows[0]?.version || null });
  } catch (error) {
    next(error);
  }
});

async function hasAdmin() {
  const { rows } = await pool.query("SELECT 1 FROM public.profiles WHERE role = 'admin' LIMIT 1");
  return rows.length > 0;
}

app.use((_req, res) => res.status(404).render("errors/404.njk"));
app.use((error, _req, res, _next) => {
  console.error("Request failed", { name: error.name, code: error.code || "UNEXPECTED" });
  res.status(500).render("errors/500.njk");
});
