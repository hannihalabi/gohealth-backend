// The health analysis without network, database or AI: the judgement, the check of the AI's answer, and the whole request
// with stand-ins for sign-in, quota and Claude. Run with `npm run test:analysis`.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { assess, CRITERIA, format } from "../supabase/functions/analyze-health/assess.ts";
import { answerSchema, compose, fallback, fault, quantities, SYSTEM_PROMPT, userPrompt } from "../supabase/functions/analyze-health/answer.ts";
import { respond } from "../supabase/functions/analyze-health/handler.ts";

const { examples } = JSON.parse(await readFile(new URL("../supabase/functions/analyze-health/examples.json", import.meta.url), "utf8"));
const of = (id) => assess(examples.find((e) => e.id === id).values);
const verdict = (assessment, id) => assessment.verdicts.find((v) => v.id === id);

// ---- The list ----
assert.equal(new Set(CRITERIA.map((c) => c.id)).size, CRITERIA.length, "unique criteria");
for (const c of CRITERIA) {
  assert.ok(c.source && c.advice && c.title && c.area, `${c.id} has a source and approved advice`);
  assert.ok(!/\d/.test(c.advice), `${c.id}: advice holds no numbers`);
  assert.ok(c.rule.borderline_from === undefined || c.rule.borderline_from < c.rule.limit, `${c.id}: the levels are in order`);
}
for (const id of ["blood_tests", "glucose", "resting_pulse", "breathing"])
  assert.ok(!CRITERIA.some((c) => c.id === id), `${id} needs a clinician and is not in the lifestyle list`);

// ---- The judgement ----
assert.equal(format("minutes", 358), "5 t 58 min");
assert.equal(format("minutes", 420), "7 t");
assert.equal(format("steps", 14310), "14 310 steg");
assert.deepEqual([of("i-balans").met, of("i-balans").verdicts.length], [8, 8]);
const short = of("kort-somn");
assert.deepEqual(short.verdicts.filter((v) => !v.met).map((v) => v.id), ["sleep", "rem", "hrv", "low_pulse"]);
assert.deepEqual([verdict(short, "sleep").value, verdict(short, "sleep").change], ["5 t 58 min", "1 t 3 min mindre"]);
assert.equal(verdict(short, "hrv").goal, "minst 50 ms, ditt normala är 54 ms");
assert.deepEqual(of("utan-hrv").missing, ["HRV", "Kostbetyg"], "nothing measured is left out, not failed");
const fresh = of("ny-anvandare");
assert.deepEqual(fresh.verdicts.map((v) => v.id), ["sleep", "rem", "steps"], "HRV waits for a normal, one day of meals is too few");
assert.equal(verdict(fresh, "sleep").before, null);
// The levels: only sleep has one for too little, and what has no levels yet says so.
const level = (id, value) => assess({ [id]: { value, days: 7, normal: 50, normal_days: 30, spread: 8 } }).verdicts[0].level;
assert.deepEqual([420, 419.4, 360, 359.6, 359.4, 200].map((v) => level("sleep", v)), ["good", "borderline", "borderline", "borderline", "poor", "poor"]);
assert.deepEqual([90, 89, 0].map((v) => level("rem", v)), ["good", "borderline", "borderline"]);
assert.deepEqual([16, 15, 0].map((v) => level("deep", v)), ["good", "borderline", "borderline"]);
assert.deepEqual([level("steps", 10000), level("steps", 100), level("hrv", 30)], ["good", null, null]);
assert.deepEqual(short.verdicts.map((v) => v.level), ["poor", "borderline", "good", null, null, "good", "good", "good"]);
assert.deepEqual([verdict(short, "low_pulse").value, verdict(short, "low_pulse").goal], ["9 t 21 min", "minst 12 t"]);
// Compared with the person's own variation: within half a standard deviation is as usual, beyond a whole one is clear.
assert.deepEqual(["sleep", "deep", "steps", "diet"].map((id) => verdict(short, id).usual), ["klart mindre", "ungefär som vanligt", "klart mer", "ungefär som vanligt"]);
const usual = (value, spread = 40) => assess({ sleep: { value, days: 7, normal: 420, normal_days: 30, spread } }).verdicts[0].usual;
assert.deepEqual([usual(401), usual(400), usual(381), usual(380), usual(460), usual(420, 0), usual(410, 0), usual(410, null)],
  ["ungefär som vanligt", "lite mindre", "lite mindre", "klart mindre", "klart mer", "ungefär som vanligt", "klart mindre", null]);
assert.equal(verdict(fresh, "sleep").usual, null, "no history, no comparison");
// A value shown as the limit reaches it, and one shown below does not.
const at = (value) => assess({ sleep: { value, days: 7 } }).verdicts[0];
assert.deepEqual([at(419.6).value, at(419.6).met, at(419.4).value, at(419.4).met], ["7 t", true, "6 t 59 min", false]);
for (const value of [NaN, -1, null, "420", Infinity]) assert.equal(assess({ sleep: { value, days: 7 } }).verdicts.length, 0, `${value} is no value`);
assert.equal(assess({ glucose: { value: 5, days: 7 } }).verdicts.length, 0, "unknown measures are ignored");

// ---- Reading numbers ----
assert.deepEqual(quantities("5 t 58 min, 358 minuter och 5 timmar och 58 minuter"), ["358 min", "358 min", "358 min"]);
assert.deepEqual(quantities("14 310 steg, 17 %, 17 procent, 43 ms och 72 av 100"), ["14310", "17 %", "17 %", "43 ms", "72", "100"]);
assert.deepEqual(quantities("141 färre minuter och 3 390 fler steg"), ["141 min", "3390"]);
assert.deepEqual(quantities("7 till 9 dagar, 2 procentenheter, 7 t"), ["7", "9", "2 pp", "420 min"]);

// ---- The check ----
const written = {
  summary: "Du rör dig mycket den här veckan, men sömnen hinner inte med. 4 av 8 mål är nådda.",
  not_met: {
    sleep: "Du sover 5 t 58 min per natt, klart kortare än du brukar.",
    rem: "REM-sömnen har också minskat, till 1 t 11 min.",
    hrv: "HRV ligger på 43 ms, klart lägre än du brukar.",
    low_pulse: "Tiden med låg puls är 9 t 21 min.",
  },
  strengths: [{ criterion: "steps", text: "Du går 14 310 steg om dagen, klart fler än du brukar." }],
  connection: "Kortare nätter och lägre HRV kan hänga ihop.",
  focus: "sleep",
};
const good = compose(written, short);
assert.deepEqual(good.points.map((p) => [p.criterion, p.met]), [["sleep", false], ["rem", false], ["hrv", false], ["low_pulse", false], ["steps", true]], "goals not met first");
assert.equal(compose({ ...written, focus: "hrv" }, short).points[0].criterion, "sleep", "in the order they were written, so that \"också\" still fits");
const second = { criterion: "diet", text: "Kostbetyget är 72 av 100, ungefär som vanligt." };
assert.equal(compose({ ...written, strengths: [...written.strengths, second] }, short).points.length, 5, "one strength is enough");
assert.equal(fault(good, short), null);
const changed = (change) => { const copy = structuredClone(good); change(copy); return fault(copy, short); };
assert.equal(changed((a) => (a.points[0].text = "Du sover 6 t 58 min i snitt.")), "unknown_number", "an invented number");
assert.equal(changed((a) => (a.points[2].text = "HRV ligger på 43 %.")), "unknown_number", "the right number with the wrong unit");
assert.equal(changed((a) => (a.points[2].text = "HRV ligger på 71 ms.")), "unknown_number");
assert.equal(changed((a) => (a.points[0].text = "Du går 14 310 steg.")), "unknown_number", "another value's number");
assert.equal(changed((a) => (a.summary = "Du sover 20 % sämre.")), "unknown_number", "a share of its own");
assert.equal(changed((a) => (a.points[0].met = true)), "wrong_verdict", "against the judgement");
assert.equal(changed((a) => (a.points[0].text = "Du sover 5 t 58 min och når målet.")), "wrong_verdict");
assert.equal(changed((a) => (a.points[4].text = "Du går 14 310 steg, under målet.")), "wrong_verdict");
assert.equal(changed((a) => (a.points[0].text = "Du sover 5 t 58 min och når inte målet.")), null);
assert.equal(changed((a) => a.points.splice(1, 1)), "left_out", "a goal that is not met is never skipped");
assert.equal(changed((a) => (a.summary = "Du når 8 av 8 mål.")), "wrong_count");
assert.equal(changed((a) => (a.summary = "Du når 4 av 4 mål.")), "wrong_count");
assert.equal(changed((a) => (a.points[4] = { ...second, met: true })), null, "the diet's scale is not a count");
assert.equal(changed((a) => (a.points[1].criterion = "sleep")), "repeated_criterion");
assert.equal(changed((a) => (a.points[1].criterion = "glucose")), "unknown_criterion");
assert.equal(changed((a) => (a.focus = "steps")), "focus", "focus on a goal that is met");
assert.equal(changed((a) => (a.focus = "none")), "focus");
assert.equal(changed((a) => (a.points = [])), "points");
assert.equal(changed((a) => (a.summary = "")), "length");
assert.equal(changed((a) => delete a.connection), "shape");
for (const text of ["Det kan vara en infektion på väg.", "Prova melatonin.", "Det ökar risken, risk för hjärtat.", "Tecken på sömnapné.", "Kontakta din läkare."])
  assert.equal(changed((a) => (a.connection = text)), "medical", text);
for (const text of ["Du sover en timme mindre.", "Du går dubbelt så mycket.", "Lägg dig en halvtimme tidigare.", "Du når fyra av åtta mål."])
  assert.equal(changed((a) => (a.connection = text)), "number_in_words", text);
assert.equal(changed((a) => (a.connection = "Sömnen och återhämtningen följs åt.")), null);

// The ready-made text passes the same check, for every example.
for (const { id } of examples) {
  const assessment = of(id);
  if (assessment.verdicts.length) assert.equal(fault(fallback(assessment), assessment), null, `${id}: the ready-made text`);
  // The API's rules for a schema: every object closed, every property required.
  const closed = (node) => {
    if (node?.type === "object") assert.deepEqual([node.additionalProperties, node.required], [false, Object.keys(node.properties)]);
    for (const child of Object.values(node ?? {})) if (child && typeof child === "object") closed(child);
  };
  if (assessment.verdicts.length) closed(answerSchema(assessment));
}

// ---- What is asked ----
const prompt = userPrompt(short);
assert.ok(prompt.includes("5 t 58 min") && prompt.includes("klart mindre") && !prompt.includes("advice") && !prompt.includes("source"), "values, not advice");
assert.ok(prompt.includes('"level": "behöver förbättras"') && prompt.includes('"level": "på gränsen"') && !/borderline|poor/.test(prompt), "the levels in words");
assert.ok(!/minst|7 t 1 min|1 t 3 min/.test(prompt), "neither goals nor differences in figures, so the text cannot fill up with them");
assert.ok(!/glucose|blood/.test(prompt + SYSTEM_PROMPT));
assert.deepEqual(answerSchema(short).properties.not_met.required, ["sleep", "rem", "hrv", "low_pulse"], "each goal that is not met has its own field");
assert.deepEqual(answerSchema(short).properties.strengths.items.properties.criterion.enum, ["deep", "high_pulse", "steps", "diet"]);
assert.equal(answerSchema(of("i-balans")).properties.not_met, undefined);
// What needs to improve comes before what is on the line, whatever the list says.
const tired = assess({ sleep: { value: 300, days: 7 }, rem: { value: 40, days: 7 } });
assert.deepEqual(answerSchema({ ...tired, verdicts: [...tired.verdicts].reverse() }).properties.not_met.required, ["sleep", "rem"]);
// More than four goals not met: the first four of the list.
const many = assess(Object.fromEntries(CRITERIA.map((c) => [c.id, { value: 1, days: 7, normal: 50, normal_days: 30, spread: 5 }])));
assert.deepEqual([many.met, answerSchema(many).properties.not_met.required, answerSchema(many).properties.strengths], [0, ["sleep", "rem", "deep", "hrv"], undefined]);
assert.equal(fault(fallback(many), many), null);
assert.deepEqual(answerSchema(short).properties.focus.enum, ["sleep", "rem", "hrv", "low_pulse"]);
assert.deepEqual(answerSchema(of("i-balans")).properties.focus.enum, ["none"]);

// ---- The whole request ----
async function ask(body, { signedIn = true, claim = "ok", written: reply = { text: JSON.stringify(written), input_tokens: 1, output_tokens: 2 }, key = true, method = "POST" } = {}) {
  const seen = { claims: 0, questions: [], logs: [] };
  const response = await respond(
    new Request("http://localhost/analyze-health", { method, ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) }), {
      signedIn: async () => signedIn,
      claim: async () => { seen.claims++; return claim; },
      write: key ? async (question) => { seen.questions.push(question); return reply; } : undefined,
      log: (message) => seen.logs.push(message),
    });
  return { status: response.status, body: await response.json(), ...seen };
}
const example = { example: "kort-somn" };
const answer = await ask(example);
assert.deepEqual([answer.status, answer.body.source, answer.body.met, answer.body.of, answer.claims], [200, "ai", 4, 8, 1]);
assert.deepEqual(answer.body.criteria.slice(0, 4).map((c) => c.level), ["poor", "borderline", "good", null]);
assert.equal(answer.body.advice.text, CRITERIA.find((c) => c.id === "sleep").advice, "the advice is the approved text");

// The stored answer, which the iOS tests decode with the app's own type. `--update` rewrites it.
const fixture = new URL("../contracts/fixtures/analyze-health.json", import.meta.url);
if (process.argv.includes("--update")) await writeFile(fixture, JSON.stringify(answer.body, null, 2) + "\n");
assert.deepEqual(answer.body, JSON.parse(await readFile(fixture, "utf8")), "contracts/fixtures/analyze-health.json (npm run contracts:update)");

assert.equal((await ask(example, { method: "GET" })).status, 405);
assert.equal((await ask(example, { signedIn: false })).status, 401);
assert.equal((await ask("not json")).status, 400);
assert.equal((await ask({ example: "nobody" })).status, 404);
// The lock: real values never reach the AI in the test version.
for (const body of [{ values: { sleep: { value: 400, days: 7 } } }, { ...example, values: {} }, {}, [], null, "text"]) {
  const refused = await ask(body);
  assert.deepEqual([refused.status, refused.questions.length, refused.claims], [body === "text" ? 400 : 403, 0, 0], JSON.stringify(body));
}
assert.equal((await ask(example, { claim: "exceeded" })).status, 429);
assert.equal((await ask(example, { claim: "unavailable" })).status, 500);
// Whatever happens to the AI, the person gets the ready-made text.
const reasons = [
  [{ key: false }, "not_configured", 0], [{ written: { failed: "declined" } }, "declined", 1],
  [{ written: { text: "{", input_tokens: 1, output_tokens: 1 } }, "unreadable", 1],
  [{ written: { text: "null", input_tokens: 1, output_tokens: 1 } }, "shape", 1],
  [{ written: { text: JSON.stringify({ ...written, summary: "Du sover 9 t." }), input_tokens: 1, output_tokens: 1 } }, "unknown_number", 1],
];
for (const [options, reason, claims] of reasons) {
  const ready = await ask(example, options);
  assert.deepEqual([ready.status, ready.body.source, ready.body.reason, ready.claims], [200, "rules", reason, claims], reason);
  assert.ok(ready.logs.length === 1 && !/9 t|5 t/.test(ready.logs[0]), "the log names the rule, never a value");
}
const nothing = await ask({ example: "inga-varden" });
assert.deepEqual([nothing.body.reason, nothing.claims, nothing.questions.length], ["no_measurements", 0, 0], "no values, no AI");

console.log(`Health analysis: ${CRITERIA.length} criteria, ${examples.length} made-up people, all checks passed.`);
