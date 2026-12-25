// One question to Leme, from sign-in to answer. What it needs from the outside is passed in, so the tests can run all of
// it without a network, a database or an AI.
import { readChat, SYSTEM_PROMPT, tidy, valuesText } from "./leme.ts";
import type { Line } from "./leme.ts";

/** `system` is the same in every request; `values` is the person's own part. */
export type Question = { system: string; values: string; messages: Line[] };

/** Why the AI gave no answer. `stop` when another model would fail the same way. */
export type Failure = { failed: string; detail?: string; stop?: boolean };
export type Said = { text: string; input_tokens: number; output_tokens: number } | Failure;

/** The AI models in the order they are asked, with the longest each may take. The app waits 100 seconds. */
export const MODELS = [
  { model: "claude-sonnet-5-6", effort: "medium", timeout: 50_000 },
  { model: "claude-opus-5-6", effort: "low", timeout: 40_000 },
] as const;
export type Model = (typeof MODELS)[number];

export type Outside = {
  signedIn(): Promise<boolean>;
  /** Claims one question of the day's quota. */
  claim(): Promise<"ok" | "exceeded" | "unavailable">;
  /** Asks one model; undefined when no key is set. */
  ask?: (question: Question, model: Model) => Promise<Said>;
  now(): number;
  log(message: string): void;
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** The answer to the app for the last failure; LemeError in the app has the words for each status. */
function explain(failed: string): Response {
  switch (failed) {
    case "declined": return json(422, { error: "declined" });
    case "busy": return json(503, { error: "busy" });
    case "timeout": return json(504, { error: "timeout" });
    default: return json(502, { error: "answer_failed" });
  }
}

export async function respond(request: Request, outside: Outside): Promise<Response> {
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  if (!(await outside.signedIn())) return json(401, { error: "unauthorized" });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: "invalid_body" });
  }
  const chat = readChat(body);
  if (!chat) return json(400, { error: "invalid_chat" });

  if (!outside.ask) {
    outside.log("leme-chat: ANTHROPIC_API_KEY is not set");
    return json(501, { error: "not_configured" });
  }

  // The quota is claimed before the model runs, so a failed or abandoned question still counts.
  const claimed = await outside.claim();
  if (claimed === "exceeded") return json(429, { error: "quota_exceeded" });
  if (claimed === "unavailable") {
    outside.log("leme-chat: the quota could not be claimed");
    return json(500, { error: "quota_unavailable" });
  }

  const question = { system: SYSTEM_PROMPT, values: valuesText(chat.values), messages: chat.messages };
  let failed = "";
  for (const model of MODELS) {
    const started = outside.now();
    const said = await outside.ask(question, model);
    const seconds = ((outside.now() - started) / 1000).toFixed(1);
    // The log says how it went, never what was asked, answered or shared.
    if ("failed" in said) {
      failed = said.failed;
      outside.log(`leme-chat: ${model.model} failed after ${seconds} s: ${said.failed}${said.detail ? ` (${said.detail})` : ""}`);
      if (said.stop) break;
      continue;
    }
    const text = tidy(said.text);
    if (text) {
      outside.log(`leme-chat: ${model.model} ok in ${seconds} s, ${said.input_tokens} tokens in, ${said.output_tokens} out`);
      return json(200, { text });
    }
    failed = "empty";
    outside.log(`leme-chat: ${model.model} gave an empty answer after ${seconds} s`);
  }
  return explain(failed);
}
