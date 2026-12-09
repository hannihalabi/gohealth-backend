// Prints the schema fingerprint of the database built from supabase/migrations, or compares it with the
// fingerprint of another database (for example production, produced read-only with scripts/fingerprint.sql).
//   npm run fingerprint                         prints JSON
//   npm run fingerprint -- --compare prod.json  lists every difference; exit code 1 if any
import { readFile } from "node:fs/promises";
import { buildDatabase } from "../tests/build-database.mjs";

const db = await buildDatabase();
const sql = await readFile(new URL("fingerprint.sql", import.meta.url), "utf8");
const local = (await db.query(sql)).rows[0].fingerprint;
await db.close();
const at = process.argv.indexOf("--compare");
if (at < 0) {
  console.log(JSON.stringify(local, null, 2));
} else {
  let other = JSON.parse(await readFile(process.argv[at + 1], "utf8"));
  if (Array.isArray(other)) other = other[0];
  if (other.fingerprint) other = other.fingerprint;
  if (typeof other === "string") other = JSON.parse(other);
  const lines = [];
  for (const section of new Set([...Object.keys(local), ...Object.keys(other)])) {
    const a = local[section] ?? {}, b = other[section] ?? {};
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (JSON.stringify(a[key]) === JSON.stringify(b[key])) continue;
      lines.push(`${section} ${key}: migrations=${JSON.stringify(a[key] ?? null)} other=${JSON.stringify(b[key] ?? null)}`);
    }
  }
  if (lines.length) {
    console.log(`${lines.length} difference(s):\n  ${lines.join("\n  ")}`);
    process.exitCode = 1;
  } else console.log("Identical: the other database matches supabase/migrations.");
}
