import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { env } from "./env.js";

function sign(token) {
  return createHmac("sha256", env.CSRF_SECRET).update(token).digest("hex");
}

export function createCsrfToken() {
  const token = randomBytes(32).toString("hex");
  return `${token}.${sign(token)}`;
}

export function verifyCsrfToken(value) {
  if (typeof value !== "string") return false;
  const separator = value.lastIndexOf(".");
  if (separator < 1) return false;
  const token = value.slice(0, separator);
  const signature = value.slice(separator + 1);
  const expected = sign(token);
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}
