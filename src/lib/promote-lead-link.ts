import type { SupabaseClient } from "@supabase/supabase-js";
import {
  choosePromoteLeadMatch,
  phoneTail,
  type PromoteLead,
  type PromoteLeadMatch,
} from "@/lib/promote-lead-match";

const LEAD_SELECT =
  "id, lead_name, phone, phone_e164, intake_call_id, case_id, case_number, signed_case, date_signed, lead_status, test";

type LeadRow = {
  id: string;
  lead_name: string | null;
  phone: string | null;
  phone_e164: string | null;
  intake_call_id: string | null;
  case_id: string | null;
  case_number: string | null;
  signed_case: boolean | null;
  date_signed: string | null;
  lead_status: string | null;
  test: boolean | null;
};

function rowToLead(row: LeadRow): PromoteLead {
  return {
    id: row.id,
    name: (row.lead_name ?? "").trim() || "Unnamed lead",
    phone: (row.phone_e164 || row.phone || "").trim(),
    intakeCallId: row.intake_call_id,
    caseId: row.case_id,
    caseNumber: row.case_number,
    signed: Boolean(row.signed_case),
    signedOn: row.date_signed ? String(row.date_signed).slice(0, 10) : null,
    status: row.lead_status,
  };
}

function badRequest(message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = 400;
  return err;
}

async function fetchLeads(
  supabase: SupabaseClient,
  filter: { callId?: string; phone?: string | null; q?: string; id?: string },
): Promise<PromoteLead[]> {
  let query = supabase.from("leads").select(LEAD_SELECT).not("test", "eq", true).limit(25);
  if (filter.id) query = query.eq("id", filter.id);
  else if (filter.callId) query = query.eq("intake_call_id", filter.callId);
  else if (filter.phone) {
    const tail = phoneTail(filter.phone);
    if (!tail) return [];
    query = query.or(`phone_e164.ilike.%${tail},phone.ilike.%${tail}`);
  } else if (filter.q) {
    const term = filter.q.replace(/[%_,()]/g, " ").trim();
    if (term.length < 2) return [];
    query = query.or(`lead_name.ilike.%${term}%,phone.ilike.%${term}%,phone_e164.ilike.%${term}%`);
  } else {
    return [];
  }

  const { data, error } = await query;
  if (error) throw error;
  return ((data ?? []) as LeadRow[]).filter((row) => !row.test).map(rowToLead);
}

function uniqueLeads(leads: PromoteLead[]): PromoteLead[] {
  const seen = new Set<string>();
  const out: PromoteLead[] = [];
  for (const lead of leads) {
    if (seen.has(lead.id)) continue;
    seen.add(lead.id);
    out.push(lead);
  }
  return out;
}

export async function loadPromoteLeadChoice(
  supabase: SupabaseClient,
  intake: { callId: string; phone: string | null },
  search?: string,
): Promise<PromoteLeadMatch & { candidates: PromoteLead[] }> {
  const [byIntake, byPhone, searched] = await Promise.all([
    fetchLeads(supabase, { callId: intake.callId }),
    fetchLeads(supabase, { phone: intake.phone }),
    search?.trim() ? fetchLeads(supabase, { q: search }) : Promise.resolve([]),
  ]);
  const pool = uniqueLeads([...byIntake, ...byPhone]);
  const match = choosePromoteLeadMatch({ callId: intake.callId, phone: intake.phone, leads: pool });
  const candidates = uniqueLeads([
    ...(match.kind === "matched" ? [match.lead] : match.candidates),
    ...searched.filter((lead) => !(lead.caseId ?? "").trim()),
  ]);
  return { ...match, candidates };
}

export async function resolveLeadForPromote(
  supabase: SupabaseClient,
  intake: { callId: string; phone: string | null },
  choice: { leadId?: string | null; noLead?: boolean },
): Promise<PromoteLead | null> {
  if (choice.noLead) return null;
  const leadId = (choice.leadId ?? "").trim();
  if (leadId) {
    const [lead] = await fetchLeads(supabase, { id: leadId });
    if (!lead) throw badRequest("That lead was not found.");
    if ((lead.caseId ?? "").trim()) throw badRequest("That lead is already linked to a case.");
    return lead;
  }

  const choiceResult = await loadPromoteLeadChoice(supabase, intake);
  if (choiceResult.kind === "matched") return choiceResult.lead;
  throw badRequest("Select the intake lead for this case.");
}

export async function linkLeadToPromotedCase(
  supabase: SupabaseClient,
  input: { leadId: string; caseId: string; caseNumber: string; callId: string },
): Promise<void> {
  const [lead] = await fetchLeads(supabase, { id: input.leadId });
  if (!lead) throw new Error("Lead disappeared before it could be linked to the case.");
  if ((lead.caseId ?? "").trim() && lead.caseId !== input.caseId) {
    throw new Error("That lead is already linked to a different case.");
  }

  const patch: Record<string, string> = {
    case_id: input.caseId,
    case_number: input.caseNumber,
    lead_status: "Promoted",
  };
  if (!(lead.intakeCallId ?? "").trim()) patch.intake_call_id = input.callId;

  const { error } = await supabase.from("leads").update(patch).eq("id", input.leadId);
  if (error) throw error;
}
