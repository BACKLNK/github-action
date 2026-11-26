import { describe, expect, it } from "vitest";
import { ApiError, type Audit } from "../../src/api";
import { counts, diffCheck, verdict, type FailOn } from "../../src/diff";
import type { PollResult } from "../../src/poll";
import { clone, finding, recordedAudit } from "./fakes";

const ok = (audit: Audit): PollResult => ({ ok: true, audit });
const meta = () => recordedAudit("preview", "meta-tags");
const prod = () => recordedAudit("production", "meta-tags");

describe("diff by rule id and status (recorded meta-tags audits)", () => {
  it("finds nothing new or fixed when preview and production report the same", () => {
    const d = diffCheck("meta-tags", "Meta", ok(meta()), ok(prod()), true);
    expect(d.compared).toBe(true);
    expect(d.newItems).toEqual([]);
    expect(d.fixed).toEqual([]);
    expect(d.stillOpen.map((i) => i.ruleId)).toEqual(["og.image", "og.required", "meta.description", "meta.favicon", "meta.title-length", "og.recommended", "twitter.card"]);
    expect(d.notAssessed).toEqual([{ check: "meta-tags", title: "share image pixel dimensions (only declared values are compared)", reason: "coverage" }]);
  });

  it("orders issues before warnings and high before medium and low", () => {
    const d = diffCheck("meta-tags", "Meta", ok(meta()), ok(prod()), true);
    expect(d.stillOpen.map((i) => `${i.status}:${i.severity}`)).toEqual(["Issue:High", "Issue:High", "Warning:Medium", "Warning:Low", "Warning:Low", "Warning:Low", "Warning:Low"]);
  });

  it("calls a rule fixed only when the preview assessed it without a problem", () => {
    const preview = meta();
    Object.assign(finding(preview, "og.image"), { status: "Pass", severity: "None" });
    const d = diffCheck("meta-tags", "Meta", ok(preview), ok(prod()), true);
    expect(d.fixed.map((i) => i.ruleId)).toEqual(["og.image"]);
    expect(d.fixed[0]!.status).toBe("Issue"); // as production reported it
    expect(d.stillOpen.map((i) => i.ruleId)).not.toContain("og.image");
  });

  it("never calls a rule fixed when the preview did not assess or did not report it", () => {
    const notAssessed = meta();
    Object.assign(finding(notAssessed, "og.image"), { status: "NotAssessed", severity: "None", title: "Open Graph image could not be fetched" });
    const missing = meta();
    missing.findings = missing.findings.filter((f) => f.ruleId !== "meta.favicon");
    for (const [preview, rule] of [[notAssessed, "og.image"], [missing, "meta.favicon"]] as const) {
      const d = diffCheck("meta-tags", "Meta", ok(preview), ok(prod()), true);
      expect(d.fixed).toEqual([]);
      expect(d.notAssessed.filter((n) => n.ruleId === rule)).toHaveLength(1);
    }
    expect(diffCheck("meta-tags", "Meta", ok(notAssessed), ok(prod()), true).notAssessed.find((n) => n.ruleId === "og.image")!.reason).toBe("preview-not-assessed");
    expect(diffCheck("meta-tags", "Meta", ok(missing), ok(prod()), true).notAssessed.find((n) => n.ruleId === "meta.favicon")!.reason).toBe("not-rechecked");
  });

  it("reports a finding only the preview has as new, with production's status when the rule changed", () => {
    const preview = meta();
    Object.assign(finding(preview, "meta.title"), { status: "Issue", severity: "High", title: "Title missing" });
    Object.assign(finding(preview, "og.image"), { status: "Warning", severity: "Medium" });
    const d = diffCheck("meta-tags", "Meta", ok(preview), ok(prod()), true);
    expect(d.newItems.map((i) => [i.ruleId, i.status, i.before?.status])).toEqual([
      ["meta.title", "Issue", undefined],
      ["og.image", "Warning", "Issue"],
    ]);
    expect(d.fixed.map((i) => i.ruleId)).not.toContain("og.image"); // it changed, it was not fixed
  });

  it("counts repeated findings of one rule once, with the number of occurrences", () => {
    const preview = meta();
    preview.findings.push({ ...clone(finding(preview, "meta.favicon")), evidence: [] }, { ...clone(finding(preview, "meta.favicon")), severity: "Medium" });
    const d = diffCheck("meta-tags", "Meta", ok(preview), ok(prod()), true);
    const favicon = d.stillOpen.find((i) => i.ruleId === "meta.favicon")!;
    expect(favicon.occurrences).toBe(3);
    expect(favicon.severity).toBe("Medium");
  });

  it("lists the coverage's not-assessed notes and NotAssessed findings separately (recorded page-structure audit)", () => {
    const preview = recordedAudit("preview", "page-structure");
    preview.coverage = { ...preview.coverage!, notAssessed: ["Rendered text was not available"] };
    const d = diffCheck("page-structure", "Structure", ok(preview), undefined, false);
    expect(d.notAssessed.map((n) => n.reason)).toContain("coverage");
    expect(d.found.every((i) => i.status === "Issue" || i.status === "Warning")).toBe(true);
    expect(d.found.map((i) => i.ruleId)).toEqual(["structure.h1-present", "structure.main-landmark"]);
  });

  it("without compare-url lists every issue and warning of the preview as found", () => {
    const d = diffCheck("meta-tags", "Meta", ok(meta()), undefined, false);
    expect(d.compared).toBe(false);
    expect(d.found).toHaveLength(7);
    expect(d.newItems).toEqual([]);
    expect(d.productionError).toBeUndefined();
  });

  it("does not compare when production failed, and says why", () => {
    const failed = { ...prod(), state: "Failed" as const, findings: [], error: { code: "fetch_failed", message: "The page answered HTTP 503." } };
    const d = diffCheck("meta-tags", "Meta", ok(meta()), ok(failed), true);
    expect(d.compared).toBe(false);
    expect(d.productionError).toContain("HTTP 503");
    expect(d.found).toHaveLength(7);
  });

  it("marks a preview check that gave no result as not run", () => {
    const timeout: PollResult = { ok: false, error: new ApiError(0, "timeout", "The check meta-tags is still running after 10 min.") };
    const expired = ok({ ...meta(), state: "Expired", findings: [] });
    for (const r of [timeout, expired, undefined]) {
      const d = diffCheck("meta-tags", "Meta", r, ok(prod()), true);
      expect(d.previewOk).toBe(false);
      expect(d.previewError).toBeTruthy();
      expect(d.found).toEqual([]);
    }
  });

  it("reads the before-and-after comparison of a verified audit (recorded verification)", () => {
    const verified = recordedAudit("verified", "meta-tags");
    const d = diffCheck("meta-tags", "Meta", ok(verified), undefined, false);
    expect(d.sinceLastPush?.counts).toEqual({ fixed: 0, new: 0, stillOpen: 7, notRechecked: 0 });
  });
});

describe("fail-on", () => {
  const item = (status: "Issue" | "Warning", severity: "High" | "Medium" | "Low" | "None") => ({ status, severity });
  it.each<[FailOn, boolean[]]>([
    ["none", [false, false, false, false]],
    ["high", [true, false, true, false]],
    ["issue", [true, true, false, false]],
    ["warning", [true, true, true, true]],
  ])("%s", (failOn, expected) => {
    expect([item("Issue", "High"), item("Issue", "Low"), item("Warning", "High"), item("Warning", "None")].map((i) => counts(i, failOn))).toEqual(expected);
  });

  it("counts only new findings when compared, and every preview finding when not", () => {
    const preview = meta();
    Object.assign(finding(preview, "meta.title"), { status: "Warning", severity: "Low" });
    const compared = diffCheck("meta-tags", "Meta", ok(preview), ok(prod()), true);
    expect(verdict([compared], "high").failed).toBe(false); // the high issues are also on production
    expect(verdict([compared], "warning").failing.map((i) => i.ruleId)).toEqual(["meta.title"]);
    const alone = diffCheck("meta-tags", "Meta", ok(preview), undefined, false);
    expect(verdict([alone], "high").failing.map((i) => i.ruleId)).toEqual(["og.image", "og.required"]);
  });

  it("fails when a preview check could not run, unless fail-on is none (never a pass)", () => {
    const d = diffCheck("meta-tags", "Meta", { ok: false, error: new ApiError(0, "timeout", "timed out") }, undefined, false);
    expect(verdict([d], "high")).toMatchObject({ failed: true, failing: [] });
    expect(verdict([d], "none").failed).toBe(false);
  });
});
