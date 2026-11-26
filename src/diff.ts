// Preview against production, per check, by rule id and status (docs/design.md "Comparing with production"):
//   new on this PR  = flagged (issue or warning) on the preview with a rule id and status production does not have;
//   still open      = flagged with the same rule id and status on both;
//   fixed on this PR = flagged on production, and the preview assessed the same rule without a problem
//                      (pass, informational or not applicable);
//   not assessed    = the preview could not assess a rule (status NotAssessed, the coverage's "not assessed" notes, or a rule
//                      flagged on production that the preview did not report). Never counted as passed.
// A rule flagged on both with a different status (an issue that became a warning, say) is "new" with its production status
// as `before`, and is not "fixed".
import type { Audit, ComparisonEntry, Finding, FindingStatus, Severity } from "./api";
import type { PollResult } from "./poll";

export const ACTION_STATUSES: readonly FindingStatus[] = ["Issue", "Warning"];
const ASSESSED_WITHOUT_PROBLEM: readonly FindingStatus[] = ["Pass", "Informational", "NotApplicable"];
const STATUS_RANK: Record<string, number> = { Issue: 0, Warning: 1 };
const SEVERITY_RANK: Record<Severity, number> = { High: 0, Medium: 1, Low: 2, None: 3 };

export const isAction = (f: Pick<Finding, "status">) => ACTION_STATUSES.includes(f.status);

export interface DiffItem {
  check: string;
  ruleId: string;
  status: FindingStatus;
  severity: Severity;
  title: string;
  /** The finding as the preview (or, for fixed items, production) reported it. */
  finding: Finding;
  /** How many findings share this rule id and status (a rule can be reported for several pages or elements). */
  occurrences: number;
  /** Production's status of the same rule when it differs (a changed rule). */
  before?: { status: FindingStatus; severity: Severity };
}

export interface NotAssessedItem {
  check: string;
  ruleId?: string;
  title: string;
  reason: "preview-not-assessed" | "coverage" | "not-rechecked";
}

export interface SinceLastPush {
  baselineAuditId: string;
  counts: { fixed: number; new: number; stillOpen: number; notRechecked: number };
  fixed: ComparisonEntry[];
  new: ComparisonEntry[];
}

export interface CheckDiff {
  check: string;
  checkName: string;
  previewAuditId?: string;
  productionAuditId?: string;
  /** The preview check finished (Completed or Partial) and was read in full. */
  previewOk: boolean;
  /** Why the preview check gave no result (failed, cancelled, expired, timed out, refused). */
  previewError?: string;
  /** Partial: the preview check finished with gaps (coverage limits). */
  partial: boolean;
  /** Compared with a finished production check. */
  compared: boolean;
  /** Why production could not be compared, when compare-url was given. */
  productionError?: string;
  /** Compared: flagged on the preview only. */
  newItems: DiffItem[];
  /** Compared: flagged on both. */
  stillOpen: DiffItem[];
  /** Compared: fixed on this PR. */
  fixed: DiffItem[];
  /** Not compared: every issue and warning on the preview. */
  found: DiffItem[];
  notAssessed: NotAssessedItem[];
  sinceLastPush?: SinceLastPush;
}

const byPriority = (a: DiffItem, b: DiffItem) =>
  (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9) || SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.ruleId.localeCompare(b.ruleId);

const key = (f: Pick<Finding, "ruleId" | "status">) => `${f.ruleId}\u0000${f.status}`;

/** Flagged findings grouped by rule id and status (first finding kept, most severe first within a group). */
function flagged(audit: Audit): Map<string, { finding: Finding; occurrences: number }> {
  const groups = new Map<string, { finding: Finding; occurrences: number }>();
  for (const f of audit.findings.filter(isAction)) {
    const k = key(f);
    const g = groups.get(k);
    if (!g) groups.set(k, { finding: f, occurrences: 1 });
    else {
      g.occurrences++;
      if (SEVERITY_RANK[f.severity] < SEVERITY_RANK[g.finding.severity]) g.finding = f;
    }
  }
  return groups;
}

const item = (check: string, g: { finding: Finding; occurrences: number }, before?: DiffItem["before"]): DiffItem => ({
  check,
  ruleId: g.finding.ruleId,
  status: g.finding.status,
  severity: g.finding.severity,
  title: g.finding.title,
  finding: g.finding,
  occurrences: g.occurrences,
  ...(before ? { before } : {}),
});

/** The not-assessed parts of a preview audit: NotAssessed findings (one per rule) and the coverage's notes. */
function previewNotAssessed(check: string, audit: Audit): NotAssessedItem[] {
  const seen = new Set<string>();
  const out: NotAssessedItem[] = [];
  for (const f of audit.findings) {
    if (f.status !== "NotAssessed" || seen.has(f.ruleId)) continue;
    seen.add(f.ruleId);
    out.push({ check, ruleId: f.ruleId, title: f.title, reason: "preview-not-assessed" });
  }
  for (const note of audit.coverage?.notAssessed ?? []) out.push({ check, title: note, reason: "coverage" });
  return out;
}

const errorText = (r: PollResult | undefined, what: string): string | undefined => {
  if (!r) return `${what} was not started.`;
  if (!r.ok) return r.error.message;
  if (r.audit.state === "Completed" || r.audit.state === "Partial") return undefined;
  const message = r.audit.error?.message;
  return `${what} ended ${r.audit.state.toLowerCase()}${message ? `: ${message}` : "."}`;
};

export function diffCheck(check: string, checkName: string, preview: PollResult | undefined, production: PollResult | undefined, compareRequested: boolean): CheckDiff {
  const previewError = errorText(preview, "The preview check");
  const previewAudit = preview?.ok ? preview.audit : preview?.last;
  const productionAudit = production?.ok ? production.audit : production?.last;
  const base: CheckDiff = {
    check,
    checkName: previewAudit?.checkName ?? productionAudit?.checkName ?? checkName,
    ...(previewAudit ? { previewAuditId: previewAudit.id } : {}),
    ...(productionAudit ? { productionAuditId: productionAudit.id } : {}),
    previewOk: previewError === undefined,
    ...(previewError ? { previewError } : {}),
    partial: preview?.ok === true && preview.audit.state === "Partial",
    compared: false,
    newItems: [],
    stillOpen: [],
    fixed: [],
    found: [],
    notAssessed: [],
  };
  if (previewError || !preview?.ok) return base;
  const audit = preview.audit;
  base.notAssessed = previewNotAssessed(check, audit);
  const comparison = audit.comparison;
  if (comparison) base.sinceLastPush = { baselineAuditId: comparison.baselineAuditId, counts: comparison.counts, fixed: comparison.fixed, new: comparison.new };

  const productionError = compareRequested ? errorText(production, "The production check") : undefined;
  if (!compareRequested || productionError || !production?.ok) {
    if (productionError) base.productionError = productionError;
    base.found = [...flagged(audit).values()].map((g) => item(check, g)).sort(byPriority);
    return base;
  }

  const p = flagged(audit);
  const r = flagged(production.audit);
  const previewStatuses = new Map<string, Set<FindingStatus>>();
  for (const f of audit.findings) {
    if (!previewStatuses.has(f.ruleId)) previewStatuses.set(f.ruleId, new Set());
    previewStatuses.get(f.ruleId)!.add(f.status);
  }
  const productionFlagged = new Map<string, Finding>();
  for (const g of r.values()) if (!productionFlagged.has(g.finding.ruleId) || g.finding.status === "Issue") productionFlagged.set(g.finding.ruleId, g.finding);

  base.compared = true;
  for (const [k, g] of p) {
    if (r.has(k)) base.stillOpen.push(item(check, g));
    else {
      const was = productionFlagged.get(g.finding.ruleId);
      base.newItems.push(item(check, g, was ? { status: was.status, severity: was.severity } : undefined));
    }
  }
  for (const [k, g] of r) {
    if (p.has(k)) continue;
    const statuses = previewStatuses.get(g.finding.ruleId);
    if (statuses && [...statuses].some((s) => isAction({ status: s }))) continue; // changed: shown as new with `before`
    if (statuses && [...statuses].some((s) => ASSESSED_WITHOUT_PROBLEM.includes(s))) base.fixed.push(item(check, g));
    else if (!base.notAssessed.some((n) => n.ruleId === g.finding.ruleId)) base.notAssessed.push({ check, ruleId: g.finding.ruleId, title: g.finding.title, reason: "not-rechecked" });
  }
  base.newItems.sort(byPriority);
  base.stillOpen.sort(byPriority);
  base.fixed.sort(byPriority);
  return base;
}

// ---- fail-on ----------------------------------------------------------------------------------------------------

export const FAIL_ON = ["none", "high", "issue", "warning"] as const;
export type FailOn = (typeof FAIL_ON)[number];

/** Whether a finding counts for fail-on: high = a high-severity issue or warning; issue = any issue; warning = any issue or warning. */
export function counts(item: Pick<DiffItem, "status" | "severity">, failOn: FailOn): boolean {
  switch (failOn) {
    case "none":
      return false;
    case "high":
      return isAction(item) && item.severity === "High";
    case "issue":
      return item.status === "Issue";
    case "warning":
      return isAction(item);
  }
}

/** The findings fail-on looks at: new on this PR when compared, else every issue and warning on the preview. */
export const gated = (d: CheckDiff): DiffItem[] => (d.compared ? d.newItems : d.found);

export interface Verdict {
  failed: boolean;
  /** Findings that made the job fail. */
  failing: DiffItem[];
  /** Preview checks that gave no result (they fail the job unless fail-on is none: never a pass). */
  unassessedChecks: CheckDiff[];
}

export function verdict(diffs: CheckDiff[], failOn: FailOn): Verdict {
  const failing = diffs.flatMap(gated).filter((i) => counts(i, failOn));
  const unassessedChecks = diffs.filter((d) => !d.previewOk);
  return { failed: failOn !== "none" && (failing.length > 0 || unassessedChecks.length > 0), failing, unassessedChecks };
}
