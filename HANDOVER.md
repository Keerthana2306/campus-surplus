# Campus Surplus handover

## Checkpoint

- Academic title: Food Waste Logistics Tracking App for Institutional Canteens
- Institute: BMS Institute of Technology and Management (BMSIT&M)
- Outlets seeded as reference data: Food Court, Bake and Bite, Kuteera
- Last commit: Phase 1 implementation checkpoint (this handover is included in it)

## Working features

- Express 5 app, server-rendered Nunjucks, static CSS, Vercel function entry point and local server entry point
- Four role-specific sign-in pages and dashboard shells
- Admin UI for provisioning staff and issuing one-time password setup links
- Student/faculty email-domain validation and confirmation endpoint
- Password recovery and password setup flow (minimum 12 characters)
- Profile-backed role guards and outlet/centre assignment guard middleware
- Signed double-submit CSRF and same-origin checks for non-GET requests
- Supabase Auth sessions in HttpOnly cookies; Postgres-backed auth throttling
- First-admin setup, staff account provisioning, health route, responsive visual system
- Initial eight SQL migrations and checksum migration runner

## Migration status

- Migrations 001–008 are authored but have **not** been applied.
- No Supabase credentials were supplied in the workspace; test and production projects remain untouched.
- Run `npm run migrate` after setting `DIRECT_DATABASE_URL` to the **test project's session-pooler URL**. Production migration command is `npm run migrate` with production `DIRECT_DATABASE_URL` configured in a trusted environment.
- If the `auth.users` trigger cannot be installed by the migration role, apply the SQL in `docs/MANUAL_SQL.md` using the Supabase SQL Editor.

## Commands

`npm install`, `npm run build`, `npm run migrate`, `npm run dev`, `npm run lint`, `npm test`.

## Test results

- `npm run lint`: passed.
- `npm run build`: passed; both bundled font families are generated in `public/fonts/`.
- `npm test`: 7 passed, 6 skipped, 0 failed. Passed cases: campus email normalization/domain boundary, CSRF signature tampering, four sign-in pages, closed signup, missing CSRF, 404 page, and public utility/error route behavior. The six integration cases (migration idempotency, auth domain trigger, throttle lockout, publishable-key RLS, role/outlet/centre denials, and bootstrap closure) were skipped because test-project credentials are not configured.
- Local server smoke check: role chooser, all four sign-in pages, signup, forgot-password, CSS, and both font assets returned 200; invalid confirmation returned 400, invalid setup token returned 404, unauthenticated dashboard redirected, admin routes returned 403, and unknown route returned 404. `/healthz` returned 500 because no test database was configured; it was not possible to verify a healthy DB connection.

## Live links

- None. This checkpoint has not been deployed.

## Unresolved setup

- Add private test-project values to `.env` using the names in `.env.example`.
- Verify Supabase email confirmation template and SMTP delivery before setting `AUTH_EMAIL_ENABLED=true`.
- Configure Supabase Site URL/redirect allow-list and Vercel environment variables when deployment is approved.
- Confirm SQL trigger permissions and use the manual SQL fallback if needed.
- Provision at least one approved donation centre before creating centre-user accounts.

## Next action

Populate local test-project environment values, install dependencies, apply migrations to the test project, then run lint/tests and the route smoke check. Review the first-admin implementation and security flows against the actual Supabase project before production deployment.
