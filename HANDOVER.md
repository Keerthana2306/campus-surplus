# Campus Surplus handover

## Checkpoint

- Academic title: Food Waste Logistics Tracking App for Institutional Canteens
- Institute: BMS Institute of Technology and Management (BMSIT&M)
- Reference outlets: Food Court, Bake and Bite, Kuteera
- Implementation commits:
  - `e33d083` — campus posting through pickup
  - Donation offers, centre decisions, handoff/disposal, and admin activity are included in this checkpoint's second implementation commit.

## Working features

- Express 5, Nunjucks, Vercel serverless deployment, and local server
- Four role-specific portals, profile-backed authorization, server-side Supabase Auth sessions, CSRF, origin checks, and Postgres-backed throttling
- Student/faculty signup closed unless `AUTH_EMAIL_ENABLED=true`; exact verified `@bmsit.in` requirement remains enforced
- Admin outlet schedule, menu/pricing, coordinator assignment, centre approval, staff provisioning, and first-admin bootstrap
- Coordinator listing, markdown, pickup verification, donation offer, and disposition screens
- Student whole-portion reservations with pickup receipt, fixed price, cancellation/expiry release, and one-use pickup code
- Approved-centre accept/decline flow with at most one accepting centre per offer
- Admin activity totals grouped by outlet and item, keeping portions and measured kilograms separate
- Migrations 001–011; migrations 010 and 011 add campus postings/pickups and donation/activity

## Migration status

- Migrations 001–011 are applied to `campus-surplus-test`.
- Production has not been migrated or deployed. Never run `npm test` against production.
- Production migrations must be applied in order 001–011 with `npm run migrate`, using the intended production project's session-pooler URI as temporary `DIRECT_DATABASE_URL`. It is migration-only and does not belong in Vercel.
- See [docs/DEPLOY.md](./docs/DEPLOY.md) for the Vercel settings, exact production migration command, and hosted walkthrough.

## Verified results

- `npm run build`: passed; local font assets copied into `public/fonts/`.
- `npm run lint`: passed.
- Targeted donation integration test: 1/1 passed.
- `npm.cmd test`: 21/21 passed, 0 skipped. The suite used the separate test Supabase project.
- Verified test-project path: Food Court admin/centre setup, coordinator donation offers, centre decline and single acceptance, measured handoff, disposal, and admin activity totals. The separate posting-to-pickup path also passes.
- Migration 011 and the integration-test fixtures were applied/cleaned on the test project only. No production data or credentials were used.

## Live links and unresolved setup

- No production deployment has been performed; there are no live application links yet.
- Production Supabase SMTP/email delivery has not been verified. Keep `AUTH_EMAIL_ENABLED=false`; signup must remain closed until the email-confirmation and recovery paths are deliberately tested.
- Production environment values, migrations, deployment, and first-admin setup require actions from the project owner. No credentials are stored in this repository.
- A production student/faculty walkthrough depends on enabling the verified email flow after SMTP/template setup. Staff users can be provisioned by the administrator.

## Exact next steps for the hosted walkthrough

1. Import the repository into Vercel using the settings and Production-only variables in [docs/DEPLOY.md](./docs/DEPLOY.md). Keep signup disabled.
2. Set the intended production Supabase Auth Site URL and `/auth/confirm` redirect allow-list. Apply migrations 001–011, in order, from a trusted local shell using the production session-pooler connection only as temporary `DIRECT_DATABASE_URL`. Do not put that value in Vercel.
3. Deploy the reviewed second implementation commit. Check `/healthz` returns HTTP 200, `database: "ok"`, and `migrationVersion: "011"`. Verify `/`, all four `/signin/*` pages, `/admin/outlets`, `/admin/centres`, and static CSS/fonts.
4. Bootstrap the first admin at `/setup?token=<SETUP_TOKEN>`. Confirm that same setup URL now returns 404, then sign in at `/signin/admin`. Redeploy and verify admin sign-in still works; the profile and Auth user persist in Supabase.
5. In `/admin/centres`, add and approve the real Donation Centre. In People & access, provision a coordinator assigned to Food Court and a centre user assigned to that approved centre. Deliver their one-time set-password links privately.
6. In `/admin/outlets`, set Food Court's real schedule, saved menu item, normal price, verified food-use-by time, and coordinator assignment.
7. Walk through coordinator posting, student reservation and counter payment, pickup-code verification, cutoff, centre response, and recorded handoff/disposal. Check `/admin/activity` shows portions and kilograms separately. Do not create fake production accounts or listings.
8. Student/faculty signup stays unavailable while `AUTH_EMAIL_ENABLED=false`. Before enabling it, verify both Supabase email templates and delivery end to end; then perform the student reservation step only with an authorized real `@bmsit.in` account.

Production migration, deployment, and the hosted walkthrough remain owner-operated. No production command was run in this checkpoint.
