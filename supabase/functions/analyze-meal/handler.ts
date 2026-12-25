// One request, from sign-in to an estimate the app can show. What it needs from the outside is passed in, so the tests can
// run all of it without a network, a database or an AI.
import { analysis, analysisSchema, readPhoto, SYSTEM_PROMPT, userText } from "./meal.ts";
import type { Photo } from "./meal.ts";

export type Question = { system: string; text: string; photo: Photo; schema: Record<string, unknown> };

/** Why the AI gave no answer. `stop` when another model would fail the same way. */
export type Failure = { failed: string; detail?: string; stop?: boolean };
export type Seen = { text: string; input_tokens: number; output_tokens: number } | Failure;

/** The AI models in the order they are asked, with the longest each may take. Together they stay well under the 150
 * seconds after which Supabase ends the request with an error the app cannot explain. */
export const MODELS = [
  { model: "claude-opus-5-5", effort: "medium", timeout: 80_000 },
  // Thinks less, so it is done in the time that is left.
  { model: "claude-sonnet-5-5", effort: "low", timeout: 50_000 },
] as const;
export type Model = (typeof MODELS)[number];

export type Outside = {
  signedIn(): Promise<boolean>;
  /** Claims one analysis of the day's quota. */
  claim(): Promise<"ok" | "exceeded" | "unavailable">;
  /** Shows the photo to one model; undefined when no key is set. */
  look?: (question: Question, model: Model) => Promise<Seen>;
  now(): number;
  log(message: string): void;
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** The answer to the app for the last failure. The statuses are the ones older versions of the app already explain. */
function explain(failed: string): Response {
  switch (failed) {
    case "declined": return json(422, { error: "declined" });
    case "busy": return json(503, { error: "busy" });
    case "timeout": return json(504, { error: "timeout" });
    case "rejected_image": return json(400, { error: "rejected_image" });
    default: return json(502, { error: "analysis_failed" });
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
  const photo = readPhoto(body);
  if (!photo) return json(400, { error: "invalid_image" });

  if (!outside.look) {
    outside.log("analyze-meal: ANTHROPIC_API_KEY is not set");
    return json(501, { error: "not_configured" });
  }

  // The quota is claimed before the model runs, so a failed or abandoned request still counts.
  const claimed = await outside.claim();
  if (claimed === "exceeded") return json(429, { error: "quota_exceeded" });
  if (claimed === "unavailable") {
    outside.log("analyze-meal: the quota could not be claimed");
    return json(500, { error: "quota_unavailable" });
  }

  const question = { system: SYSTEM_PROMPT, text: userText(photo), photo, schema: analysisSchema };
  let failed = "";
  for (const model of MODELS) {
    const started = outside.now();
    const seen = await outside.look(question, model);
    const seconds = ((outside.now() - started) / 1000).toFixed(1);
    // The log says how it went, never what was on the plate.
    if ("failed" in seen) {
      failed = seen.failed;
      outside.log(`analyze-meal: ${model.model} failed after ${seconds} s: ${seen.failed}${seen.detail ? ` (${seen.detail})` : ""}`);
      if (seen.stop) break;
      continue;
    }
    try {
      const meal = analysis(seen.text);
      outside.log(`analyze-meal: ${model.model} ok in ${seconds} s, ${seen.input_tokens} tokens in, ${seen.output_tokens} out`);
      return json(200, meal);
    } catch {
      failed = "unreadable";
      outside.log(`analyze-meal: ${model.model} gave an unreadable answer after ${seconds} s`);
    }
  }
  return explain(failed);
}
