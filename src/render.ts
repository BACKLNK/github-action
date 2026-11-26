// The sticky PR comment and the job summary (docs/design.md "Report"). Every text from the API goes through markdown.ts.
// No scores are shown: BACKLNK never shows how a score is made, and the comment is about findings, not numbers.
import type { Usage } from "./api";
import type { CheckDiff, DiffItem, FailOn, NotAssessedItem, Verdict } from "./diff";
import { counts, gated } from "./diff";
import { code, link, text } from "./markdown";
import { encodeState, MARKER, type RunState } from "./state";
import data from "./data/checks.generated.json";

/** GitHub refuses comment bodies over 65,536 characters; stay well below. */
export const COMMENT_LIMIT = 60_000;

export interface ReportInput {
  diffs: CheckDiff[];
  verdict: Verdict;
  failOn: FailOn;
  previewUrl: string;
  compareUrl?: string;
  keyword?: string;
  sha?: string;
  usage?: Usage;
  /** Checks the run used from the key's quota (fresh runs and verifications). */
  checksUsed: number;
  /** https://backlnk.com (or the test stack): tool page links are only made for https addresses. */
  siteUrl: string;
  version: string;
  /** Hidden state for the next push (comment only). */
  state?: RunState;
  /** Notes shown under the heading (verification fallbacks, comment problems). */
  notes?: string[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const checks = data.checks as Record<string, { name: string; tool: string }>;

function checkLabel(d: Pick<CheckDiff, "check" | "checkName">, siteUrl: string): string {
  const tool = checks[d.check]?.tool;
  const name = d.checkName || checks[d.check]?.name || d.check;
  return tool ? link(name, `${siteUrl.replace(/\/+$/, "")}/tools/${tool}`) : text(name);
}

const statusLabel = (i: Pick<DiffItem, "status" | "severity">) => `${i.status === "Issue" ? "Issue" : "Warning"}${i.severity !== "None" ? ` · ${i.severity}` : ""}`;

function itemLine(i: DiffItem, d: CheckDiff, siteUrl: string, failOn: FailOn | undefined): string {
  const evidence = i.finding.evidence?.[0];
  const where = [evidence?.url ? code(evidence.url, 160) : "", evidence?.location ? text(evidence.location, 120) : ""].filter(Boolean).join(", ");
  const parts = [
    `**${statusLabel(i)}**`,
    `${checkLabel(d, siteUrl)}: ${text(i.title, 200)}`,
    code(i.ruleId, 80),
    ...(i.occurrences > 1 ? [`${i.occurrences}×`] : []),
    ...(i.before ? [`(production: ${statusLabel(i.before as DiffItem)})`] : []),
    ...(where ? [`at ${where}`] : []),
    ...(i.finding.documentation && /^https:\/\//.test(i.finding.documentation) ? [link("docs", i.finding.documentation)] : []),
    ...(failOn && counts(i, failOn) ? ["⛔"] : []),
  ];
  return `- ${parts.join(" · ")}`;
}

function notAssessedLine(n: NotAssessedItem, d: CheckDiff, siteUrl: string): string {
  const why = { "preview-not-assessed": "could not be assessed on the preview", coverage: "not assessed (coverage note)", "not-rechecked": "flagged on production; the preview did not report this rule" }[n.reason];
  return `- ${checkLabel(d, siteUrl)}: ${text(n.title, 200)}${n.ruleId ? ` · ${code(n.ruleId, 80)}` : ""} · ${why}`;
}

function section(title: string, lines: string[], max: number, collapsed: boolean): string[] {
  if (lines.length === 0) return [];
  const shown = lines.slice(0, max);
  const more = lines.length - shown.length;
  const body = [...shown, ...(more > 0 ? [`- … and ${more} more (all of them are in the job summary)`] : [])];
  return collapsed ? ["<details>", `<summary>${title}</summary>`, "", ...body, "", "</details>", ""] : [`### ${title}`, "", ...body, ""];
}

/** The headline: what this run found. */
export function headline(input: Pick<ReportInput, "diffs" | "compareUrl">): string {
  const ran = input.diffs.filter((d) => d.previewOk);
  const failedChecks = input.diffs.length - ran.length;
  const tail = failedChecks > 0 ? `, ${plural(failedChecks, "check")} could not run` : "";
  if (input.compareUrl && ran.some((d) => d.compared)) {
    const fresh = ran.reduce((n, d) => n + d.newItems.length, 0);
    const fixed = ran.reduce((n, d) => n + d.fixed.length, 0);
    return `${fresh === 0 ? "No new findings" : `${plural(fresh, "new finding")}`} on this PR${fixed > 0 ? `, ${fixed} fixed` : ""}${tail}`;
  }
  const found = ran.flatMap((d) => d.found);
  const issues = found.filter((i) => i.status === "Issue").length;
  const warnings = found.length - issues;
  return `${issues === 0 && warnings === 0 ? "No issues or warnings" : `${plural(issues, "issue")} and ${plural(warnings, "warning")}`} on the preview${tail}`;
}

function verdictLine(v: Verdict, failOn: FailOn, compared: boolean): string {
  if (failOn === "none") return "Result: reported only (`fail-on: none`).";
  if (!v.failed) return `Result: **passed** (\`fail-on: ${failOn}\`${compared ? ", findings new on this PR" : ""}).`;
  const reasons = [
    ...(v.failing.length > 0 ? [`${plural(v.failing.length, "finding")} marked ⛔`] : []),
    ...(v.unassessedChecks.length > 0 ? [`${plural(v.unassessedChecks.length, "check")} could not run (never counted as passed)`] : []),
  ];
  return `Result: **failed** (\`fail-on: ${failOn}\`): ${reasons.join("; ")}.`;
}

export interface RenderOptions {
  /** Items per list (the comment is short, the job summary has room). */
  maxItems: number;
  /** Include the hidden marker and state (the comment only). */
  forComment: boolean;
}

export function render(input: ReportInput, options: RenderOptions): string {
  const { diffs, siteUrl, failOn } = input;
  const compared = diffs.some((d) => d.compared);
  const lines: string[] = [];
  if (options.forComment) lines.push(MARKER);
  lines.push(`## BACKLNK checks: ${headline(input)}`, "");
  const where = [`**Preview** ${code(input.previewUrl, 300)}`];
  if (input.compareUrl) where.push(`**Production** ${code(input.compareUrl, 300)}`);
  if (input.keyword) where.push(`**Keyword** ${code(input.keyword, 120)}`);
  if (input.sha) where.push(`commit ${code(input.sha.slice(0, 7))}`);
  lines.push(where.join(" · "), "", verdictLine(input.verdict, failOn, compared), "");
  for (const note of input.notes ?? []) lines.push(`> ${note}`);
  if (input.notes?.length) lines.push("");

  if (compared || input.compareUrl) {
    lines.push("| Check | New on this PR | Fixed on this PR | Still open | Not assessed |", "| --- | ---: | ---: | ---: | ---: |");
    for (const d of diffs) {
      if (!d.previewOk) lines.push(`| ${checkLabel(d, siteUrl)} | – | – | – | check could not run |`);
      else if (!d.compared) lines.push(`| ${checkLabel(d, siteUrl)} | ${d.found.length} found (not compared) | – | – | ${d.notAssessed.length} |`);
      else lines.push(`| ${checkLabel(d, siteUrl)} | ${d.newItems.length} | ${d.fixed.length} | ${d.stillOpen.length} | ${d.notAssessed.length} |`);
    }
  } else {
    lines.push("| Check | Issues | Warnings | Not assessed |", "| --- | ---: | ---: | ---: |");
    for (const d of diffs) {
      if (!d.previewOk) lines.push(`| ${checkLabel(d, siteUrl)} | – | – | check could not run |`);
      else lines.push(`| ${checkLabel(d, siteUrl)} | ${d.found.filter((i) => i.status === "Issue").length} | ${d.found.filter((i) => i.status === "Warning").length} | ${d.notAssessed.length} |`);
    }
  }
  lines.push("");

  const each = (pick: (d: CheckDiff) => DiffItem[], gate: boolean) => diffs.flatMap((d) => pick(d).map((i) => itemLine(i, d, siteUrl, gate ? failOn : undefined)));
  const max = options.maxItems;
  if (compared) {
    lines.push(...section(`New on this PR (${diffs.reduce((n, d) => n + d.newItems.length, 0)})`, each((d) => d.newItems, true), max, false));
    const uncompared = diffs.filter((d) => d.previewOk && !d.compared);
    if (uncompared.length > 0) lines.push(...section(`Found on the preview, not compared with production (${uncompared.reduce((n, d) => n + d.found.length, 0)})`, each((d) => (d.compared ? [] : d.found), true), max, false));
    lines.push(...section(`Fixed on this PR (${diffs.reduce((n, d) => n + d.fixed.length, 0)})`, each((d) => d.fixed, false), max, true));
    lines.push(...section(`Still open, also on production (${diffs.reduce((n, d) => n + d.stillOpen.length, 0)})`, each((d) => d.stillOpen, false), max, true));
  } else {
    lines.push(...section(`Found on the preview (${diffs.reduce((n, d) => n + d.found.length, 0)})`, each((d) => d.found, true), max, false));
  }

  const notAssessed = [
    ...diffs.filter((d) => !d.previewOk).map((d) => `- ${checkLabel(d, siteUrl)}: the check could not run: ${text(d.previewError ?? "no result", 300)}`),
    ...diffs.filter((d) => d.previewOk && d.partial).map((d) => `- ${checkLabel(d, siteUrl)}: finished with gaps (partial coverage)`),
    ...diffs.filter((d) => d.previewOk && d.productionError).map((d) => `- ${checkLabel(d, siteUrl)}: not compared with production: ${text(d.productionError!, 300)}`),
    ...diffs.flatMap((d) => d.notAssessed.map((n) => notAssessedLine(n, d, siteUrl))),
  ];
  if (notAssessed.length > 0) lines.push(...section(`Not assessed (${notAssessed.length}): never counted as passed`, notAssessed, max, false));

  const since = diffs.filter((d) => d.sinceLastPush);
  if (since.length > 0) {
    const sum = (k: "fixed" | "new" | "stillOpen" | "notRechecked") => since.reduce((n, d) => n + d.sinceLastPush!.counts[k], 0);
    const fixedLines = since.flatMap((d) => d.sinceLastPush!.fixed.map((e) => `- ${checkLabel(d, siteUrl)}: ${text(e.title, 200)} · ${code(e.ruleId, 80)}`));
    lines.push(
      ...section(
        `Since the last push: ${sum("fixed")} fixed, ${sum("new")} new, ${sum("stillOpen")} still open, ${sum("notRechecked")} not re-checked`,
        [`- The same preview address was re-checked (before and after, ${plural(since.length, "check")}).`, ...fixedLines],
        max,
        true,
      ),
    );
  }

  const footer = [`BACKLNK GitHub Action ${input.version}`, `${plural(input.checksUsed, "check")} used by this run`];
  if (input.usage && input.usage.dailyLimit !== null && input.usage.remainingToday !== null) footer.push(`${Math.max(0, input.usage.remainingToday - input.checksUsed)} of ${input.usage.dailyLimit} left for this key today`);
  const ids = diffs.map((d) => `${d.check} ${d.previewAuditId ? code(d.previewAuditId) : "–"}${d.productionAuditId ? ` / ${code(d.productionAuditId)}` : ""}`);
  lines.push(`<sub>${footer.join(" · ")}. Audits (preview${input.compareUrl ? " / production" : ""}): ${ids.join(", ")}.</sub>`);
  if (options.forComment && input.state) lines.push("", encodeState(input.state));
  return lines.join("\n") + "\n";
}

/** The comment body, with fewer items per list until it fits GitHub's limit. */
export function renderComment(input: ReportInput): string {
  for (const maxItems of [20, 10, 5, 0]) {
    const body = render(input, { maxItems, forComment: true });
    if (body.length <= COMMENT_LIMIT) return body;
  }
  return render({ ...input, notes: [...(input.notes ?? []), "The full report is in the job summary."] }, { maxItems: 0, forComment: true }).slice(0, COMMENT_LIMIT);
}

export const renderSummary = (input: ReportInput) => render(input, { maxItems: 200, forComment: false });

export { gated };
