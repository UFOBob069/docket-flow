import { NextResponse } from "next/server";
import { authorizeInternalApiBearer } from "@/lib/internal-api-auth";
import { deleteCaseEventFully } from "@/lib/delete-case-event";
import { createServiceRoleClient } from "@/lib/supabase/service";

export const runtime = "nodejs";
/** Google Calendar cleanup can take a few seconds per event. */
export const maxDuration = 60;

type RouteContext = { params: Promise<{ caseId: string; eventId: string }> };

/**
 * POST /api/cases/[caseId]/events/[eventId]/delete
 * Authorization: Bearer $DOCKETFLOW_INTERNAL_API_SECRET (or CRON_SECRET)
 *
 * Case Tracker calls this so a cancelled calendar row is removed for everyone
 * (Google copies + DocketFlow `case_events`), matching the case-page Remove path.
 */
export async function POST(req: Request, context: RouteContext): Promise<Response> {
  if (!authorizeInternalApiBearer(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { caseId: rawCaseId, eventId: rawEventId } = await context.params;
  const caseId = rawCaseId?.trim();
  const eventId = rawEventId?.trim();
  if (!caseId || !eventId) {
    return NextResponse.json({ error: "caseId and eventId required" }, { status: 400 });
  }

  let source = "case-tracker";
  let actorUserId: string | null = null;
  let actorEmail: string | null = null;
  try {
    const body = (await req.json()) as {
      source?: string;
      actorUserId?: string;
      actorEmail?: string;
    };
    if (typeof body?.source === "string" && body.source.trim()) source = body.source.trim();
    if (typeof body?.actorUserId === "string") actorUserId = body.actorUserId.trim() || null;
    if (typeof body?.actorEmail === "string") actorEmail = body.actorEmail.trim() || null;
  } catch {
    // Body is optional
  }

  const supabase = createServiceRoleClient();
  if (!supabase) {
    return NextResponse.json(
      { error: "SUPABASE_SECRET_KEY (or legacy SUPABASE_SERVICE_ROLE_KEY) not configured" },
      { status: 503 },
    );
  }

  try {
    const result = await deleteCaseEventFully(supabase, {
      caseId,
      eventId,
      source,
      actorUserId,
      actorEmail,
    });
    return NextResponse.json(result);
  } catch (e) {
    const status = (e as Error & { status?: number }).status;
    if (status === 404 || status === 400) {
      return NextResponse.json(
        { error: e instanceof Error ? e.message : "Delete failed" },
        { status: status ?? 400 },
      );
    }
    const message = e instanceof Error ? e.message : "Delete event failed";
    console.error("[delete-event]", caseId, eventId, message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
