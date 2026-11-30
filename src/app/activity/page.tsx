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
import { CALENDAR_TIMEZONE } from "@/lib/event-factory";
import { EVENT_KIND_FILTER_OPTIONS, eventKindDisplayLabel } from "@/lib/one-off-events";
import type { Contact, EventKind } from "@/lib/types";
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
  Spinner,
} from "@/components/ui";

type CreatedPreset = "today" | "7d" | "30d" | "custom";

const CREATED_PRESETS: { value: CreatedPreset; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "custom", label: "Custom" },
];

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
  try {
    return format(parseISO(date), "EEE, MMM d, yyyy");
  } catch {
    return date;
  }
}

function formatCreatedAt(ms: number): string {
  try {
    return format(new Date(ms), "MMM d, yyyy · h:mm a");
  } catch {
    return "";
  }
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
  const [creatorEmails, setCreatorEmails] = useState<string[]>([]);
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
      const list = await fetchEventsCreatedBetween(
        supabase,
        createdRange.fromMs,
        createdRange.toMs,
        { eventKinds: eventKindFilters }
      );
      setRows(list);
    } catch (e) {
      console.warn("[activity] load", e);
      setLoadError(e instanceof Error ? e.message : "Could not load recently scheduled events");
      setRows([]);
    } finally {
      setRefreshing(false);
    }
  }, [user, supabaseReady, createdRange.fromMs, createdRange.toMs, eventKindFilters]);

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
    return rows.filter(({ event, case: c }) => {
      if (creators.size) {
        const email = event.createdByEmail?.trim().toLowerCase() ?? "";
        if (!creators.has(email)) return false;
      }
      if (!q) return true;
      const hay = [
        event.title,
        event.eventKind ?? "",
        eventKindDisplayLabel(event.eventKind) ?? "",
        event.createdByEmail ?? "",
        c.name,
        c.clientName,
      ]
        .join("\n")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [rows, search, creatorEmails]);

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
    <PageWrapper>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-text lg:text-3xl">
            Recently scheduled
          </h1>
          <p className="mt-1 text-sm text-text-muted">
            Events sorted by when they were created in DocketFlow — not by the event date on the
            calendar.
          </p>
        </div>
        <Button variant="secondary" onClick={() => void loadRows()} disabled={refreshing}>
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      </div>

      <div className="mt-4 space-y-3">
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

        <div className="grid gap-3 md:grid-cols-3">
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
            label="Event type"
            options={eventKindOptions}
            selectedIds={eventKindFilters}
            onChange={(ids) => setEventKindFilters(ids as EventKind[])}
            placeholder="All types"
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
      </div>

      <p className="mt-4 text-sm text-text-muted">
        {refreshing ? (
          <span className="inline-flex items-center gap-2">
            <Spinner className="h-4 w-4" /> Loading…
          </span>
        ) : (
          <>
            {filtered.length} event{filtered.length !== 1 ? "s" : ""} · {createdRange.label}
            {creatorEmails.length ? ` · ${creatorEmails.length} creator filter` : ""}
            {eventKindFilters.length ? ` · ${eventKindFilters.length} type filter` : ""}
          </>
        )}
      </p>

      {loadError && (
        <p className="mt-2 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger">
          {loadError}
        </p>
      )}

      <div className="mt-4 space-y-2">
        {!refreshing && filtered.length === 0 ? (
          <EmptyState
            title="No events in this window"
            description="Try a wider created range, or clear the creator / type filters."
          />
        ) : (
          filtered.map(({ event, case: c }) => {
            const kindLabel = eventKindDisplayLabel(event.eventKind);
            return (
              <Card key={event.id}>
                <CardBody className="!px-4 !py-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/cases/${c.id}`}
                          prefetch={false}
                          className="font-medium text-text hover:text-primary"
                        >
                          {event.title}
                        </Link>
                        {kindLabel && <Badge>{kindLabel}</Badge>}
                        {event.completed && <Badge variant="other">Completed</Badge>}
                      </div>
                      <p className="mt-0.5 text-sm text-text-muted">
                        <Link
                          href={`/cases/${c.id}`}
                          prefetch={false}
                          className="text-primary hover:underline"
                        >
                          {c.name}
                        </Link>
                        {c.clientName && c.clientName !== c.name && (
                          <span> · {c.clientName}</span>
                        )}
                        <span className="text-text-dim"> · Event date </span>
                        {formatEventWhen(event.date, event.startDateTime)}
                      </p>
                    </div>
                    <div className="text-right text-xs text-text-dim">
                      <p>
                        Created by{" "}
                        <span className="font-medium text-text-secondary">
                          {creatorLabel(event.createdByEmail)}
                        </span>
                      </p>
                      <p title={formatCreatedAt(event.createdAt)}>
                        {formatDistanceToNow(event.createdAt, { addSuffix: true })}
                      </p>
                      <p className="text-text-dim">{formatCreatedAt(event.createdAt)}</p>
                    </div>
                  </div>
                </CardBody>
              </Card>
            );
          })
        )}
      </div>
    </PageWrapper>
  );
}
