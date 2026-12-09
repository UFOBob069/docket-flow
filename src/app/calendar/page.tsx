"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { addDays, differenceInCalendarDays, endOfMonth, format, parseISO, startOfMonth } from "date-fns";
import { useAuth } from "@/context/AuthContext";
import { isSupabaseConfigured } from "@/lib/supabase/config";
import { getBrowserSupabase } from "@/lib/supabase/singleton";
import {
  fetchCasesForUser,
  fetchEventsInDateRange,
  subscribeContacts,
  type EventWithCaseRow,
} from "@/lib/supabase/repo";
import { isGoogleIcsMirrorEvent } from "@/lib/calendar-event-origin";
import { compareEventsBySchedule } from "@/lib/event-schedule";
import { CALENDAR_TIMEZONE } from "@/lib/event-factory";
import { caseMatchesAssignedRole } from "@/lib/case-assigned-filter";
import { hasContactRole } from "@/lib/contact-roles";
import {
  isLitigationScheduledEvent,
  nonLitigationLabel,
  litigationFamilyFromEvent,
  LITIGATION_FAMILY_LABELS,
  titleLooksLikeHold,
  type LitigationFamily,
} from "@/lib/litigation-scheduled";
import { EVENT_KIND_FILTER_OPTIONS, eventKindDisplayLabel } from "@/lib/one-off-events";
import type { CalendarEvent, Case, Contact, EventKind } from "@/lib/types";
import { AddCalendarEventModal } from "@/components/AddCalendarEventModal";
import { FilterMultiSelect } from "@/components/FilterMultiSelect";
import { MonthlyEventCalendar } from "@/components/MonthlyEventCalendar";
import { PageSkeleton } from "@/components/PageSkeleton";
import { useHydrated } from "@/hooks/useHydrated";
import {
  Badge,
  Button,
  Card,
  CardBody,
  EmptyState,
  Input,
  Label,
  PageWrapper,
  Spinner,
} from "@/components/ui";

type EventScopeFilter = "litigation" | "all";
type LitigationFamilyFilter = "all" | LitigationFamily;

const SCOPE_OPTIONS: { value: EventScopeFilter; label: string }[] = [
  { value: "litigation", label: "All litigation" },
  { value: "all", label: "All events" },
];

const LITIGATION_FAMILY_FILTERS: { value: LitigationFamilyFilter; label: string }[] = [
  { value: "all", label: "All lit" },
  { value: "deposition", label: "Depositions" },
  { value: "mediation", label: "Mediations" },
  { value: "hearing", label: "Hearings" },
  { value: "trial", label: "Trials" },
];

const FAMILY_BADGE: Record<LitigationFamily, "discovery" | "mediation" | "motions" | "trial"> = {
  deposition: "discovery",
  mediation: "mediation",
  hearing: "motions",
  trial: "trial",
};

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function formatWhen(e: CalendarEvent): string {
  if (e.startDateTime) {
    try {
      const d = new Date(e.startDateTime);
      if (!Number.isNaN(d.getTime())) {
        return d.toLocaleString(undefined, {
          weekday: "short",
          month: "short",
          day: "numeric",
          year: "numeric",
          hour: "numeric",
          minute: "2-digit",
          timeZone: CALENDAR_TIMEZONE,
        });
      }
    } catch {
      /* fall through */
    }
  }
  if (!e.startDateTime && e.deadlineEndDate && e.deadlineEndDate.trim() > e.date) {
    try {
      return `${format(parseISO(e.date), "EEE, MMM d")} – ${format(parseISO(e.deadlineEndDate), "EEE, MMM d, yyyy")}`;
    } catch {
      /* fall through */
    }
  }
  return format(parseISO(e.date), "EEE, MMM d, yyyy");
}

function eventLastDay(e: CalendarEvent): string {
  return !e.startDateTime && e.deadlineEndDate && e.deadlineEndDate > e.date ? e.deadlineEndDate : e.date;
}

function typeLabel(e: CalendarEvent): string {
  const notLit = nonLitigationLabel(e);
  if (notLit) return notLit;
  const family = litigationFamilyFromEvent(e);
  if (family) return LITIGATION_FAMILY_LABELS[family];
  return eventKindDisplayLabel(e.eventKind) ?? e.category ?? "Other";
}

const DEFAULT_TIMELINE_SPAN_DAYS = 14;

function defaultTimelineEndFromStart(startYmd: string): string {
  return format(addDays(parseISO(startYmd), DEFAULT_TIMELINE_SPAN_DAYS - 1), "yyyy-MM-dd");
}

type CalendarViewMode = "timeline" | "month";

function formatRangePill(start: string, end: string): string {
  return `${format(parseISO(start), "MMM d")} - ${format(parseISO(end), "MMM d")}`;
}

export default function CalendarPage() {
  const router = useRouter();
  const hydrated = useHydrated();
  const { user, loading, supabaseReady, idToken } = useAuth();
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [activeCasesForPicker, setActiveCasesForPicker] = useState<Case[]>([]);
  const [showAddEvent, setShowAddEvent] = useState(false);
  const [rows, setRows] = useState<EventWithCaseRow[]>([]);
  const [timelineStart, setTimelineStart] = useState(() => todayIso());
  const [timelineEnd, setTimelineEnd] = useState(() => defaultTimelineEndFromStart(todayIso()));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [search, setSearch] = useState("");
  const [eventScope, setEventScope] = useState<EventScopeFilter>("litigation");
  const [litigationFamilyFilter, setLitigationFamilyFilter] = useState<LitigationFamilyFilter>("all");
  const [includeHolds, setIncludeHolds] = useState(false);
  const [attorneyFilterIds, setAttorneyFilterIds] = useState<string[]>([]);
  const [paralegalFilterIds, setParalegalFilterIds] = useState<string[]>([]);
  const [legalAssistantFilterIds, setLegalAssistantFilterIds] = useState<string[]>([]);
  const [eventKindFilters, setEventKindFilters] = useState<EventKind[]>([]);
  const [showFiltersDrawer, setShowFiltersDrawer] = useState(false);
  const [showDateModal, setShowDateModal] = useState(false);
  const [viewMode, setViewMode] = useState<CalendarViewMode>("timeline");
  const [monthCursor, setMonthCursor] = useState(() => format(new Date(), "yyyy-MM"));

  const { rangeStart, rangeEnd } = useMemo(() => {
    if (viewMode === "month") {
      const start = startOfMonth(parseISO(`${monthCursor}-01`));
      const end = endOfMonth(start);
      return { rangeStart: format(start, "yyyy-MM-dd"), rangeEnd: format(end, "yyyy-MM-dd") };
    }
    return { rangeStart: timelineStart, rangeEnd: timelineEnd };
  }, [viewMode, monthCursor, timelineStart, timelineEnd]);

  const resetTimelineToDefault = useCallback(() => {
    const s = todayIso();
    setTimelineStart(s);
    setTimelineEnd(defaultTimelineEndFromStart(s));
  }, []);

  const timelineDayCount =
    viewMode === "timeline"
      ? differenceInCalendarDays(parseISO(timelineEnd), parseISO(timelineStart)) + 1
      : 0;

  const hasCustomDateRange =
    timelineStart !== todayIso() || timelineEnd !== defaultTimelineEndFromStart(todayIso());

  useEffect(() => {
    if (!supabaseReady || loading || !user) return;
    const supabase = getBrowserSupabase();
    return subscribeContacts(supabase, user.id, setContacts);
  }, [user, loading, supabaseReady]);

  useEffect(() => {
    if (!loading && supabaseReady && !user) router.replace("/login");
  }, [user, loading, supabaseReady, router]);

  useEffect(() => {
    if (!supabaseReady || loading || !user) return;
    let cancelled = false;
    (async () => {
      try {
        const supabase = getBrowserSupabase();
        const cases = await fetchCasesForUser(supabase, user.id);
        const activeList = cases
          .filter((c) => c.status === "active")
          .sort((a, b) => a.name.localeCompare(b.name));
        if (!cancelled) setActiveCasesForPicker(activeList);
      } catch {
        if (!cancelled) setActiveCasesForPicker([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user, loading, supabaseReady]);

  const loadEventsForRange = useCallback(async () => {
    if (!supabaseReady || loading || !user) return;
    setRefreshing(true);
    setLoadError(null);
    try {
      const supabase = getBrowserSupabase();
      const list = await fetchEventsInDateRange(supabase, user.id, rangeStart, rangeEnd);
      setRows(list);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load events");
    } finally {
      setRefreshing(false);
    }
  }, [user, loading, supabaseReady, rangeStart, rangeEnd]);

  useEffect(() => {
    void loadEventsForRange();
  }, [loadEventsForRange]);

  const attorneys = useMemo(() => contacts.filter((c) => hasContactRole(c, "attorney")), [contacts]);
  const paralegals = useMemo(() => contacts.filter((c) => hasContactRole(c, "paralegal")), [contacts]);
  const legalAssistants = useMemo(
    () => contacts.filter((c) => hasContactRole(c, "legal_assistant")),
    [contacts]
  );

  const eventKindCheckboxOptions = useMemo(
    () =>
      EVENT_KIND_FILTER_OPTIONS.filter((o) => o.value !== "").map((o) => ({
        id: o.value,
        label: o.label,
      })),
    []
  );

  const contactById = useMemo(() => {
    const m = new Map<string, Contact>();
    for (const c of contacts) m.set(c.id, c);
    return m;
  }, [contacts]);

  const filteredSorted = useMemo(() => {
    const q = search.trim().toLowerCase();
    const localToday = format(new Date(), "yyyy-MM-dd");
    const list = rows.filter(({ event: e, case: c }) => {
      if (c.status !== "active") return false;
      if (!e.included || e.noiseFlag) return false;
      // Past events are usually auto-completed; keep them visible as history, hide completed upcoming ones.
      if (e.completed && eventLastDay(e) >= localToday) return false;
      if (eventScope === "litigation" && !isLitigationScheduledEvent(e)) return false;
      if (eventScope === "litigation" && litigationFamilyFilter !== "all") {
        if (litigationFamilyFromEvent(e) !== litigationFamilyFilter) return false;
      }
      if (!includeHolds && titleLooksLikeHold(e.title)) return false;
      if (!caseMatchesAssignedRole(c, attorneyFilterIds, "attorney", contactById)) return false;
      if (!caseMatchesAssignedRole(c, paralegalFilterIds, "paralegal", contactById)) return false;
      if (!caseMatchesAssignedRole(c, legalAssistantFilterIds, "legal_assistant", contactById))
        return false;
      if (
        eventKindFilters.length &&
        !eventKindFilters.includes((e.eventKind ?? "other_event") as EventKind)
      ) {
        return false;
      }
      if (!q) return true;
      const hay = [
        e.title,
        e.description,
        c.name,
        c.clientName,
        e.deponentOrSubject ?? "",
        e.externalAttendeesText ?? "",
        typeLabel(e),
      ]
        .join("\n")
        .toLowerCase();
      return hay.includes(q);
    });
    list.sort((a, b) => compareEventsBySchedule(a.event, b.event));
    return list;
  }, [
    rows,
    search,
    eventScope,
    litigationFamilyFilter,
    includeHolds,
    attorneyFilterIds,
    paralegalFilterIds,
    legalAssistantFilterIds,
    eventKindFilters,
    contactById,
  ]);

  const activeFilterCount =
    (eventScope !== "litigation" ? 1 : 0) +
    (eventScope === "litigation" && litigationFamilyFilter !== "all" ? 1 : 0) +
    (includeHolds ? 1 : 0) +
    (attorneyFilterIds.length ? 1 : 0) +
    (paralegalFilterIds.length ? 1 : 0) +
    (legalAssistantFilterIds.length ? 1 : 0) +
    (eventKindFilters.length ? 1 : 0) +
    (hasCustomDateRange ? 1 : 0);

  const attorneyOptions = useMemo(
    () => attorneys.map((c) => ({ id: c.id, label: c.name })),
    [attorneys]
  );
  const paralegalOptions = useMemo(
    () => paralegals.map((c) => ({ id: c.id, label: c.name })),
    [paralegals]
  );
  const legalAssistantOptions = useMemo(
    () => legalAssistants.map((c) => ({ id: c.id, label: c.name })),
    [legalAssistants]
  );

  function clearAllFilters() {
    setEventScope("litigation");
    setLitigationFamilyFilter("all");
    setIncludeHolds(false);
    setAttorneyFilterIds([]);
    setParalegalFilterIds([]);
    setLegalAssistantFilterIds([]);
    setEventKindFilters([]);
    resetTimelineToDefault();
  }

  const monthChips = useMemo(
    () =>
      filteredSorted.map(({ event: e, case: c }) => ({
        id: `${c.id}-${e.id}`,
        date: e.date,
        title: e.title,
        href: `/cases/${c.id}`,
        subtitle: c.clientName && c.clientName !== c.name ? `${c.name} · ${c.clientName}` : c.name,
        completed: e.completed,
      })),
    [filteredSorted]
  );

  if (!hydrated) return <PageSkeleton />;

  if (!isSupabaseConfigured()) {
    return (
      <PageWrapper>
        <p className="text-text-muted">Configure Supabase to use the calendar.</p>
      </PageWrapper>
    );
  }
  if (!user) return null;

  return (
    <PageWrapper className="!max-w-[1400px]">
      <h1 className="text-2xl font-semibold tracking-tight text-text lg:text-3xl">Calendar</h1>
      <p className="mt-1 text-sm text-text-muted">
        {viewMode === "month" ? (
          <>
            Month view ·{" "}
            <span className="font-medium text-text">
              {format(parseISO(`${monthCursor}-01`), "MMMM yyyy")}
            </span>{" "}
            <span className="text-text-dim">
              ({format(parseISO(rangeStart), "MMM d")} - {format(parseISO(rangeEnd), "MMM d, yyyy")})
            </span>
          </>
        ) : (
          <>
            Showing{" "}
            <span className="font-medium text-text">
              {format(parseISO(rangeStart), "MMM d, yyyy")} - {format(parseISO(rangeEnd), "MMM d, yyyy")}
            </span>
            <span className="text-text-dim">
              {" "}
              ({timelineDayCount} day{timelineDayCount !== 1 ? "s" : ""})
            </span>
          </>
        )}
        {eventScope === "litigation" && (
          <span className="text-text-dim">
            {" "}
            · Litigation = the actual depo / mediation / hearing / trial (no reminder, prep, deadline,
            “Announce Ready”, “Complete Mediation”, or pre-trial conference)
            {includeHolds ? "" : " · HOLD events hidden"}
          </span>
        )}
      </p>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Input
          className="min-w-72 flex-1"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search title, case, client..."
        />
        <button
          type="button"
          onClick={() => setShowDateModal(true)}
          className="rounded-xl border border-border bg-white px-3 py-2 text-sm font-medium shadow-sm transition hover:border-primary/40"
        >
          {formatRangePill(rangeStart, rangeEnd)}
        </button>
        <Button variant="secondary" onClick={() => setShowFiltersDrawer(true)}>
          Filters{activeFilterCount ? ` (${activeFilterCount})` : ""}
        </Button>
        {activeCasesForPicker.length > 0 && (
          <Button
            variant="secondary"
            onClick={() => setShowAddEvent(true)}
            disabled={!idToken}
          >
            Add calendar event
          </Button>
        )}
        <Link href="/cases/new">
          <Button variant="pink">+ New Case</Button>
        </Link>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <div
          className="inline-flex rounded-lg border border-border bg-surface-alt p-0.5"
          role="group"
          aria-label="Event scope"
        >
          {SCOPE_OPTIONS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={eventScope === value}
              onClick={() => {
                setEventScope(value);
                if (value === "litigation") setEventKindFilters([]);
                else setLitigationFamilyFilter("all");
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition sm:text-sm ${
                eventScope === value
                  ? "bg-white text-text shadow-sm"
                  : "text-text-muted hover:text-text"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        {eventScope === "litigation" ? (
          <div
            className="inline-flex flex-wrap rounded-lg border border-border bg-surface-alt p-0.5"
            role="group"
            aria-label="Litigation type"
          >
            {LITIGATION_FAMILY_FILTERS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={litigationFamilyFilter === value}
                onClick={() => setLitigationFamilyFilter(value)}
                className={`rounded-md px-2.5 py-1.5 text-xs font-semibold transition sm:text-sm ${
                  litigationFamilyFilter === value
                    ? "bg-white text-text shadow-sm"
                    : "text-text-muted hover:text-text"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
        <div className="inline-flex rounded-lg border border-border bg-surface-alt p-0.5">
          <button
            type="button"
            onClick={() => setViewMode("timeline")}
            className={`rounded-md px-3 py-1.5 text-xs font-semibold transition sm:text-sm ${
              viewMode === "timeline"
                ? "bg-primary text-white shadow-sm"
                : "text-text-muted hover:text-text"
            }`}
          >
            Timeline
          </button>
          <button
            type="button"
            onClick={() => setViewMode("month")}
            className={`rounded-md px-3 py-1.5 text-xs font-semibold transition sm:text-sm ${
              viewMode === "month"
                ? "bg-primary text-white shadow-sm"
                : "text-text-muted hover:text-text"
            }`}
          >
            Month
          </button>
        </div>
      </div>

      {Boolean(
        eventScope !== "litigation" ||
          includeHolds ||
          attorneyFilterIds.length ||
          paralegalFilterIds.length ||
          legalAssistantFilterIds.length ||
          eventKindFilters.length ||
          hasCustomDateRange
      ) && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {eventScope !== "litigation" && (
            <button
              type="button"
              onClick={() => setEventScope("litigation")}
              className="rounded-full bg-surface-alt px-2.5 py-1 text-xs text-text"
            >
              All events ×
            </button>
          )}
          {includeHolds && (
            <button
              type="button"
              onClick={() => setIncludeHolds(false)}
              className="rounded-full bg-amber-50 px-2.5 py-1 text-xs text-amber-900"
            >
              Including holds ×
            </button>
          )}
          {attorneyFilterIds.map((id) => (
            <button
              key={`att-${id}`}
              type="button"
              onClick={() => setAttorneyFilterIds((prev) => prev.filter((x) => x !== id))}
              className="rounded-full bg-surface-alt px-2.5 py-1 text-xs text-text"
            >
              {(contactById.get(id)?.name ?? id)} ×
            </button>
          ))}
          {paralegalFilterIds.map((id) => (
            <button
              key={`par-${id}`}
              type="button"
              onClick={() => setParalegalFilterIds((prev) => prev.filter((x) => x !== id))}
              className="rounded-full bg-surface-alt px-2.5 py-1 text-xs text-text"
            >
              {(contactById.get(id)?.name ?? id)} ×
            </button>
          ))}
          {legalAssistantFilterIds.map((id) => (
            <button
              key={`la-${id}`}
              type="button"
              onClick={() => setLegalAssistantFilterIds((prev) => prev.filter((x) => x !== id))}
              className="rounded-full bg-surface-alt px-2.5 py-1 text-xs text-text"
            >
              {(contactById.get(id)?.name ?? id)} ×
            </button>
          ))}
          {eventKindFilters.map((kind) => (
            <button
              key={`kind-${kind}`}
              type="button"
              onClick={() => setEventKindFilters((prev) => prev.filter((x) => x !== kind))}
              className="rounded-full bg-surface-alt px-2.5 py-1 text-xs text-text"
            >
              {(eventKindCheckboxOptions.find((o) => o.id === kind)?.label ?? kind)} ×
            </button>
          ))}
          {hasCustomDateRange && (
            <button
              type="button"
              onClick={resetTimelineToDefault}
              className="rounded-full bg-surface-alt px-2.5 py-1 text-xs text-text"
            >
              {formatRangePill(timelineStart, timelineEnd)} ×
            </button>
          )}
          <button
            type="button"
            onClick={clearAllFilters}
            className="text-xs font-medium text-primary hover:underline"
          >
            Clear all
          </button>
        </div>
      )}

      {showDateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <button
            type="button"
            className="absolute inset-0 bg-black/25"
            onClick={() => setShowDateModal(false)}
            aria-label="Close date picker"
          />
          <Card className="relative z-10 w-[min(92vw,420px)] rounded-2xl shadow-2xl">
            <CardBody className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-text">Date range</h3>
                <button
                  type="button"
                  className="text-xs font-medium text-primary hover:underline"
                  onClick={resetTimelineToDefault}
                >
                  Reset
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    ["Past 30 days", -30, -1],
                    ["Past 90 days", -90, -1],
                    ["Last 30 + next 30", -30, 30],
                    ["Next 30 days", 0, 29],
                  ] as const
                ).map(([label, fromOffset, toOffset]) => (
                  <button
                    key={label}
                    type="button"
                    className="rounded-full border border-border px-2.5 py-1 text-xs font-medium text-text-secondary hover:border-primary/40 hover:text-primary"
                    onClick={() => {
                      const now = new Date();
                      setTimelineStart(format(addDays(now, fromOffset), "yyyy-MM-dd"));
                      setTimelineEnd(format(addDays(now, toOffset), "yyyy-MM-dd"));
                      setViewMode("timeline");
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label>From</Label>
                  <Input
                    type="date"
                    className="mt-1.5"
                    value={timelineStart}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (!v) return;
                      setTimelineStart(v);
                      setTimelineEnd((end) => (end < v ? v : end));
                    }}
                  />
                </div>
                <div>
                  <Label>To</Label>
                  <Input
                    type="date"
                    className="mt-1.5"
                    value={timelineEnd}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (!v) return;
                      setTimelineEnd(v < timelineStart ? timelineStart : v);
                    }}
                  />
                </div>
              </div>
              <div className="flex justify-end">
                <Button type="button" onClick={() => setShowDateModal(false)}>
                  Apply
                </Button>
              </div>
            </CardBody>
          </Card>
        </div>
      )}

      <div
        className={`fixed inset-0 z-40 transition ${
          showFiltersDrawer ? "pointer-events-auto" : "pointer-events-none"
        }`}
      >
        <button
          type="button"
          className={`absolute inset-0 bg-black/20 transition-opacity ${
            showFiltersDrawer ? "opacity-100" : "opacity-0"
          }`}
          onClick={() => setShowFiltersDrawer(false)}
          aria-label="Close filters"
        />
        <aside
          className={`absolute right-0 top-0 flex h-full w-[min(92vw,400px)] flex-col border-l border-border bg-white shadow-2xl transition-transform duration-300 ${
            showFiltersDrawer ? "translate-x-0" : "translate-x-full"
          }`}
        >
          <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
            <h3 className="text-lg font-semibold text-text">Filters</h3>
            <button
              type="button"
              className="text-sm font-medium text-primary hover:underline"
              onClick={clearAllFilters}
            >
              Clear all
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3">
            <div>
              <Label className="text-xs">Show</Label>
              <div
                className="mt-1 flex rounded-lg border border-border bg-surface-alt p-0.5"
                role="group"
                aria-label="Event scope"
              >
                {SCOPE_OPTIONS.map(({ value, label }) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={eventScope === value}
                    onClick={() => {
                      setEventScope(value);
                      if (value === "litigation") setEventKindFilters([]);
                    }}
                    className={`flex-1 rounded-md px-2.5 py-1.5 text-sm font-medium transition ${
                      eventScope === value
                        ? "bg-white text-text shadow-sm"
                        : "text-text-muted hover:text-text"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <p className="mt-1 text-xs text-text-muted">
                Litigation = the actual depo / mediation / hearing / trial. Reminder, prep, deadline,
                Announce Ready, Complete Mediation, and pre-trial conference rows are hidden (they
                show under All events, labeled as not the event).
              </p>
            </div>
            <div>
              <Label className="text-xs">Holds</Label>
              <label className="mt-1 flex cursor-pointer items-start gap-2 rounded-lg border border-border bg-white px-3 py-2 text-sm shadow-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 rounded border-border text-primary"
                  checked={includeHolds}
                  onChange={(e) => setIncludeHolds(e.target.checked)}
                />
                <span>
                  <span className="font-medium text-text">Include HOLD events</span>
                  <span className="mt-0.5 block text-xs text-text-muted">
                    Off by default — placeholder holds stay hidden until you turn this on.
                  </span>
                </span>
              </label>
            </div>
            <FilterMultiSelect
              compact
              label="Attorneys"
              options={attorneyOptions}
              selectedIds={attorneyFilterIds}
              onChange={setAttorneyFilterIds}
              placeholder="Select attorneys"
            />
            <FilterMultiSelect
              compact
              label="Paralegals"
              options={paralegalOptions}
              selectedIds={paralegalFilterIds}
              onChange={setParalegalFilterIds}
              placeholder="Select paralegals"
            />
            <FilterMultiSelect
              compact
              label="Legal assistants"
              options={legalAssistantOptions}
              selectedIds={legalAssistantFilterIds}
              onChange={setLegalAssistantFilterIds}
              placeholder="Select legal assistants"
            />
            <FilterMultiSelect
              compact
              label="Event types"
              options={eventKindCheckboxOptions}
              selectedIds={eventKindFilters}
              onChange={(ids) => {
                setEventKindFilters(ids as EventKind[]);
                if (ids.length) setEventScope("all");
              }}
              placeholder={
                eventScope === "litigation" ? "Litigation kinds (auto)" : "Select event types"
              }
            />
            <div>
              <Label className="text-xs">Date range</Label>
              <button
                type="button"
                onClick={() => setShowDateModal(true)}
                className="mt-1 w-full rounded-lg border border-border bg-white px-2.5 py-1.5 text-left text-sm shadow-sm transition hover:border-primary/40"
              >
                {formatRangePill(timelineStart, timelineEnd)}
              </button>
            </div>
          </div>
          <div className="shrink-0 border-t border-border px-4 py-3">
            <Button type="button" className="w-full" onClick={() => setShowFiltersDrawer(false)}>
              Done
            </Button>
          </div>
        </aside>
      </div>

      {loadError && (
        <div className="mt-6 rounded-lg border border-danger/20 bg-danger-light px-4 py-3" role="alert">
          <p className="text-sm text-danger">{loadError}</p>
        </div>
      )}

      {refreshing && !loadError && (
        <div className="mt-6 flex items-center gap-3">
          <Spinner className="h-4 w-4" />
          <p className="text-sm text-text-muted">Loading events…</p>
        </div>
      )}

      <p className="mt-4 text-sm text-text-muted">
        {filteredSorted.length} event{filteredSorted.length !== 1 ? "s" : ""}
        {eventScope === "litigation" ? " · litigation" : ""}
        {viewMode === "timeline" ? " in this window" : " in this month"}
      </p>

      {viewMode === "month" ? (
        <div className="mt-4">
          <MonthlyEventCalendar month={monthCursor} chips={monthChips} onMonthChange={setMonthCursor} />
        </div>
      ) : !refreshing && filteredSorted.length === 0 && !loadError ? null : (
        <div className="mt-4 overflow-x-auto rounded-xl border border-border bg-white shadow-sm">
          <table className="min-w-full border-collapse text-left text-sm">
            <thead className="sticky top-0 z-10 bg-surface-alt text-xs font-semibold uppercase tracking-wide text-text-muted">
              <tr>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Event date</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Type</th>
                <th className="min-w-[14rem] px-3 py-2.5 font-semibold">Event</th>
                <th className="min-w-[10rem] px-3 py-2.5 font-semibold">Case</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Attorney</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Paralegal</th>
              </tr>
            </thead>
            <tbody>
              {filteredSorted.map(({ event: e, case: c }) => {
                const assign = c.assignedContactIds;
                const att = assign[0] ? contactById.get(assign[0]) : undefined;
                const par = assign[1] ? contactById.get(assign[1]) : undefined;
                const family = litigationFamilyFromEvent(e);
                const hold = titleLooksLikeHold(e.title);
                const lit = family != null;
                return (
                  <tr
                    key={`${c.id}-${e.id}`}
                    className={`border-t border-border/80 ${
                      hold
                        ? "bg-amber-50/90"
                        : lit
                          ? "bg-primary/[0.03]"
                          : "bg-white"
                    } ${e.completed ? "opacity-70" : ""} hover:bg-surface-alt/80`}
                  >
                    <td className="whitespace-nowrap px-3 py-2.5 align-top font-medium tabular-nums text-text">
                      {formatWhen(e)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 align-top">
                      <div className="flex flex-wrap items-center gap-1">
                        {hold && <Badge variant="warning">Hold</Badge>}
                        {family ? (
                          <Badge variant={FAMILY_BADGE[family]}>
                            {LITIGATION_FAMILY_LABELS[family]}
                          </Badge>
                        ) : nonLitigationLabel(e) ? (
                          <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-900">
                            {typeLabel(e)}
                          </span>
                        ) : (
                          !hold && <span className="text-text-muted">{typeLabel(e)}</span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 align-top">
                      <Link
                        href={`/cases/${c.id}`}
                        prefetch={false}
                        className={`font-medium hover:underline ${
                          hold ? "text-amber-950" : "text-text"
                        }`}
                      >
                        {e.title}
                      </Link>
                      {e.completed && (
                        <span className="ml-2 text-xs text-text-dim">Completed</span>
                      )}
                      {isGoogleIcsMirrorEvent(e) && (
                        <div className="mt-0.5 text-xs text-text-dim">Originally from Google</div>
                      )}
                      {e.zoomLink?.trim() && (
                        <div className="mt-0.5 truncate text-xs text-primary">{e.zoomLink.trim()}</div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 align-top">
                      <Link
                        href={`/cases/${c.id}`}
                        prefetch={false}
                        className="text-primary hover:underline"
                      >
                        {c.name}
                      </Link>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 align-top text-text-secondary">
                      {att?.name ?? "—"}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 align-top text-text-secondary">
                      {par?.name ?? "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {!refreshing && filteredSorted.length === 0 && !loadError && (
        <div className="mt-8">
          <EmptyState
            title={
              viewMode === "month"
                ? "No events this month"
                : eventScope === "litigation"
                  ? "No litigation events in this range"
                  : "No events in this range"
            }
            description={
              eventScope === "litigation"
                ? "No depositions, mediations, hearings, or trials in this window (reminders, prep, and deadlines are excluded). Switch to All events or widen the dates."
                : viewMode === "month"
                  ? "Try another month, clear filters, or add deadlines from a case."
                  : "Adjust filters, widen the date range, or add deadlines from a case."
            }
            action={
              viewMode === "timeline" ? (
                <div className="flex flex-wrap justify-center gap-2">
                  {eventScope === "litigation" && (
                    <Button variant="secondary" onClick={() => setEventScope("all")}>
                      Show all events
                    </Button>
                  )}
                  <Button variant="secondary" onClick={resetTimelineToDefault}>
                    Reset date range
                  </Button>
                </div>
              ) : (
                <Button variant="secondary" onClick={() => setMonthCursor(format(new Date(), "yyyy-MM"))}>
                  Jump to current month
                </Button>
              )
            }
          />
        </div>
      )}

      {user && (
        <AddCalendarEventModal
          open={showAddEvent}
          onClose={() => setShowAddEvent(false)}
          lockedCase={null}
          casePickerOptions={activeCasesForPicker}
          contacts={contacts}
          idToken={idToken}
          user={{ id: user.id, email: user.email }}
          onSaved={() => void loadEventsForRange()}
        />
      )}
    </PageWrapper>
  );
}
