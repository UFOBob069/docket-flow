import type { EventKind } from "@/lib/types";

/**
 * Taxonomy / legacy kinds that count as litigation events for performance tracking
 * (actual scheduled depo / mediation / hearing / trial — not deadline or prep kinds).
 */
export const LITIGATION_SCHEDULED_KINDS = new Set<EventKind>([
  "deposition",
  "trial_deposition",
  "mediation",
  "mediation_session",
  "hearing",
  "dispositive_msj_hearing",
  "trial_date",
  "trial",
]);

export type LitigationFamily = "deposition" | "mediation" | "hearing" | "trial";

const TITLE_FAMILY: { family: LitigationFamily; re: RegExp }[] = [
  { family: "deposition", re: /\bdepos(?:ition|e|ing)?\b|\bdepo\b/i },
  { family: "mediation", re: /\bmediation\b/i },
  { family: "hearing", re: /\bhearing\b/i },
  // Avoid matching "pre-trial" / "pretrial" as a trial setting.
  { family: "trial", re: /(?:^|[^-\w])trials?\b/i },
];

/** Reminder / prep / deadline noise — never count as a scheduled lit event. */
const TITLE_EXCLUDE_RE = /\breminders?\b|\bprep\b|\bdeadlines?\b/i;

/** Calendar placeholders that may or may not become a real setting. */
const HOLD_TITLE_RE = /\bhold\b/i;

export function titleLooksLikeHold(title: string | null | undefined): boolean {
  return HOLD_TITLE_RE.test(title?.trim() ?? "");
}

export function titleExcludedFromLitigationScheduled(title: string | null | undefined): boolean {
  return TITLE_EXCLUDE_RE.test(title?.trim() ?? "");
}

export function litigationFamilyFromKind(kind: EventKind | undefined): LitigationFamily | null {
  if (!kind) return null;
  if (kind === "deposition" || kind === "trial_deposition") return "deposition";
  if (kind === "mediation" || kind === "mediation_session") return "mediation";
  if (kind === "hearing" || kind === "dispositive_msj_hearing") return "hearing";
  if (kind === "trial_date" || kind === "trial") return "trial";
  return null;
}

/** Prefer taxonomy kind; fall back to title text (most firm lit rows are still `other_event`). */
export function litigationFamilyFromEvent(ev: {
  eventKind?: EventKind;
  title?: string;
}): LitigationFamily | null {
  if (titleExcludedFromLitigationScheduled(ev.title)) return null;
  const fromKind = litigationFamilyFromKind(ev.eventKind);
  if (fromKind) return fromKind;
  const title = ev.title?.trim() ?? "";
  if (!title) return null;
  for (const { family, re } of TITLE_FAMILY) {
    if (re.test(title)) return family;
  }
  return null;
}

export function isLitigationScheduledEvent(ev: {
  eventKind?: EventKind;
  title?: string;
}): boolean {
  if (titleExcludedFromLitigationScheduled(ev.title)) return false;
  if (ev.eventKind && LITIGATION_SCHEDULED_KINDS.has(ev.eventKind)) return true;
  return litigationFamilyFromEvent(ev) != null;
}

export const LITIGATION_FAMILY_LABELS: Record<LitigationFamily, string> = {
  deposition: "Deposition",
  mediation: "Mediation",
  hearing: "Hearing",
  trial: "Trial",
};
