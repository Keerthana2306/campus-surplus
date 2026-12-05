export function normalizeEmail(email) {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

export function isCampusEmail(email) {
  return normalizeEmail(email).endsWith("@bmsit.in");
}
