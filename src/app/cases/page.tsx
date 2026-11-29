"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { addDays, format, parseISO } from "date-fns";
import { useAuth } from "@/context/AuthContext";
import { isSupabaseConfigured } from "@/lib/supabase/config";
import { getBrowserSupabase } from "@/lib/supabase/singleton";
import {
  caseMatchesAssignedRole,
  caseMatchesMissingAssignmentFilters,
  MISSING_ASSIGNMENT_FILTER_OPTIONS,
  type MissingAssignmentFilter,
} from "@/lib/case-assigned-filter";
import { hasContactRole } from "@/lib/contact-roles";
import {
  CASE_STAGE_FILTER_OPTIONS,
  caseMatchesStageFilters,
  caseStageFilterLabel,
  isTrackerPipelineActive,
  isTrackerPipelineClosed,
  type CaseTrackerPipeline,
} from "@/lib/case-tracker-pipeline";
import {
  fetchCaseEventListStats,
  fetchCaseTrackerPipelineByCaseIds,
  fetchCasesList,
  fetchLeanEventsForCaseFilters,
  subscribeCases,
  subscribeContacts,
  type CaseEventListStats,
} from "@/lib/supabase/repo";
import { EVENT_KIND_FILTER_OPTIONS } from "@/lib/one-off-events";
import type { CalendarEvent, Case, Contact, EventKind } from "@/lib/types";
import { deadlineInclusiveEndDate } from "@/lib/event-date-range";
import { FilterMultiSelect } from "@/components/FilterMultiSelect";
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
} from "@/components/ui";

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

const DEFAULT_SPAN_DAYS = 14;

function defaultEndFromStart(startYmd: string): string {
  return format(addDays(parseISO(startYmd), DEFAULT_SPAN_DAYS - 1), "yyyy-MM-dd");
}

function formatRangePill(start: string, end: string): string {
  return `${format(parseISO(start), "MMM d")} - ${format(parseISO(end), "MMM d")}`;
}

function eventInDateRange(ev: CalendarEvent, start: string, end: string): boolean {
  const last = deadlineInclusiveEndDate(ev);
  return ev.date <= end && last >= start;
}

function caseNumberSortKey(c: Case): number | null {
  const raw = (c.caseNumber ?? c.causeNumber ?? "").trim();
  if (!raw) return null;
  const digitsOnly = raw.replace(/\D+/g, "");
  if (!digitsOnly) return null;
  const n = Number.parseInt(digitsOnly, 10);
  return Number.isFinite(n) ? n : null;
}

function compareCasesByCaseNumber(a: Case, b: Case): number {
  const aNum = caseNumberSortKey(a);
  const bNum = caseNumberSortKey(b);
  if (aNum !== null && bNum !== null && aNum !== bNum) return aNum - bNum;
  if (aNum !== null && bNum === null) return -1;
  if (aNum === null && bNum !== null) return 1;

  const aRaw = (a.caseNumber ?? a.causeNumber ?? "").trim();
  const bRaw = (b.caseNumber ?? b.causeNumber ?? "").trim();
  const rawCmp = aRaw.localeCompare(bRaw, undefined, { numeric: true, sensitivity: "base" });
  if (rawCmp !== 0) return rawCmp;

  return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
}

type CaseStatusFilter = "active" | "closed" | "all";

const CASE_STATUS_FILTER_OPTIONS: { value: CaseStatusFilter; label: string }[] = [
  { value: "active", label: "Active" },
  { value: "closed", label: "Closed" },
  { value: "all", label: "All" },
];

function caseMatchesPipelineStatusFilter(
  pipeline: CaseTrackerPipeline | undefined,
  filter: CaseStatusFilter
): boolean {
  if (filter === "all") return true;
  if (filter === "closed") return isTrackerPipelineClosed(pipeline);
  return isTrackerPipelineActive(pipeline);
}

export default function CasesListPage() {
  const router = useRouter();
  const hydrated = useHydrated();
  const { user, loading, supabaseReady } = useAuth();
  const [bundled, setBundled] = useState<Case[]>([]);
  const [eventStatsByCaseId, setEventStatsByCaseId] = useState<Map<string, CaseEventListStats>>(
    () => new Map()
  );
  const [filterEvents, setFilterEvents] = useState<CalendarEvent[] | null>(null);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [search, setSearch] = useState("");
  const [attorneyFilterIds, setAttorneyFilterIds] = useState<string[]>([]);
  const [paralegalFilterIds, setParalegalFilterIds] = useState<string[]>([]);
  const [legalAssistantFilterIds, setLegalAssistantFilterIds] = useState<string[]>([]);
  const [missingAssignmentFilters, setMissingAssignmentFilters] = useState<
    MissingAssignmentFilter[]
  >([]);
  const [eventKindFilters, setEventKindFilters] = useState<EventKind[]>([]);
  const [stageFilters, setStageFilters] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState<CaseStatusFilter>("active");
  const [pipelineByCaseId, setPipelineByCaseId] = useState<Map<string, CaseTrackerPipeline>>(
    () => new Map()
  );
  const [showFiltersDrawer, setShowFiltersDrawer] = useState(false);
  const [showDateModal, setShowDateModal] = useState(false);

  const [timelineStart, setTimelineStart] = useState(() => todayIso());
  const [timelineEnd, setTimelineEnd] = useState(() => defaultEndFromStart(todayIso()));
  const [useEventDateFilter, setUseEventDateFilter] = useState(false);

  const cases = bundled;
  const eventsByCaseId = useMemo(() => {
    const m = new Map<string, CalendarEvent[]>();
    if (!filterEvents) return m;
    for (const e of filterEvents) {
      const list = m.get(e.caseId);
      if (list) list.push(e);
      else m.set(e.caseId, [e]);
    }
    return m;
  }, [filterEvents]);

  const needsEventFilterRows = eventKindFilters.length > 0 || useEventDateFilter;
  const needsEventFilterRowsRef = useRef(needsEventFilterRows);
  needsEventFilterRowsRef.current = needsEventFilterRows;

  const loadBundled = useCallback(async () => {
    if (!user?.id) return;
    try {
      const supabase = getBrowserSupabase();
      const today = todayIso();
      const [caseRows, stats] = await Promise.all([
        fetchCasesList(supabase, user.id),
        fetchCaseEventListStats(supabase, today),
      ]);
      setBundled(caseRows);
      setEventStatsByCaseId(stats);
      try {
        const pipeline = await fetchCaseTrackerPipelineByCaseIds(
          supabase,
          caseRows.map((r) => r.id)
        );
        setPipelineByCaseId(pipeline);
      } catch (e) {
        console.warn("[cases] fetchCaseTrackerPipeline", e);
        setPipelineByCaseId(new Map());
      }
      if (needsEventFilterRowsRef.current) {
        try {
          const rows = await fetchLeanEventsForCaseFilters(supabase);
          setFilterEvents(rows);
        } catch (e) {
          console.warn("[cases] fetchLeanEventsForCaseFilters", e);
        }
      }
    } catch (e) {
      console.warn("[cases] loadBundled", e);
    }
  }, [user?.id]);

  const loadFilterEvents = useCallback(async () => {
    if (!user?.id) return;
    try {
      const supabase = getBrowserSupabase();
      const rows = await fetchLeanEventsForCaseFilters(supabase);
      setFilterEvents(rows);
    } catch (e) {
      console.warn("[cases] fetchLeanEventsForCaseFilters", e);
      setFilterEvents([]);
    }
  }, [user?.id]);

  const loadBundledRef = useRef(loadBundled);
  loadBundledRef.current = loadBundled;
  const loadInFlightRef = useRef(false);
  const loadQueuedRef = useRef(false);
  const lastVisibleFetchRef = useRef(0);

  const requestLoadBundled = useCallback(() => {
    if (loadInFlightRef.current) {
      loadQueuedRef.current = true;
      return;
    }
    loadInFlightRef.current = true;
    void (async () => {
      try {
        await loadBundledRef.current();
      } finally {
        loadInFlightRef.current = false;
        if (loadQueuedRef.current) {
          loadQueuedRef.current = false;
          requestLoadBundled();
        }
      }
    })();
  }, []);

  useEffect(() => {
    if (!supabaseReady || loading || !user) return;
    const supabase = getBrowserSupabase();
    requestLoadBundled();
    // Refresh on case row changes only — not on every firm-wide case_events write
    // (that path was flooding PostgREST while clicking around).
    const unsubCases = subscribeCases(supabase, user.id, requestLoadBundled);
    const unsubContacts = subscribeContacts(supabase, user.id, setContacts);
    return () => {
      unsubCases();
      unsubContacts();
    };
  }, [user, loading, supabaseReady, requestLoadBundled]);

  useEffect(() => {
    if (!needsEventFilterRows) {
      setFilterEvents(null);
      return;
    }
    if (!supabaseReady || loading || !user) return;
    void loadFilterEvents();
  }, [needsEventFilterRows, supabaseReady, loading, user, loadFilterEvents]);

  /** Refetch when returning to the tab (Realtime may be off or delayed). */
  useEffect(() => {
    if (!supabaseReady || loading || !user) return;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastVisibleFetchRef.current < 45_000) return;
      lastVisibleFetchRef.current = now;
      requestLoadBundled();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [supabaseReady, loading, user, requestLoadBundled]);

  useEffect(() => {
    if (!loading && supabaseReady && !user) router.replace("/login");
  }, [user, loading, supabaseReady, router]);

  const contactById = useMemo(() => {
    const m = new Map<string, Contact>();
    for (const ct of contacts) m.set(ct.id, ct);
    return m;
  }, [contacts]);

  const attorneys = useMemo(
    () => contacts.filter((ct) => hasContactRole(ct, "attorney")).sort((a, b) => a.name.localeCompare(b.name)),
    [contacts]
  );
  const paralegals = useMemo(
    () => contacts.filter((ct) => hasContactRole(ct, "paralegal")).sort((a, b) => a.name.localeCompare(b.name)),
    [contacts]
  );
  const legalAssistants = useMemo(
    () =>
      contacts
        .filter((ct) => hasContactRole(ct, "legal_assistant"))
        .sort((a, b) => a.name.localeCompare(b.name)),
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

  const resetDateFilter = () => {
    const s = todayIso();
    setTimelineStart(s);
    setTimelineEnd(defaultEndFromStart(s));
    setUseEventDateFilter(false);
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    // Search looks across every case; Active/Closed (and stage) only apply when search is empty.
    let list = q
      ? cases
      : cases.filter((c) =>
          caseMatchesPipelineStatusFilter(pipelineByCaseId.get(c.id), statusFilter)
        );
    if (!q) {
      list = list.filter((c) =>
        caseMatchesStageFilters(pipelineByCaseId.get(c.id), stageFilters)
      );
    }
    list = list.filter((c) => caseMatchesAssignedRole(c, attorneyFilterIds, "attorney", contactById));
    list = list.filter((c) => caseMatchesAssignedRole(c, paralegalFilterIds, "paralegal", contactById));
    list = list.filter((c) =>
      caseMatchesAssignedRole(c, legalAssistantFilterIds, "legal_assistant", contactById)
    );
    list = list.filter((c) =>
      caseMatchesMissingAssignmentFilters(c, missingAssignmentFilters, contactById)
    );
    if (eventKindFilters.length && filterEvents) {
      list = list.filter((c) => {
        const evs = eventsByCaseId.get(c.id) ?? [];
        return evs.some((e) => eventKindFilters.includes((e.eventKind ?? "other_event") as EventKind));
      });
    }
    if (useEventDateFilter && filterEvents) {
      list = list.filter((c) => {
        const evs = eventsByCaseId.get(c.id) ?? [];
        return evs.some((e) => eventInDateRange(e, timelineStart, timelineEnd));
      });
    }
    if (q) {
      list = list.filter((c) => {
        const assignBits = c.assignedContactIds
          .map((id) => {
            const ct = contactById.get(id);
            return ct ? `${ct.name} ${ct.email} ${ct.role}` : "";
          })
          .join(" ");
        const hay = [
          c.name,
          c.clientName,
          c.clientFirstName ?? "",
          c.clientLastName ?? "",
          c.caseNumber ?? "",
          c.causeNumber ?? "",
          c.notes ?? "",
          assignBits,
        ]
          .join("\n")
          .toLowerCase();
        return hay.includes(q);
      });
    }
    return [...list].sort(compareCasesByCaseNumber);
  }, [
    cases,
    pipelineByCaseId,
    statusFilter,
    stageFilters,
    search,
    attorneyFilterIds,
    paralegalFilterIds,
    legalAssistantFilterIds,
    missingAssignmentFilters,
    eventKindFilters,
    contactById,
    eventsByCaseId,
    filterEvents,
    useEventDateFilter,
    timelineStart,
    timelineEnd,
  ]);

  const pipelineActiveCount = useMemo(
    () => cases.filter((c) => isTrackerPipelineActive(pipelineByCaseId.get(c.id))).length,
    [cases, pipelineByCaseId]
  );
  const pipelineClosedCount = useMemo(
    () => cases.filter((c) => isTrackerPipelineClosed(pipelineByCaseId.get(c.id))).length,
    [cases, pipelineByCaseId]
  );

  const activeFilterCount =
    (statusFilter !== "active" ? 1 : 0) +
    (stageFilters.length ? 1 : 0) +
    (attorneyFilterIds.length ? 1 : 0) +
    (paralegalFilterIds.length ? 1 : 0) +
    (legalAssistantFilterIds.length ? 1 : 0) +
    (missingAssignmentFilters.length ? 1 : 0) +
    (eventKindFilters.length ? 1 : 0) +
    (useEventDateFilter ? 1 : 0);

  function clearAllFilters() {
    setStatusFilter("active");
    setStageFilters([]);
    setAttorneyFilterIds([]);
    setParalegalFilterIds([]);
    setLegalAssistantFilterIds([]);
    setMissingAssignmentFilters([]);
    setEventKindFilters([]);
    resetDateFilter();
  }

  const hasNonDefaultStatusFilter = statusFilter !== "active";

  const hasFilters = Boolean(
    hasNonDefaultStatusFilter ||
      stageFilters.length ||
      attorneyFilterIds.length ||
      paralegalFilterIds.length ||
      legalAssistantFilterIds.length ||
      missingAssignmentFilters.length ||
      search.trim() ||
      eventKindFilters.length ||
      useEventDateFilter
  );

  const hasSecondaryFilters = Boolean(
    stageFilters.length ||
      attorneyFilterIds.length ||
      paralegalFilterIds.length ||
      legalAssistantFilterIds.length ||
      missingAssignmentFilters.length ||
      search.trim() ||
      eventKindFilters.length ||
      useEventDateFilter
  );

  const casesSubtitle = search.trim()
    ? `${filtered.length} match${filtered.length !== 1 ? "es" : ""} · searching all cases`
    : hasSecondaryFilters
      ? `${filtered.length} shown · ${cases.length} total`
      : statusFilter === "active"
        ? `${filtered.length} active case${filtered.length !== 1 ? "s" : ""}`
        : statusFilter === "closed"
          ? `${filtered.length} closed case${filtered.length !== 1 ? "s" : ""}`
          : `${cases.length} case${cases.length !== 1 ? "s" : ""} (${pipelineActiveCount} active · ${pipelineClosedCount} closed)`;

  if (!hydrated) return <PageSkeleton />;

  if (!isSupabaseConfigured()) {
    return (
      <PageWrapper>
        <p className="text-text-muted">Configure Supabase to view cases.</p>
      </PageWrapper>
    );
  }

  if (!user) return null;

  return (
    <PageWrapper>
      <h1 className="text-2xl font-semibold tracking-tight text-text lg:text-3xl">Cases</h1>
      <p className="mt-1 text-sm text-text-muted">
        {casesSubtitle}
        {useEventDateFilter && (
          <span className="text-text-dim">
            {" "}
            · With an event in {formatRangePill(timelineStart, timelineEnd)}
          </span>
        )}
      </p>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Input
          className="min-w-72 flex-1"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search all cases (title, case #, client…)"
        />
        <button
          type="button"
          onClick={() => setShowDateModal(true)}
          className="rounded-xl border border-border bg-white px-3 py-2 text-sm font-medium shadow-sm transition hover:border-primary/40"
        >
          {useEventDateFilter ? formatRangePill(timelineStart, timelineEnd) : "All dates"}
        </button>
        <Button variant="secondary" onClick={() => setShowFiltersDrawer(true)}>
          Filters{activeFilterCount ? ` (${activeFilterCount})` : ""}
        </Button>
        <Link href="/cases/new">
          <Button variant="pink">+ New Case</Button>
        </Link>
      </div>

      {Boolean(
        hasNonDefaultStatusFilter ||
          stageFilters.length ||
          attorneyFilterIds.length ||
          paralegalFilterIds.length ||
          legalAssistantFilterIds.length ||
          missingAssignmentFilters.length ||
          eventKindFilters.length ||
          useEventDateFilter
      ) && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {hasNonDefaultStatusFilter && (
            <button
              type="button"
              onClick={() => setStatusFilter("active")}
              className="rounded-full bg-surface-alt px-2.5 py-1 text-xs text-text"
            >
              {statusFilter === "closed" ? "Closed" : "All statuses"} ×
            </button>
          )}
          {stageFilters.map((stage) => (
            <button
              key={`stage-${stage}`}
              type="button"
              onClick={() => setStageFilters((prev) => prev.filter((x) => x !== stage))}
              className="rounded-full bg-surface-alt px-2.5 py-1 text-xs text-text"
            >
              {stage} ×
            </button>
          ))}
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
          {missingAssignmentFilters.map((id) => (
            <button
              key={`missing-${id}`}
              type="button"
              onClick={() =>
                setMissingAssignmentFilters((prev) => prev.filter((x) => x !== id))
              }
              className="rounded-full bg-surface-alt px-2.5 py-1 text-xs text-text"
            >
              {(MISSING_ASSIGNMENT_FILTER_OPTIONS.find((o) => o.id === id)?.label ?? id)} ×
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
          {useEventDateFilter && (
            <button
              type="button"
              onClick={resetDateFilter}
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
                <h3 className="text-base font-semibold text-text">Event date range</h3>
                <button
                  type="button"
                  className="text-xs font-medium text-primary hover:underline"
                  onClick={resetDateFilter}
                >
                  Clear filter
                </button>
              </div>
              <p className="text-xs text-text-muted">
                Show only cases that have at least one event with a date in this range. Leave cleared to list all
                cases (other filters still apply).
              </p>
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
                      setUseEventDateFilter(true);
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
                      setUseEventDateFilter(true);
                    }}
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="secondary" onClick={() => setShowDateModal(false)}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={() => {
                    setUseEventDateFilter(true);
                    setShowDateModal(false);
                  }}
                >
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
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
            <div className="space-y-4">
              <section className="space-y-2.5">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">
                  Case
                </p>
                <div>
                  <Label className="text-xs">Pipeline status</Label>
                  <div
                    className="mt-1 flex rounded-lg border border-border bg-surface-alt p-0.5"
                    role="group"
                    aria-label="Pipeline status"
                  >
                    {CASE_STATUS_FILTER_OPTIONS.map(({ value, label }) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={statusFilter === value}
                        onClick={() => setStatusFilter(value)}
                        className={`flex-1 rounded-md px-2.5 py-1.5 text-sm font-medium transition ${
                          statusFilter === value
                            ? "bg-white text-text shadow-sm"
                            : "text-text-muted hover:text-text"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <FilterMultiSelect
                  compact
                  label="Case stage"
                  options={CASE_STAGE_FILTER_OPTIONS}
                  selectedIds={stageFilters}
                  onChange={setStageFilters}
                  placeholder="Select stages"
                />
              </section>

              <section className="space-y-2.5">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">
                  People
                </p>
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
                <div>
                  <Label className="text-xs">Missing assignments</Label>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {MISSING_ASSIGNMENT_FILTER_OPTIONS.map((opt) => {
                      const on = missingAssignmentFilters.includes(opt.id);
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={on}
                          onClick={() =>
                            setMissingAssignmentFilters((prev) =>
                              on ? prev.filter((x) => x !== opt.id) : [...prev, opt.id]
                            )
                          }
                          className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                            on
                              ? "border-primary bg-primary/10 text-primary"
                              : "border-border bg-white text-text-muted hover:border-primary/40 hover:text-text"
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </section>

              <section className="space-y-2.5">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">
                  Events
                </p>
                <FilterMultiSelect
                  compact
                  label="Event types"
                  options={eventKindCheckboxOptions}
                  selectedIds={eventKindFilters}
                  onChange={(ids) => setEventKindFilters(ids as EventKind[])}
                  placeholder="Select event types"
                />
                <div>
                  <Label className="text-xs">Event date range</Label>
                  <button
                    type="button"
                    onClick={() => setShowDateModal(true)}
                    className="mt-1 w-full rounded-lg border border-border bg-white px-2.5 py-1.5 text-left text-sm shadow-sm transition hover:border-primary/40"
                  >
                    {useEventDateFilter
                      ? formatRangePill(timelineStart, timelineEnd)
                      : "All dates — tap to filter"}
                  </button>
                </div>
              </section>
            </div>
          </div>
          <div className="shrink-0 border-t border-border px-4 py-3">
            <Button type="button" className="w-full" onClick={() => setShowFiltersDrawer(false)}>
              Done
            </Button>
          </div>
        </aside>
      </div>

      {cases.length === 0 ? (
        <div className="mt-10">
          <EmptyState
            title="No cases yet"
            description="Create your first case to start extracting deadlines."
            action={
              <Link href="/cases/new">
                <Button>Create a case</Button>
              </Link>
            }
          />
        </div>
      ) : (
        <>
          {filtered.length === 0 ? (
            <p className="mt-6 text-center text-sm text-text-muted">
              {search.trim()
                ? `No cases match your search.`
                : hasFilters
                  ? "No cases match these filters."
                  : "No cases match your filters."}
            </p>
          ) : (
            <Card className="mt-6">
              <div className="divide-y divide-border">
                {filtered.map((c) => {
                  const stats = eventStatsByCaseId.get(c.id);
                  const evCount = stats?.eventCount ?? 0;
                  const overdueCount = stats?.overdueCount ?? 0;
                  const isArchived = c.status === "archived";
                  const pipeline = pipelineByCaseId.get(c.id);
                  const stageLabel = caseStageFilterLabel(pipeline);
                  return (
                    <Link
                      key={c.id}
                      href={`/cases/${c.id}`}
                      prefetch={false}
                      aria-label={isArchived ? `${c.name} — archived case` : undefined}
                      className={`flex flex-col gap-1.5 px-6 py-4 transition-colors sm:flex-row sm:items-center sm:justify-between ${
                        isArchived
                          ? "border-l-[5px] border-warning bg-warning-light/25 hover:bg-warning-light/40"
                          : "hover:bg-surface-alt"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <p className="truncate text-sm font-semibold text-text">{c.name}</p>
                          {isArchived && (
                            <span className="shrink-0 rounded-md border border-warning/50 bg-warning-light px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-warning">
                              Archived
                            </span>
                          )}
                        </div>
                        <p className="truncate text-sm text-text-muted">{c.clientName}</p>
                        {(c.caseNumber || c.causeNumber) && (
                          <p className="mt-0.5 truncate text-xs text-text-dim">
                            {c.caseNumber && <span>Case #{c.caseNumber}</span>}
                            {c.caseNumber && c.causeNumber && c.caseNumber !== c.causeNumber && (
                              <span> · </span>
                            )}
                            {c.causeNumber && c.caseNumber !== c.causeNumber && (
                              <span>Cause {c.causeNumber}</span>
                            )}
                          </p>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-3">
                        <span className="rounded-full bg-surface-alt px-2.5 py-0.5 text-xs font-medium tabular-nums text-text-secondary">
                          {evCount} event{evCount !== 1 ? "s" : ""}
                        </span>
                        {overdueCount > 0 && (
                          <Badge variant="danger">
                            {overdueCount} overdue
                          </Badge>
                        )}
                        {stageLabel && (
                          <Badge variant="default">{stageLabel}</Badge>
                        )}
                        {c.status === "active" ? (
                          <Badge variant="success">active</Badge>
                        ) : (
                          <Badge variant="warning" className="text-[11px] font-bold uppercase tracking-wide">
                            archived
                          </Badge>
                        )}
                        <svg
                          className="h-4 w-4 text-text-dim"
                          fill="none"
                          viewBox="0 0 24 24"
                          strokeWidth={1.5}
                          stroke="currentColor"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M8.25 4.5l7.5 7.5-7.5 7.5"
                          />
                        </svg>
                      </div>
                    </Link>
                  );
                })}
              </div>
            </Card>
          )}
        </>
      )}
    </PageWrapper>
  );
}
