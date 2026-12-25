// leme-chat: Leme, the coach in the GoHealth app, answers questions about training, sleep, recovery and food. See
// handler.ts for the order and leme.ts for what Leme is told and what a request may hold.
//
// - Signed-in accounts only (Supabase JWT), at most 60 questions a day (clinical_private.claim_leme_message).
// - The conversation, and the person's values, history and photographed meals when they have agreed in the app, are passed
//   through to the Anthropic API and never stored here. The name, the e-mail, the account and the photos are not sent.
// - The log holds the model, the time, the tokens and the kind of error, never what was asked, answered or shared.
// - Secrets: ANTHROPIC_API_KEY (Edge Functions > Secrets); SUPABASE_URL is provided by the runtime.
import Anthropic from "npm:@anthropic-ai/sdk@1.17.0";
import { createClient } from "npm:@supabase/supabase-js@2.120.0";
import { respond } from "./handler.ts";
import type { Model, Question, Said } from "./handler.ts";

async function ask(apiKey: string, question: Question, { model, effort, timeout }: Model): Promise<Said> {
  const limit = AbortSignal.timeout(timeout);
  try {
    // Streamed so a long answer never idles out the connection; finalMessage() gathers the whole of it.
    const response = await new Anthropic({ apiKey, maxRetries: 1 }).messages.stream({
      model,
      max_tokens: 8000,
      thinking: { type: "adaptive" },
      output_config: { effort },
      system: [{ type: "text", text: question.system }, { type: "text", text: question.values }],
      messages: question.messages.map(({ role, text }) => ({ role, content: text })),
    }, { signal: limit }).finalMessage();
    if (response.stop_reason === "refusal") return { failed: "declined" };
    if (response.stop_reason !== "end_turn") return { failed: "incomplete", detail: response.stop_reason ?? "no stop reason" };
    const text = response.content.filter((block): block is Anthropic.TextBlock => block.type === "text").map((block) => block.text).join("");
    return { text, input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens };
  } catch (error) {
    if (limit.aborted) return { failed: "timeout" };
    if (error instanceof Anthropic.APIError) {
      // Which kind of error, without Anthropic's message: it can quote the request.
      const detail = [error.status ?? "no status", error.type ?? "no type", error.requestID ?? "no id"].join(", ");
      if (error.type === "authentication_error" || error.type === "billing_error") return { failed: "account", detail, stop: true };
      if (error.type === "rate_limit_error" || error.type === "overloaded_error") return { failed: "busy", detail };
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
      const { error } = await supabase().rpc("gohealth_claim_leme_message");
      return !error ? "ok" : error.code === "42501" ? "exceeded" : "unavailable";
    },
    ask: apiKey ? (question, model) => ask(apiKey, question, model) : undefined,
    now: () => Date.now(),
    log: (message) => console.error(message),
  });
});
