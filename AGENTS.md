# GoHealth backend agent rules

Read README.md first. This repository is the single source of the GoHealth Supabase backend used by hannihalabi/gohealth-ios and hannihalabi/gohealth-web. Keep no SQL copies anywhere else.

- Never change the hosted database (migrations, `db push`, `migration repair`, function deploys, Auth or project settings) without the owner's explicit approval of that specific change. Never read patient rows; tests use synthetic data only.
- Migration files are `<hosted version>_<name>.sql` and match the hosted history exactly. Never edit or rename a migration that has run in production; add a new one with a later version. Changes made in production go through a migration here.
- Every change to a public function updates `contracts/rpc.json` and `contracts/fixtures/` (`npm run contracts:update`) in the same PR. Update the clients on branches with the same name; `npm test` and the CI client check must pass.
- Breaking changes get a new versioned function (`_vN`); keep the old one while installed apps still call it.
- Keep the shared health-data rules in README.md true in the database, the app and the portal.
- Never commit secrets, keys, patient data or database exports. Clients only ever hold the publishable key.
- Work on a branch, open a PR, and report the actual test results and anything left unverified.
