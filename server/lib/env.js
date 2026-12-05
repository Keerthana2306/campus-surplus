import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PUBLIC_ORIGIN: z.string().url(),
  SUPABASE_URL: z.string().url(),
  SUPABASE_PUBLISHABLE_KEY: z.string().min(1),
  SUPABASE_SECRET_KEY: z.string().min(1),
  DATABASE_URL: z.string().min(1),
  DIRECT_DATABASE_URL: z.string().min(1).optional(),
  CSRF_SECRET: z.string().min(32),
  SETUP_TOKEN: z.string().min(24),
  AUTH_EMAIL_ENABLED: z.enum(["true", "false"]).default("false"),
  TEST_DATABASE_URL: z.string().optional(),
  TEST_SUPABASE_URL: z.string().url().optional(),
  TEST_SUPABASE_SECRET_KEY: z.string().optional()
});

export const env = schema.parse(process.env);
