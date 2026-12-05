import { supabase } from "./supabase.js";
import { env } from "./env.js";

export const ACCESS_COOKIE = "cs_access";
export const REFRESH_COOKIE = "cs_refresh";
const cookieOptions = {
  httpOnly: true,
  sameSite: "lax",
  secure: env.NODE_ENV === "production",
  path: "/"
};

export function setSessionCookies(res, session) {
  res.cookie(ACCESS_COOKIE, session.access_token, { ...cookieOptions, maxAge: session.expires_in * 1000 });
  res.cookie(REFRESH_COOKIE, session.refresh_token, { ...cookieOptions, maxAge: 30 * 24 * 60 * 60 * 1000 });
}

export function clearSessionCookies(res) {
  res.clearCookie(ACCESS_COOKIE, cookieOptions);
  res.clearCookie(REFRESH_COOKIE, cookieOptions);
}

export async function getRequestUser(req, res) {
  const accessToken = req.cookies[ACCESS_COOKIE];
  if (accessToken) {
    const { data, error } = await supabase.auth.getUser(accessToken);
    if (!error && data.user) return data.user;
  }
  const refreshToken = req.cookies[REFRESH_COOKIE];
  if (!refreshToken) return null;
  const { data, error } = await supabase.auth.refreshSession({ refresh_token: refreshToken });
  if (error || !data.session || !data.user) {
    clearSessionCookies(res);
    return null;
  }
  setSessionCookies(res, data.session);
  return data.user;
}

export async function loadProfile(userId) {
  const { rows } = await (await import("./db.js")).pool.query(
    "SELECT id, email, display_name, role, status FROM public.profiles WHERE id = $1",
    [userId]
  );
  return rows[0] || null;
}
