export function formatMoney(paise) {
  return `₹${(paise / 100).toFixed(2)}`;
}

export function formatKilograms(grams) {
  return `${(grams / 1000).toFixed(3)} kg`;
}

export function formatTime(value) {
  return value == null ? "" : String(value).slice(0, 5);
}

export function formatLocalDateTime(value) {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short"
  }).format(new Date(value));
}

export function parseRupees(value) {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value.trim())) return null;
  const [whole, fraction = ""] = value.trim().split(".");
  const paise = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(paise) && paise <= 2_147_483_647 ? paise : null;
}

export function parseKilograms(value) {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/.test(value.trim())) return null;
  const [whole, fraction = ""] = value.trim().split(".");
  const grams = Number(whole) * 1000 + Number(fraction.padEnd(3, "0"));
  return Number.isSafeInteger(grams) && grams <= 2_147_483_647 ? grams : null;
}
