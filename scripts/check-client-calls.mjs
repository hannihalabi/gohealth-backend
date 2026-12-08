// Checks that a client's calls match contracts/rpc.json:
//   node scripts/check-client-calls.mjs ios <path to gohealth-ios>
//   node scripts/check-client-calls.mjs web <path to gohealth-web>
// Every .rpc("name", …) must name a listed function the client may execute, with only listed parameter names;
// every functions.invoke and storage bucket must be listed; and rpc.json's callers must match what the client calls.
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";

const [client, root] = process.argv.slice(2);
const sources = { ios: { dir: "GoHealth", ext: [".swift"] }, web: { dir: "clinician/src", ext: [".ts", ".tsx"] } }[client];
if (!sources || !root) {
  console.error("Usage: node scripts/check-client-calls.mjs <ios|web> <client checkout>");
  process.exit(2);
}
const contract = JSON.parse(await readFile(new URL("../contracts/rpc.json", import.meta.url), "utf8"));
const errors = [];

async function files(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await files(path)));
    else if (sources.ext.some((e) => entry.name.endsWith(e))) out.push(path);
  }
  return out;
}

/** Top-level keys of the object ({…}) or Swift dictionary ([…]) literal that starts at text[start]. */
function literalKeys(text, start) {
  const open = text[start], close = open === "{" ? "}" : "]";
  const keys = [];
  let depth = 0, quote = null, token = "", expectKey = true;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") { token += c + text[++i]; continue; }
      if (c === quote) quote = null;
      token += c;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") { i = text.indexOf("\n", i); if (i < 0) break; continue; }
    if (c === "/" && text[i + 1] === "*") { i = text.indexOf("*/", i) + 1; continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; token += c; continue; }
    if ("{[(".includes(c)) { depth++; if (depth > 1) token += c; continue; }
    if ("}])".includes(c)) { depth--; if (depth === 0) break; token += c; continue; }
    if (depth !== 1) { token += c; continue; }
    if (c === ":" && expectKey) {
      const key = token.trim().replace(/^["']|["']$/g, "");
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) keys.push(key);
      token = ""; expectKey = false; continue;
    }
    if (c === ",") { token = ""; expectKey = true; continue; }
    token += c;
  }
  // A shorthand property ({ p_body }) has no colon.
  return keys;
}

const called = new Map(); // name -> [locations]
const invoked = new Set();
for (const file of await files(join(root, sources.dir))) {
  const text = await readFile(file, "utf8");
  const where = (index) => `${relative(root, file)}:${text.slice(0, index).split("\n").length}`;
  for (const m of text.matchAll(/\.rpc\(\s*["']([a-z_0-9]+)["']\s*(,\s*(?:params:\s*)?)?/g)) {
    const name = m[1], at = where(m.index);
    called.set(name, [...(called.get(name) ?? []), at]);
    const fn = contract.functions[name];
    if (!fn) { errors.push(`${at}: calls ${name}, which is not in contracts/rpc.json`); continue; }
    if (!fn.executable_by.includes("authenticated") && !fn.executable_by.includes("anon"))
      errors.push(`${at}: ${name} is not executable by signed-in users`);
    const next = m.index + m[0].length;
    if (m[2] && (text[next] === "{" || text[next] === "[")) {
      const allowed = fn.args.map((a) => a.name);
      for (const key of literalKeys(text, next))
        if (!allowed.includes(key)) errors.push(`${at}: ${name} has no parameter ${key} (has ${allowed.join(", ") || "none"})`);
    }
  }
  for (const m of text.matchAll(/functions\.invoke\(\s*["']([a-z0-9-]+)["']/g)) {
    invoked.add(m[1]);
    if (!contract.edge_functions[m[1]]?.callers.includes(client))
      errors.push(`${where(m.index)}: invokes Edge Function ${m[1]}, not listed for ${client} in contracts/rpc.json`);
  }
  for (const m of text.matchAll(/storage\.from\(\s*["']([a-z0-9-]+)["']/g))
    if (!contract.storage_buckets[m[1]]?.callers.includes(client))
      errors.push(`${where(m.index)}: uses storage bucket ${m[1]}, not listed for ${client} in contracts/rpc.json`);
}
for (const [name, fn] of Object.entries(contract.functions)) {
  const listed = fn.callers.includes(client), found = called.has(name);
  if (listed && !found) errors.push(`contracts/rpc.json lists ${client} as a caller of ${name}, but ${client} does not call it`);
  if (!listed && found) errors.push(`${called.get(name)[0]}: calls ${name}, but contracts/rpc.json does not list ${client} as a caller`);
}
for (const [name, edge] of Object.entries(contract.edge_functions))
  if (edge.callers.includes(client) && !invoked.has(name))
    errors.push(`contracts/rpc.json lists ${client} as a caller of Edge Function ${name}, but ${client} does not invoke it`);

if (errors.length) {
  console.error(`${client}: ${errors.length} contract problem(s):\n  - ${errors.join("\n  - ")}`);
  process.exitCode = 1;
} else {
  console.log(`${client}: ${[...called.values()].flat().length} database calls to ${called.size} functions and ${invoked.size} Edge Function(s) match contracts/rpc.json.`);
}
