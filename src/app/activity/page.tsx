"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { format, formatDistanceToNow, parseISO, subDays } from "date-fns";
import { useAuth } from "@/context/AuthContext";
import { isSupabaseConfigured } from "@/lib/supabase/config";
import { getBrowserSupabase } from "@/lib/supabase/singleton";
import {
  fetchEventsCreatedBetween,
  subscribeContacts,
  type EventWithCaseRow,
} from "@/lib/supabase/repo";
import { caseMatchesAssignedRole } from "@/lib/case-assigned-filter";
import {
  contactByIdMap,
  inferParalegalContactId,
  inferResponsibleAttorneyContactId,
} from "@/lib/case-attorneys";
import { hasContactRole } from "@/lib/contact-roles";
import { CALENDAR_TIMEZONE } from "@/lib/event-factory";
import {
  isLitigationScheduledEvent,
  nonLitigationLabel,
  litigationFamilyFromEvent,
  LITIGATION_FAMILY_LABELS,
  titleLooksLikeHold,
  type LitigationFamily,
} from "@/lib/litigation-scheduled";
import { EVENT_KIND_FILTER_OPTIONS, eventKindDisplayLabel } from "@/lib/one-off-events";
import type { Contact, EventKind } from "@/lib/types";
import { FilterMultiSelect } from "@/components/FilterMultiSelect";
import { PageSkeleton } from "@/components/PageSkeleton";
import { useHydrated } from "@/hooks/useHydrated";
import {
  Badge,
  Button,
  EmptyState,
  Input,
  Label,
  PageWrapper,
  Spinner,
} from "@/components/ui";

type CreatedPreset = "today" | "7d" | "30d" | "custom";
type ScopeFilter = "litigation" | "all";
type LitigationFamilyFilter = "all" | LitigationFamily;

const LITIGATION_FAMILY_FILTERS: { value: LitigationFamilyFilter; label: string }[] = [
  { value: "all", label: "All lit" },
  { value: "deposition", label: "Depositions" },
  { value: "mediation", label: "Mediations" },
  { value: "hearing", label: "Hearings" },
  { value: "trial", label: "Trials" },
];

const CREATED_PRESETS: { value: CreatedPreset; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "custom", label: "Custom" },
];

const SCOPE_OPTIONS: { value: ScopeFilter; label: string }[] = [
  { value: "litigation", label: "Litigation (Depo / Mediation / Hearing / Trial)" },
  { value: "all", label: "All events" },
];

const FAMILY_BADGE: Record<LitigationFamily, "discovery" | "mediation" | "motions" | "trial"> = {
  deposition: "discovery",
  mediation: "mediation",
  hearing: "motions",
  trial: "trial",
};

function todayLocalYmd(): string {
  return format(new Date(), "yyyy-MM-dd");
}

function localDayStartMs(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(y!, m! - 1, d!, 0, 0, 0, 0).getTime();
}

function localDayEndMs(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(y!, m! - 1, d!, 23, 59, 59, 999).getTime();
}

function creatorLabel(email: string | null | undefined): string {
  const e = email?.trim();
  if (!e) return "Unknown";
  return e.split("@")[0] || e;
}

function formatEventWhen(date: string, startDateTime?: string | null): string {
  if (startDateTime) {
    try {
      const d = new Date(startDateTime);
      if (!Number.isNaN(d.getTime())) {
        return d.toLocaleString(undefined, {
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
  try {
    return format(parseISO(date), "MMM d, yyyy");
  } catch {
    return date;
  }
}

function formatCreatedAt(ms: number): string {
  try {
    return format(new Date(ms), "MMM d · h:mm a");
  } catch {
    return "";
  }
}

function typeLabel(event: EventWithCaseRow["event"]): string {
  const notLit = nonLitigationLabel(event);
  if (notLit) return notLit;
  const family = litigationFamilyFromEvent(event);
  if (family) return LITIGATION_FAMILY_LABELS[family];
  return eventKindDisplayLabel(event.eventKind) ?? "Other";
}

export default function RecentlyScheduledPage() {
  const router = useRouter();
  const hydrated = useHydrated();
  const { user, loading, supabaseReady } = useAuth();
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [rows, setRows] = useState<EventWithCaseRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [preset, setPreset] = useState<CreatedPreset>("7d");
  const [customStart, setCustomStart] = useState(() =>
    format(subDays(new Date(), 6), "yyyy-MM-dd")
  );
  const [customEnd, setCustomEnd] = useState(() => todayLocalYmd());
  const [scope, setScope] = useState<ScopeFilter>("litigation");
  const [litigationFamilyFilter, setLitigationFamilyFilter] =
    useState<LitigationFamilyFilter>("all");
  const [includeHolds, setIncludeHolds] = useState(false);
  const [creatorEmails, setCreatorEmails] = useState<string[]>([]);
  const [attorneyFilterIds, setAttorneyFilterIds] = useState<string[]>([]);
  const [eventKindFilters, setEventKindFilters] = useState<EventKind[]>([]);
  const [search, setSearch] = useState("");

  const createdRange = useMemo(() => {
    const today = todayLocalYmd();
    if (preset === "today") {
      return { fromMs: localDayStartMs(today), toMs: localDayEndMs(today), label: "Today" };
    }
    if (preset === "7d") {
      const start = format(subDays(new Date(), 6), "yyyy-MM-dd");
      return {
        fromMs: localDayStartMs(start),
        toMs: localDayEndMs(today),
        label: "Last 7 days",
      };
    }
    if (preset === "30d") {
      const start = format(subDays(new Date(), 29), "yyyy-MM-dd");
      return {
        fromMs: localDayStartMs(start),
        toMs: localDayEndMs(today),
        label: "Last 30 days",
      };
    }
    const start = customStart <= customEnd ? customStart : customEnd;
    const end = customEnd >= customStart ? customEnd : customStart;
    return {
      fromMs: localDayStartMs(start),
      toMs: localDayEndMs(end),
      label: `${format(parseISO(start), "MMM d")} – ${format(parseISO(end), "MMM d")}`,
    };
  }, [preset, customStart, customEnd]);

  const loadRows = useCallback(async () => {
    if (!user || !supabaseReady) return;
    setRefreshing(true);
    setLoadError(null);
    try {
      const supabase = getBrowserSupabase();
      // Litigation scope uses title heuristics for other_event rows, so fetch the full window
      // and filter client-side unless the user picked explicit kinds.
      const list = await fetchEventsCreatedBetween(
        supabase,
        createdRange.fromMs,
        createdRange.toMs,
        {
          eventKinds:
            scope === "all" && eventKindFilters.length ? eventKindFilters : undefined,
        }
      );
      setRows(list);
    } catch (e) {
      console.warn("[activity] load", e);
      setLoadError(e instanceof Error ? e.message : "Could not load recently scheduled events");
      setRows([]);
    } finally {
      setRefreshing(false);
    }
  }, [user, supabaseReady, createdRange.fromMs, createdRange.toMs, scope, eventKindFilters]);

  useEffect(() => {
    if (!user || !supabaseReady) return;
    void loadRows();
  }, [user, supabaseReady, loadRows]);

  useEffect(() => {
    if (!user || !supabaseReady) return;
    const supabase = getBrowserSupabase();
    return subscribeContacts(supabase, user.id, setContacts);
  }, [user, supabaseReady]);

  useEffect(() => {
    if (!loading && !user) router.replace("/login");
  }, [loading, user, router]);

  const creatorOptions = useMemo(() => {
    const byEmail = new Map<string, string>();
    for (const c of contacts) {
      const email = c.email?.trim().toLowerCase();
      if (!email) continue;
      byEmail.set(email, c.name || creatorLabel(email));
    }
    for (const row of rows) {
      const email = row.event.createdByEmail?.trim().toLowerCase();
      if (!email || byEmail.has(email)) continue;
      byEmail.set(email, creatorLabel(email));
    }
    return [...byEmail.entries()]
      .map(([id, label]) => ({ id, label: `${label} (${id.split("@")[0]})` }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [contacts, rows]);

  const contactById = useMemo(() => contactByIdMap(contacts), [contacts]);

  const attorneyOptions = useMemo(
    () =>
      contacts
        .filter((c) => hasContactRole(c, "attorney"))
        .map((c) => ({ id: c.id, label: c.name }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [contacts]
  );

  const eventKindOptions = useMemo(
    () =>
      EVENT_KIND_FILTER_OPTIONS.filter((o) => o.value !== "").map((o) => ({
        id: o.value,
        label: o.label,
      })),
    []
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const creators = new Set(creatorEmails.map((e) => e.trim().toLowerCase()).filter(Boolean));
    const kinds = new Set(eventKindFilters);
    return rows.filter(({ event, case: c }) => {
      if (scope === "litigation" && !isLitigationScheduledEvent(event)) return false;
      if (scope === "litigation" && litigationFamilyFilter !== "all") {
        if (litigationFamilyFromEvent(event) !== litigationFamilyFilter) return false;
      }
      if (!includeHolds && titleLooksLikeHold(event.title)) return false;
      if (kinds.size && (!event.eventKind || !kinds.has(event.eventKind))) return false;
      if (creators.size) {
        const email = event.createdByEmail?.trim().toLowerCase() ?? "";
        if (!creators.has(email)) return false;
      }
      if (!caseMatchesAssignedRole(c, attorneyFilterIds, "attorney", contactById)) return false;
      if (!q) return true;
      const hay = [
        event.title,
        event.eventKind ?? "",
        typeLabel(event),
        event.createdByEmail ?? "",
        c.name,
        c.clientName,
      ]
        .join("\n")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [
    rows,
    search,
    creatorEmails,
    attorneyFilterIds,
    scope,
    litigationFamilyFilter,
    includeHolds,
    eventKindFilters,
    contactById,
  ]);

  const litCount = useMemo(
    () => filtered.filter(({ event }) => isLitigationScheduledEvent(event)).length,
    [filtered]
  );

  if (!hydrated) return <PageSkeleton />;

  if (!isSupabaseConfigured()) {
    return (
      <PageWrapper>
        <p className="text-text-muted">Configure Supabase to view recently scheduled events.</p>
      </PageWrapper>
    );
  }

  if (!user) return null;

  return (
    <PageWrapper className="!max-w-[1400px]">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-text lg:text-3xl">
            Recently scheduled
          </h1>
          <p className="mt-1 text-sm text-text-muted">
            Who scheduled what, by date created. Litigation view is depo / mediation / hearing /
            trial — reminders, prep, and deadlines are hidden. HOLD events are hidden unless you
            include them (then shaded).
          </p>
        </div>
        <Button variant="secondary" onClick={() => void loadRows()} disabled={refreshing}>
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      </div>

      <div className="mt-4 space-y-3">
        <div>
          <Label className="text-xs">Show</Label>
          <div
            className="mt-1 flex flex-wrap gap-1 rounded-lg border border-border bg-surface-alt p-0.5"
            role="group"
            aria-label="Event scope"
          >
            {SCOPE_OPTIONS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={scope === value}
                onClick={() => {
                  setScope(value);
                  if (value === "litigation") setEventKindFilters([]);
                  else setLitigationFamilyFilter("all");
                }}
                className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                  scope === value
                    ? "bg-white text-text shadow-sm"
                    : "text-text-muted hover:text-text"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {scope === "litigation" && (
            <div
              className="mt-2 flex flex-wrap gap-1 rounded-lg border border-border bg-surface-alt p-0.5"
              role="group"
              aria-label="Litigation type"
            >
              {LITIGATION_FAMILY_FILTERS.map(({ value, label }) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={litigationFamilyFilter === value}
                  onClick={() => setLitigationFamilyFilter(value)}
                  className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                    litigationFamilyFilter === value
                      ? "bg-white text-text shadow-sm"
                      : "text-text-muted hover:text-text"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div>
          <Label className="text-xs">Created</Label>
          <div
            className="mt-1 flex flex-wrap gap-1 rounded-lg border border-border bg-surface-alt p-0.5"
            role="group"
            aria-label="Created time range"
          >
            {CREATED_PRESETS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={preset === value}
                onClick={() => setPreset(value)}
                className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                  preset === value
                    ? "bg-white text-text shadow-sm"
                    : "text-text-muted hover:text-text"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {preset === "custom" && (
          <div className="grid max-w-md grid-cols-2 gap-3">
            <div>
              <Label className="text-xs">From</Label>
              <Input
                type="date"
                className="mt-1"
                value={customStart}
                onChange={(e) => {
                  const v = e.target.value;
                  if (!v) return;
                  setCustomStart(v);
                  if (v > customEnd) setCustomEnd(v);
                }}
              />
            </div>
            <div>
              <Label className="text-xs">To</Label>
              <Input
                type="date"
                className="mt-1"
                value={customEnd}
                onChange={(e) => {
                  const v = e.target.value;
                  if (!v) return;
                  setCustomEnd(v < customStart ? customStart : v);
                }}
              />
            </div>
          </div>
        )}

        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-4">
          <FilterMultiSelect
            compact
            label="Created by"
            options={creatorOptions}
            selectedIds={creatorEmails}
            onChange={setCreatorEmails}
            placeholder="Anyone"
          />
          <FilterMultiSelect
            compact
            label="Attorney"
            options={attorneyOptions}
            selectedIds={attorneyFilterIds}
            onChange={setAttorneyFilterIds}
            placeholder="All attorneys"
          />
          <FilterMultiSelect
            compact
            label="Event type"
            options={eventKindOptions}
            selectedIds={eventKindFilters}
            onChange={(ids) => {
              setEventKindFilters(ids as EventKind[]);
              if (ids.length) setScope("all");
            }}
            placeholder={scope === "litigation" ? "Litigation kinds (auto)" : "All types"}
          />
          <div>
            <Label className="text-xs">Search</Label>
            <Input
              className="mt-1"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Title, case, creator…"
            />
          </div>
        </div>

        <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-text-secondary">
          <input
            type="checkbox"
            className="h-4 w-4 rounded border-border text-primary"
            checked={includeHolds}
            onChange={(e) => setIncludeHolds(e.target.checked)}
          />
          Include HOLD events
          <span className="text-xs text-text-muted">(hidden by default)</span>
        </label>
      </div>

      <p className="mt-4 text-sm text-text-muted">
        {refreshing ? (
          <span className="inline-flex items-center gap-2">
            <Spinner className="h-4 w-4" /> Loading…
          </span>
        ) : (
          <>
            {filtered.length} event{filtered.length !== 1 ? "s" : ""} · {createdRange.label}
            {scope === "litigation" ? ` · ${litCount} litigation` : ""}
            {creatorEmails.length ? ` · ${creatorEmails.length} creator` : ""}
            {attorneyFilterIds.length ? ` · ${attorneyFilterIds.length} attorney` : ""}
            {includeHolds ? "" : " · HOLDs hidden"}
          </>
        )}
      </p>

      {loadError && (
        <p className="mt-2 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger">
          {loadError}
        </p>
      )}

      <div className="mt-4 overflow-x-auto rounded-xl border border-border bg-white shadow-sm">
        {!refreshing && filtered.length === 0 ? (
          <div className="p-6">
            <EmptyState
              title="No events in this window"
              description={
                scope === "litigation"
                  ? "No depositions, mediations, hearings, or trials were scheduled in this range (reminders, prep, and deadlines are excluded). Switch to All events or widen the dates."
                  : "Try a wider created range, or clear the creator / type filters."
              }
            />
          </div>
        ) : (
          <table className="min-w-full border-collapse text-left text-sm">
            <thead className="sticky top-0 z-10 bg-surface-alt text-xs font-semibold uppercase tracking-wide text-text-muted">
              <tr>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Created</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">By</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Type</th>
                <th className="min-w-[14rem] px-3 py-2.5 font-semibold">Event</th>
                <th className="min-w-[10rem] px-3 py-2.5 font-semibold">Case</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Attorney</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Paralegal</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Event date</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(({ event, case: c }) => {
                const family = litigationFamilyFromEvent(event);
                const lit = family != null;
                const hold = titleLooksLikeHold(event.title);
                const attId = inferResponsibleAttorneyContactId(
                  { responsibleAttorneyContactId: null, assignedContactIds: c.assignedContactIds },
                  contactById
                );
                const parId = inferParalegalContactId(
                  { assignedContactIds: c.assignedContactIds },
                  contactById
                );
                const att = attId ? contactById.get(attId) : undefined;
                const par = parId ? contactById.get(parId) : undefined;
                return (
                  <tr
                    key={event.id}
                    className={`border-t border-border/80 ${
                      hold
                        ? "bg-amber-50/90"
                        : lit
                          ? "bg-primary/[0.03]"
                          : "bg-white"
                    } hover:bg-surface-alt/80`}
                  >
                    <td className="whitespace-nowrap px-3 py-2.5 align-top text-text-secondary">
                      <div className="font-medium text-text">{formatCreatedAt(event.createdAt)}</div>
                      <div className="text-xs text-text-dim">
                        {formatDistanceToNow(event.createdAt, { addSuffix: true })}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 align-top font-medium text-text">
                      {creatorLabel(event.createdByEmail)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 align-top">
                      <div className="flex flex-wrap items-center gap-1">
                        {hold && <Badge variant="warning">Hold</Badge>}
                        {family ? (
                          <Badge variant={FAMILY_BADGE[family]}>
                            {LITIGATION_FAMILY_LABELS[family]}
                          </Badge>
                        ) : (
                          !hold && <span className="text-text-muted">{typeLabel(event)}</span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 align-top">
                      <Link
                        href={`/cases/${c.id}`}
                        prefetch={false}
                        className={`font-medium hover:underline ${
                          hold ? "text-amber-950" : lit ? "text-text" : "text-text-secondary"
                        }`}
                      >
                        {event.title}
                      </Link>
                      {event.completed && (
                        <span className="ml-2 text-xs text-text-dim">Completed</span>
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
                    <td className="whitespace-nowrap px-3 py-2.5 align-top font-medium text-text">
                      {att?.name ?? "—"}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 align-top text-text-secondary">
                      {par?.name ?? "—"}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 align-top text-text-secondary">
                      {formatEventWhen(event.date, event.startDateTime)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </PageWrapper>
  );
}
