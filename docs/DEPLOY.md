# Vercel deployment runbook

This runbook deploys the existing Express 5 app as one Vercel Function. It does not deploy or migrate anything by itself. Keep student/faculty signup closed (`AUTH_EMAIL_ENABLED=false`) until Supabase confirmation and recovery emails have been tested end to end.

## Vercel project import settings

Push the reviewed repository to the Git provider you use with Vercel, then import that repository from the Vercel dashboard. Use:

| Setting | Value |
| --- | --- |
| Root Directory | `./` (repository root) |
| Framework Preset | `Express` |
| Node.js Version | `22.x` |
| Install Command | `npm ci` |
| Build Command | `npm run build` |
| Output Directory | Leave unset; do not set it to `public` |
| Development Command | `npm run dev` |

`vercel.json` pins the Function region to `bom1`, includes `server/views/**`, and rewrites app requests to `api/index.js` while excluding `/css/` and `/fonts/` so those public assets are served directly through Vercel's CDN. That entry point default-exports the Express app; `server/index.js` is only the local listener. The build command generates `public/fonts/` before deployment; the app's `express.static()` mount is for local serving and is not the Vercel static-file mechanism.

The page stylesheet and font URLs are rooted at `/css/...` and `/fonts/...`, matching Vercel's `public/` URL mapping. Do not configure an Output Directory override, which could interfere with Vercel's Function and static-file detection.

Use the canonical production hostname as `PUBLIC_ORIGIN`. Only configure these production values in Vercel's **Production** environment. Do not expose production secrets to Preview or Development deployments; configure those separately against the test project if you later need them.

## Environment variables

### Vercel Production

| Variable | Production value / handling |
| --- | --- |
| `NODE_ENV` | Must resolve to `production` so auth and CSRF cookies have the `Secure` flag. Confirm the Vercel Production runtime value. |
| `PUBLIC_ORIGIN` | Exact public origin, e.g. `https://your-production-hostname`; no path. This is also the Auth Site URL and the Origin-check allow-list. |
| `SUPABASE_URL` | Production Supabase project URL. |
| `SUPABASE_PUBLISHABLE_KEY` | Production project's publishable key. |
| `SUPABASE_SECRET_KEY` | Production server-only secret/service-role key. Mark it sensitive; never use it in browser code. |
| `DATABASE_URL` | Production PostgreSQL **transaction-pooler** URI for runtime queries. |
| `CSRF_SECRET` | New random value, at least 32 characters. Do not reuse the test value or `SETUP_TOKEN`. |
| `SETUP_TOKEN` | New high-entropy one-time bootstrap token, at least 24 characters. Keep it private. |
| `AUTH_EMAIL_ENABLED` | Set to the literal `false` for the initial hosted skeleton. Do not enable until confirmation and recovery emails have passed an end-to-end test. |

Vercel's Production runtime should report `NODE_ENV=production`; verify it rather than relying on a Preview or local value. The app uses that value to set `Secure` on session and CSRF cookies. Session cookies are also `HttpOnly` and `SameSite=Lax`; the signed double-submit CSRF cookie is intentionally readable by the browser.

### Local test-only values — never add these to Vercel Production

Keep the following in the ignored local `.env`, pointing only to `campus-surplus-test`:

- `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`
- `DATABASE_URL` (test transaction pooler)
- `DIRECT_DATABASE_URL` (test session pooler for local test migrations)
- `TEST_DATABASE_URL`, `TEST_SUPABASE_URL`, `TEST_SUPABASE_SECRET_KEY`
- Local `PUBLIC_ORIGIN`, `CSRF_SECRET`, and `SETUP_TOKEN`

The names overlap because the application uses the regular `SUPABASE_*` and `DATABASE_URL` settings for its active environment; their values must be test-project values in local development.

### Migration-only connection

`DIRECT_DATABASE_URL` is **not required by the Vercel runtime** and must not be added to Vercel Production. The migration script validates only `NODE_ENV` and `DIRECT_DATABASE_URL`; it uses the **session-pooler** URI to apply SQL. For a production migration, enter the intended production project's session-pooler URI in the local migration process environment for that command only, then remove it. Do not replace the test project's saved `.env` value or print the URI in logs.

`TEST_DATABASE_URL`, `TEST_SUPABASE_URL`, and `TEST_SUPABASE_SECRET_KEY` are test-runner safety inputs and must remain local test-only.

## Supabase Auth email settings

For the production Supabase project:

1. Set **Site URL** to the exact Vercel `PUBLIC_ORIGIN`.
2. Add the exact callback `PUBLIC_ORIGIN/auth/confirm` to the Auth redirect URL allow-list.
3. Configure the **Confirm signup** email template link as:

   ```text
   {{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email
   ```

4. Configure the **Reset password** email template link as:

   ```text
   {{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=recovery
   ```

5. Keep `AUTH_EMAIL_ENABLED=false`. The signup page should show the closed state and create no account. Do not turn it on until the production email path has been deliberately tested and verified.

The application rechecks the verified email against the exact `@bmsit.in` domain before creating a student/faculty profile. Staff accounts use server-side provisioning. Client-supplied role metadata is not used for authorization.

## Production migration and launch order

1. **Import and configure, but do not validate Auth flows yet.** Set the Vercel Production settings above and the Supabase Site URL/redirect allow-list. Confirm `SUPABASE_URL`, `DATABASE_URL`, and the session-pooler URI all identify the intended production project. Keep the Supabase test project values in local `.env`.
2. **Apply migrations 001–011 to the intended production project, in numeric order.** This includes 009 (Auth provisioning guard), 010 (campus postings and pickup), and 011 (donation and activity). In a PowerShell session, set `NODE_ENV` and temporarily provide the production session-pooler URI, then run:

   ```powershell
   $env:NODE_ENV = 'production'
   $env:DIRECT_DATABASE_URL = '<production session-pooler URI>'
   npm.cmd run migrate
   Remove-Item Env:DIRECT_DATABASE_URL
   ```

   Enter the URI privately in your terminal; do not paste it into chat, Git, Vercel settings, or logs.    Review the migration output for versions `001` through `011` as applied or already applied. The runner checks checksums and commits each migration separately. Do not run this command with the test project's session URI when targeting production, and do not run `npm test` against production.
3. **Deploy the reviewed commit to Vercel Production** from your account. Vercel runs `npm ci` and `npm run build`; check the build log for the local-font copy step. No production migration is run by Vercel.
4. **Verify the hosted app.** Visit `/`, each of `/signin/student`, `/signin/coordinator`, `/signin/admin`, `/signin/centre`, `/admin/outlets`, and `/admin/centres`; verify the stylesheet/font requests load. Visit `/healthz`; expect HTTP 200 and JSON with `status: "ok"`, `database: "ok"`, and `migrationVersion: "011"`. A database error should return HTTP 500 and must be fixed before bootstrapping.
5. **Bootstrap the first administrator.** Open `PUBLIC_ORIGIN/setup?token=<SETUP_TOKEN>` privately. Use an administrator email and a password of at least 12 characters. The setup route is available only while no admin profile exists. The first admin is created directly by the server; no role is accepted from the browser.
6. **Verify the setup lock.** Revisit the same setup URL after creation; it must return 404. The database profile, not a sign-in URL or Auth metadata, permanently closes bootstrap.
7. **Verify admin access.** Sign in at `/signin/admin` with the first admin's email/password and confirm `/dashboard` renders the administrator workspace. After any later Vercel redeploy, sign in again (or reload an existing valid session) and confirm the dashboard still works. Auth users/profiles live in Supabase and session tokens are carried in cookies, not in a particular Function instance.

## Hosted outlet walkthrough

After the hosted health check and first-admin bootstrap:

1. At `/admin/centres`, create and approve the real Donation Centre. At `/admin/users/new`, provision its centre user and a coordinator assigned to the outlet being tested. Share each generated password-setup link privately.
2. At `/admin/outlets`, set the outlet's local IST schedule, add the real menu item with its normal price and verified food-use-by time, and confirm the coordinator assignment.
3. Sign in as the coordinator. At `/coordinator/outlets`, post the saved item, whole initial quantity, and collect-by time. These are the three posting inputs; menu details are not re-entered.
4. An authorized student/faculty member reserves whole portions at `/menu`. The receipt shows the one-use pickup code and price locked at reservation time. Payment is handled at the counter. Verify the code once at `/coordinator/pickups`.
5. After reservation cutoff and active pickups are collected, cancelled, or expired, use `/coordinator/donations` to weigh eligible unreserved food and offer it to approved centres. The assigned centre can accept or decline; only one centre can accept each offer. Record actual handoff or disposal in kilograms.
6. Review `/admin/activity`: posted, reserved, collected, offered, and unresolved portions remain separate from handed-over, discarded, and unresolved kilograms.

Student/faculty signup remains closed while `AUTH_EMAIL_ENABLED=false`. The student reservation step requires the owner to first test the production confirmation and password-recovery email flow, then deliberately enable signup and use a legitimate verified `@bmsit.in` account. Do not create fake production users or listings.

Do not share the setup URL or token. After successful bootstrap, rotate `SETUP_TOKEN` in Vercel Production and redeploy if desired; the database admin profile still keeps `/setup` closed.

## Production safety notes

- Production migrations and deployment are intentionally left for the project owner. No production migration is part of this runbook execution.
- Keep `SUPABASE_SECRET_KEY`, `DATABASE_URL`, and any temporary `DIRECT_DATABASE_URL` server-side/private.
- Do not add test credentials or fake test accounts to the production project.
- A production deployment with `AUTH_EMAIL_ENABLED=false` is expected to keep public registration closed.
- The production SMTP configuration has not been verified by this deployment preparation.
