export type PromoteLead = {
  id: string;
  name: string;
  phone: string;
  intakeCallId: string | null;
  caseId: string | null;
  caseNumber: string | null;
  signed: boolean;
  signedOn: string | null;
  status: string | null;
};

export type PromoteLeadMatch =
  | { kind: "matched"; lead: PromoteLead; reason: "intake" | "phone" }
  | { kind: "choose"; candidates: PromoteLead[] };

const CLOSED_WITHOUT_CASE = new Set(["lost", "referred", "promoted"]);

export function phoneTail(value: string | null | undefined): string {
  const digits = (value ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : "";
}

export function leadCanLinkToNewCase(lead: PromoteLead): boolean {
  if ((lead.caseId ?? "").trim()) return false;
  return !CLOSED_WITHOUT_CASE.has((lead.status ?? "").trim().toLowerCase());
}

/** Unique intake link or unique phone is enough. Anything else needs a person to pick. */
export function choosePromoteLeadMatch(input: {
  callId: string;
  phone: string | null | undefined;
  leads: PromoteLead[];
}): PromoteLeadMatch {
  const open = input.leads.filter(leadCanLinkToNewCase);
  const byIntake = open.filter((lead) => (lead.intakeCallId ?? "").trim() === input.callId);
  if (byIntake.length === 1) return { kind: "matched", lead: byIntake[0]!, reason: "intake" };
  if (byIntake.length > 1) return { kind: "choose", candidates: byIntake };

  const tail = phoneTail(input.phone);
  const byPhone = tail ? open.filter((lead) => phoneTail(lead.phone) === tail) : [];
  if (byPhone.length === 1) return { kind: "matched", lead: byPhone[0]!, reason: "phone" };
  return { kind: "choose", candidates: byPhone };
}

export function promoteLeadLabel(lead: PromoteLead): string {
  const bits = [lead.name || "Unnamed lead"];
  if (lead.phone) bits.push(lead.phone);
  if (lead.signedOn) bits.push(`signed ${lead.signedOn}`);
  else if (lead.status) bits.push(lead.status);
  return bits.join(" · ");
}
