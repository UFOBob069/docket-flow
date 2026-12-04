import {
  buildCaseAssignedContactIds,
  caseContactSlotsFromCase,
  contactByIdMap,
} from "@/lib/case-attorneys";
import { hasContactRole } from "@/lib/contact-roles";
import type { Case, Contact, ContactRole } from "@/lib/types";

export type MassReassignRole = Extract<ContactRole, "attorney" | "paralegal" | "legal_assistant">;

export type MassReassignCasePatch = {
  assignedContactIds: string[];
  responsibleAttorneyContactId: string | null;
  eventAttorneyContactId: string | null;
};

export function contactsForMassReassignRole(
  contacts: Contact[],
  role: MassReassignRole
): Contact[] {
  return contacts
    .filter((c) => hasContactRole(c, role))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** True when this case currently has `fromId` in the selected role seat. */
export function caseHasMassReassignFrom(
  caseRecord: Case,
  contactById: Map<string, Contact>,
  role: MassReassignRole,
  fromId: string
): boolean {
  const slots = caseContactSlotsFromCase(caseRecord, contactById);
  if (role === "attorney") {
    return slots.responsibleAttorneyId === fromId || slots.eventAttorneyId === fromId;
  }
  if (role === "paralegal") return slots.paralegalId === fromId;
  return slots.legalAssistantId === fromId;
}

/**
 * Swap `fromId` → `toId` for the chosen role seat(s) on one case.
 * Returns null when that role seat is not held by `fromId`.
 */
export function applyMassRoleReassign(
  caseRecord: Case,
  contacts: Contact[],
  role: MassReassignRole,
  fromId: string,
  toId: string
): MassReassignCasePatch | null {
  if (!fromId || !toId || fromId === toId) return null;
  const contactById = contactByIdMap(contacts);
  if (!caseHasMassReassignFrom(caseRecord, contactById, role, fromId)) return null;

  const slots = caseContactSlotsFromCase(caseRecord, contactById);
  let responsibleAttorneyId = slots.responsibleAttorneyId;
  let eventAttorneyId = slots.eventAttorneyId;
  let paralegalId = slots.paralegalId;
  let legalAssistantId = slots.legalAssistantId;
  let extraIds = [...slots.extraIds];

  if (role === "attorney") {
    if (responsibleAttorneyId === fromId) responsibleAttorneyId = toId;
    if (eventAttorneyId === fromId) eventAttorneyId = toId;
  } else if (role === "paralegal") {
    if (paralegalId === fromId) paralegalId = toId;
  } else if (legalAssistantId === fromId) {
    legalAssistantId = toId;
  }

  // Drop the old person from extras if they linger; avoid duplicating `to`.
  extraIds = extraIds
    .map((id) => (id === fromId ? toId : id))
    .filter((id) => id && id !== responsibleAttorneyId && id !== paralegalId && id !== legalAssistantId);

  const assignedContactIds = buildCaseAssignedContactIds({
    responsibleAttorneyId,
    paralegalId,
    legalAssistantId,
    extraIds,
    contactById,
  });

  return {
    assignedContactIds,
    responsibleAttorneyContactId: responsibleAttorneyId || null,
    eventAttorneyContactId: eventAttorneyId || null,
  };
}
