import test from "node:test";
import assert from "node:assert/strict";
import { isCampusEmail, normalizeEmail } from "../server/lib/domain.js";

process.env.NODE_ENV = "test";
process.env.PUBLIC_ORIGIN = "http://localhost:3000";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";
process.env.SUPABASE_SECRET_KEY = "test-secret-key";
process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.DIRECT_DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.CSRF_SECRET = "test-csrf-secret-long-enough-for-validation";
process.env.SETUP_TOKEN = "test-setup-token-long-enough";

const { createCsrfToken, verifyCsrfToken } = await import("../server/lib/csrf.js");

test("campus email matching normalizes case and surrounding whitespace", () => {
  assert.equal(isCampusEmail(" Name@BMSIT.in "), true);
  assert.equal(isCampusEmail("name@dept.bmsit.in"), false);
  assert.equal(isCampusEmail("name@bmsit.in.evil.com"), false);
  assert.equal(isCampusEmail("name@evilbmsit.in"), false);
  assert.equal(normalizeEmail(" Name@BMSIT.in "), "name@bmsit.in");
});

test("CSRF token signature rejects tampering", () => {
  const token = createCsrfToken();
  assert.equal(verifyCsrfToken(token), true);
  assert.equal(verifyCsrfToken(`${token}x`), false);
  assert.equal(verifyCsrfToken("bad"), false);
});
