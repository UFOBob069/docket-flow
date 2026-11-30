import type { SupabaseClient, RealtimeChannel } from "@supabase/supabase-js";
import type {
  ActivityAction,
  ActivityEntry,
  CalendarEvent,
  Case,
  Contact,
  CaseSlackChannel,
  EventCategory,
  EventKind,
} from "@/lib/types";
import { caseDisplayName, caseNumberLookupKeys } from "@/lib/case-display";
import { resolvedCaseClientName } from "@/lib/client-name";
import type { CaseTrackerPipeline } from "@/lib/case-tracker-pipeline";
import { normalizeGoogleCalendarInviteColorId } from "@/lib/google-calendar-invite-colors";
import { hasGoogleCalendarSync } from "@/lib/calendar-payload";

type Unsubscribe = () => void;

function clean<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined)
  ) as T;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatSupabaseWriteError(context: string, err: { message?: string; details?: string; hint?: string; code?: string }): string {
  const parts = [err.message, err.details, err.hint].filter(Boolean);
  const base = parts.join(" — ") || "Unknown error";
  return err.code ? `${context} (${err.code}): ${base}` : `${context}: ${base}`;
}

function normalizeDeadlineEndForDb(startYmd: string, raw: string | null | undefined): string | null {
  if (raw == null || String(raw).trim() === "") return null;
  const e = String(raw).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e)) return null;
  if (e < startYmd) return null;
  if (e === startYmd) return null;
  return e;
}

/** Coerce app state → DB-safe row (avoids PostgREST 400s from null NOT NULL, bad arrays, invalid uuid[]). */
function eventToRow(ev: CalendarEvent, ownerId: string): Record<string, unknown> {
  const now = Date.now();
  const createdAt = Number.isFinite(ev.createdAt) && ev.createdAt > 0 ? ev.createdAt : now;
  const updatedAt = Number.isFinite(ev.updatedAt) && ev.updatedAt > 0 ? ev.updatedAt : now;
  const scheduleKind = ev.scheduleKind === "meeting" ? "meeting" : "deadline";
  const origin = ev.calendarOrigin === "google_ics_mirror" ? "google_ics_mirror" : "docketflow";
  const reminders = (ev.remindersMinutes ?? [])
    .map((m) => Math.round(Number(m)))
    .filter((m) => Number.isFinite(m) && m >= 0);
  const emailSent = (ev.emailRemindersSent ?? [])
    .map((m) => Math.round(Number(m)))
    .filter((m) => Number.isFinite(m) && m >= 0);
  const extraIds =
    ev.extraInternalContactIds?.filter((id) => typeof id === "string" && UUID_RE.test(id.trim())) ?? [];
  return clean({
    id: ev.id,
    case_id: ev.caseId,
    user_id: ownerId,
    title: (ev.title ?? "").trim() || "Untitled event",
    date: ev.date,
    schedule_kind: scheduleKind,
    description: typeof ev.description === "string" ? ev.description : "",
    category: ev.category ?? "other",
    event_kind: ev.eventKind ?? null,
    start_date_time: ev.startDateTime ?? null,
    end_date_time: ev.endDateTime ?? null,
    deadline_end_date: normalizeDeadlineEndForDb(ev.date, ev.deadlineEndDate ?? undefined),
    deponent_or_subject: ev.deponentOrSubject ?? null,
    external_attendees_text: ev.externalAttendeesText ?? null,
    extra_internal_contact_ids: extraIds.length ? extraIds : null,
    zoom_link: ev.zoomLink ?? null,
    priority: ev.priority ?? null,
    calendar_origin: origin,
    google_event_id: ev.googleEventId?.trim() || null,
    google_calendar_event_ids_by_email: ev.googleCalendarEventIdsByEmail ?? null,
    google_host_calendar_id: ev.googleHostCalendarId?.trim() || null,
    included: ev.included !== false,
    completed: Boolean(ev.completed),
    group_suggested: Boolean(ev.groupSuggested),
    group_id: ev.groupId ?? null,
    merge_with_same_group: Boolean(ev.mergeWithSameGroup),
    noise_flag: Boolean(ev.noiseFlag),
    noise_reason: ev.noiseReason ?? null,
    reminders_minutes: reminders,
    email_reminders_sent: emailSent.length ? emailSent : null,
    created_by_email: ev.createdByEmail?.trim() || null,
    google_color_id: normalizeGoogleCalendarInviteColorId(ev.googleColorId ?? undefined) ?? null,
    created_at: createdAt,
    updated_at: updatedAt,
  });
}

/* ── Row mappers ─────────────────────────────────────────────────── */

function caseFromRow(r: Record<string, unknown>): Case {
  return {
    id: r.id as string,
    ownerId: r.user_id as string,
    name: r.name as string,
    clientName: r.client_name as string,
    clientFirstName: (r.client_first_name as string) ?? null,
    clientLastName: (r.client_last_name as string) ?? null,
    clientPhone: (r.client_phone as string) ?? null,
    clientEmail: (r.client_email as string) ?? null,
    clientStreetAddress: (r.client_street_address as string) ?? null,
    clientCity: (r.client_city as string) ?? null,
    clientState: (r.client_state as string) ?? null,
    clientZip: (r.client_zip as string) ?? null,
    clientCountry: (r.client_country as string) ?? null,
    quoContactId: (r.quo_contact_id as string) ?? null,
    caseNumber: (r.case_number as string) ?? null,
    causeNumber: (r.cause_number as string) ?? null,
    court: (r.court as string) ?? null,
    dateOfIncident: (r.date_of_incident as string) ?? null,
    dateOfBirth: (r.date_of_birth as string) ?? null,
    notes: (r.notes as string) ?? null,
    caseType: (r.case_type as string) ?? null,
    preferredLanguage: (r.preferred_language as string) ?? null,
    secondaryLanguage: (r.secondary_language as string) ?? null,
    status: r.status as Case["status"],
    documentUrl: (r.document_url as string) ?? undefined,
    documentFileName: (r.document_file_name as string) ?? undefined,
    assignedContactIds: ((r.assigned_contact_ids as string[]) ?? []).map(String),
    responsibleAttorneyContactId: (r.responsible_attorney_contact_id as string) ?? null,
    eventAttorneyContactId: (r.event_attorney_contact_id as string) ?? null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function eventFromRow(r: Record<string, unknown>): CalendarEvent {
  const gc = normalizeGoogleCalendarInviteColorId(
    (r.google_color_id as string | null | undefined) ?? undefined
  );
  const startYmd = r.date as string;
  const rawEnd = (r.deadline_end_date as string | null | undefined)?.trim()?.slice(0, 10);
  const deadlineEnd =
    rawEnd && /^\d{4}-\d{2}-\d{2}$/.test(rawEnd) && rawEnd > startYmd ? rawEnd : undefined;
  return {
    id: r.id as string,
    caseId: r.case_id as string,
    ownerId: r.user_id as string,
    title: r.title as string,
    date: r.date as string,
    scheduleKind: r.schedule_kind === "meeting" ? "meeting" : "deadline",
    description: (r.description as string) ?? "",
    category: r.category as EventCategory,
    eventKind: (r.event_kind as EventKind) ?? undefined,
    startDateTime: (r.start_date_time as string) ?? null,
    endDateTime: (r.end_date_time as string) ?? null,
    ...(deadlineEnd ? { deadlineEndDate: deadlineEnd } : {}),
    deponentOrSubject: (r.deponent_or_subject as string) ?? null,
    externalAttendeesText: (r.external_attendees_text as string) ?? null,
    extraInternalContactIds: (r.extra_internal_contact_ids as string[]) ?? undefined,
    zoomLink: (r.zoom_link as string) ?? null,
    priority: (r.priority as CalendarEvent["priority"]) ?? undefined,
    calendarOrigin: (r.calendar_origin as CalendarEvent["calendarOrigin"]) ?? "docketflow",
    googleEventId: (r.google_event_id as string) ?? undefined,
    googleCalendarEventIdsByEmail:
      (r.google_calendar_event_ids_by_email as Record<string, string>) ?? undefined,
    googleHostCalendarId: (r.google_host_calendar_id as string) ?? undefined,
    included: Boolean(r.included),
    completed: Boolean(r.completed),
    groupSuggested: Boolean(r.group_suggested),
    groupId: (r.group_id as string) ?? undefined,
    mergeWithSameGroup: Boolean(r.merge_with_same_group),
    noiseFlag: Boolean(r.noise_flag),
    noiseReason: (r.noise_reason as string) ?? undefined,
    remindersMinutes: (r.reminders_minutes as number[]) ?? [],
    emailRemindersSent: (r.email_reminders_sent as number[]) ?? undefined,
    createdByEmail: (r.created_by_email as string | null | undefined) ?? null,
    ...(gc ? { googleColorId: gc } : {}),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function contactFromRow(r: Record<string, unknown>): Contact {
  const scope = r.team_calendar_scope as string | undefined;
  const teamCalendarScope: Contact["teamCalendarScope"] =
    scope === "all_firm_events" ? "all_firm_events" : "assigned_cases";
  const primary = r.role as Contact["role"];
  const rawRoles = Array.isArray(r.roles) ? (r.roles as string[]) : [];
  const roles = (
    rawRoles.length
      ? rawRoles
      : primary
        ? [primary]
        : ["other"]
  ).filter(Boolean) as Contact["roles"];
  return {
    id: r.id as string,
    ownerId: r.user_id as string,
    name: r.name as string,
    email: r.email as string,
    role: primary,
    roles: roles.includes(primary) ? roles : [primary, ...roles],
    teamCalendarScope,
    availableForNewCases: r.available_for_new_cases !== false,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function activityFromRow(r: Record<string, unknown>): ActivityEntry {
  return {
    id: r.id as string,
    caseId: (r.case_id as string) ?? undefined,
    caseName: (r.case_name as string) ?? undefined,
    action: r.action as ActivityAction,
    description: r.description as string,
    userEmail: r.user_email as string,
    createdAt: Number(r.created_at),
  };
}

/* ── Cases ───────────────────────────────────────────────────────── */

export async function fetchCase(
  supabase: SupabaseClient,
  caseId: string
): Promise<Case | null> {
  const { data, error } = await supabase
    .from("cases")
    .select("*")
    .eq("id", caseId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return caseFromRow(data as Record<string, unknown>);
}

/** Find an existing case whose `case_number` or `cause_number` matches (normalized variants). */
export async function findCaseByCaseNumber(
  supabase: SupabaseClient,
  caseNumber: string
): Promise<Case | null> {
  const trimmed = caseNumber.trim();
  if (!trimmed) return null;
  const keys = caseNumberLookupKeys({ caseNumber: trimmed, causeNumber: trimmed });
  if (!keys.length) return null;

  const { data, error } = await supabase
    .from("cases")
    .select("*")
    .or(`case_number.in.(${keys.join(",")}),cause_number.in.(${keys.join(",")})`)
    .limit(1);
  if (error) throw error;
  if (!data?.length) return null;
  return caseFromRow(data[0] as Record<string, unknown>);
}

export async function fetchCasesByIds(
  supabase: SupabaseClient,
  caseIds: string[]
): Promise<Case[]> {
  const ids = [...new Set(caseIds.filter((id) => UUID_RE.test(id)))];
  const acc: Case[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase
      .from("cases")
      .select("*")
      .in("id", ids.slice(i, i + 200));
    if (error) throw error;
    for (const r of data ?? []) acc.push(caseFromRow(r as Record<string, unknown>));
  }
  return acc;
}

/** Cases where the contact is an assignee or the optional event attorney. */
export async function fetchCasesForContact(
  supabase: SupabaseClient,
  contactId: string,
  opts: { activeOnly?: boolean } = {}
): Promise<Case[]> {
  if (!UUID_RE.test(contactId)) return [];
  let q = supabase
    .from("cases")
    .select("*")
    .or(`assigned_contact_ids.cs.{${contactId}},event_attorney_contact_id.eq.${contactId}`);
  if (opts.activeOnly) q = q.eq("status", "active");
  const { data, error } = await q;
  if (error) throw error;
  return (data ?? []).map((r) => caseFromRow(r as Record<string, unknown>));
}

function slackChannelFromRow(r: Record<string, unknown>): CaseSlackChannel {
  return {
    caseNumber: String(r.case_number ?? ""),
    slackChannelId: String(r.slack_channel_id ?? ""),
    slackChannelName: (r.slack_channel_name as string | null) ?? null,
  };
}

/** Lookup Slack channel for a case by `case_number` (tries normalized case number variants). */
export async function fetchSlackChannelForCase(
  supabase: SupabaseClient,
  caseRecord: Pick<Case, "caseNumber" | "causeNumber">
): Promise<CaseSlackChannel | null> {
  const candidates = caseNumberLookupKeys(caseRecord);
  if (candidates.length === 0) return null;

  const { data, error } = await supabase
    .from("case_slack_channels")
    .select("case_number, slack_channel_id, slack_channel_name")
    .in("case_number", candidates)
    .limit(10);
  if (error) throw error;
  if (!data?.length) return null;

  const byKey = new Map(
    data.map((row) => [String((row as { case_number: string }).case_number), row])
  );
  for (const key of candidates) {
    const row = byKey.get(key);
    if (row) return slackChannelFromRow(row as Record<string, unknown>);
  }
  return slackChannelFromRow(data[0] as Record<string, unknown>);
}

export function subscribeCase(
  supabase: SupabaseClient,
  caseId: string,
  cb: (c: Case | null) => void
): Unsubscribe {
  const load = async () => {
    const c = await fetchCase(supabase, caseId);
    cb(c);
  };
  void load();
  const ch: RealtimeChannel = supabase
    .channel(`case:${caseId}`)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "cases", filter: `id=eq.${caseId}` },
      () => {
        void load();
      }
    )
    .subscribe();
  return () => {
    void supabase.removeChannel(ch);
  };
}

/** All firm cases (RLS is company-wide; `userId` is unused, kept for call-site stability). */
export async function fetchCasesForUser(
  supabase: SupabaseClient,
  userId: string
): Promise<Case[]> {
  return fetchCasesList(supabase, userId);
}

/** `cases` table changes — caller refetches bundled data (e.g. `fetchCasesWithEvents`). */
export function subscribeCases(
  supabase: SupabaseClient,
  _userId: string,
  onChange: () => void
): Unsubscribe {
  const notify = debounceNotify(onChange, REALTIME_REFETCH_DEBOUNCE_MS);
  const lane =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `r${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const ch = supabase
    .channel(`cases:firm:${lane}`)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "cases" },
      () => {
        notify();
      }
    )
    .subscribe();
  return () => {
    notify.cancel();
    void supabase.removeChannel(ch);
  };
}

/**
 * Fire when any firm-visible case_events row changes (insert/update/delete).
 * Use with `fetchCasesWithEvents` so list UIs stay in sync — `subscribeCases` alone
 * only reacts to the `cases` table, so SOL milestones and other event writes were
 * invisible until a full navigation or case row update.
 *
 * Debounced: a busy firm can emit many events in a short window; each unthrottled
 * callback was reloading every case + every event and timing out PostgREST.
 */
export function subscribeCaseEventsFirm(
  supabase: SupabaseClient,
  _userId: string,
  onChange: () => void
): Unsubscribe {
  const notify = debounceNotify(onChange, REALTIME_REFETCH_DEBOUNCE_MS);
  const lane =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `r${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const ch = supabase
    .channel(`case_events:firm:${lane}`)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "case_events" },
      () => {
        notify();
      }
    )
    .subscribe();
  return () => {
    notify.cancel();
    void supabase.removeChannel(ch);
  };
}

/** Max case IDs per `in(...)` query — large lists blow PostgREST URL/plan time ("Thread killed by timeout"). */
const CASE_IDS_IN_CHUNK = 40;

/**
 * PostgREST/Supabase caps each response (often 1000 rows). Without paging, a firm-wide
 * `case_events` query ordered by date returns only the earliest slice — newer rows
 * (e.g. SOL milestones on active cases) never appear, so case lists show "0 events".
 */
const POSTGREST_PAGE_SIZE = 1000;

/** Coalesce realtime-driven full-list refetches. */
const REALTIME_REFETCH_DEBOUNCE_MS = 8000;

/** Short in-memory cache so Dashboard → Cases → Calendar click-around doesn't re-hit PostgREST. */
const LIST_CACHE_TTL_MS = 25_000;

type Cached<T> = { at: number; value: T };
let casesListCache: Cached<Case[]> | null = null;
let pipelineCache: Cached<Map<string, CaseTrackerPipeline>> | null = null;

function cacheGet<T>(entry: Cached<T> | null): T | null {
  if (!entry) return null;
  if (Date.now() - entry.at > LIST_CACHE_TTL_MS) return null;
  return entry.value;
}

function cacheSet<T>(value: T): Cached<T> {
  return { at: Date.now(), value };
}

/** Drop list caches after writes that change cases / pipeline shape. */
export function invalidateFirmListCaches(): void {
  casesListCache = null;
  pipelineCache = null;
}

/** Lean case columns for list/dashboard (skip unused bulk when possible). */
const CASE_LIST_COLUMNS = [
  "id",
  "user_id",
  "name",
  "client_name",
  "client_first_name",
  "client_last_name",
  "client_phone",
  "client_email",
  "client_street_address",
  "client_city",
  "client_state",
  "client_zip",
  "client_country",
  "quo_contact_id",
  "case_number",
  "cause_number",
  "court",
  "date_of_incident",
  "date_of_birth",
  "notes",
  "case_type",
  "preferred_language",
  "secondary_language",
  "status",
  "document_url",
  "document_file_name",
  "assigned_contact_ids",
  "responsible_attorney_contact_id",
  "event_attorney_contact_id",
  "created_at",
  "updated_at",
].join(",");

/**
 * Columns needed for firm list/dashboard (omit bulky Google invite maps / reminder payloads).
 * Case detail still loads full rows via `fetchEventsForCase`.
 */
const FIRM_EVENT_LIST_COLUMNS = [
  "id",
  "case_id",
  "user_id",
  "title",
  "date",
  "schedule_kind",
  "category",
  "event_kind",
  "start_date_time",
  "end_date_time",
  "deadline_end_date",
  "deponent_or_subject",
  "priority",
  "calendar_origin",
  "google_event_id",
  "included",
  "completed",
  "group_suggested",
  "group_id",
  "merge_with_same_group",
  "noise_flag",
  "noise_reason",
  "created_by_email",
  "google_color_id",
  "created_at",
  "updated_at",
].join(",");

/** Even lighter columns for cases-list filters (kind / date window). */
const FIRM_EVENT_FILTER_COLUMNS = [
  "id",
  "case_id",
  "date",
  "deadline_end_date",
  "schedule_kind",
  "start_date_time",
  "event_kind",
  "included",
  "completed",
  "noise_flag",
].join(",");

function debounceNotify(fn: () => void, waitMs: number): { (): void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const wrapped = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      try {
        fn();
      } catch (e) {
        console.warn("[realtime refetch]", e);
      }
    }, waitMs);
  };
  wrapped.cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return wrapped;
}

async function fetchAllPagedRows(
  supabase: SupabaseClient,
  table: "cases" | "case_events" | "case_tracker_entries" | "case_tracker_results",
  columns: string,
  orderBy?: { column: string; ascending?: boolean }
): Promise<Record<string, unknown>[]> {
  const acc: Record<string, unknown>[] = [];
  let from = 0;
  for (;;) {
    let q = supabase.from(table).select(columns).range(from, from + POSTGREST_PAGE_SIZE - 1);
    if (orderBy) {
      q = q.order(orderBy.column, { ascending: orderBy.ascending ?? true });
    }
    const { data, error } = await q;
    if (error) throw error;
    const page = (data ?? []) as unknown as Record<string, unknown>[];
    for (const r of page) acc.push(r);
    if (page.length < POSTGREST_PAGE_SIZE) break;
    from += POSTGREST_PAGE_SIZE;
  }
  return acc;
}

/** Firm-wide events: ~4 pages of 1000 beats 14+ sequential `in(case_id)` chunk queries. */
async function fetchAllFirmCaseEventRows(
  supabase: SupabaseClient
): Promise<Record<string, unknown>[]> {
  return fetchAllPagedRows(supabase, "case_events", FIRM_EVENT_LIST_COLUMNS, {
    column: "id",
    ascending: true,
  });
}

/** Lean cases for dashboard / cases list — avoids select * on every refresh. */
export async function fetchCasesList(
  supabase: SupabaseClient,
  _userId: string,
  opts?: { bypassCache?: boolean }
): Promise<Case[]> {
  if (!opts?.bypassCache) {
    const hit = cacheGet(casesListCache);
    if (hit) return hit;
  }
  const rows = await fetchAllPagedRows(supabase, "cases", CASE_LIST_COLUMNS, {
    column: "updated_at",
    ascending: false,
  });
  const cases = rows.map((r) => caseFromRow(r));
  casesListCache = cacheSet(cases);
  return cases;
}

/**
 * Incomplete events with `date` on/before `endDate` (ISO YYYY-MM-DD).
 * Covers overdue + next N days for the dashboard without loading completed history.
 */
export async function fetchIncompleteEventsThroughDate(
  supabase: SupabaseClient,
  endDate: string
): Promise<CalendarEvent[]> {
  const end = endDate.trim().slice(0, 10);
  const acc: CalendarEvent[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("case_events")
      .select(FIRM_EVENT_LIST_COLUMNS)
      .eq("completed", false)
      .lte("date", end)
      .order("date", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + POSTGREST_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data ?? []) as unknown as Record<string, unknown>[];
    for (const r of page) acc.push(eventFromRow(r));
    if (page.length < POSTGREST_PAGE_SIZE) break;
    from += POSTGREST_PAGE_SIZE;
  }
  return acc;
}

/** Incomplete, included events whose deadline ended on/before `endDate` (auto-complete). */
export async function fetchStaleEventsForAutoComplete(
  supabase: SupabaseClient,
  endDateInclusive: string
): Promise<CalendarEvent[]> {
  const end = endDateInclusive.trim().slice(0, 10);
  const acc: CalendarEvent[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("case_events")
      .select(FIRM_EVENT_LIST_COLUMNS)
      .eq("completed", false)
      .eq("included", true)
      .lte("date", end)
      .order("id", { ascending: true })
      .range(from, from + POSTGREST_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data ?? []) as unknown as Record<string, unknown>[];
    for (const r of page) acc.push(eventFromRow(r));
    if (page.length < POSTGREST_PAGE_SIZE) break;
    from += POSTGREST_PAGE_SIZE;
  }
  return acc;
}

export type CaseEventListStats = {
  eventCount: number;
  overdueCount: number;
};

/** Per-case event totals for the Cases list (RPC — no full event payload). */
export async function fetchCaseEventListStats(
  supabase: SupabaseClient,
  todayYmd: string
): Promise<Map<string, CaseEventListStats>> {
  const { data, error } = await supabase.rpc("case_event_list_stats", {
    today_ymd: todayYmd.trim().slice(0, 10),
  });
  if (error) throw error;
  const out = new Map<string, CaseEventListStats>();
  for (const row of (data ?? []) as Array<{
    case_id: string;
    event_count: number | string;
    overdue_count: number | string;
  }>) {
    out.set(String(row.case_id), {
      eventCount: Number(row.event_count) || 0,
      overdueCount: Number(row.overdue_count) || 0,
    });
  }
  return out;
}

/**
 * Lightweight event rows for Cases list filters (kind / date window).
 * Prefer stats RPC when filters are off.
 */
export async function fetchLeanEventsForCaseFilters(
  supabase: SupabaseClient
): Promise<CalendarEvent[]> {
  const rows = await fetchAllPagedRows(supabase, "case_events", FIRM_EVENT_FILTER_COLUMNS, {
    column: "id",
    ascending: true,
  });
  return rows.map((r) => eventFromRow(r));
}

export async function fetchCasesWithEvents(
  supabase: SupabaseClient,
  userId: string
): Promise<{ case: Case; events: CalendarEvent[] }[]> {
  const cases = await fetchCasesList(supabase, userId);
  if (!cases.length) return [];

  const eventsByCaseId = new Map<string, CalendarEvent[]>();
  for (const c of cases) eventsByCaseId.set(c.id, []);

  const rows = await fetchAllFirmCaseEventRows(supabase);
  for (const r of rows) {
    const ev = eventFromRow(r);
    const list = eventsByCaseId.get(ev.caseId);
    if (list) list.push(ev);
  }

  for (const list of eventsByCaseId.values()) {
    list.sort((a, b) => a.date.localeCompare(b.date));
  }

  return cases.map((c) => ({ case: c, events: eventsByCaseId.get(c.id) ?? [] }));
}

/**
 * Tracker stage + disbursement for pipeline active/closed filters (Case Tracker tables).
 * Firm-wide lists use a single RPC instead of paging whole tracker tables through PostgREST.
 */
export async function fetchCaseTrackerPipelineByCaseIds(
  supabase: SupabaseClient,
  caseIds: string[],
  opts?: { bypassCache?: boolean }
): Promise<Map<string, CaseTrackerPipeline>> {
  const out = new Map<string, CaseTrackerPipeline>();
  if (!caseIds.length) return out;

  const wanted = new Set(caseIds);

  // Firm list path — one SQL join, then filter to requested ids.
  if (caseIds.length > CASE_IDS_IN_CHUNK) {
    if (!opts?.bypassCache) {
      const hit = cacheGet(pipelineCache);
      if (hit) {
        for (const id of caseIds) {
          const row = hit.get(id);
          if (row) out.set(id, row);
        }
        return out;
      }
    }
    const { data, error } = await supabase.rpc("case_tracker_pipeline_stats");
    if (error) throw error;
    const firm = new Map<string, CaseTrackerPipeline>();
    for (const row of (data ?? []) as Array<{
      case_id: string;
      case_stage: string | null;
      disbursed_status: string | null;
      check_disbursed_at: string | null;
    }>) {
      const id = String(row.case_id);
      firm.set(id, {
        caseStage: row.case_stage ?? null,
        disbursedStatus: row.disbursed_status ?? null,
        checkDisbursedAt: row.check_disbursed_at ?? null,
      });
    }
    pipelineCache = cacheSet(firm);
    for (const id of caseIds) {
      const row = firm.get(id);
      if (row) out.set(id, row);
    }
    return out;
  }

  const [entriesRes, resultsRes] = await Promise.all([
    fetchAllRowsForCaseIdIn(supabase, "case_tracker_entries", "case_id, case_stage", caseIds),
    fetchAllRowsForCaseIdIn(
      supabase,
      "case_tracker_results",
      "case_id, disbursed_status, check_disbursed_at",
      caseIds
    ),
  ]);
  mergePipelineRows(out, entriesRes, resultsRes);
  for (const id of wanted) {
    if (!out.has(id)) {
      // keep map only for rows that exist; missing = undefined at call sites
    }
  }
  return out;
}

function mergePipelineRows(
  out: Map<string, CaseTrackerPipeline>,
  entriesRes: Record<string, unknown>[],
  resultsRes: Record<string, unknown>[]
): void {
  for (const row of entriesRes) {
    const caseId = String((row as { case_id: string }).case_id);
    const existing = out.get(caseId) ?? {
      caseStage: null,
      disbursedStatus: null,
      checkDisbursedAt: null,
    };
    existing.caseStage = ((row as { case_stage: string | null }).case_stage ?? null) as string | null;
    out.set(caseId, existing);
  }
  for (const row of resultsRes) {
    const caseId = String((row as { case_id: string }).case_id);
    const existing = out.get(caseId) ?? {
      caseStage: null,
      disbursedStatus: null,
      checkDisbursedAt: null,
    };
    existing.disbursedStatus =
      ((row as { disbursed_status: string | null }).disbursed_status ?? null) as string | null;
    existing.checkDisbursedAt =
      ((row as { check_disbursed_at: string | null }).check_disbursed_at ?? null) as string | null;
    out.set(caseId, existing);
  }
}

async function fetchAllRowsForCaseIdIn(
  supabase: SupabaseClient,
  table: "case_tracker_entries" | "case_tracker_results",
  columns: string,
  caseIds: string[]
): Promise<Record<string, unknown>[]> {
  if (!caseIds.length) return [];
  const acc: Record<string, unknown>[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .in("case_id", caseIds)
      .range(from, from + POSTGREST_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data ?? []) as unknown as Record<string, unknown>[];
    for (const r of page) acc.push(r);
    if (page.length < POSTGREST_PAGE_SIZE) break;
    from += POSTGREST_PAGE_SIZE;
  }
  return acc;
}

/** Create or update Case Tracker intake fields on `case_tracker_entries`. */
export async function upsertCaseTrackerEntryFields(
  supabase: SupabaseClient,
  caseId: string,
  fields: { injuries: string; caseDescription: string },
  userId?: string
): Promise<void> {
  const injuries = fields.injuries.trim();
  const caseDescription = fields.caseDescription.trim();
  const { data: existing, error: lookupErr } = await supabase
    .from("case_tracker_entries")
    .select("id")
    .eq("case_id", caseId)
    .maybeSingle();
  if (lookupErr) throw lookupErr;

  if (existing) {
    const { error } = await supabase
      .from("case_tracker_entries")
      .update(
        clean({
          injuries,
          case_description: caseDescription,
          updated_by: userId ?? null,
        })
      )
      .eq("case_id", caseId);
    if (error) throw error;
    return;
  }

  const { error } = await supabase.from("case_tracker_entries").insert(
    clean({
      case_id: caseId,
      injuries,
      case_description: caseDescription,
      case_stage: "Intake",
      created_by: userId ?? null,
      updated_by: userId ?? null,
    })
  );
  if (error) throw error;
}

export async function fetchEventsForCase(
  supabase: SupabaseClient,
  caseId: string
): Promise<CalendarEvent[]> {
  const columns = `${FIRM_EVENT_LIST_COLUMNS},description,reminders_minutes,google_host_calendar_id,google_calendar_event_ids_by_email,zoom_link,external_attendees_text,extra_internal_contact_ids`;
  const acc: CalendarEvent[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("case_events")
      .select(columns)
      .eq("case_id", caseId)
      .order("date", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + POSTGREST_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data ?? []) as unknown as Record<string, unknown>[];
    for (const r of page) acc.push(eventFromRow(r));
    if (page.length < POSTGREST_PAGE_SIZE) break;
    from += POSTGREST_PAGE_SIZE;
  }
  return acc;
}

/** Full row (all columns) — safe to pass back into {@link saveEvent} without dropping fields. */
export async function fetchEventById(
  supabase: SupabaseClient,
  eventId: string
): Promise<CalendarEvent | null> {
  if (!UUID_RE.test(eventId.trim())) return null;
  const { data, error } = await supabase
    .from("case_events")
    .select("*")
    .eq("id", eventId.trim())
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return eventFromRow(data as Record<string, unknown>);
}

/** All columns for events on the given cases whose span overlaps [from, to] (either bound optional). */
export async function fetchFullEventsForCases(
  supabase: SupabaseClient,
  caseIds: string[],
  opts: { from?: string; to?: string } = {}
): Promise<CalendarEvent[]> {
  const ids = [...new Set(caseIds.filter((id) => UUID_RE.test(id)))];
  const acc: CalendarEvent[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    let from = 0;
    for (;;) {
      let q = supabase.from("case_events").select("*").in("case_id", chunk);
      if (opts.from) q = q.or(`date.gte.${opts.from},deadline_end_date.gte.${opts.from}`);
      if (opts.to) q = q.lte("date", opts.to);
      const { data, error } = await q
        .order("date", { ascending: true })
        .order("id", { ascending: true })
        .range(from, from + POSTGREST_PAGE_SIZE - 1);
      if (error) throw error;
      const page = (data ?? []) as Record<string, unknown>[];
      for (const r of page) acc.push(eventFromRow(r));
      if (page.length < POSTGREST_PAGE_SIZE) break;
      from += POSTGREST_PAGE_SIZE;
    }
  }
  return acc;
}

/** Case fields joined for firm-wide calendar views */
export type CaseCalendarMeta = Pick<
  Case,
  "id" | "name" | "clientName" | "assignedContactIds" | "status"
>;

export type EventWithCaseRow = { event: CalendarEvent; case: CaseCalendarMeta };

function caseCalendarMetaFromRow(r: Record<string, unknown>): CaseCalendarMeta {
  return {
    id: r.id as string,
    name: r.name as string,
    clientName: r.client_name as string,
    assignedContactIds: ((r.assigned_contact_ids as string[]) ?? []).map(String),
    status: r.status as Case["status"],
  };
}

/** Events whose span overlaps [startDate, endDate] (inclusive), with parent case row. */
export async function fetchEventsInDateRange(
  supabase: SupabaseClient,
  _userId: string,
  startDate: string,
  endDate: string
): Promise<EventWithCaseRow[]> {
  const select = `${FIRM_EVENT_LIST_COLUMNS},cases (id, name, client_name, assigned_contact_ids, status)`;
  const seen = new Set<string>();
  const acc: EventWithCaseRow[] = [];

  const pushPage = (page: Record<string, unknown>[]) => {
    for (const raw of page) {
      const row = raw as Record<string, unknown>;
      const id = row.id as string;
      if (seen.has(id)) continue;
      seen.add(id);
      const nested = row.cases as Record<string, unknown> | Record<string, unknown>[] | null | undefined;
      const cRow = Array.isArray(nested) ? nested[0] : nested;
      if (!cRow) continue;
      acc.push({ event: eventFromRow(row), case: caseCalendarMetaFromRow(cRow) });
    }
  };

  for (const base of [
    () =>
      supabase.from("case_events").select(select).gte("date", startDate).lte("date", endDate),
    () =>
      supabase
        .from("case_events")
        .select(select)
        .not("deadline_end_date", "is", null)
        .lt("date", startDate)
        .gte("deadline_end_date", startDate)
        .lte("date", endDate),
  ]) {
    let from = 0;
    for (;;) {
      const { data, error } = await base()
        .order("date", { ascending: true })
        .order("id", { ascending: true })
        .range(from, from + POSTGREST_PAGE_SIZE - 1);
      if (error) throw error;
      const page = (data ?? []) as unknown as Record<string, unknown>[];
      pushPage(page);
      if (page.length < POSTGREST_PAGE_SIZE) break;
      from += POSTGREST_PAGE_SIZE;
    }
  }

  acc.sort((a, b) => {
    const d = a.event.date.localeCompare(b.event.date);
    if (d !== 0) return d;
    return a.event.id.localeCompare(b.event.id);
  });
  return acc;
}

/**
 * Firm events created in [createdFromMs, createdToMs] (inclusive), newest first.
 * Used by /activity "Recently scheduled" (sort by date created, not event date).
 */
export async function fetchEventsCreatedBetween(
  supabase: SupabaseClient,
  createdFromMs: number,
  createdToMs: number,
  opts?: { eventKinds?: string[] }
): Promise<EventWithCaseRow[]> {
  const select = `${FIRM_EVENT_LIST_COLUMNS},cases (id, name, client_name, assigned_contact_ids, status)`;
  const kinds = (opts?.eventKinds ?? []).filter(Boolean);
  const acc: EventWithCaseRow[] = [];
  let from = 0;

  for (;;) {
    let q = supabase
      .from("case_events")
      .select(select)
      .gte("created_at", createdFromMs)
      .lte("created_at", createdToMs)
      .or("calendar_origin.is.null,calendar_origin.neq.google_ics_mirror")
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, from + POSTGREST_PAGE_SIZE - 1);

    if (kinds.length === 1) {
      q = q.eq("event_kind", kinds[0]!);
    } else if (kinds.length > 1) {
      q = q.in("event_kind", kinds);
    }

    const { data, error } = await q;
    if (error) throw error;
    const page = (data ?? []) as unknown as Record<string, unknown>[];
    for (const raw of page) {
      const row = raw as Record<string, unknown>;
      const nested = row.cases as Record<string, unknown> | Record<string, unknown>[] | null | undefined;
      const cRow = Array.isArray(nested) ? nested[0] : nested;
      if (!cRow) continue;
      acc.push({ event: eventFromRow(row), case: caseCalendarMetaFromRow(cRow) });
    }
    if (page.length < POSTGREST_PAGE_SIZE) break;
    from += POSTGREST_PAGE_SIZE;
  }

  return acc;
}

/**
 * Incomplete/included events from today forward that lack Google sync ids.
 * Used by missing-sync instead of loading the full firm event history.
 */
export async function fetchUnsyncedForwardEvents(
  supabase: SupabaseClient,
  todayYmd: string
): Promise<{ case: Case; events: CalendarEvent[] }[]> {
  const today = todayYmd.trim().slice(0, 10);
  const cases = await fetchCasesList(supabase, "");
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const columns = `${FIRM_EVENT_LIST_COLUMNS},description,google_host_calendar_id,google_calendar_event_ids_by_email`;
  const byCase = new Map<string, CalendarEvent[]>();

  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("case_events")
      .select(columns)
      .eq("completed", false)
      .eq("included", true)
      .gte("date", today)
      .order("date", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + POSTGREST_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data ?? []) as unknown as Record<string, unknown>[];
    for (const r of page) {
      const ev = eventFromRow(r);
      if (ev.calendarOrigin === "google_ics_mirror") continue;
      if (ev.googleHostCalendarId?.trim() || ev.googleEventId?.trim()) continue;
      const map = ev.googleCalendarEventIdsByEmail;
      if (map && Object.keys(map).length > 0) continue;
      if (!caseById.has(ev.caseId)) continue;
      const list = byCase.get(ev.caseId);
      if (list) list.push(ev);
      else byCase.set(ev.caseId, [ev]);
    }
    if (page.length < POSTGREST_PAGE_SIZE) break;
    from += POSTGREST_PAGE_SIZE;
  }

  // Multi-day deadlines that started before today but still overlap today+.
  from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("case_events")
      .select(columns)
      .eq("completed", false)
      .eq("included", true)
      .not("deadline_end_date", "is", null)
      .lt("date", today)
      .gte("deadline_end_date", today)
      .order("date", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + POSTGREST_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data ?? []) as unknown as Record<string, unknown>[];
    for (const r of page) {
      const ev = eventFromRow(r);
      if (ev.calendarOrigin === "google_ics_mirror") continue;
      if (ev.googleHostCalendarId?.trim() || ev.googleEventId?.trim()) continue;
      const map = ev.googleCalendarEventIdsByEmail;
      if (map && Object.keys(map).length > 0) continue;
      if (!caseById.has(ev.caseId)) continue;
      const list = byCase.get(ev.caseId) ?? [];
      if (list.some((x) => x.id === ev.id)) continue;
      list.push(ev);
      byCase.set(ev.caseId, list);
    }
    if (page.length < POSTGREST_PAGE_SIZE) break;
    from += POSTGREST_PAGE_SIZE;
  }

  return Array.from(byCase.entries()).map(([caseId, events]) => ({
    case: caseById.get(caseId)!,
    events,
  }));
}

/**
 * Archived (closed) cases that still have DocketFlow-managed Google Calendar linkage.
 * ICS mirror rows are excluded — those are read-only imports, not DF invites.
 */
export async function fetchArchivedCasesWithGoogleSyncedEvents(
  supabase: SupabaseClient
): Promise<{ case: Case; events: CalendarEvent[] }[]> {
  const cases = await fetchCasesList(supabase, "");
  const archived = cases.filter((c) => c.status === "archived");
  if (archived.length === 0) return [];

  const caseById = new Map(archived.map((c) => [c.id, c]));
  const columns = `${FIRM_EVENT_LIST_COLUMNS},description,google_host_calendar_id,google_calendar_event_ids_by_email`;
  const byCase = new Map<string, CalendarEvent[]>();
  const archivedIds = archived.map((c) => c.id);

  for (let i = 0; i < archivedIds.length; i += CASE_IDS_IN_CHUNK) {
    const chunk = archivedIds.slice(i, i + CASE_IDS_IN_CHUNK);
    let from = 0;
    for (;;) {
      const { data, error } = await supabase
        .from("case_events")
        .select(columns)
        .in("case_id", chunk)
        .order("date", { ascending: true })
        .order("id", { ascending: true })
        .range(from, from + POSTGREST_PAGE_SIZE - 1);
      if (error) throw error;
      const page = (data ?? []) as unknown as Record<string, unknown>[];
      for (const r of page) {
        const ev = eventFromRow(r);
        if (!hasGoogleCalendarSync(ev)) continue;
        if (!caseById.has(ev.caseId)) continue;
        const list = byCase.get(ev.caseId);
        if (list) list.push(ev);
        else byCase.set(ev.caseId, [ev]);
      }
      if (page.length < POSTGREST_PAGE_SIZE) break;
      from += POSTGREST_PAGE_SIZE;
    }
  }

  const bundled = Array.from(byCase.entries()).map(([caseId, events]) => ({
    case: caseById.get(caseId)!,
    events,
  }));
  bundled.sort((a, b) => caseDisplayName(a.case).localeCompare(caseDisplayName(b.case)));
  return bundled;
}

export function subscribeEvents(
  supabase: SupabaseClient,
  caseId: string,
  cb: (events: CalendarEvent[]) => void
): Unsubscribe {
  const load = async () => {
    try {
      const list = await fetchEventsForCase(supabase, caseId);
      cb(list);
    } catch (e) {
      console.warn("[subscribeEvents]", e);
      cb([]);
    }
  };
  void load();
  const notify = debounceNotify(() => {
    void load();
  }, 750);
  const ch = supabase
    .channel(`case_events:${caseId}`)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "case_events", filter: `case_id=eq.${caseId}` },
      () => {
        notify();
      }
    )
    .subscribe();
  return () => {
    notify.cancel();
    void supabase.removeChannel(ch);
  };
}

export async function createCase(
  supabase: SupabaseClient,
  ownerId: string,
  input: Omit<
    Case,
    "id" | "ownerId" | "createdAt" | "updatedAt" | "assignedContactIds" | "status"
  > & {
    assignedContactIds?: string[];
    responsibleAttorneyContactId?: string | null;
    eventAttorneyContactId?: string | null;
  }
): Promise<string> {
  const cn = input.caseNumber?.trim();
  if (cn) {
    const existing = await findCaseByCaseNumber(supabase, cn);
    if (existing) {
      const num = existing.caseNumber?.trim() || existing.causeNumber?.trim() || cn;
      throw new Error(`Case number ${num} already exists (${caseDisplayName(existing)}).`);
    }
  }

  const now = Date.now();
  const clientFirst = input.clientFirstName?.trim() || null;
  const clientLast = input.clientLastName?.trim() || null;
  const clientName = resolvedCaseClientName({
    clientName: input.clientName,
    clientFirstName: clientFirst,
    clientLastName: clientLast,
  });
  if (!clientName) {
    throw new Error("Client name is required.");
  }

  const row = clean({
    user_id: ownerId,
    name: input.name.trim(),
    client_name: clientName,
    client_first_name: clientFirst,
    client_last_name: clientLast,
    client_phone: input.clientPhone?.trim() || null,
    client_email: input.clientEmail?.trim() || null,
    client_street_address: input.clientStreetAddress?.trim() || null,
    client_city: input.clientCity?.trim() || null,
    client_state: input.clientState?.trim() || null,
    client_zip: input.clientZip?.trim() || null,
    client_country: input.clientCountry?.trim() || null,
    quo_contact_id: input.quoContactId?.trim() || null,
    case_number: input.caseNumber?.trim() || null,
    cause_number: input.causeNumber?.trim() || null,
    court: input.court?.trim() || null,
    date_of_incident: input.dateOfIncident?.trim() || null,
    date_of_birth: input.dateOfBirth?.trim() || null,
    notes: input.notes?.trim() || null,
    case_type: input.caseType?.trim() || null,
    preferred_language: input.preferredLanguage?.trim() || null,
    secondary_language: input.secondaryLanguage?.trim() || null,
    status: "active" as const,
    document_url: input.documentUrl ?? null,
    document_file_name: input.documentFileName ?? null,
    assigned_contact_ids: (input.assignedContactIds ?? []).filter(Boolean),
    responsible_attorney_contact_id: input.responsibleAttorneyContactId?.trim() || null,
    event_attorney_contact_id: input.eventAttorneyContactId?.trim() || null,
    created_at: now,
    updated_at: now,
  });
  const { data, error } = await supabase.from("cases").insert(row).select("id").single();
  if (error) throw error;
  invalidateFirmListCaches();
  return data.id as string;
}

export async function updateCase(
  supabase: SupabaseClient,
  caseId: string,
  patch: Partial<Omit<Case, "id" | "ownerId">>
): Promise<void> {
  const row: Record<string, unknown> = { updated_at: Date.now() };
  if (patch.name !== undefined) row.name = patch.name;
  if (patch.clientFirstName !== undefined) row.client_first_name = patch.clientFirstName;
  if (patch.clientLastName !== undefined) row.client_last_name = patch.clientLastName;
  if (patch.clientPhone !== undefined) row.client_phone = patch.clientPhone;
  if (patch.clientEmail !== undefined) row.client_email = patch.clientEmail?.trim() || null;
  if (patch.clientStreetAddress !== undefined)
    row.client_street_address = patch.clientStreetAddress?.trim() || null;
  if (patch.clientCity !== undefined) row.client_city = patch.clientCity?.trim() || null;
  if (patch.clientState !== undefined) row.client_state = patch.clientState?.trim() || null;
  if (patch.clientZip !== undefined) row.client_zip = patch.clientZip?.trim() || null;
  if (patch.clientCountry !== undefined) row.client_country = patch.clientCountry?.trim() || null;
  if (patch.quoContactId !== undefined) row.quo_contact_id = patch.quoContactId;

  if (
    patch.clientName !== undefined ||
    patch.clientFirstName !== undefined ||
    patch.clientLastName !== undefined
  ) {
    type CaseClientNameRow = {
      client_name: string;
      client_first_name: string | null;
      client_last_name: string | null;
    };
    let existing: CaseClientNameRow | null = null;
    if (patch.clientFirstName !== undefined || patch.clientLastName !== undefined) {
      const { data, error: fetchErr } = await supabase
        .from("cases")
        .select("client_name, client_first_name, client_last_name")
        .eq("id", caseId)
        .maybeSingle();
      if (fetchErr) throw fetchErr;
      existing = (data as CaseClientNameRow | null) ?? null;
    }
    row.client_name = resolvedCaseClientName({
      clientName: patch.clientName ?? existing?.client_name,
      clientFirstName: patch.clientFirstName ?? existing?.client_first_name,
      clientLastName: patch.clientLastName ?? existing?.client_last_name,
    });
  }

  if (patch.caseNumber !== undefined) row.case_number = patch.caseNumber;
  if (patch.causeNumber !== undefined) row.cause_number = patch.causeNumber;
  if (patch.court !== undefined) row.court = patch.court;
  if (patch.dateOfIncident !== undefined) row.date_of_incident = patch.dateOfIncident;
  if (patch.dateOfBirth !== undefined) row.date_of_birth = patch.dateOfBirth;
  if (patch.notes !== undefined) row.notes = patch.notes;
  if (patch.caseType !== undefined) row.case_type = patch.caseType;
  if (patch.preferredLanguage !== undefined) row.preferred_language = patch.preferredLanguage;
  if (patch.secondaryLanguage !== undefined) {
    row.secondary_language = patch.secondaryLanguage?.trim() || null;
  }
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.documentUrl !== undefined) row.document_url = patch.documentUrl;
  if (patch.documentFileName !== undefined) row.document_file_name = patch.documentFileName;
  if (patch.assignedContactIds !== undefined)
    row.assigned_contact_ids = patch.assignedContactIds.filter(Boolean);
  if (patch.responsibleAttorneyContactId !== undefined)
    row.responsible_attorney_contact_id = patch.responsibleAttorneyContactId?.trim() || null;
  if (patch.eventAttorneyContactId !== undefined)
    row.event_attorney_contact_id = patch.eventAttorneyContactId?.trim() || null;
  const { error } = await supabase.from("cases").update(row).eq("id", caseId);
  if (error) throw error;
  invalidateFirmListCaches();
}

export async function deleteCaseCascade(
  supabase: SupabaseClient,
  caseId: string
): Promise<void> {
  const { error } = await supabase.from("cases").delete().eq("id", caseId);
  if (error) throw error;
}

export async function setEventsForCase(
  supabase: SupabaseClient,
  caseId: string,
  ownerId: string,
  events: CalendarEvent[]
): Promise<void> {
  if (!events.length) return;
  const rows = events.map((e) => eventToRow({ ...e, caseId, ownerId }, ownerId));
  const { error } = await supabase.from("case_events").upsert(rows, { onConflict: "id" });
  if (error) throw new Error(formatSupabaseWriteError("case_events upsert", error));
}

export async function saveEvent(
  supabase: SupabaseClient,
  caseId: string,
  event: CalendarEvent
): Promise<void> {
  const row = eventToRow(
    { ...event, caseId, updatedAt: Date.now() },
    event.ownerId
  );
  const { error } = await supabase.from("case_events").upsert(row, { onConflict: "id" });
  if (error) throw new Error(formatSupabaseWriteError("case_events save", error));
}

export async function clearEventGoogleCalendarFields(
  supabase: SupabaseClient,
  caseId: string,
  eventId: string
): Promise<void> {
  const { error } = await supabase
    .from("case_events")
    .update({
      google_event_id: null,
      google_calendar_event_ids_by_email: null,
      google_host_calendar_id: null,
      updated_at: Date.now(),
    })
    .eq("id", eventId)
    .eq("case_id", caseId);
  if (error) throw error;
}

export async function deleteEvent(
  supabase: SupabaseClient,
  caseId: string,
  eventId: string
): Promise<void> {
  const { error } = await supabase
    .from("case_events")
    .delete()
    .eq("id", eventId)
    .eq("case_id", caseId);
  if (error) throw error;
}

/* ── Contacts ─────────────────────────────────────────────────────── */

/** All firm contacts (`userId` unused). */
export async function fetchContactsForUser(
  supabase: SupabaseClient,
  _userId: string
): Promise<Contact[]> {
  const { data, error } = await supabase
    .from("contacts")
    .select("*")
    .order("name");
  if (error) throw error;
  return (data ?? []).map((r) => contactFromRow(r as Record<string, unknown>));
}

export function subscribeContacts(
  supabase: SupabaseClient,
  _userId: string,
  cb: (contacts: Contact[]) => void
): Unsubscribe {
  const load = async () => {
    try {
      const list = await fetchContactsForUser(supabase, _userId);
      cb(list);
    } catch (e) {
      console.warn("[subscribeContacts]", e);
      cb([]);
    }
  };
  void load();
  const lane =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `r${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const ch = supabase
    .channel(`contacts:firm:${lane}`)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "contacts" },
      () => {
        void load();
      }
    )
    .subscribe();
  return () => {
    void supabase.removeChannel(ch);
  };
}

export async function addContact(
  supabase: SupabaseClient,
  ownerId: string,
  input: Omit<Contact, "id" | "ownerId" | "createdAt" | "updatedAt">
): Promise<string> {
  const now = Date.now();
  const roles =
    input.roles?.length && input.roles.includes(input.role)
      ? input.roles
      : [input.role, ...(input.roles ?? [])].filter(Boolean);
  const row = clean({
    user_id: ownerId,
    name: input.name.trim(),
    email: input.email.trim(),
    role: input.role,
    roles: [...new Set(roles)],
    team_calendar_scope: input.teamCalendarScope ?? "assigned_cases",
    available_for_new_cases: input.availableForNewCases !== false,
    created_at: now,
    updated_at: now,
  });
  const { data, error } = await supabase.from("contacts").insert(row).select("id").single();
  if (error) throw error;
  return data.id as string;
}

export async function updateContact(
  supabase: SupabaseClient,
  contactId: string,
  patch: Partial<Omit<Contact, "id" | "ownerId">>
): Promise<void> {
  const row: Record<string, unknown> = { updated_at: Date.now() };
  if (patch.name !== undefined) row.name = patch.name;
  if (patch.email !== undefined) row.email = patch.email;
  if (patch.role !== undefined) row.role = patch.role;
  if (patch.roles !== undefined) {
    const roles = patch.roles.length
      ? patch.roles
      : patch.role
        ? [patch.role]
        : [];
    row.roles = roles;
    if (patch.role === undefined && roles[0]) row.role = roles[0];
  }
  if (patch.teamCalendarScope !== undefined)
    row.team_calendar_scope = patch.teamCalendarScope;
  if (patch.availableForNewCases !== undefined)
    row.available_for_new_cases = patch.availableForNewCases;
  const { error } = await supabase.from("contacts").update(row).eq("id", contactId);
  if (error) throw error;
}

export async function deleteContact(
  supabase: SupabaseClient,
  contactId: string
): Promise<void> {
  const { error } = await supabase.from("contacts").delete().eq("id", contactId);
  if (error) throw error;
}

/* ── Activity ─────────────────────────────────────────────────────── */

export async function logActivity(
  supabase: SupabaseClient,
  userId: string,
  entry: Omit<ActivityEntry, "id" | "createdAt">
): Promise<void> {
  const row = clean({
    user_id: userId,
    case_id: entry.caseId ?? null,
    case_name: entry.caseName ?? null,
    action: entry.action,
    description: entry.description,
    user_email: entry.userEmail,
    created_at: Date.now(),
  });
  const { error } = await supabase.from("activity_log").insert(row);
  if (error) throw error;

  if (entry.caseId?.trim() && typeof window !== "undefined") {
    void notifySlackForActivity(supabase, entry);
  }
}

async function notifySlackForActivity(
  supabase: SupabaseClient,
  entry: Omit<ActivityEntry, "id" | "createdAt">
): Promise<void> {
  try {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) return;
    await fetch("/api/slack/activity", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        caseId: entry.caseId,
        caseName: entry.caseName,
        action: entry.action,
        description: entry.description,
        userEmail: entry.userEmail,
      }),
    });
  } catch (e) {
    console.warn("[logActivity] Slack notify failed", e);
  }
}

/** Firm-wide activity feed (`userId` unused). */
export async function fetchActivity(
  supabase: SupabaseClient,
  _userId: string,
  max: number
): Promise<ActivityEntry[]> {
  const { data, error } = await supabase
    .from("activity_log")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(max);
  if (error) throw error;
  return (data ?? []).map((r) => activityFromRow(r as Record<string, unknown>));
}

export function subscribeActivity(
  supabase: SupabaseClient,
  _userId: string,
  max: number,
  cb: (entries: ActivityEntry[]) => void
): Unsubscribe {
  const load = async () => {
    try {
      const list = await fetchActivity(supabase, _userId, max);
      cb(list);
    } catch (e) {
      console.warn("[subscribeActivity]", e);
      cb([]);
    }
  };
  void load();
  const lane =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `r${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const ch = supabase
    .channel(`activity:firm:${lane}`)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "activity_log" },
      () => {
        void load();
      }
    )
    .subscribe();
  return () => {
    void supabase.removeChannel(ch);
  };
}

/* ── Bulk ─────────────────────────────────────────────────────────── */

/** Firm-wide: set `completed` on events by id (chunked for PostgREST). */
export async function markEventsCompleted(
  supabase: SupabaseClient,
  eventIds: string[]
): Promise<void> {
  if (!eventIds.length) return;
  const now = Date.now();
  for (let i = 0; i < eventIds.length; i += CASE_IDS_IN_CHUNK) {
    const chunk = eventIds.slice(i, i + CASE_IDS_IN_CHUNK);
    const { error } = await supabase
      .from("case_events")
      .update({ completed: true, updated_at: now })
      .in("id", chunk)
      .eq("completed", false);
    if (error) throw new Error(formatSupabaseWriteError("case_events mark completed", error));
  }
}

export async function bulkDeleteEvents(
  supabase: SupabaseClient,
  caseId: string,
  eventIds: string[]
): Promise<void> {
  if (!eventIds.length) return;
  const { error } = await supabase
    .from("case_events")
    .delete()
    .eq("case_id", caseId)
    .in("id", eventIds);
  if (error) throw error;
}

export async function bulkRescheduleEvents(
  supabase: SupabaseClient,
  caseId: string,
  eventIds: string[],
  shiftDays: number
): Promise<void> {
  if (!eventIds.length) return;
  const { data: rows, error: fetchErr } = await supabase
    .from("case_events")
    .select("id,date,deadline_end_date")
    .eq("case_id", caseId)
    .in("id", eventIds);
  if (fetchErr) throw fetchErr;
  const now = Date.now();
  for (const r of rows ?? []) {
    const oldDate = new Date(`${r.date as string}T00:00:00`);
    oldDate.setDate(oldDate.getDate() + shiftDays);
    const newDate = oldDate.toISOString().slice(0, 10);
    let newDeadline: string | null = null;
    const de = r.deadline_end_date as string | null | undefined;
    if (de && String(de).trim()) {
      const oldEnd = new Date(`${String(de).trim().slice(0, 10)}T00:00:00`);
      oldEnd.setDate(oldEnd.getDate() + shiftDays);
      newDeadline = oldEnd.toISOString().slice(0, 10);
    }
    if (newDeadline && newDeadline <= newDate) newDeadline = null;
    const { error } = await supabase
      .from("case_events")
      .update({ date: newDate, deadline_end_date: newDeadline, updated_at: now })
      .eq("id", r.id)
      .eq("case_id", caseId);
    if (error) throw error;
  }
}
