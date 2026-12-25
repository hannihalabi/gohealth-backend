// Contract check between this backend and its clients (iOS app, web portal, Edge Function).
//
// 1. contracts/rpc.json lists every public database function with its exact arguments, return type and
//    who may execute it. The list must match the schema built from supabase/migrations.
// 2. contracts/fixtures/*.json are real responses of the functions the iOS app calls, produced here from
//    synthetic data. Every run compares the shape (field names, nesting and JSON types) of fresh responses
//    with the stored examples. The iOS tests decode the same files with the app's own types.
//
// `npm run contracts` checks. `npm run contracts:update` rewrites rpc.json (keeping callers and notes) and the
// fixtures; review the diff, then update the clients in the same coordinated change.
import { readFile, writeFile, readdir } from "node:fs/promises";
import { buildDatabase } from "./build-database.mjs";
import { FOOD_GROUPS, NUTRIENTS } from "../supabase/functions/analyze-meal/meal.ts";
import { readChat, VALUES } from "../supabase/functions/leme-chat/leme.ts";

const update = process.argv.includes("--update");
const contracts = new URL("../contracts/", import.meta.url);
const fixtures = new URL("fixtures/", contracts);
const failures = [];
const fail = (message) => failures.push(message);

/** Every path in a JSON value with its JSON type, e.g. "records[].payload.title: string". */
export function shape(value, path = "$", out = new Set()) {
  if (value === null) out.add(`${path}: null`);
  else if (Array.isArray(value)) {
    out.add(`${path}: array`);
    for (const item of value) shape(item, `${path}[]`, out);
  } else if (typeof value === "object") {
    out.add(`${path}: object`);
    for (const [key, item] of Object.entries(value)) shape(item, `${path}.${key}`, out);
  } else out.add(`${path}: ${typeof value}`);
  return out;
}

async function readJson(url) {
  return JSON.parse(await readFile(url, "utf8"));
}

async function compareFixture(name, actual) {
  const file = new URL(`${name}.json`, fixtures);
  if (update) {
    await writeFile(file, JSON.stringify(actual, null, 2) + "\n");
    return;
  }
  let expected;
  try {
    expected = await readJson(file);
  } catch {
    return fail(`${name}: missing contracts/fixtures/${name}.json (run npm run contracts:update)`);
  }
  const want = shape(expected), got = shape(actual);
  const missing = [...want].filter((p) => !got.has(p)), extra = [...got].filter((p) => !want.has(p));
  if (missing.length || extra.length)
    fail(`${name}: response shape changed\n    no longer sent: ${missing.join(", ") || "-"}\n    new: ${extra.join(", ") || "-"}`);
}

const db = await buildDatabase();
try {
  // ---- 1. Public function list -------------------------------------------------------------------------
  const { rows } = await db.query(`
    select p.proname as name,
      coalesce((select jsonb_agg(jsonb_build_object('name', a.name, 'type', format_type(a.type, null),
        'default', a.ord > p.pronargs - p.pronargdefaults) order by a.ord)
        from unnest(p.proargnames[1:p.pronargs], p.proargtypes::oid[]) with ordinality a(name, type, ord)), '[]') as args,
      pg_get_function_result(p.oid) as returns,
      case when p.prosecdef then 'definer' else 'invoker' end as security,
      array_remove(array[case when has_function_privilege('anon', p.oid, 'execute') then 'anon' end,
        case when has_function_privilege('authenticated', p.oid, 'execute') then 'authenticated' end], null) as executable_by
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
      and pg_get_function_result(p.oid) <> 'event_trigger'
    order by p.proname`);
  const listFile = new URL("rpc.json", contracts);
  const list = await readJson(listFile).catch(() => ({ functions: {} }));
  const built = Object.fromEntries(rows.map((r) => [r.name, {
    args: r.args, returns: r.returns, security: r.security, executable_by: r.executable_by,
    callers: list.functions[r.name]?.callers ?? [], ...(list.functions[r.name]?.note ? { note: list.functions[r.name].note } : {}),
  }]));
  if (update) {
    await writeFile(listFile, JSON.stringify({ ...list, functions: built }, null, 2) + "\n");
  } else {
    for (const [name, entry] of Object.entries(built)) {
      const listed = list.functions[name];
      if (!listed) { fail(`rpc.json: public.${name} exists in the schema but is not listed`); continue; }
      for (const key of ["args", "returns", "security", "executable_by"])
        if (JSON.stringify(listed[key]) !== JSON.stringify(entry[key]))
          fail(`rpc.json: public.${name} ${key} is ${JSON.stringify(entry[key])} in the schema, listed as ${JSON.stringify(listed[key])}`);
      if (!Array.isArray(listed.callers)) fail(`rpc.json: public.${name} needs a callers list (use [] and a note when unused)`);
    }
    for (const name of Object.keys(list.functions))
      if (!built[name]) fail(`rpc.json: public.${name} is listed but no migration creates it`);
  }

  // ---- 2. iOS responses from synthetic data --------------------------------------------------------------
  const ids = {
    doctor: "c0000000-0000-4000-8000-000000000001", patient: "c0000000-0000-4000-8000-000000000002",
    doctorSession: "c1000000-0000-4000-8000-000000000001", patientSession: "c1000000-0000-4000-8000-000000000002",
    org: "c2000000-0000-4000-8000-000000000001", record: "c3000000-0000-4000-8000-000000000001",
  };
  const as = (user, session, method = "password") => db.query("select set_config('request.jwt.claims', $1, false)",
    [JSON.stringify({ sub: user, session_id: session, aal: "aal1", amr: [{ method }] })]);
  const call = async (sql, params = []) => (await db.query(sql, params)).rows[0].r;
  const doctor = () => as(ids.doctor, ids.doctorSession);
  const patient = () => as(ids.patient, ids.patientSession, "otp");

  await db.exec(`
    update clinical_private.portal_settings set mfa_required = false;
    insert into auth.users(id, email, email_confirmed_at) values
      ('${ids.doctor}', 'contract-doctor@example.invalid', now()), ('${ids.patient}', 'contract-patient@example.invalid', now());
    insert into auth.sessions(id, user_id) values ('${ids.doctorSession}', '${ids.doctor}'), ('${ids.patientSession}', '${ids.patient}');
    insert into clinical_private.organizations(id, name) values ('${ids.org}', 'Kontraktsmottagningen');
    insert into clinical_private.staff(user_id, organization_id, display_name, role) values ('${ids.doctor}', '${ids.org}', 'Dr Test Kontrakt', 'doctor');
    insert into clinical_private.patients(id, account_id, display_name, identity_label, identity_verified)
      values ('${ids.record}', '${ids.patient}', 'Syntetisk Patient', 'CONTRACT-1', true);
    insert into clinical_private.organization_patients(organization_id, patient_id) values ('${ids.org}', '${ids.record}')
      on conflict do nothing;
    insert into clinical_private.assignments(patient_id, organization_id, clinician_id) values ('${ids.record}', '${ids.org}', '${ids.doctor}');
  `);

  await doctor();
  const common = { source: "Syntetiskt labb", sampledAt: "2026-12-01T08:30:00Z", comment: "" };
  const publish = async (kind, payload) => {
    const saved = await call("select public.clinician_save_record($1, $2, $3, null, 0, null, '') as r", [ids.record, kind, payload]);
    await call("select public.clinician_publish_record($1, 1) as r", [saved.id]);
  };
  await publish("lab", { ...common, title: "Sköldkörtelprover", observations: [
    { code: "tsh", name: "TSH", value: "2.1", comparator: "=", unit: "mIU/L", referenceLow: 0.4, referenceHigh: 4.0, referenceText: "" },
    { code: "free-t4", name: "Fritt T4", value: "15", comparator: "<", unit: "pmol/L", referenceLow: null, referenceHigh: null, referenceText: "12–22" },
  ] });
  await publish("vaccination", { ...common, title: "Vaccination", vaccine: "Influensa", dose: "1", location: "Vänster överarm", batch: "SYN-1" });
  const archive = await call("select public.clinician_ct_archive('begin', $1) as r", [{ patientId: ids.record, size: 1000 }]);
  await db.query(`insert into storage.objects(bucket_id, name, version, metadata) values ('clinical-ct-archives', $1, 'v1', '{"size":1000,"mimetype":"application/zip"}')`, [archive.path]);
  await call("select public.clinician_ct_archive('finish', $1) as r", [{ id: archive.id, imageCount: 3 }]);
  await publish("imaging", { ...common, title: "DT thorax", modality: "CT", bodyPart: "Thorax", conclusion: "Syntetiskt utlåtande.", studyId: "", archiveId: archive.id });

  const tomorrow = (await db.query("select ((now() at time zone 'Europe/Stockholm')::date + 1)::text as d")).rows[0].d;
  await call("select public.clinician_calendar('add', $1) as r", [{ date: tomorrow, from: "09:00", to: "10:00", minutes: 20 }]);
  await call("select public.clinician_patient_messages('send', $1) as r", [{ patient: ids.record, body: "Hej! Välj en tid för videosamtal." }]);
  await call("select public.clinician_patient_messages('book', $1) as r", [{ patient: ids.record, visit_type: "video" }]);

  await patient();
  const inbox = await call("select public.gohealth_messages() as r");
  await compareFixture("gohealth_messages", inbox);
  const booking = inbox.messages.find((m) => m.booking)?.booking?.id;
  if (!booking) fail("gohealth_messages: the booking request did not reach the patient");
  const slots = await call("select public.gohealth_booking_slots($1) as r", [booking]);
  await compareFixture("gohealth_booking_slots", slots);
  await compareFixture("gohealth_book_time", await call("select public.gohealth_book_time($1, $2) as r", [booking, slots.slots[0].id]));
  await compareFixture("gohealth_send_message", await call("select public.gohealth_send_message($1) as r", ["Tack, det passar bra."]));
  await compareFixture("gohealth_mark_messages_read", await call("select public.gohealth_mark_messages_read() as r"));
  await compareFixture("gohealth_unbook_time", await call("select public.gohealth_unbook_time($1) as r", [booking]));
  await compareFixture("gohealth_patient_data", await call("select public.gohealth_patient_data() as r"));
  const batch = await readJson(new URL("gohealth_sync_health_v3.request.json", fixtures));
  await compareFixture("gohealth_sync_health_v3", await call(
    "select public.gohealth_sync_health_v3($1, $2, $3, $4) as r", [batch.p_samples, batch.p_deleted, batch.p_display, batch.p_state]));
  await compareFixture("gohealth_claim_meal_analysis", await call("select public.gohealth_claim_meal_analysis() as r"));
  await compareFixture("gohealth_claim_leme_message", await call("select public.gohealth_claim_leme_message() as r"));
  await compareFixture("gohealth_delete_account", await call("select public.gohealth_delete_account() as r"));

  // ---- 3. analyze-meal: the example answer must use exactly the keys the function produces --------------
  const meal = await readJson(new URL("analyze-meal.json", fixtures));
  for (const item of meal.items) {
    if (JSON.stringify(Object.keys(item.nutrients).sort()) !== JSON.stringify([...NUTRIENTS].sort()))
      fail("analyze-meal.json: nutrients differ from NUTRIENTS in supabase/functions/analyze-meal/meal.ts");
    if (!FOOD_GROUPS.includes(item.food_group)) fail(`analyze-meal.json: unknown food_group ${item.food_group}`);
  }
  const top = ["is_food", "meal_title", "confidence", "items", "notes"];
  if (JSON.stringify(Object.keys(meal).sort()) !== JSON.stringify([...top].sort())) fail("analyze-meal.json: top-level keys differ from the function's schema");

  // The leme-chat example request is one the function takes, with every value it knows.
  const leme = await readJson(new URL("leme-chat.request.json", fixtures));
  if (JSON.stringify(readChat(leme)) !== JSON.stringify(leme) || JSON.stringify(Object.keys(leme.values)) !== JSON.stringify(Object.keys(VALUES)))
    fail("leme-chat.request.json: differs from what supabase/functions/leme-chat/leme.ts takes");

  // ---- 4. Edge Functions call only listed functions, and are listed as their callers ----------------------
  const functionsDir = new URL("../supabase/functions/", import.meta.url);
  for (const dir of await readdir(functionsDir)) {
    const code = await readFile(new URL(`${dir}/index.ts`, functionsDir), "utf8").catch(() => "");
    for (const m of code.matchAll(/\.rpc\(\s*["']([a-z_0-9]+)["']/g)) {
      if (!built[m[1]]) fail(`supabase/functions/${dir}: calls ${m[1]}, which no migration creates`);
      else if (!built[m[1]].callers.includes(`edge:${dir}`)) fail(`rpc.json: ${m[1]} must list edge:${dir} as a caller`);
    }
  }

  const fixtureFiles = (await readdir(fixtures)).filter((f) => f.endsWith(".json"));
  if (failures.length) {
    console.error(`Contract check failed:\n  - ${failures.join("\n  - ")}`);
    process.exitCode = 1;
  } else {
    console.log(update
      ? `Updated contracts/rpc.json (${rows.length} functions) and fixtures. Review the diff.`
      : `Contracts match: ${rows.length} public functions listed, ${fixtureFiles.length} fixtures verified against synthetic responses.`);
  }
} catch (e) {
  console.error(e.message, e.detail || "", e.where || "");
  process.exitCode = 1;
} finally {
  await db.close();
}
