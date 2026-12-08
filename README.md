# GoHealth Backend

Versioned Supabase backend source for GoHealth iOS and Web. Initial import is a byte-for-byte copy of the `supabase/` directory from `hannihalabi/gohealth-web` at commit `b3fde80f6b2f273854aa3df5a663534e0821c2f5`.

## Transition status

This repository is the intended home for backend code; the existing web copy is retained temporarily for backwards compatibility. Do not edit the two copies independently. No hosted database changes, migrations or function deployments are part of this import.

**Deployment hold:** 51 source migrations versus 52 hosted migration records, with only 15 matching version IDs at inventory. Do not run `supabase db push`, `migration repair`, `db reset` against a remote database, or deploy functions until migration history and source SQL are reconciled and tested on an isolated environment. The hosted database is not reproducible from this snapshot alone.

## Layout

- `supabase/migrations/`: existing SQL migration source, including access policies and RPCs.
- `supabase/functions/`: Edge Function source.
- `supabase/tests/`: existing SQL regression tests.
- `supabase/*.sql.example`: provisioning examples, not automated deployment steps.

## Verification

The regression runner is copied from `gohealth-web/clinician/tests/database.mjs`, preserving its original explicit migration/test order and adjusting only file paths. Run `npm ci` then `npm test` from the backend repository root. This is a local PGlite regression suite, not a full Supabase integration suite; it runs the original subset of migration and test files and never connects to the hosted database. Before removing the web copy, run the original suite and the suite against this repository, compare results, and verify web typecheck/build and app-to-backend smoke tests against synthetic data in a separate environment. Review the migration history before any hosted deployment. Do not store keys, real patient data, exports, or live database dumps here.
