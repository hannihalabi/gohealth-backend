// analyze-meal: the GoHealth app sends a photo of a meal; Claude names what is on the plate, estimates each portion and
// its nutrients, and the app shows the estimate for the patient to adjust before saving it on the phone. See handler.ts
// for the order and meal.ts for what is asked and answered.
//
// - Signed-in patients only (Supabase JWT), at most 40 analyses a day (clinical_private.claim_meal_analysis).
// - The photo is passed through to the Anthropic API and never stored here; nothing identifying goes with it.
// - The log holds the model, the time, the tokens and the kind of error, never the photo or the food.
// - Secrets: ANTHROPIC_API_KEY (Edge Functions > Secrets); SUPABASE_URL is provided by the runtime.
import Anthropic from "npm:@anthropic-ai/sdk@1.17.0";
import { createClient } from "npm:@supabase/supabase-js@2.120.0";
import { respond } from "./handler.ts";
import type { Model, Question, Seen } from "./handler.ts";

async function look(apiKey: string, question: Question, { model, effort, timeout }: Model): Promise<Seen> {
  const limit = AbortSignal.timeout(timeout);
  try {
    // Streamed so a long answer never idles out the connection; finalMessage() gathers the whole of it.
    const response = await new Anthropic({ apiKey, maxRetries: 1 }).messages.stream({
      model,
      max_tokens: 16000,
      thinking: { type: "adaptive" },
      output_config: { effort, format: { type: "json_schema", schema: question.schema } },
      system: question.system,
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: question.photo.media_type, data: question.photo.data } },
          { type: "text", text: question.text },
        ],
      }],
    }, { signal: limit }).finalMessage();
    if (response.stop_reason === "refusal") return { failed: "declined" };
    // Only a finished answer is sure to follow the schema.
    if (response.stop_reason !== "end_turn") return { failed: "incomplete", detail: response.stop_reason ?? "no stop reason" };
    const text = response.content.filter((block): block is Anthropic.TextBlock => block.type === "text").at(-1);
    if (!text) return { failed: "empty" };
    return { text: text.text, input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens };
  } catch (error) {
    if (limit.aborted) return { failed: "timeout" };
    if (error instanceof Anthropic.APIError) {
      // Anthropic's own words on a refused request (a rejected key, an empty balance, a limit) and nothing of the photo.
      const detail = [error.status ?? "no status", error.type ?? "no type", error.requestID ?? "no id", (error.apiMessage ?? "").slice(0, 200)].join(", ");
      if (error.type === "authentication_error" || error.type === "billing_error") return { failed: "account", detail, stop: true };
      if (error.type === "rate_limit_error" || error.type === "overloaded_error") return { failed: "busy", detail };
      if (error.type === "invalid_request_error" && /\bimage\b/i.test(error.apiMessage ?? "")) return { failed: "rejected_image", detail };
      return { failed: "api_error", detail };
    }
    return { failed: "unexpected", detail: error instanceof Error ? error.name : "unknown" };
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
    look: apiKey ? (question, model) => look(apiKey, question, model) : undefined,
    now: () => Date.now(),
    log: (message) => console.error(message),
  });
});
