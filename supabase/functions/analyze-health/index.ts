// analyze-health: explains a week of health values in plain Swedish. Code judges the values against criteria.json, Claude
// writes the explanation, and code checks it before it is returned (answer.ts). See handler.ts for the order.
//
// - Test version: answers only for the made-up people in examples.json and refuses all other input.
// - Signed-in accounts only (Supabase JWT). Shares the daily quota of analyze-meal until it has its own.
// - Nothing is stored, and the log holds only which rule an answer broke, never a value.
// - Secrets: ANTHROPIC_API_KEY (Edge Functions > Secrets); SUPABASE_URL is provided by the runtime.
import Anthropic from "npm:@anthropic-ai/sdk@1.17.0";
import { createClient } from "npm:@supabase/supabase-js@2.120.0";
import { respond } from "./handler.ts";
import type { Question, Written } from "./handler.ts";

/** The model that is also offered inside the EU through Amazon Bedrock, so the tests say something about the real thing. */
const MODEL = "claude-sonnet-5-5";

async function write(apiKey: string, question: Question): Promise<Written> {
  try {
    const response = await new Anthropic({ apiKey, timeout: 60_000, maxRetries: 1 }).messages.create({
      model: MODEL,
      max_tokens: 6000,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium", format: { type: "json_schema", schema: question.schema } },
      system: question.system,
      messages: [{ role: "user", content: question.prompt }],
    });
    if (response.stop_reason === "refusal") return { failed: "declined" };
    if (response.stop_reason === "max_tokens") return { failed: "incomplete" };
    const text = response.content.find((block): block is Anthropic.TextBlock => block.type === "text");
    if (!text) return { failed: "empty" };
    return { text: text.text, input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens };
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) return { failed: "key_rejected" };
    if (error instanceof Anthropic.RateLimitError) return { failed: "busy" };
    if (error instanceof Anthropic.APIError) return { failed: `api_error_${error.status ?? "network"}` };
    return { failed: "unexpected" };
  }
}

Deno.serve((request) => {
  const authorization = request.headers.get("Authorization") ?? "";
  // The project's public key: the legacy anon key where the runtime provides it, else the key the app sent.
  const publicKey = Deno.env.get("SUPABASE_ANON_KEY") || request.headers.get("apikey") || "";
  const supabase = () => createClient(Deno.env.get("SUPABASE_URL")!, publicKey, { global: { headers: { Authorization: authorization } } });
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  return respond(request, {
    async signedIn() {
      if (!authorization || !publicKey) return false;
      const { data, error } = await supabase().auth.getUser();
      return !error && !!data.user;
    },
    async claim() {
      const { error } = await supabase().rpc("gohealth_claim_meal_analysis");
      return !error ? "ok" : error.code === "42501" ? "exceeded" : "unavailable";
    },
    write: apiKey ? (question) => write(apiKey, question) : undefined,
    log: (message) => console.error(message),
  });
});
