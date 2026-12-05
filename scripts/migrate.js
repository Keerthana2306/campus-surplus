import "dotenv/config";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { z } from "zod";

const { Client } = pg;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const files = (await readdir(path.join(root, "db", "migrations"))).filter((file) => /^\d+_.+\.sql$/.test(file)).sort();
const migrationConfig = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DIRECT_DATABASE_URL: z.string().min(1)
}).parse(process.env);
const client = new Client({
  connectionString: migrationConfig.DIRECT_DATABASE_URL,
  ssl: migrationConfig.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined
});

await client.connect();
try {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  for (const file of files) {
    const sql = await readFile(path.join(root, "db", "migrations", file), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    const version = file.slice(0, 3);
    await client.query("BEGIN");
    try {
      const { rows } = await client.query("SELECT checksum FROM public.schema_migrations WHERE version = $1", [version]);
      if (rows[0]) {
        if (rows[0].checksum !== checksum) throw new Error(`Checksum mismatch for applied migration ${file}`);
        await client.query("COMMIT");
        console.log(`Already applied ${file}`);
        continue;
      }
      await client.query(sql);
      await client.query("INSERT INTO public.schema_migrations (version, checksum) VALUES ($1, $2)", [version, checksum]);
      await client.query("COMMIT");
      console.log(`Applied ${file}`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
} finally {
  await client.end();
}
