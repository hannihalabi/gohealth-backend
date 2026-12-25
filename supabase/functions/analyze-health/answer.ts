// What the AI is asked, the form of its answer, and the check that every answer must pass before anyone sees it.
import type { Assessment, Verdict } from "./assess.ts";

export type Answer = {
  summary: string;
  points: { criterion: string; met: boolean; text: string }[];
  connection: string;
  focus: string;
};

/** The goals the text must take up: those not met, at most four, the ones that need to improve first and then as listed. */
export const toExplain = (assessment: Assessment): Verdict[] =>
  assessment.verdicts.filter((v) => !v.met).sort((a, b) => Number(b.level === "poor") - Number(a.level === "poor")).slice(0, 4);
/** How many met goals may be mentioned beside them. */
const strengths = (assessment: Assessment): number => (toExplain(assessment).length ? 1 : 3);

export const SYSTEM_PROMPT = `You write the explanation in GoHealth, a Swedish health app. The person sees their averages from the last seven days, already judged against goals by the app. You turn that into a few plain sentences that help them see the pattern. You do not judge, calculate or give advice: the app has decided what is met, and it shows every goal and difference, and its own approved advice, right under your text. So leave the figures to the app and say what they mean.

You get the goals that are not met and the goals that are met. For each: its title, the value, and, when there is enough history, how it compares with what is usual for this person. Some goals that are not met also have a level: "på gränsen" or "behöver förbättras".

Write in Swedish, to "du", in the present tense, warm and matter-of-fact, the way a friend who knows the subject would say it. Short sentences and everyday words. No exclamation marks, no praise beyond what the values show, and nothing that makes the person feel blamed or worried.

Fields:
- summary: one or two short sentences with the most important thing about the week as a whole. No figures, except how many goals are met if you mention it ("4 av 8 mål", in digits).
- not_met: one short sentence for each goal that is not met. Give the value once and compare it with what is usual, in words. For example: "Du sover 6 t 12 min per natt, klart kortare än du brukar." The sentences are read in a row, in the order of the fields, so do not say the same thing again and again: when the next value has changed in the same way, vary it ("REM-sömnen har också minskat, till 1 t 5 min") or give only the value.
- strengths: met goals worth mentioning, one short sentence each in the same way. One when some goals are not met, up to three when all are met.
- connection: one sentence on two or more values that seem to move together this week, said as something that can go together, never as a cause ("kan hänga ihop"). Empty string when nothing stands out.
- focus: the goal that would matter most to improve, chosen among those not met, and before others one that "behöver förbättras". "none" when every goal is met.

Rules:
- One figure per sentence: the value, with its unit exactly as it stands in the list ("5 t 58 min", "14 310 steg"). Never state a goal, a share, a difference or any other figure, and do not write quantities in words ("en timme", "dubbelt").
- compared_with_usual is the app's own judgement of the difference. When you use it, keep its strength ("klart", "lite", "ungefär som vanligt") and choose the word that fits the value: kortare or längre for the whole night's sleep, mindre or mer for REM-sömn, djupsömn and time with a low or high pulse, färre or fler for steps, lägre or högre for HRV and diet. Say "än du brukar" or "som vanligt", never "än tidigare" or "från före". When it is missing, say only what the value is.
- The app shows the level beside your text, so do not repeat it. Let it set the tone: calm for "på gränsen", plain for "behöver förbättras". Never call a value bad.
- Write everyday words instead of the app's short names: "REM-sömn", "tid med låg puls", "tid med hög puls".
- Do not mention illness, diagnoses, symptoms, medicines, supplements, hormones or risks, and do not guess at reasons in the person's life. If you know something medical about a value, leave it out.
- Do not mention measurements that are not in the list, and do not give advice or instructions.`;

export function userPrompt(assessment: Assessment): string {
  const levels = { good: null, borderline: "på gränsen", poor: "behöver förbättras" };
  const shown = ({ id, title, area, value, level, usual }: Verdict) => ({ criterion: id, title, area, value,
    ...(level && levels[level] ? { level: levels[level] } : {}), ...(usual ? { compared_with_usual: usual } : {}) });
  return `${assessment.met} av ${assessment.verdicts.length} mål är nådda.\n${JSON.stringify({
    not_met: toExplain(assessment).map(shown), met: assessment.verdicts.filter((v) => v.met).map(shown),
  }, null, 1)}`;
}

/** Every goal that is not met has a field of its own, so none can be left out, and only judged goals can be named. */
export function answerSchema(assessment: Assessment) {
  const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
  const unmet = toExplain(assessment).map((v) => v.id), met = assessment.verdicts.filter((v) => v.met).map((v) => v.id);
  return object({
    summary: { type: "string" },
    ...(unmet.length ? { not_met: object(Object.fromEntries(unmet.map((id) => [id, { type: "string" }]))) } : {}),
    ...(met.length ? { strengths: { type: "array", items: object({ criterion: { type: "string", enum: met }, text: { type: "string" } }) } } : {}),
    connection: { type: "string" },
    focus: { type: "string", enum: unmet.length ? unmet : ["none"] },
  });
}

/** The AI's answer in the form the app shows: goals not met first, in the order they were written, then what goes well. */
export function compose(written: unknown, assessment: Assessment): Answer {
  const raw = (written && typeof written === "object" ? written : {}) as Record<string, unknown>;
  const texts = (raw.not_met && typeof raw.not_met === "object" ? raw.not_met : {}) as Record<string, string>;
  const good = (Array.isArray(raw.strengths) ? raw.strengths : []).slice(0, strengths(assessment));
  return {
    summary: raw.summary as string,
    points: [...toExplain(assessment).map((v) => ({ criterion: v.id, met: false, text: texts[v.id] })),
      ...good.map((s) => ({ criterion: s?.criterion, met: true, text: s?.text }))],
    connection: raw.connection as string,
    focus: raw.focus as string,
  };
}

// ---- The check ------------------------------------------------------------------------------------------------------

/** Every quantity in a text with its unit, e.g. "358 min", "17 %", "14310": "5 t 58 min" and "358 minuter" are the same. */
export function quantities(text: string): string[] {
  const plain = text.replace(/[\u00a0\u2009\u202f]/g, " ");
  const pattern = /(\d{1,3}(?: \d{3})+(?!\d)|\d+(?:[.,]\d+)?)(?:\s?(?:(?:fler|färre|lugna)\s)?(timmar|timme|tim|t|h|minuter|minut|min|ms|millisekunder|%|procentenheter|procentenhet|procent)(?!\p{L}))?/gu;
  const found: string[] = [];
  let hours: number | null = null, end = -1;
  const flush = () => { if (hours !== null) found.push(`${hours * 60} min`); hours = null; };
  for (const match of plain.matchAll(pattern)) {
    const number = Number(match[1].replace(/ /g, "").replace(",", ".")), unit = match[2] ?? "";
    // Minutes right after hours belong to them.
    const joined = hours !== null && /^min/.test(unit) && /^\s*(?:och\s*)?$/.test(plain.slice(end, match.index));
    if (joined) { found.push(`${hours! * 60 + number} min`); hours = null; }
    else {
      flush();
      if (/^(t|h)/.test(unit)) hours = number;
      else if (/^min/.test(unit)) found.push(`${number} min`);
      else if (/^(ms|milli)/.test(unit)) found.push(`${number} ms`);
      else if (/^procentenhet/.test(unit)) found.push(`${number} pp`);
      else if (/^(%|procent)/.test(unit)) found.push(`${number} %`);
      else found.push(String(number));
    }
    end = match.index! + match[0].length;
  }
  flush();
  return found;
}

const MEDICAL = /(?<!\p{L})(diagnos|sjuk|infektion|medicin|läkemedel|symtom|symptom|behandl|sömnapné|apné|depress|ångest|utmattning|utbränd|stroke|infarkt|hjärtflimmer|arytmi|cancer|diabet|blodtryck|blodsocker|hormon|kortisol|insulin|kosttillskott|tillskott|melatonin|dos(?!\p{L})|dosera|vårdcentral|läkare|risk för|farlig)/iu;
const IN_WORDS = /(?<!\p{L})(?:(?:två|tre|fyra|fem|sex|sju|åtta|nio|tio|elva|tolv)\s+av(?!\p{L})|(?:en|ett|två|tre|fyra|fem|sex|sju|åtta|nio|tio|elva|tolv|halv|halva)\s+(?:halv\s*)?(?:timm|minut|steg|procent|poäng|millisek)|halvtimm|dubbelt|dubbla|fördubbl|halvera|hälften|tredjedel|fjärdedel)/iu;
/** A sentence that says the opposite of the judgement. */
const SAYS_MET = /(?<!inte )(?:når (?:du )?(?:upp till )?(?:målet|ditt mål)|nått (?:målet|ditt mål)|över målet)/iu;
const SAYS_UNMET = /under målet|(?:når (?:du )?inte|inte (?:når|nått)) (?:upp till )?(?:målet|ditt mål)/iu;

function known(verdicts: Verdict[], assessment: Assessment): Set<string> {
  const set = new Set([String(assessment.met), String(assessment.verdicts.length), String(assessment.verdicts.length - assessment.met)]);
  for (const v of verdicts)
    for (const text of [v.value, v.goal, v.before ?? "", v.change ?? "", String(v.days)])
      for (const quantity of quantities(text)) set.add(quantity);
  // The periods themselves.
  return set.add("7").add("30");
}

/** The first rule the answer breaks, or null when it may be shown. Names the rule only, never a value, so it can be logged. */
export function fault(answer: Answer, assessment: Assessment): string | null {
  const byId = new Map(assessment.verdicts.map((v) => [v.id, v]));
  const strings = [answer?.summary, answer?.connection, answer?.focus];
  if (!strings.every((s) => typeof s === "string") || !Array.isArray(answer.points)) return "shape";
  if (!answer.summary.trim() || answer.summary.length > 400 || answer.connection.length > 300) return "length";
  if (answer.points.length < 1 || answer.points.length > 5) return "points";
  if (new Set(answer.points.map((p) => p.criterion)).size !== answer.points.length) return "repeated_criterion";
  for (const point of answer.points) {
    const verdict = byId.get(point.criterion);
    if (!verdict) return "unknown_criterion";
    if (point.met !== verdict.met) return "wrong_verdict";
    if (typeof point.text !== "string" || !point.text.trim() || point.text.length > 300) return "length";
    if ((point.met ? SAYS_UNMET : SAYS_MET).test(point.text)) return "wrong_verdict";
    // A sentence about one value may only use that value's numbers.
    const own = known([verdict], assessment);
    if (quantities(point.text).some((q) => !own.has(q))) return "unknown_number";
  }
  if (toExplain(assessment).some((v) => !answer.points.some((p) => p.criterion === v.id))) return "left_out";
  const all = known(assessment.verdicts, assessment);
  if ([answer.summary, answer.connection].some((text) => quantities(text).some((q) => !all.has(q)))) return "unknown_number";
  const unmet = toExplain(assessment);
  if (unmet.length ? !unmet.some((v) => v.id === answer.focus) : answer.focus !== "none") return "focus";
  const text = [answer.summary, answer.connection, ...answer.points.map((p) => p.text)].join("\n");
  // "4 av 8 mål" is the app's count; "72 av 100" is the diet's own scale.
  for (const [, met, of] of text.matchAll(/(\d+) av (?:de |dina |alla )?(\d+)/gu))
    if (of !== "100" && (Number(met) !== assessment.met || Number(of) !== assessment.verdicts.length)) return "wrong_count";
  if (MEDICAL.test(text)) return "medical";
  if (IN_WORDS.test(text)) return "number_in_words";
  return null;
}

/** The same form without the AI, for when it is off, fails or breaks a rule. */
export function fallback(assessment: Assessment): Answer {
  const { verdicts, met } = assessment;
  if (!verdicts.length) {
    return { summary: "Det finns för få mätningar för en analys. Använd klockan några dagar till, så kommer den här.", points: [], connection: "", focus: "none" };
  }
  const unmet = toExplain(assessment);
  return {
    summary: `Du når ${met} av ${verdicts.length} mål den senaste veckan.`,
    points: [...unmet, ...verdicts.filter((v) => v.met).slice(0, strengths(assessment))].map((v) => ({
      criterion: v.id, met: v.met,
      text: `${v.title}: ${v.value}. Målet är ${v.goal}.`,
    })),
    connection: "",
    focus: unmet[0]?.id ?? "none",
  };
}
