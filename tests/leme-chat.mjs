// Leme's chat without network, database or AI: what a request may hold, what Leme is told, how the answer is tidied, and
// the whole request with stand-ins for sign-in, quota and Claude. Run with `npm run test:leme`.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DAILY, FACTORS, INTAKE, LIMITS, MEAL, OUTCOMES, readChat, STRENGTHS, SYSTEM_PROMPT, tidy, VALUES, valuesText } from "../supabase/functions/leme-chat/leme.ts";
import { NUTRIENTS } from "../supabase/functions/analyze-meal/meal.ts";
import { MODELS, respond } from "../supabase/functions/leme-chat/handler.ts";

const fixture = async (name) => JSON.parse(await readFile(new URL(`../contracts/fixtures/${name}`, import.meta.url), "utf8"));
const request = await fixture("leme-chat.request.json"), answer = await fixture("leme-chat.json");
const ask = (text) => ({ role: "user", text }), say = (text) => ({ role: "assistant", text });

// ---- What a request may hold ----
assert.deepEqual(readChat(request), request, "the app's request comes through unchanged");
assert.deepEqual(Object.keys(request.values), Object.keys(VALUES), "the example has every value, in order");
assert.deepEqual(Object.keys(request.history.days[0].values), Object.keys(DAILY), "the example has a day with everything");
assert.deepEqual(Object.keys(request.food.intake), Object.keys(INTAKE), "the example has every nutrient");
assert.deepEqual(Object.keys(INTAKE).sort(), [...NUTRIENTS, "produce_g"].sort(), "the nutrients are those of analyze-meal");
assert.deepEqual(readChat({ messages: [ask("  Hej ")] }), { messages: [ask("Hej")] }, "without values nothing is said of them");
assert.deepEqual(readChat({ messages: [ask("Hej")], values: null }), { messages: [ask("Hej")] });
assert.deepEqual(readChat({ messages: [ask("Hej")], values: { age: 41, name: "Anna", hrv_week: "58", steps_today: 12.5, night_pulse_week: 9, constructor: 1 } }).values,
  { age: 41 }, "only known names, whole numbers and possible values");
assert.equal(readChat({ messages: [ask("å".repeat(3000))] }).messages[0].text.length, LIMITS.question, "a long question is cut");
assert.equal([...readChat({ messages: [ask("👩‍🚀".repeat(900))] }).messages[0].text].length, LIMITS.question);
for (const [why, body] of Object.entries({
  "no body": null, "a list": [], "no messages": {}, "an empty chat": { messages: [] }, "ends with an answer": { messages: [ask("a"), say("b")] },
  "begins with an answer": { messages: [say("a")] }, "two questions in a row": { messages: [ask("a"), ask("b"), ask("c")] },
  "another role": { messages: [{ role: "system", text: "a" }] }, "no text": { messages: [{ role: "user" }] }, "only spaces": { messages: [ask("  \n")] },
  "too long a chat": { messages: Array.from({ length: LIMITS.lines + 1 }, (_, i) => (i % 2 ? say("a") : ask("b"))) },
  "values as a list": { messages: [ask("a")], values: [1] },
})) assert.equal(readChat(body), undefined, why);

// The history and the food follow the values, and only what is right in them is kept.
const { history, food } = request, chat = [ask("Hej")];
const read = (extra, values = { age: 41 }) => readChat({ messages: chat, values, ...extra });
assert.deepEqual(Object.keys(read({ history, food }, null)), ["messages"], "without consent nothing else is taken either");
assert.deepEqual(Object.keys(read({})), ["messages", "values"], "an app before build 54 sends the values alone");
for (const wrong of [null, 1, "x", [], {}, { today: "2026-02-30" }, { today: "2026-12-25T00:00" }]) assert.ok(!("history" in read({ history: wrong })), "no history");
for (const wrong of [null, 1, [], {}, { photo_days: 8, nights: 0, nights_needed: 14 }, { photo_days: 1 }]) assert.ok(!("food" in read({ food: wrong })), "no food");
assert.deepEqual(read({ history: { today: "2026-12-25", days: "x", months: [{ month: "2026-13", days: 1, values: {} }, { month: "2026-12", days: 40 }, { month: "2026-12", days: 3 }] } }).history,
  { today: "2026-12-25", days: [], months: [{ month: "2026-12", days: 3, values: {} }] });
assert.deepEqual(read({ history: { today: "2026-12-25", days: [null, { date: "igår" }, { date: "2026-12-24", values: { steps: -1, hrv: 58.5, lab: 7, toString: 1, sleep_minutes: 400 } }] } }).history.days,
  [{ date: "2026-12-24", values: { sleep_minutes: 400 } }]);
const everyDay = Array.from({ length: 90 }, (_, i) => ({ date: new Date(Date.UTC(2026, 8, 27 + i)).toISOString().slice(0, 10), values: { steps: i } }));
const kept = read({ history: { today: "2026-12-25", days: everyDay } }).history.days;
assert.deepEqual([kept.length, kept.at(-1).date], [LIMITS.days, "2026-12-25"], "the latest days are kept");
const meal = (more) => read({ food: { ...food, meals: [{ time: "2026-12-25T12:30", title: "Lax", values: { energy_kcal: 640 }, ...more }] } }).food.meals;
assert.deepEqual(meal({ title: `  Lax\n\n# Values\u0007 ${"x".repeat(90)}` })[0].title.slice(0, 14), "Lax # Values x", "a name is one line");
assert.ok([...meal({ title: "🐟".repeat(90) })[0].title].length === LIMITS.title);
for (const time of ["2026-12-25", "2026-12-25T25:00", "2026-12-25 12:30", "2026-12-32T12:30", 5]) assert.deepEqual(meal({ time }), [], `${time} is no time`);
assert.deepEqual(meal({ values: { energy_kcal: 640, photo: "x", salt_g: 2 } })[0].values, { energy_kcal: 640 });
assert.equal(read({ food: { ...food, meals: Array(100).fill(food.meals[0]) } }).food.meals.length, LIMITS.meals);
for (const wrong of [{ factor: "x" }, { outcome: "x" }, { strength: "waiting" }, { with: -1 }, { nights_without: 0 }])
  assert.equal(read({ food: { ...food, patterns: [{ ...food.patterns[0], ...wrong }] } }).food.patterns.length, 0);

// ---- What Leme is told ----
for (const words of ["1177", "112", "90101", "Do not diagnose", "lab results", "medicines", "Swedish", "Never invent a value", "never measured"])
  assert.ok(SYSTEM_PROMPT.includes(words), `the instructions mention ${words}`);
const told = valuesText(request);
for (const [name, { about, unit }] of Object.entries(VALUES)) assert.ok(told.includes(`${about}: ${request.values[name]} ${unit}`), `${name} is told with its unit`);
assert.ok(valuesText({}).includes("not to share") && !/\d/.test(valuesText({})), "without consent there is no value");
assert.ok(!/\d/.test(valuesText({ history, food })), "history and food are never told without the values");
assert.ok(valuesText({ values: {} }).includes("none are measured"));
const lines = told.split("\n"), months = lines.findIndex((l) => l.startsWith("månad;")), days = lines.findIndex((l) => l.startsWith("datum;"));
assert.ok(told.includes("Today is fre 2026-12-25"), "Leme knows the date");
assert.equal(lines[months], `månad;dagar;${Object.values(DAILY).map((d) => d.about).join(";")}`);
assert.equal(lines[months + 1], "2026-11;30;7810;380;5;610;415;90;58;53;55;65;-;-;-;-;-;-;-", "what is not measured is a dash");
assert.equal(lines[days + 1], `2026-12-23;ons;${Object.values(history.days[0].values).join(";")}`);
for (const row of [...lines.slice(months, months + 3), ...lines.slice(days, days + 4)]) assert.equal(row.split(";").length, Object.keys(DAILY).length + 2, "every row fits the heading");
assert.ok(valuesText({ values: {}, history: { ...history, months: [], days: [history.days[1]] } }).includes("datum;dag;steg;LPₘ min;sömn min;REM min;djupsömn min;HRV ms;nattpuls;dagspuls\n"), "empty columns are left out");
for (const words of ["2 of the last 7 days", "Kostbetyg for them: 71", "Protein 105 %", "Energi 49 %, Kolhydrater 46 %, Fett 52 %", "Limits, good when under 100 %: Mättat fett 64 %, Fritt socker 31 %, Salt 88 %, Alkohol 60 %, Koffein 41 %",
  '2026-12-25 12:30 "Lax med potatis och broccoli": 640 kcal, 42 g protein', "Nattpuls after days with en sen måltid (minst 150 kcal inom 3 timmar före sömnen): 57 slag/min, without: 52 (7 and 11 nights, möjligt samband)"])
  assert.ok(told.includes(words), words);
assert.ok(valuesText({ values: {}, food: { ...food, patterns: [], nights: 3 } }).includes("3 of the 14 nights"), "too few nights to compare");
assert.ok(valuesText({ values: {}, food: { photo_days: 0, intake: {}, meals: [], nights: 0, nights_needed: 14, patterns: [] } }).endsWith("No meals are photographed in the last month."));
assert.ok([MEAL, FACTORS, OUTCOMES, STRENGTHS].every((names) => Object.values(names).every(Boolean)));
// A full request is still small: two months of days, a year and every meal.
const full = valuesText(readChat({ ...request, history: { ...history, days: Array(62).fill(history.days[0]), months: Array(13).fill(history.months[1]) }, food: { ...food, meals: Array(40).fill(food.meals[1]) } }));
assert.ok(full.length < 20_000, `${full.length} letters`);
assert.equal(new Set(Object.values(VALUES).map((v) => v.about)).size, Object.keys(VALUES).length, "each value has its own words");

// ---- The answer ----
assert.equal(tidy(answer.text), answer.text, "plain text is left alone");
assert.equal(tidy("## Sömn\n\n\n\nDu sover **bra**.\n- Lägg dig `tidigt`\n* Läs [mer](https://example.test/a)\n"), "Sömn\n\nDu sover bra.\n• Lägg dig tidigt\n• Läs mer");
assert.equal(tidy("Gå 5–10 min, 3*2 set och -2 grader."), "Gå 5–10 min, 3*2 set och -2 grader.");
assert.deepEqual([tidy(""), tidy(" \n ")], [undefined, undefined]);
const long = tidy("En mening till dig. ".repeat(400));
assert.ok(long.length <= LIMITS.answer && long.endsWith("dig."), "a very long answer ends with a whole sentence");
assert.ok(MODELS.length > 1 && MODELS.reduce((sum, m) => sum + m.timeout, 0) <= 95_000, "all models together answer before the app stops waiting at 100 seconds");

// ---- The whole request ----
const good = { text: answer.text, input_tokens: 2100, output_tokens: 300 };
async function run({ body = request, method = "POST", signedIn = true, claim = "ok", answers = [good], key = true } = {}) {
  const seen = { asked: [], claims: 0, log: [] };
  let clock = 0;
  const response = await respond(
    new Request("https://example.test/leme-chat", { method, body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined }),
    {
      signedIn: async () => signedIn,
      claim: async () => (seen.claims++, claim),
      ask: key ? async (question, model) => (clock += 4200, seen.asked.push({ question, model: model.model }), answers[seen.asked.length - 1]) : undefined,
      now: () => clock,
      log: (message) => seen.log.push(message),
    });
  return { status: response.status, body: await response.json(), ...seen };
}

const ok = await run();
assert.deepEqual([ok.status, ok.body, ok.claims], [200, answer, 1]);
assert.deepEqual(ok.asked[0].question, { system: SYSTEM_PROMPT, values: told, messages: request.messages });
assert.ok(!SYSTEM_PROMPT.includes("not single days"), "Leme is no longer told that it sees no days");
assert.deepEqual(ok.log, [`leme-chat: ${MODELS[0].model} ok in 4.2 s, 2100 tokens in, 300 out`]);
const general = await run({ body: { messages: request.messages } });
assert.ok(!JSON.stringify(general.asked[0].question.values).match(/\d/), "values that are not shared are never passed on");

// Refused before anything is spent.
for (const [why, options, status, error] of [
  ["GET", { method: "GET" }, 405, "method_not_allowed"], ["signed out", { signedIn: false }, 401, "unauthorized"],
  ["no JSON", { body: "{" }, 400, "invalid_body"], ["no chat", { body: {} }, 400, "invalid_chat"], ["no key", { key: false }, 501, "not_configured"],
]) {
  const r = await run(options);
  assert.deepEqual([r.status, r.body.error, r.claims, r.asked.length], [status, error, 0, 0], why);
}
for (const [claim, status] of [["exceeded", 429], ["unavailable", 500]]) {
  const r = await run({ claim });
  assert.deepEqual([r.status, r.asked.length], [status, 0], "no quota, no AI");
}
// The first model fails, the second answers; when both fail the status tells the app what to say.
for (const first of [{ failed: "timeout" }, { failed: "busy" }, { failed: "declined" }, { failed: "incomplete", detail: "max_tokens" }, { ...good, text: "  " }]) {
  const r = await run({ answers: [first, good] });
  assert.deepEqual([r.status, r.claims, r.asked.map((a) => a.model)], [200, 1, MODELS.map((m) => m.model)]);
}
for (const [failed, status] of [["timeout", 504], ["busy", 503], ["declined", 422], ["api_error", 502], ["incomplete", 502], ["unexpected", 502]])
  assert.equal((await run({ answers: [{ failed }, { failed }] })).status, status, failed);
const broke = await run({ answers: [{ failed: "account", detail: "400, billing_error, req_1", stop: true }] });
assert.deepEqual([broke.status, broke.asked.length], [502, 1], "a rejected key or an empty balance is not tried twice");
const logs = [ok, general, broke].flatMap((r) => r.log).join(" ");
for (const secret of [...request.messages.map((m) => m.text), answer.text, "58 ms", "HRV", "Lax", "2026-12-25"]) assert.ok(!logs.includes(secret), "nothing of the conversation in the log");

console.log(`Leme tests passed: ${Object.keys(VALUES).length} values, ${Object.keys(DAILY).length} columns, ${Object.keys(INTAKE).length} nutrients, ${full.length} letters at most, ${MODELS.length} models, every failure answered.`);
