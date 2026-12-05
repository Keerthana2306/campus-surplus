import test, { before } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";

process.env.NODE_ENV = "test";
process.env.PUBLIC_ORIGIN = "http://localhost:3000";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";
process.env.SUPABASE_SECRET_KEY = "test-secret-key";
process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.DIRECT_DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.CSRF_SECRET = "test-csrf-secret-long-enough-for-validation";
process.env.SETUP_TOKEN = "test-setup-token-long-enough";
process.env.AUTH_EMAIL_ENABLED = "false";

let app;
before(async () => {
  ({ app } = await import("../server/app.js"));
});

test("public role sign-in pages render their own labels", async () => {
  for (const [route, label] of [
    ["/signin/student", "Student / faculty"],
    ["/signin/coordinator", "Coordinator"],
    ["/signin/admin", "Administrator"],
    ["/signin/centre", "Centre partner"]
  ]) {
    const response = await request(app).get(route);
    assert.equal(response.status, 200);
    assert.match(response.text, new RegExp(label));
  }
});

test("signup remains closed when email auth is disabled", async () => {
  const response = await request(app).get("/signup");
  assert.equal(response.status, 200);
  assert.match(response.text, /Sign-up is paused/);
});

test("non-GET requests without CSRF and matching Origin are rejected", async () => {
  const response = await request(app)
    .post("/signup")
    .set("Origin", "http://localhost:3000")
    .send({ email: "student@bmsit.in", password: "a-very-long-password" });
  assert.equal(response.status, 403);
});

test("missing page renders the not-found page", async () => {
  const response = await request(app).get("/not-a-route");
  assert.equal(response.status, 404);
  assert.match(response.text, /We couldn't find that page/);
});

test("public files use paths served directly from Vercel's public directory", async () => {
  const response = await request(app).get("/css/site.css");
  assert.equal(response.status, 200);
  assert.match(response.text, /@font-face/);
});

test("Vercel function entry exports the Express application", async () => {
  const { default: handler } = await import("../api/index.js");
  assert.equal(handler, app);
});

test("public utility and error routes render or redirect", async () => {
  const routes = [
    ["/forgot-password", 200],
    ["/auth/confirm", 400],
    ["/setup?token=incorrect", 404],
    ["/dashboard", 302]
  ];
  for (const [route, status] of routes) {
    const response = await request(app).get(route);
    assert.equal(response.status, status, route);
  }
});
