import { createCsrfToken, verifyCsrfToken } from "../lib/csrf.js";
import { getRequestUser, loadProfile } from "../lib/session.js";
import { env } from "../lib/env.js";

const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);
const publicOrigin = new URL(env.PUBLIC_ORIGIN).origin;

export function securityMiddleware(req, res, next) {
  if (!safeMethods.has(req.method)) {
    const origin = req.get("origin");
    // A native form can send an opaque Origin. Only trust the browser's
    // same-origin Fetch Metadata for that case; still require the CSRF pair.
    const sameOriginForm = origin === "null" && req.get("sec-fetch-site") === "same-origin"
      && req.get("sec-fetch-mode") === "navigate" && req.is("application/x-www-form-urlencoded");
    if (origin !== publicOrigin && !sameOriginForm) {
      return res.status(403).render("errors/403.njk");
    }
    if (!verifyCsrfToken(req.cookies.csrf) || req.body?._csrf !== req.cookies.csrf) {
      return res.status(403).render("errors/403.njk");
    }
  }
  if (!req.cookies.csrf || !verifyCsrfToken(req.cookies.csrf)) {
    const token = createCsrfToken();
    res.cookie("csrf", token, { httpOnly: false, sameSite: "lax", secure: env.NODE_ENV === "production", path: "/" });
    res.locals.csrfToken = token;
  } else {
    res.locals.csrfToken = req.cookies.csrf;
  }
  next();
}

export async function attachUser(req, res, next) {
  try {
    req.user = await getRequestUser(req, res);
    if (req.user) req.profile = await loadProfile(req.user.id);
    res.locals.profile = req.profile || null;
    next();
  } catch (error) {
    next(error);
  }
}

export function requireAuth(req, res, next) {
  if (!req.user || !req.profile || req.profile.status !== "active") return res.redirect("/signin/student");
  next();
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !req.profile || req.profile.status !== "active") return res.status(403).render("errors/403.njk");
    if (!roles.includes(req.profile.role)) return res.status(403).render("errors/403.njk");
    next();
  };
}

export function requireOutletAccess(outletIdParam = "outletId") {
  return async (req, res, next) => {
    try {
      if (!req.user || !req.profile || req.profile.status !== "active" || req.profile.role !== "coordinator") {
        return res.status(403).render("errors/403.njk");
      }
      const outletId = req.params[outletIdParam];
      const { pool } = await import("../lib/db.js");
      const { rowCount } = await pool.query(
        "SELECT 1 FROM public.coordinator_outlets WHERE profile_id = $1 AND outlet_id = $2",
        [req.profile.id, outletId]
      );
      if (!rowCount) return res.status(403).render("errors/403.njk");
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function requireCentreAccess(centreIdParam = "centreId") {
  return async (req, res, next) => {
    try {
      if (!req.user || !req.profile || req.profile.status !== "active" || req.profile.role !== "centre") {
        return res.status(403).render("errors/403.njk");
      }
      const centreId = req.params[centreIdParam];
      const { pool } = await import("../lib/db.js");
      const { rowCount } = await pool.query(
        "SELECT 1 FROM public.centre_users cu JOIN public.centres c ON c.id = cu.centre_id WHERE cu.profile_id = $1 AND cu.centre_id = $2 AND c.approved = true",
        [req.profile.id, centreId]
      );
      if (!rowCount) return res.status(403).render("errors/403.njk");
      next();
    } catch (error) {
      next(error);
    }
  };
}
