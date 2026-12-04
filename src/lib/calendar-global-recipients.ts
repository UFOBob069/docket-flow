import { createClient } from "@supabase/supabase-js";
import { supabasePublishableKey, supabaseUrl } from "@/lib/supabase/env";

const ONE_OFF_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Loose check before sending addresses to Google Calendar (rejects placeholders like "referred"). */
export function isValidCalendarEmail(email: string | null | undefined): boolean {
  const e = email?.trim().toLowerCase() ?? "";
  return Boolean(e) && ONE_OFF_EMAIL_RE.test(e);
}

/** Dedupe + normalize emails for calendar recipient lists; drops invalid placeholders. */
export function mergeAttendeeEmailLists(...lists: string[][]): string[] {
  return Array.from(
    new Set(
      lists
        .flat()
        .map((e) => e.trim().toLowerCase())
        .filter((e) => isValidCalendarEmail(e))
    )
  );
}

/**
 * Split comma / semicolon / newline–separated addresses and validate loosely.
 * Returns normalized lowercase unique emails.
 */
export function parseOneOffInviteEmails(raw: string):
  | { ok: true; emails: string[] }
  | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, emails: [] };
  const tokens = trimmed
    .split(/[\s,;]+/g)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  const uniq = Array.from(new Set(tokens));
  const bad = uniq.find((e) => !isValidCalendarEmail(e));
  if (bad) {
    return { ok: false, error: `Invalid email address: ${bad}` };
  }
  return { ok: true, emails: uniq };
}

/**
 * Contacts flagged “all firm events” always receive a calendar copy (merged in /api/calendar/sync).
 * Uses the caller’s JWT so firm-wide RLS applies.
 */
export async function fetchAllFirmEventsContactEmails(
  authorizationHeader: string | null
): Promise<string[]> {
  if (!authorizationHeader?.startsWith("Bearer ")) return [];
  const url = supabaseUrl();
  const publishable = supabasePublishableKey();
  if (!url || !publishable) return [];

  const supabase = createClient(url, publishable, {
    global: { headers: { Authorization: authorizationHeader } },
  });

  const { data, error } = await supabase
    .from("contacts")
    .select("email")
    .eq("team_calendar_scope", "all_firm_events");

  if (error || !data?.length) return [];

  return Array.from(
    new Set(
      data
        .map((r) => String((r as { email: string }).email ?? "").trim().toLowerCase())
        .filter((e) => isValidCalendarEmail(e))
    )
  );
}
