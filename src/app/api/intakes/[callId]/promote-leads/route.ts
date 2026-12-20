import { NextResponse } from "next/server";
import { requireIntakeApiUser } from "@/lib/intake-api-auth";
import { loadPromoteLeadChoice } from "@/lib/promote-lead-link";
import { fetchIntakeByCallId } from "@/lib/supabase/intake-server";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ callId: string }> };

export async function GET(req: Request, context: RouteContext): Promise<Response> {
  const auth = await requireIntakeApiUser(req);
  if (!auth.ok) return auth.response;

  const { callId } = await context.params;
  const id = callId?.trim();
  if (!id) return NextResponse.json({ error: "callId required" }, { status: 400 });

  try {
    const intake = await fetchIntakeByCallId(auth.supabase, id);
    if (!intake?.call_id) return NextResponse.json({ error: "Intake not found" }, { status: 404 });
    const search = new URL(req.url).searchParams.get("q") ?? "";
    const choice = await loadPromoteLeadChoice(
      auth.supabase,
      { callId: intake.call_id, phone: intake.phone },
      search,
    );
    return NextResponse.json(choice);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to load leads";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
