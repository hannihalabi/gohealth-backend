// The judgement: plain code that holds each value against its criterion in criteria.json. The AI never decides whether
// a goal is met. No imports from Deno or npm, so `npm test` runs it in Node.
import list from "./criteria.json" with { type: "json" };

/** The mean of the last seven days, and of the thirty days before them when there are any. */
export type Reading = { value: number; days: number; normal?: number; normal_days?: number; spread?: number };
export type Values = Record<string, Reading | undefined>;

/** "good" is met. null is a goal that is not met and has no levels yet. */
export type Level = "good" | "borderline" | "poor" | null;

export type Verdict = {
  id: string;
  title: string;
  area: string;
  /** As it is shown, e.g. "5 t 58 min". */
  value: string;
  goal: string;
  met: boolean;
  level: Level;
  days: number;
  /** The thirty days before, and the difference in words, when there is enough to compare with. */
  before: string | null;
  change: string | null;
  /** The same difference in a word, measured against how much the value usually varies: "klart mindre". */
  usual: string | null;
  advice: string;
};

export type Assessment = {
  version: number;
  met: number;
  verdicts: Verdict[];
  /** Titles of the criteria without enough measurements. */
  missing: string[];
};

type Criterion = {
  id: string; title: string; area: string; unit: string; source: string; advice: string;
  rule: { type: string; limit?: number; half_spreads?: number; borderline_from?: number };
};
export const CRITERIA = list.criteria as Criterion[];

const thousands = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, " ");

/** A value in the words the app uses. */
export function format(unit: string, value: number): string {
  const n = Math.round(value);
  switch (unit) {
    case "minutes": {
      const hours = Math.floor(n / 60), minutes = n % 60;
      return hours === 0 ? `${minutes} min` : minutes === 0 ? `${hours} t` : `${hours} t ${minutes} min`;
    }
    case "minutes_only": return `${n} min`;
    case "percent": return `${n} %`;
    case "ms": return `${n} ms`;
    case "steps": return `${thousands(n)} steg`;
    case "score": return `${n} av 100`;
    default: throw new Error(`unknown unit ${unit}`);
  }
}

/** "1 t 3 min mindre", "oförändrat"; computed here so that the AI has no reason to calculate. */
function difference(unit: string, value: number, before: number): string {
  const change = Math.round(value) - Math.round(before);
  if (change === 0) return "oförändrat";
  const size = unit === "score" ? `${Math.abs(change)} poäng`
    : unit === "percent" ? `${Math.abs(change)} ${Math.abs(change) === 1 ? "procentenhet" : "procentenheter"}` : format(unit, Math.abs(change));
  return `${size} ${change > 0 ? "mer" : "mindre"}`;
}

/** How far a value is from the person's own normal. Half a standard deviation is the everyday variation, as for HRV. */
function comparedWithUsual(value: number, normal: number, spread: number): string {
  const distance = Math.abs(value - normal);
  if (distance === 0 || distance < spread / 2) return "ungefär som vanligt";
  return `${distance < spread ? "lite" : "klart"} ${value > normal ? "mer" : "mindre"}`;
}

const usable = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

export function assess(values: Values): Assessment {
  const verdicts: Verdict[] = [], missing: string[] = [];
  for (const criterion of CRITERIA) {
    const reading = values[criterion.id];
    if (!reading || !usable(reading.value) || !(reading.days >= list.min_days)) {
      missing.push(criterion.title);
      continue;
    }
    const { unit, rule } = criterion;
    const normal = usable(reading.normal) && (reading.normal_days ?? 0) >= list.min_normal_days ? reading.normal : null;
    let limit: number, goal: string;
    if (rule.type === "at_least") {
      limit = rule.limit!;
      goal = `minst ${format(unit, limit)}`;
    } else {
      // Against the person's own normal, which there must be enough days for.
      if (normal === null || !usable(reading.spread)) {
        missing.push(criterion.title);
        continue;
      }
      limit = normal - (rule.half_spreads! * reading.spread) / 2;
      goal = `minst ${format(unit, limit)}, ditt normala är ${format(unit, normal)}`;
    }
    // As they are shown, so that a value shown as the limit counts as reaching it.
    const reaches = (least: number) => Math.round(reading.value) >= Math.round(least);
    const met = reaches(limit);
    verdicts.push({
      id: criterion.id, title: criterion.title, area: criterion.area,
      value: format(unit, reading.value), goal,
      met,
      level: met ? "good" : rule.borderline_from === undefined ? null : reaches(rule.borderline_from) ? "borderline" : "poor",
      days: reading.days,
      before: normal === null ? null : format(unit, normal),
      change: normal === null ? null : difference(unit, reading.value, normal),
      usual: normal === null || !usable(reading.spread) ? null : comparedWithUsual(reading.value, normal, reading.spread),
      advice: criterion.advice,
    });
  }
  return { version: list.version, met: verdicts.filter((v) => v.met).length, verdicts, missing };
}
