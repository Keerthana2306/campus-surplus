# Campus Surplus handover

## Checkpoint

- Academic title: Food Waste Logistics Tracking App for Institutional Canteens
- Institute: BMS Institute of Technology and Management (BMSIT&M)
- Outlets seeded as reference data: Food Court, Bake and Bite, Kuteera
- Last committed checkpoint: `32eed4e` (initial Phase 1 implementation); auth provisioning correction is in the current worktree.

## Working features

- Express 5 app, server-rendered Nunjucks, static CSS, Vercel function entry point and local server entry point
- Vercel public-root asset paths; fonts are copied during the Vercel build and served from `public/`
- Vercel catch-all rewrite excludes `/css/` and `/fonts/`, leaving those assets to the CDN
- Vercel production deployment runbook in `docs/DEPLOY.md`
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

- `npm run build`: passed; local font assets copied into `public/fonts/`.
- `npm run lint`: passed.
- `npm.cmd test`: passed, 19/19 tests, 0 skipped. The suite used the separate test Supabase project; no production credentials or database were used.
- Local HTTP smoke checks passed: `/`, all four `/signin/*` pages, `/signup`, `/forgot-password`, `/healthz`, `/css/site.css`, and both referenced font files returned 200. `/setup?token=invalid` returned the expected 404. `/healthz` reported database `ok` and migration `009`.
- Test coverage includes static asset paths, API entry export, production cookie flags, origin checks, hosted `/healthz`, `/setup`, all role pages, Auth domain provisioning, migration idempotency, throttle lockout, RLS, and authorization guards.
- Test fixtures were removed after the suite; the test project's provisioning table and admin profile counts returned to zero.

## Live links

- None. This checkpoint has not been deployed.

## Unresolved setup

- Production deployment, production migration, and end-to-end email delivery are not verified; no production project was changed.
- Enter production Vercel/Supabase variables privately using `docs/DEPLOY.md`.
- Apply migrations 001–009 to production only when explicitly ready; use the production session-pooler URI for the local migration command, not Vercel.
- Verify Supabase email confirmation template and SMTP delivery before setting `AUTH_EMAIL_ENABLED=true`.
- Provision at least one approved donation centre before creating centre-user accounts.

## Next action

From your accounts, import the repository into Vercel with the settings in `docs/DEPLOY.md`, enter only the production runtime variables in Vercel, and keep `AUTH_EMAIL_ENABLED=false`. Then apply migrations 001–009 to the intended production Supabase project from a trusted local shell using its session-pooler URI as temporary `DIRECT_DATABASE_URL`; deploy the reviewed commit; check hosted role pages, assets, and `/healthz` reports migration `009`; bootstrap the first admin at `/setup`; confirm setup returns 404 afterward and admin sign-in works again after a redeploy. Production migration and deployment remain your actions.
