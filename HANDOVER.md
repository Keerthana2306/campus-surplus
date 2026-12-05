# Campus Surplus handover

## Checkpoint

- Academic title: Food Waste Logistics Tracking App for Institutional Canteens
- Institute: BMS Institute of Technology and Management (BMSIT&M)
- Outlets seeded as reference data: Food Court, Bake and Bite, Kuteera
- Last committed checkpoint: `32eed4e` (initial Phase 1 implementation); auth provisioning correction is in the current worktree.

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
- Nonce-bound auth provisioning records consumed by the auth-domain trigger
- Nine SQL migrations and checksum migration runner

## Migration status

- Migrations 001–009 are applied to `campus-surplus-test`; production was not changed.
- Migration 009 adds the restricted provisioning table and replaces the auth-domain trigger function.
- Production migration command remains `npm run migrate` with production `DIRECT_DATABASE_URL` configured in a trusted environment.
- If the `auth.users` trigger cannot be installed by the migration role, apply the SQL in `docs/MANUAL_SQL.md` using the Supabase SQL Editor.

## Commands

`npm install`, `npm run build`, `npm run migrate`, `npm run dev`, `npm run lint`, `npm test`.

## Test results

- `npm run lint`: passed.
- Targeted `npm.cmd test -- --test-name-pattern="auth domain trigger"`: Auth trigger/provisioning test passed.
- `npm.cmd test`: 13 passed, 0 skipped, 0 failed. This includes migration idempotency, unprovisioned Gmail rejection (including forged user metadata), provisioned-user nonce consumption, throttle lockout, RLS, role/outlet/centre denials, and first-admin bootstrap.
- Test fixtures were removed after the suite; the test project's provisioning table and admin profile counts returned to zero.

## Live links

- None. This checkpoint has not been deployed.

## Unresolved setup

- Verify Supabase email confirmation template and SMTP delivery before setting `AUTH_EMAIL_ENABLED=true`.
- Configure Supabase Site URL/redirect allow-list and Vercel environment variables when deployment is approved.
- Apply migrations to production only when explicitly ready, using production `DIRECT_DATABASE_URL`.
- Provision at least one approved donation centre before creating centre-user accounts.

## Next action

Review the email templates and SMTP delivery, then plan production migration/deployment separately. The test-project auth provisioning fix is verified; production remains untouched.
