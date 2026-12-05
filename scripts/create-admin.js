import { createFirstAdmin } from "../server/lib/auth.js";
import { pool } from "../server/lib/db.js";

const email = process.env.CREATE_ADMIN_EMAIL;
const displayName = process.env.CREATE_ADMIN_DISPLAY_NAME;
const password = process.env.CREATE_ADMIN_PASSWORD;
if (!email || !displayName || !password || password.length < 12) {
  console.error("Set CREATE_ADMIN_EMAIL, CREATE_ADMIN_DISPLAY_NAME and CREATE_ADMIN_PASSWORD (12+ characters) for this command.");
  process.exitCode = 1;
} else {
  try {
    await createFirstAdmin({ email, displayName, password });
    console.log(`Administrator created for ${email}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
