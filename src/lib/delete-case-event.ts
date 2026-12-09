import type { SupabaseClient } from "@supabase/supabase-js";
import { calendarDeletePayload } from "@/lib/calendar-delete-payload";
import { isGoogleIcsMirrorEvent } from "@/lib/calendar-event-origin";
import { caseDisplayName } from "@/lib/case-display";
import {
  deleteGoogleEvent,
  deleteSolMilestoneGoogleEvent,
} from "@/lib/google-calendar";
import {
  deleteEvent,
  fetchCase,
  fetchEventById,
  logActivity,
} from "@/lib/supabase/repo";

export type DeleteCaseEventResult = {
  ok: true;
  eventId: string;
  caseId: string;
  title: string;
  date: string;
  googleDeleted: boolean;
  skippedGoogleIcsMirror: boolean;
};

/**
 * Full DocketFlow delete path: remove Google Calendar copies (when linked),
 * then delete the `case_events` row. Used by the case UI and Case Tracker.
 */
export async function deleteCaseEventFully(
  supabase: SupabaseClient,
  input: {
    caseId: string;
    eventId: string;
    source?: string;
    actorUserId?: string | null;
    actorEmail?: string | null;
  },
): Promise<DeleteCaseEventResult> {
  const caseId = input.caseId.trim();
  const eventId = input.eventId.trim();
  if (!caseId || !eventId) {
    const err = new Error("caseId and eventId are required") as Error & { status: number };
    err.status = 400;
    throw err;
  }

  const c = await fetchCase(supabase, caseId);
  if (!c) {
    const err = new Error("Case not found") as Error & { status: number };
    err.status = 404;
    throw err;
  }

  const ev = await fetchEventById(supabase, eventId);
  if (!ev || ev.caseId !== caseId) {
    const err = new Error("Event not found") as Error & { status: number };
    err.status = 404;
    throw err;
  }

  const skippedGoogleIcsMirror = isGoogleIcsMirrorEvent(ev);
  let googleDeleted = false;
  const deleteBody = calendarDeletePayload(ev);
  if (deleteBody) {
    if (deleteBody.googleHostCalendarId) {
      await deleteSolMilestoneGoogleEvent(deleteBody.googleEventId, deleteBody.googleHostCalendarId);
    } else {
      await deleteGoogleEvent(deleteBody.googleEventId, deleteBody.googleCalendarEventIdsByEmail, {
        scheduleKind: deleteBody.scheduleKind,
      });
    }
    googleDeleted = true;
  }

  await deleteEvent(supabase, caseId, eventId);

  const actorUserId = input.actorUserId?.trim() || c.ownerId;
  if (actorUserId) {
    try {
      await logActivity(supabase, actorUserId, {
        caseId,
        caseName: caseDisplayName(c),
        action: "event_deleted",
        description: `Deleted "${ev.title}" (${ev.date})${
          input.source ? ` via ${input.source}` : ""
        }`,
        userEmail: input.actorEmail?.trim() || "",
      });
    } catch (err) {
      console.warn("[delete-case-event] activity log failed", {
        caseId,
        eventId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    ok: true,
    eventId,
    caseId,
    title: ev.title,
    date: ev.date,
    googleDeleted,
    skippedGoogleIcsMirror,
  };
}
