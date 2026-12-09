// Database regression suite: every migration in hosted order, then every file in supabase/tests,
// each inside a transaction that is rolled back. Local PGlite only; never connects to a hosted database.
import { readFile, readdir } from "node:fs/promises";
import { buildDatabase, migrationFiles } from "./build-database.mjs";

const testsDir = new URL("../supabase/tests/", import.meta.url);
let db;
try {
  console.log(`Applying ${(await migrationFiles()).length} migrations in hosted order.`);
  db = await buildDatabase();
  const suites = (await readdir(testsDir)).filter((f) => f.endsWith(".sql")).sort();
  for (const suite of suites) {
    await db.exec("begin");
    try {
      const results = await db.exec(await readFile(new URL(suite, testsDir), "utf8"));
      const last = results.filter((r) => r.rows.length).at(-1);
      console.log(`${suite}:`, last ? JSON.stringify(last.rows[0]) : "passed");
    } catch (e) {
      throw new Error(`${suite}: ${e.message}${e.where ? ` (${e.where})` : ""}`);
    } finally {
      await db.exec("rollback");
    }
  }
  const remaining = await db.query("select count(*)::int as count from auth.users");
  if (remaining.rows[0].count !== 0) throw new Error("Test accounts were not rolled back");
  console.log(`All ${suites.length} suites passed. Rollback verified: no test accounts remain.`);
} catch (e) {
  console.error(e.message, e.detail || "");
  process.exitCode = 1;
} finally {
  await db?.close();
}
