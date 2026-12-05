# Campus Surplus

Food Waste Logistics Tracking App for Institutional Canteens at BMS Institute of Technology and Management (BMSIT&M).

The app provides four role-specific portals, verified student/faculty registration, one-time administrator bootstrap, server-side profile authorization, Postgres-backed throttling, and a complete outlet workflow from scheduled posting through pickup and donation closeout.

## Requirements

- Node.js 22+
- Separate Supabase projects for development/testing and production
- Supabase Auth email confirmation configured for the campus project

## Local setup

1. Copy `.env.example` to `.env`. Use the **test project's** values only for local development:
   - `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`: test project URL and publishable key.
   - `SUPABASE_SECRET_KEY`: test project's service-role secret; server-side only.
   - `DATABASE_URL`: test project's transaction-pooler URL.
   - `DIRECT_DATABASE_URL`: test project's session-pooler URL for migrations.
   - `TEST_DATABASE_URL`, `TEST_SUPABASE_URL`, `TEST_SUPABASE_SECRET_KEY`: same test-project values for integration test safety checks.
   - `PUBLIC_ORIGIN`: local origin such as `http://localhost:3000`.
   - Set `CSRF_SECRET` and `SETUP_TOKEN` to distinct random values.
2. Install and prepare local fonts:

   ```sh
   npm install
   npm run build
   ```

3. Apply migrations **only to the test project**:

   ```sh
   npm run migrate
   ```

4. Start the server:

   ```sh
   npm run dev
   ```

5. Bootstrap the first administrator at `/setup?token=<SETUP_TOKEN>`. The endpoint permanently closes when an admin profile exists. Alternatively, set `CREATE_ADMIN_EMAIL`, `CREATE_ADMIN_DISPLAY_NAME`, and `CREATE_ADMIN_PASSWORD` in the process environment and run `npm run create-admin`.

The `.env` file and generated font copies are ignored by Git. Never put production credentials in a local test environment.

## Supabase email configuration

Configure the project's email confirmation template so the server receives the token hash directly:

```text
{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email
```

For the password recovery email template, use:

```text
{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=recovery
```

Set the Supabase Auth Site URL to `PUBLIC_ORIGIN`, and allow that origin in the Auth redirect URL list. Set `AUTH_EMAIL_ENABLED=true` only after SMTP/email delivery has been verified end-to-end. Supabase sends the emails; this project does not use SMTP credentials.

RLS is enabled with no client policies, and client roles are revoked from public tables. Server database access uses the transaction-pooler connection; migrations use the session-pooler connection.

Provisioned staff creation commits a short-lived, email-normalized nonce record before calling Supabase Auth. The `auth.users` trigger consumes that one-time record for non-campus addresses; clients cannot read or write the table. The first-admin flow reserves its provisioning record before calling Auth as well. Student/faculty profiles remain server-created only after a confirmed `@bmsit.in` address is rechecked.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Local server with Node watch mode |
| `npm run build` | Copy local font files into `public/fonts` |
| `npm start` | Start the local server |
| `npm run migrate` | Apply checksum-verified SQL migrations via `DIRECT_DATABASE_URL` |
| `npm run lint` | ESLint |
| `npm test` | Node test runner |
| `npm run create-admin` | Create the first admin using temporary `CREATE_ADMIN_*` environment values |

### Production migrations

After confirming the production `.env` values point to the production Supabase project, run `npm run migrate` from the trusted deployment environment. This uses `DIRECT_DATABASE_URL`; do not run it with test credentials if production is intended, and do not commit either set of credentials.

For the hosted skeleton's Vercel settings, variable scopes, email templates, and production bootstrap order, see [docs/DEPLOY.md](./docs/DEPLOY.md).

## Outlet workflow

Administrators configure each outlet's IST schedule, saved menu items and prices, and coordinator assignments at `/admin/outlets`. They create and approve Donation Centres at `/admin/centres` and provision centre users through People & access.

Coordinators post from saved menu details with only an item, whole initial quantity, and collect-by time. Students and faculty reserve whole portions at `/menu`; each receipt shows its one-use pickup code and fixed reservation price. Coordinators verify pickups at `/coordinator/pickups`. After cutoff and active pickups are resolved, coordinators offer eligible unreserved food to approved centres, record actual handoff or disposal in kilograms, and administrators review portion and weight totals separately at `/admin/activity`.

All workflow writes are server-authorized against the current database profile and outlet/centre assignments. Contended changes use Postgres transactions and row locks. Migrations 010 and 011 add postings/reservations/pickups and donation/activity respectively.

## Routes

- Public role chooser `/` and role sign-ins `/signin/student`, `/signin/coordinator`, `/signin/admin`, `/signin/centre`
- Student/faculty registration `/signup`; email confirmation `/auth/confirm`
- `/forgot-password`, `/logout`, `/dashboard`
- Admin staff provisioning at `/admin/users/new` (requires an active admin profile)
- Admin outlet configuration `/admin/outlets`, centre approval `/admin/centres`, and activity `/admin/activity`
- Coordinator listings `/coordinator/outlets`, pickup verification `/coordinator/pickups`, and donation closeout `/coordinator/donations`
- Student menu and reservations `/menu` and `/reservations`; centre offers `/centre/donations`
- One-time first-admin setup `/setup?token=...`
- Health probe `/healthz`; it reports the applied migration version and database connectivity only

All protected requests load the current profile from Postgres. Roles and assignments are not taken from auth metadata or client input. The test project is the only project to use for local migration and integration-test commands; production migration/deployment steps are in [docs/DEPLOY.md](./docs/DEPLOY.md).
