"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAuth } from "@/context/AuthContext";
import { isGoogleIcsMirrorEvent } from "@/lib/calendar-event-origin";
import { postCalendarSync } from "@/lib/calendar-client";
import { googleCalendarDescription } from "@/lib/calendar-payload";
import { caseCalendarInviteContactIds, contactByIdMap } from "@/lib/case-attorneys";
import { caseDisplayName } from "@/lib/case-display";
import { mergeAttendeeEmailLists } from "@/lib/calendar-global-recipients";
import {
  applyMassRoleReassign,
  caseHasMassReassignFrom,
  contactsForMassReassignRole,
  type MassReassignRole,
} from "@/lib/mass-reassign";
import { isSupabaseConfigured } from "@/lib/supabase/config";
import { getBrowserSupabase } from "@/lib/supabase/singleton";
import {
  addContact,
  deleteContact,
  fetchCasesForContact,
  fetchEventsForCase,
  logActivity,
  subscribeContacts,
  updateCase,
  updateContact,
} from "@/lib/supabase/repo";
import {
  CONTACT_CAPABILITY_ROLES,
  contactRoleList,
  hasContactRole,
  withToggledContactRole,
} from "@/lib/contact-roles";
import type { Case, Contact, ContactRole, TeamCalendarScope } from "@/lib/types";
import { PageSkeleton } from "@/components/PageSkeleton";
import { useHydrated } from "@/hooks/useHydrated";
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Input,
  Label,
  PageHeader,
  PageWrapper,
  Select,
} from "@/components/ui";

const MASS_ROLES: { value: MassReassignRole; label: string }[] = [
  { value: "attorney", label: "Attorney (main / event)" },
  { value: "paralegal", label: "Paralegal" },
  { value: "legal_assistant", label: "Legal assistant" },
];

const roles: ContactRole[] = CONTACT_CAPABILITY_ROLES;

const roleLabel: Record<ContactRole, string> = {
  attorney: "Attorney",
  paralegal: "Paralegal",
  legal_assistant: "Legal Assistant",
  intake: "Intake",
  other: "Other",
};

const roleBadge: Record<ContactRole, "primary" | "success" | "pink" | "warning" | "default"> = {
  attorney: "primary",
  paralegal: "success",
  legal_assistant: "pink",
  intake: "warning",
  other: "default",
};

const calendarScopes: TeamCalendarScope[] = ["assigned_cases", "all_firm_events"];

const calendarScopeLabel: Record<TeamCalendarScope, string> = {
  assigned_cases: "Calendar: assigned cases only",
  all_firm_events: "Calendar: all firm events",
};

export default function ContactsPage() {
  const router = useRouter();
  const hydrated = useHydrated();
  const { user, loading, supabaseReady, idToken } = useAuth();
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<ContactRole>("paralegal");
  const [rolesChecked, setRolesChecked] = useState<ContactRole[]>(["paralegal"]);
  const [teamCalendarScope, setTeamCalendarScope] = useState<TeamCalendarScope>("assigned_cases");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const [massRole, setMassRole] = useState<MassReassignRole>("legal_assistant");
  const [massFromId, setMassFromId] = useState("");
  const [massToId, setMassToId] = useState("");
  const [massPreview, setMassPreview] = useState<Case[] | null>(null);
  const [massBusy, setMassBusy] = useState(false);
  const [massProgress, setMassProgress] = useState<string | null>(null);
  const [massResult, setMassResult] = useState<string | null>(null);
  const [massErr, setMassErr] = useState<string | null>(null);

  useEffect(() => {
    if (!supabaseReady || loading || !user) return;
    const supabase = getBrowserSupabase();
    const unsub = subscribeContacts(supabase, user.id, setContacts);
    return () => unsub();
  }, [user, loading, supabaseReady]);

  useEffect(() => {
    if (!loading && supabaseReady && !user) router.replace("/login");
  }, [user, loading, supabaseReady, router]);

  const sorted = useMemo(
    () => [...contacts].sort((a, b) => a.name.localeCompare(b.name)),
    [contacts]
  );

  const massRoleContacts = useMemo(
    () => contactsForMassReassignRole(contacts, massRole),
    [contacts, massRole]
  );

  const contactById = useMemo(() => contactByIdMap(contacts), [contacts]);

  useEffect(() => {
    setMassFromId("");
    setMassToId("");
    setMassPreview(null);
    setMassResult(null);
    setMassErr(null);
  }, [massRole]);

  if (!hydrated) return <PageSkeleton />;

  async function previewMassReassign() {
    if (!massFromId || !massToId) {
      setMassErr("Choose both From and To contacts.");
      return;
    }
    if (massFromId === massToId) {
      setMassErr("From and To must be different people.");
      return;
    }
    setMassErr(null);
    setMassResult(null);
    setMassBusy(true);
    setMassProgress("Finding cases…");
    try {
      const supabase = getBrowserSupabase();
      const cases = await fetchCasesForContact(supabase, massFromId, {
        activeOnly: true,
      });
      const matched = cases
        .filter((c) => caseHasMassReassignFrom(c, contactById, massRole, massFromId))
        .sort((a, b) => a.name.localeCompare(b.name));
      setMassPreview(matched);
      if (!matched.length) {
        setMassErr(
          `No active cases have that person as ${
            MASS_ROLES.find((r) => r.value === massRole)?.label ?? massRole
          }.`
        );
      }
    } catch (e) {
      setMassPreview(null);
      setMassErr(e instanceof Error ? e.message : "Could not load cases");
    } finally {
      setMassBusy(false);
      setMassProgress(null);
    }
  }

  async function runMassReassign() {
    if (!user || !massFromId || !massToId || !massPreview?.length) return;
    const fromName = contactById.get(massFromId)?.name ?? "From";
    const toName = contactById.get(massToId)?.name ?? "To";
    const roleLabelText = MASS_ROLES.find((r) => r.value === massRole)?.label ?? massRole;
    if (
      !window.confirm(
        `Reassign ${roleLabelText} from ${fromName} → ${toName} on ${massPreview.length} active case${
          massPreview.length === 1 ? "" : "s"
        }? Google Calendar invites will be updated on each case.`
      )
    ) {
      return;
    }

    setMassBusy(true);
    setMassErr(null);
    setMassResult(null);
    const supabase = getBrowserSupabase();
    let updated = 0;
    let googleUpdated = 0;
    let googleFailed = 0;
    const failures: string[] = [];

    try {
      for (let i = 0; i < massPreview.length; i++) {
        const c = massPreview[i]!;
        setMassProgress(`Updating ${i + 1} / ${massPreview.length}: ${c.name}`);
        const patch = applyMassRoleReassign(c, contacts, massRole, massFromId, massToId);
        if (!patch) continue;

        try {
          await updateCase(supabase, c.id, patch);
          updated += 1;
          try {
            await logActivity(supabase, user.id, {
              caseId: c.id,
              caseName: caseDisplayName(c),
              action: "contacts_reassigned",
              description: `Mass reassigned ${roleLabelText}: ${fromName} → ${toName}`,
              userEmail: user.email ?? "",
            });
          } catch {
            /* non-fatal */
          }

          void fetch(`/api/cases/${encodeURIComponent(c.id)}/sync-case-tracker-topic`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
            },
            body: JSON.stringify({ caseNumber: c.caseNumber ?? null }),
          }).catch(() => undefined);

          try {
            const events = await fetchEventsForCase(supabase, c.id);
            const withGoogle = events.filter(
              (ev) =>
                !isGoogleIcsMirrorEvent(ev) &&
                !ev.googleHostCalendarId &&
                (ev.googleEventId ||
                  (ev.googleCalendarEventIdsByEmail &&
                    Object.keys(ev.googleCalendarEventIdsByEmail).length > 0))
            );
            const attendeeEmails = mergeAttendeeEmailLists(
              caseCalendarInviteContactIds({
                assignedContactIds: patch.assignedContactIds,
                eventAttorneyContactId: patch.eventAttorneyContactId,
              })
                .map((id) => contactById.get(id)?.email ?? "")
                .filter(Boolean),
              contacts
                .filter((ct) => ct.teamCalendarScope === "all_firm_events")
                .map((ct) => ct.email)
            );
            if (withGoogle.length && attendeeEmails.length) {
              const res = await postCalendarSync(
                {
                  action: "reconcile_team",
                  caseName: caseDisplayName(c),
                  attendeeEmails,
                  events: withGoogle.map((ev) => ({
                    title: ev.title,
                    date: ev.date,
                    description: googleCalendarDescription(ev),
                    reminderMinutes: ev.remindersMinutes,
                    location: ev.zoomLink?.trim() ?? "",
                    scheduleKind: ev.scheduleKind,
                    ...(ev.startDateTime ? { startDateTime: ev.startDateTime } : {}),
                    ...(ev.endDateTime ? { endDateTime: ev.endDateTime } : {}),
                    ...(!ev.startDateTime
                      ? { deadlineEndDate: ev.deadlineEndDate ?? null }
                      : {}),
                    googleEventId: ev.googleEventId,
                    googleCalendarEventIdsByEmail: ev.googleCalendarEventIdsByEmail,
                    ...(ev.googleColorId !== undefined
                      ? { googleColorId: ev.googleColorId }
                      : {}),
                  })),
                },
                idToken
              );
              if (!res.ok) {
                googleFailed += 1;
                failures.push(`${c.name}: Google sync failed`);
              } else {
                googleUpdated += 1;
              }
            }
          } catch (e) {
            googleFailed += 1;
            failures.push(
              `${c.name}: ${e instanceof Error ? e.message : "Google sync failed"}`
            );
          }
        } catch (e) {
          failures.push(`${c.name}: ${e instanceof Error ? e.message : "update failed"}`);
        }
      }

      const bits = [
        `Updated ${updated} active case${updated === 1 ? "" : "s"} (${fromName} → ${toName}).`,
        `Google updated on ${googleUpdated}.`,
      ];
      if (googleFailed) bits.push(`${googleFailed} Google update(s) failed.`);
      if (failures.length) bits.push(failures.slice(0, 5).join(" · "));
      setMassResult(bits.join(" "));
      setMassPreview(null);
    } finally {
      setMassBusy(false);
      setMassProgress(null);
    }
  }

  async function onAdd(e: React.FormEvent) {
    e.preventDefault();
    if (!user) return;
    setErr(null);
    setSaving(true);
    try {
      const supabase = getBrowserSupabase();
      const nextRoles = rolesChecked.includes(role) ? rolesChecked : [role, ...rolesChecked];
      await addContact(supabase, user.id, {
        name,
        email,
        role,
        roles: [...new Set(nextRoles)],
        teamCalendarScope,
        availableForNewCases: true,
      });
      setName("");
      setEmail("");
      setRole("paralegal");
      setRolesChecked(["paralegal"]);
      setTeamCalendarScope("assigned_cases");
    } catch (x) {
      setErr(x instanceof Error ? x.message : "Could not save contact");
    } finally {
      setSaving(false);
    }
  }

  async function onPrimaryRoleChange(c: Contact, r: ContactRole) {
    const rolesList = contactRoleList(c);
    const nextRoles = rolesList.includes(r) ? rolesList : [r, ...rolesList];
    const supabase = getBrowserSupabase();
    await updateContact(supabase, c.id, { role: r, roles: nextRoles });
  }

  async function onRoleToggle(c: Contact, r: ContactRole, enabled: boolean) {
    const next = withToggledContactRole(c, r, enabled);
    const supabase = getBrowserSupabase();
    await updateContact(supabase, c.id, next);
  }

  async function onCalendarScopeChange(c: Contact, s: TeamCalendarScope) {
    const supabase = getBrowserSupabase();
    await updateContact(supabase, c.id, { teamCalendarScope: s });
  }

  async function onNewCaseAvailabilityChange(c: Contact, available: boolean) {
    const supabase = getBrowserSupabase();
    await updateContact(supabase, c.id, { availableForNewCases: available });
  }

  async function onDelete(c: Contact) {
    if (!confirm(`Delete ${c.name}?`)) return;
    const supabase = getBrowserSupabase();
    await deleteContact(supabase, c.id);
  }

  if (!isSupabaseConfigured()) {
    return (
      <PageWrapper>
        <p className="text-text-muted">Configure Supabase to manage contacts.</p>
      </PageWrapper>
    );
  }

  if (!user) return null;

  return (
    <PageWrapper>
      <PageHeader
        title="Contacts"
        subtitle="Team members for case assignment and Google Calendar copies. Check every role a person can fill (e.g. paralegal + legal assistant). “All firm events” is merged on every sync. “Hidden from new cases” keeps them on existing cases but removes them from new-case pickers."
      />

      <Card className="mt-8">
        <CardHeader>
          <h2 className="text-sm font-semibold text-text">Add Contact</h2>
        </CardHeader>
        <CardBody>
          <form
            onSubmit={onAdd}
            className="grid gap-4 sm:grid-cols-2 lg:grid-cols-6"
          >
            <div className="sm:col-span-1 lg:col-span-2">
              <Label required>Name</Label>
              <Input
                required
                className="mt-1.5"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Jane Smith"
              />
            </div>
            <div className="sm:col-span-1 lg:col-span-2">
              <Label required>Email</Label>
              <Input
                type="text"
                autoComplete="off"
                required
                className="mt-1.5"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="jane@firm.com or internal ID"
              />
            </div>
            <div className="sm:col-span-2 lg:col-span-2">
              <Label>Roles</Label>
              <div className="mt-1.5 flex flex-wrap gap-3">
                {roles.map((r) => (
                  <label key={r} className="flex items-center gap-1.5 text-xs text-text">
                    <input
                      type="checkbox"
                      checked={rolesChecked.includes(r)}
                      onChange={(e) => {
                        const enabled = e.target.checked;
                        setRolesChecked((current) => {
                          const next = enabled
                            ? [...new Set([...current, r])]
                            : current.filter((value) => value !== r);
                          const ensured = next.length ? next : [r];
                          if (!ensured.includes(role)) setRole(ensured[0]!);
                          return ensured;
                        });
                      }}
                    />
                    {roleLabel[r]}
                  </label>
                ))}
              </div>
              <Label className="mt-2">Primary</Label>
              <Select
                className="mt-1.5"
                value={role}
                onChange={(e) => setRole(e.target.value as ContactRole)}
              >
                {rolesChecked.map((r) => (
                  <option key={r} value={r}>
                    {roleLabel[r]}
                  </option>
                ))}
              </Select>
            </div>
            <div className="sm:col-span-2 lg:col-span-2">
              <Label>Calendar copies</Label>
              <Select
                className="mt-1.5"
                value={teamCalendarScope}
                onChange={(e) => setTeamCalendarScope(e.target.value as TeamCalendarScope)}
              >
                {calendarScopes.map((s) => (
                  <option key={s} value={s}>
                    {calendarScopeLabel[s]}
                  </option>
                ))}
              </Select>
            </div>
            <div className="flex items-end sm:col-span-2 lg:col-span-6">
              <Button type="submit" disabled={saving} size="md">
                {saving ? "Saving…" : "Add Contact"}
              </Button>
            </div>
            {err && (
              <div className="sm:col-span-2 lg:col-span-6">
                <div className="rounded-lg border border-danger/20 bg-danger-light px-4 py-2" role="alert">
                  <p className="text-sm text-danger">{err}</p>
                </div>
              </div>
            )}
          </form>
        </CardBody>
      </Card>

      {sorted.length === 0 ? (
        <div className="mt-8">
          <EmptyState
            title="No contacts yet"
            description="Add team members who should receive calendar invitations."
          />
        </div>
      ) : (
        <Card className="mt-8">
          <div className="divide-y divide-border">
            {sorted.map((c) => (
              <div
                key={c.id}
                className="flex flex-col gap-3 px-6 py-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="truncate text-sm font-semibold text-text">{c.name}</p>
                    {contactRoleList(c).map((r) => (
                      <Badge key={r} variant={roleBadge[r]}>
                        {roleLabel[r]}
                      </Badge>
                    ))}
                    {c.availableForNewCases === false && (
                      <Badge variant="default">Hidden from new cases</Badge>
                    )}
                  </div>
                  <p className="truncate text-sm text-text-muted">{c.email}</p>
                  <div className="mt-2 flex flex-wrap gap-3">
                    {roles.map((r) => (
                      <label key={r} className="flex items-center gap-1.5 text-xs text-text-muted">
                        <input
                          type="checkbox"
                          checked={hasContactRole(c, r)}
                          onChange={(e) => void onRoleToggle(c, r, e.target.checked)}
                        />
                        {roleLabel[r]}
                      </label>
                    ))}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-3">
                  <Select
                    className="w-auto min-w-44 text-xs"
                    value={c.role}
                    title="Primary role"
                    onChange={(e) =>
                      void onPrimaryRoleChange(c, e.target.value as ContactRole)
                    }
                  >
                    {contactRoleList(c).map((r) => (
                      <option key={r} value={r}>
                        Primary: {roleLabel[r]}
                      </option>
                    ))}
                  </Select>
                  <Select
                    className="w-auto min-w-52 text-xs"
                    title="Whether this person can be chosen when creating or reassigning a case"
                    value={c.availableForNewCases === false ? "hidden" : "available"}
                    onChange={(e) =>
                      void onNewCaseAvailabilityChange(c, e.target.value === "available")
                    }
                  >
                    <option value="available">Available for new cases</option>
                    <option value="hidden">Hidden from new cases</option>
                  </Select>
                  <Select
                    className="w-auto min-w-56 text-xs"
                    title="Who receives Google Calendar copies of firm-synced events"
                    value={c.teamCalendarScope}
                    onChange={(e) =>
                      void onCalendarScopeChange(c, e.target.value as TeamCalendarScope)
                    }
                  >
                    {calendarScopes.map((s) => (
                      <option key={s} value={s}>
                        {calendarScopeLabel[s]}
                      </option>
                    ))}
                  </Select>
                  <Button
                    variant="danger"
                    size="sm"
                    onClick={() => void onDelete(c)}
                  >
                    Delete
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card className="mt-10">
        <CardHeader>
          <h2 className="text-base font-semibold text-text">Mass reassign</h2>
          <p className="mt-1 text-sm text-text-muted">
            Move the attorney, paralegal, or legal assistant seat from one person to another on
            all of their active cases, and update Google Calendar invites.
          </p>
        </CardHeader>
        <CardBody className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <Label>Role seat</Label>
              <Select
                className="mt-1.5"
                value={massRole}
                disabled={massBusy}
                onChange={(e) => setMassRole(e.target.value as MassReassignRole)}
              >
                {MASS_ROLES.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label>From</Label>
              <Select
                className="mt-1.5"
                value={massFromId}
                disabled={massBusy}
                onChange={(e) => {
                  setMassFromId(e.target.value);
                  setMassPreview(null);
                  setMassResult(null);
                }}
              >
                <option value="">Select person…</option>
                {massRoleContacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label>To</Label>
              <Select
                className="mt-1.5"
                value={massToId}
                disabled={massBusy}
                onChange={(e) => {
                  setMassToId(e.target.value);
                  setMassPreview(null);
                  setMassResult(null);
                }}
              >
                <option value="">Select person…</option>
                {massRoleContacts
                  .filter((c) => c.id !== massFromId)
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={massBusy || !massFromId || !massToId}
              onClick={() => void previewMassReassign()}
            >
              Preview cases
            </Button>
            <Button
              type="button"
              disabled={massBusy || !massPreview?.length}
              onClick={() => void runMassReassign()}
            >
              {massBusy ? "Working…" : `Run reassign${massPreview?.length ? ` (${massPreview.length})` : ""}`}
            </Button>
          </div>

          {massProgress && <p className="text-sm text-text-muted">{massProgress}</p>}
          {massErr && (
            <div className="rounded-lg border border-danger/20 bg-danger-light px-4 py-2" role="alert">
              <p className="text-sm text-danger">{massErr}</p>
            </div>
          )}
          {massResult && (
            <div className="rounded-lg border border-success/20 bg-success-light px-4 py-2">
              <p className="text-sm text-success">{massResult}</p>
            </div>
          )}

          {massPreview && massPreview.length > 0 && (
            <div className="rounded-xl border border-border bg-surface-alt/40">
              <p className="border-b border-border px-4 py-2 text-xs font-semibold uppercase tracking-wide text-text-muted">
                {massPreview.length} case{massPreview.length === 1 ? "" : "s"} will change
              </p>
              <ul className="max-h-56 divide-y divide-border overflow-y-auto text-sm">
                {massPreview.map((c) => (
                  <li key={c.id} className="flex items-center justify-between gap-3 px-4 py-2">
                    <Link
                      href={`/cases/${c.id}`}
                      prefetch={false}
                      className="font-medium text-primary hover:underline"
                    >
                      {c.name}
                    </Link>
                    <span className="text-xs text-text-dim">Active</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </CardBody>
      </Card>
    </PageWrapper>
  );
}
