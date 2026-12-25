// Leme's chat without network, database or AI: what a request may hold, what Leme is told, how the answer is tidied, and
// the whole request with stand-ins for sign-in, quota and Claude. Run with `npm run test:leme`.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { LIMITS, readChat, SYSTEM_PROMPT, tidy, VALUES, valuesText } from "../supabase/functions/leme-chat/leme.ts";
import { MODELS, respond } from "../supabase/functions/leme-chat/handler.ts";

const fixture = async (name) => JSON.parse(await readFile(new URL(`../contracts/fixtures/${name}`, import.meta.url), "utf8"));
const request = await fixture("leme-chat.request.json"), answer = await fixture("leme-chat.json");
const ask = (text) => ({ role: "user", text }), say = (text) => ({ role: "assistant", text });

// ---- What a request may hold ----
assert.deepEqual(readChat(request), request, "the app's request comes through unchanged");
assert.deepEqual(Object.keys(request.values), Object.keys(VALUES), "the example has every value, in order");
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

// ---- What Leme is told ----
for (const words of ["1177", "112", "90101", "Do not diagnose", "lab results", "medicines", "Swedish", "Never invent a value", "never measured"])
  assert.ok(SYSTEM_PROMPT.includes(words), `the instructions mention ${words}`);
const told = valuesText(request.values);
for (const [name, { about, unit }] of Object.entries(VALUES)) assert.ok(told.includes(`${about}: ${request.values[name]} ${unit}`), `${name} is told with its unit`);
assert.ok(valuesText(undefined).includes("not to share") && !/\d/.test(valuesText(undefined)), "without consent there is no value");
assert.ok(valuesText({}).includes("none are measured"));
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
for (const secret of [...request.messages.map((m) => m.text), answer.text, "58 ms", "HRV"]) assert.ok(!logs.includes(secret), "nothing of the conversation in the log");

console.log(`Leme tests passed: ${Object.keys(VALUES).length} values, ${MODELS.length} models, every failure answered.`);
