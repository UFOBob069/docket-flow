/**
 * Case Tracker ↔ DocketFlow server callbacks (shared DOCKETFLOW_INTERNAL_API_SECRET / CRON_SECRET).
 */

function getInternalApiSecret() {
  return process.env.DOCKETFLOW_INTERNAL_API_SECRET?.trim() || process.env.CRON_SECRET?.trim() || "";
}

export function getCaseTrackerBaseUrl() {
  return (
    process.env.CASE_TRACKER_URL?.trim().replace(/\/$/, "") ||
    process.env.NEXT_PUBLIC_CASE_TRACKER_URL?.trim().replace(/\/$/, "") ||
    null
  );
}

/** Filenames that mean the uploaded scheduling document is an ASO (complete signal). */
export function documentLooksLikeAsoImport(fileName: string | null | undefined) {
  const name = (fileName ?? "").trim();
  if (!name) return false;
  return /\b(aso|agreed\s+scheduling(\s+order)?)\b|a\.s\.o\./i.test(name);
}

export type CaseTrackerSlackTopicSyncResult =
  | { ok: true; skipped: true; reason: string }
  | { ok: true; skipped: false; updated?: boolean; status: number }
  | { ok: false; skipped: false; reason: string; status?: number };

/**
 * Ask Case Tracker to rewrite the Slack channel topic from current case assignment.
 * No-ops (skipped) when URL/secret missing so local DF still works.
 */
export async function requestCaseTrackerSlackTopicSync(
  caseId: string,
  opts?: { caseNumber?: string | null; source?: string }
): Promise<CaseTrackerSlackTopicSyncResult> {
  const base = getCaseTrackerBaseUrl();
  const secret = getInternalApiSecret();
  if (!base) {
    return { ok: true, skipped: true, reason: "missing_case_tracker_url" };
  }
  if (!secret) {
    return { ok: true, skipped: true, reason: "missing_shared_secret" };
  }

  const url = `${base}/api/internal/docketflow/sync-slack-topic`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        caseId,
        ...(opts?.caseNumber ? { caseNumber: opts.caseNumber } : {}),
        source: opts?.source ?? "docketflow",
      }),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      console.warn("[case-tracker] slack topic sync failed", {
        caseId,
        status: response.status,
        body: text.slice(0, 500),
      });
      return { ok: false, skipped: false, reason: "http_error", status: response.status };
    }

    const json = (await response.json().catch(() => ({}))) as {
      skipped?: boolean;
      reason?: string;
      updated?: boolean;
    };
    if (json.skipped) {
      return { ok: true, skipped: true, reason: json.reason ?? "skipped" };
    }
    return { ok: true, skipped: false, updated: Boolean(json.updated), status: response.status };
  } catch (error) {
    console.warn("[case-tracker] slack topic sync request error", {
      caseId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, skipped: false, reason: "network_error" };
  }
}

export type CaseTrackerAsoImportedResult =
  | { ok: true; skipped: true; reason: string }
  | {
      ok: true;
      skipped: false;
      completedCount: number;
      caseNumber?: string;
      status: number;
    }
  | { ok: false; skipped: false; reason: string; status?: number; error?: string };

/**
 * Tell Case Tracker an ASO / Agreed Scheduling Order document was imported so open
 * ASO deliverables on the case can be marked complete.
 */
export async function requestCaseTrackerAsoImported(input: {
  caseId: string;
  caseNumber?: string | null;
  documentName: string;
  importedAt?: string | null;
  actorUserId?: string | null;
  source?: string;
}): Promise<CaseTrackerAsoImportedResult> {
  const base = getCaseTrackerBaseUrl();
  const secret = getInternalApiSecret();
  if (!base) {
    return { ok: true, skipped: true, reason: "missing_case_tracker_url" };
  }
  if (!secret) {
    return { ok: true, skipped: true, reason: "missing_shared_secret" };
  }
  if (!documentLooksLikeAsoImport(input.documentName)) {
    return { ok: true, skipped: true, reason: "document_name_not_aso" };
  }

  const url = `${base}/api/internal/docketflow/aso-imported`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        caseId: input.caseId,
        caseNumber: input.caseNumber ?? undefined,
        documentName: input.documentName,
        importedAt: input.importedAt ?? undefined,
        actorUserId: input.actorUserId ?? undefined,
        source: input.source ?? "docketflow-import-aso",
      }),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      console.warn("[case-tracker] aso-imported failed", {
        caseId: input.caseId,
        status: response.status,
        body: text.slice(0, 500),
      });
      return {
        ok: false,
        skipped: false,
        reason: "http_error",
        status: response.status,
        error: text.slice(0, 300),
      };
    }

    const json = (await response.json().catch(() => ({}))) as {
      skipped?: boolean;
      reason?: string;
      completedCount?: number;
      caseNumber?: string;
    };
    if (json.skipped) {
      return { ok: true, skipped: true, reason: json.reason ?? "skipped" };
    }
    return {
      ok: true,
      skipped: false,
      completedCount: Number(json.completedCount) || 0,
      caseNumber: json.caseNumber,
      status: response.status,
    };
  } catch (error) {
    console.warn("[case-tracker] aso-imported request error", {
      caseId: input.caseId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, skipped: false, reason: "network_error" };
  }
}
