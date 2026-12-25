// One request, from sign-in to checked answer. What it needs from the outside is passed in, so the tests can run all of
// it without a network, a database or an AI.
import examples from "./examples.json" with { type: "json" };
import { assess } from "./assess.ts";
import type { Assessment, Values } from "./assess.ts";
import { answerSchema, compose, fallback, fault, SYSTEM_PROMPT, userPrompt } from "./answer.ts";
import type { Answer } from "./answer.ts";

export type Question = { system: string; prompt: string; schema: Record<string, unknown> };
export type Written = { text: string; input_tokens: number; output_tokens: number } | { failed: string };

export type Outside = {
  signedIn(): Promise<boolean>;
  /** Claims one analysis of the day's quota. */
  claim(): Promise<"ok" | "exceeded" | "unavailable">;
  /** Asks the AI; undefined when no key is set. */
  write?: (question: Question) => Promise<Written>;
  log(message: string): void;
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function result(example: string, assessment: Assessment, answer: Answer, by: { source: "ai" } | { source: "rules"; reason: string },
  usage: { input_tokens: number; output_tokens: number } | null = null): Response {
  const focus = assessment.verdicts.find((v) => v.id === answer.focus);
  return json(200, {
    example, criteria_version: assessment.version, ...by,
    met: assessment.met, of: assessment.verdicts.length,
    criteria: assessment.verdicts.map(({ id, title, area, value, goal, met, level, days, before, change }) =>
      ({ id, title, area, value, goal, met, level, days, before, change })),
    missing: assessment.missing,
    summary: answer.summary, points: answer.points, connection: answer.connection,
    // The advice is the approved text from the list, never the AI's own words.
    advice: focus ? { criterion: focus.id, title: focus.title, text: focus.advice } : null,
    usage,
  });
}

export async function respond(request: Request, outside: Outside): Promise<Response> {
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  if (!(await outside.signedIn())) return json(401, { error: "unauthorized" });

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: "invalid_body" });
  }
  // Test version: only the made-up people in examples.json. Anything else is refused before it is read further, so no
  // real health data can reach the AI until this lock is removed in a release of its own.
  const keys = body && typeof body === "object" ? Object.keys(body) : [];
  if (keys.length !== 1 || keys[0] !== "example") return json(403, { error: "examples_only" });
  const example = examples.examples.find((e) => e.id === body.example);
  if (!example) return json(404, { error: "unknown_example", examples: examples.examples.map(({ id, title }) => ({ id, title })) });

  const assessment = assess(example.values as Values);
  const rules = (reason: string) => result(example.id, assessment, fallback(assessment), { source: "rules", reason });
  if (!assessment.verdicts.length) return rules("no_measurements");
  if (!outside.write) {
    outside.log("analyze-health: ANTHROPIC_API_KEY is not set");
    return rules("not_configured");
  }

  const claimed = await outside.claim();
  if (claimed === "exceeded") return json(429, { error: "quota_exceeded" });
  if (claimed === "unavailable") return json(500, { error: "quota_unavailable" });

  const written = await outside.write({ system: SYSTEM_PROMPT, prompt: userPrompt(assessment), schema: answerSchema(assessment) });
  if ("failed" in written) {
    outside.log(`analyze-health: AI failed: ${written.failed}`);
    return rules(written.failed);
  }
  const usage = { input_tokens: written.input_tokens, output_tokens: written.output_tokens };
  let answer: Answer;
  try {
    answer = compose(JSON.parse(written.text), assessment);
  } catch {
    outside.log("analyze-health: answer rejected: unreadable");
    return result(example.id, assessment, fallback(assessment), { source: "rules", reason: "unreadable" }, usage);
  }
  const broken = fault(answer, assessment);
  if (broken) {
    outside.log(`analyze-health: answer rejected: ${broken}`);
    return result(example.id, assessment, fallback(assessment), { source: "rules", reason: broken }, usage);
  }
  return result(example.id, assessment, answer, { source: "ai" }, usage);
}
