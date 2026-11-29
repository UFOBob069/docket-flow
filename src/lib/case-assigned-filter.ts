import {
  inferParalegalContactId,
  inferResponsibleAttorneyContactId,
} from "./case-attorneys";
import { hasContactRole } from "./contact-roles";
import type { Case, Contact } from "./types";

/** Any selected id must be assigned on the case with the given contact role (OR semantics). */
export function caseMatchesAssignedRole(
  c: { assignedContactIds: string[] },
  selectedIds: string[],
  role: "attorney" | "paralegal" | "legal_assistant",
  contactById: Map<string, Contact>
): boolean {
  if (!selectedIds.length) return true;
  return selectedIds.some(
    (id) => c.assignedContactIds.includes(id) && hasContactRole(contactById.get(id), role)
  );
}

export type MissingAssignmentFilter = "no_attorney" | "no_paralegal";

export const MISSING_ASSIGNMENT_FILTER_OPTIONS: {
  id: MissingAssignmentFilter;
  label: string;
}[] = [
  { id: "no_attorney", label: "No attorney" },
  { id: "no_paralegal", label: "No paralegal" },
];

/** When selected, keep only cases missing that role (AND if both selected). */
export function caseMatchesMissingAssignmentFilters(
  c: Pick<Case, "responsibleAttorneyContactId" | "assignedContactIds">,
  selected: MissingAssignmentFilter[],
  contactById: Map<string, Contact>
): boolean {
  if (!selected.length) return true;
  if (selected.includes("no_attorney") && inferResponsibleAttorneyContactId(c, contactById)) {
    return false;
  }
  if (selected.includes("no_paralegal") && inferParalegalContactId(c, contactById)) {
    return false;
  }
  return true;
}
