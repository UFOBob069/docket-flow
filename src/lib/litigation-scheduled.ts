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

/** "Announce Ready - … Hearing …" is a notice that we're ready, not the hearing itself. */
const ANNOUNCE_READY_RE = /\bannounce\s+ready\b/i;
/** "Complete Mediation" / mediation_completion rows are deadlines to finish it, not the event. */
const COMPLETE_DEADLINE_RE = /^\s*complete\b/i;
/** Pre-trial conferences are not a hearing/trial setting for goal credit. */
const PRETRIAL_RE = /\bpre[-\s]?trial\b/i;

/**
 * Why a row that mentions a depo/mediation/hearing/trial is NOT the event itself
 * (short label for the Type column), or null when it can count as a litigation event.
 */
export function nonLitigationLabel(ev: {
  eventKind?: string;
  title?: string;
}): string | null {
  const title = ev.title?.trim() ?? "";
  if (ANNOUNCE_READY_RE.test(title)) return "Announce ready · not the hearing";
  if (COMPLETE_DEADLINE_RE.test(title) || /_completion$/.test(ev.eventKind ?? "")) {
    const kindWord = (ev.eventKind ?? "").replace(/_completion$/, "");
    const word =
      /\bmediation\b/i.test(title) || kindWord === "mediation"
        ? "mediation"
        : /\bdepos|\bdepo\b/i.test(title) || kindWord.startsWith("depos")
          ? "deposition"
          : /\bhearing\b/i.test(title) || kindWord === "hearing"
            ? "hearing"
            : "event";
    return `Deadline · not the ${word}`;
  }
  if (PRETRIAL_RE.test(title)) return "Pre-trial conf. · not a lit event";
  return null;
}

export function titleExcludedFromLitigationScheduled(title: string | null | undefined): boolean {
  const t = title?.trim() ?? "";
  return (
    TITLE_EXCLUDE_RE.test(t) ||
    ANNOUNCE_READY_RE.test(t) ||
    COMPLETE_DEADLINE_RE.test(t) ||
    PRETRIAL_RE.test(t)
  );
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
  if (titleExcludedFromLitigationScheduled(ev.title) || nonLitigationLabel(ev)) return null;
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
  if (titleExcludedFromLitigationScheduled(ev.title) || nonLitigationLabel(ev)) return false;
  if (ev.eventKind && LITIGATION_SCHEDULED_KINDS.has(ev.eventKind)) return true;
  return litigationFamilyFromEvent(ev) != null;
}

export const LITIGATION_FAMILY_LABELS: Record<LitigationFamily, string> = {
  deposition: "Deposition",
  mediation: "Mediation",
  hearing: "Hearing",
  trial: "Trial",
};
