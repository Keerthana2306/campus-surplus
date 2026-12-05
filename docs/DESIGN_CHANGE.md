# Design change: SQLite synopsis to Supabase PostgreSQL

The submitted synopsis described SQLite. The implementation uses Supabase PostgreSQL instead, with Supabase Auth for identity.

This change was requested to provide a managed multi-user database for the institutional deployment, server-side authentication and email confirmation, transactional row locking for contended reservations, database-enforced domain restrictions, and role-based access controls. PostgreSQL also supports the needed atomic throttle function and database constraints. App queries use the transaction pooler; schema migrations use the session pooler.

Client access to public tables is disabled with RLS and no client policies. The Express server validates Auth users and loads authorization profiles from Postgres for every protected request. No production/sample accounts or listings are seeded; only the three named outlet reference records and their default time settings are seeded.
