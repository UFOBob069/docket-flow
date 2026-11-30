import type { EventKind } from "@/lib/types";

/** Taxonomy / legacy kinds that count as litigation events on the Recently scheduled page. */
export const LITIGATION_SCHEDULED_KINDS = new Set<EventKind>([
  "deposition",
  "trial_deposition",
  "expert_deposition_deadline",
  "scheduling_deposition_deadline",
  "mediation",
  "mediation_session",
  "mediation_prep",
  "mediation_completion",
  "scheduling_mediation_deadline",
  "hearing",
  "dispositive_msj_hearing",
  "scheduling_hearing_deadline",
]);

export type LitigationFamily = "deposition" | "mediation" | "hearing";

const TITLE_FAMILY: { family: LitigationFamily; re: RegExp }[] = [
  { family: "deposition", re: /\bdepos(?:ition|e|ing)?\b|\bdepo\b/i },
  { family: "mediation", re: /\bmediation\b/i },
  { family: "hearing", re: /\bhearing\b/i },
];

export function litigationFamilyFromKind(kind: EventKind | undefined): LitigationFamily | null {
  if (!kind) return null;
  if (
    kind === "deposition" ||
    kind === "trial_deposition" ||
    kind === "expert_deposition_deadline" ||
    kind === "scheduling_deposition_deadline" ||
    kind === "depo_prep"
  ) {
    return "deposition";
  }
  if (
    kind === "mediation" ||
    kind === "mediation_session" ||
    kind === "mediation_prep" ||
    kind === "mediation_completion" ||
    kind === "scheduling_mediation_deadline"
  ) {
    return "mediation";
  }
  if (
    kind === "hearing" ||
    kind === "dispositive_msj_hearing" ||
    kind === "scheduling_hearing_deadline"
  ) {
    return "hearing";
  }
  return null;
}

/** Prefer taxonomy kind; fall back to title text (most firm lit rows are still `other_event`). */
export function litigationFamilyFromEvent(ev: {
  eventKind?: EventKind;
  title?: string;
}): LitigationFamily | null {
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
  if (ev.eventKind && LITIGATION_SCHEDULED_KINDS.has(ev.eventKind)) return true;
  return litigationFamilyFromEvent(ev) != null;
}

export const LITIGATION_FAMILY_LABELS: Record<LitigationFamily, string> = {
  deposition: "Deposition",
  mediation: "Mediation",
  hearing: "Hearing",
};
