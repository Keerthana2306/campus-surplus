import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

process.env.NODE_ENV = "production";
process.env.PUBLIC_ORIGIN = "https://campus.example";
process.env.SUPABASE_URL = "https://test-project.supabase.co";
process.env.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";
process.env.SUPABASE_SECRET_KEY = "test-secret-key";
process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.CSRF_SECRET = "test-csrf-secret-long-enough-for-validation";
process.env.SETUP_TOKEN = "test-setup-token-long-enough";

const { setSessionCookies } = await import("../server/lib/session.js");
const { createCsrfToken } = await import("../server/lib/csrf.js");
const { securityMiddleware } = await import("../server/middleware/security.js");

test("Vercel catch-all rewrite leaves CDN asset paths untouched", async () => {
  const config = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.equal(config.rewrites[0].source, "/:path((?!css/|fonts/).*)");
  assert.equal(config.rewrites[0].destination, "/api");
});

test("production session cookies use Secure, HttpOnly and SameSite=Lax", () => {
  const cookies = new Map();
  const response = {
    cookie(name, value, options) {
      cookies.set(name, { value, options });
      return this;
    }
  };
  setSessionCookies(response, { access_token: "access-placeholder", refresh_token: "refresh-placeholder", expires_in: 3600 });

  for (const name of ["cs_access", "cs_refresh"]) {
    const options = cookies.get(name).options;
    assert.equal(options.httpOnly, true);
    assert.equal(options.secure, true);
    assert.equal(options.sameSite, "lax");
  }
});

test("non-GET origin must match the configured public origin", () => {
  const csrf = createCsrfToken();
  const invoke = (origin) => {
    const response = {
      locals: {},
      status(code) { this.statusCode = code; return this; },
      render(view) { this.view = view; return this; }
    };
    let nextCalled = false;
    securityMiddleware(
      {
        method: "POST",
        cookies: { csrf },
        body: { _csrf: csrf },
        get: (name) => name.toLowerCase() === "origin" ? origin : undefined
      },
      response,
      () => { nextCalled = true; }
    );
    return { response, nextCalled };
  };

  assert.equal(invoke("https://campus.example").nextCalled, true);
  const rejected = invoke("https://other.example");
  assert.equal(rejected.nextCalled, false);
  assert.equal(rejected.response.statusCode, 403);
});
