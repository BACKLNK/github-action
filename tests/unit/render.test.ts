import { describe, expect, it } from "vitest";
import { diffCheck, verdict } from "../../src/diff";
import { COMMENT_LIMIT, headline, renderComment, renderSummary, type ReportInput } from "../../src/render";
import { decodeState, MARKER } from "../../src/state";
import { clone, PREVIEW, PRODUCTION, recordedAudit } from "./fakes";

function input(findings: number): ReportInput {
  const preview = recordedAudit("preview", "meta-tags");
  const template = preview.findings[0]!;
  for (let i = 0; i < findings; i++) preview.findings.push({ ...clone(template), ruleId: `generated.rule-${i}`, title: `Generated finding ${i} ${"x".repeat(200)}` });
  const diffs = [diffCheck("meta-tags", "Meta", { ok: true, audit: preview }, { ok: true, audit: recordedAudit("production", "meta-tags") }, true)];
  return {
    diffs,
    verdict: verdict(diffs, "high"),
    failOn: "high",
    previewUrl: PREVIEW,
    compareUrl: PRODUCTION,
    checksUsed: 2,
    siteUrl: "https://backlnk.com",
    version: "1.0.0",
    state: { v: 1, previewUrl: PREVIEW, preview: { "meta-tags": "0f8fad5b-d9cb-469f-a165-70867728950e" } },
  };
}

describe("report", () => {
  it("keeps the comment under GitHub's limit and the full lists in the job summary", () => {
    const big = input(600);
    const comment = renderComment(big);
    expect(comment.length).toBeLessThanOrEqual(COMMENT_LIMIT);
    expect(comment.startsWith(MARKER)).toBe(true);
    expect(decodeState(comment)?.preview["meta-tags"]).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
    expect(comment).toMatch(/… and \d+ more \(all of them are in the job summary\)/);
    const summary = renderSummary(big);
    expect(summary).not.toContain(MARKER);
    expect(summary).not.toContain("backlnk-github-action:state");
    expect((summary.match(/generated\.rule-/g) ?? []).length).toBe(200);
  });

  it("states the headline from what was compared", () => {
    expect(headline(input(0))).toBe("No new findings on this PR");
    expect(headline(input(2))).toBe("2 new findings on this PR");
    const alone = { diffs: [diffCheck("meta-tags", "Meta", { ok: true, audit: recordedAudit("preview", "meta-tags") }, undefined, false)] };
    expect(headline(alone)).toBe("2 issues and 5 warnings on the preview");
  });

  it("links tool pages only on https sites (a local test stack gets plain names)", () => {
    expect(renderSummary({ ...input(0), siteUrl: "http://test-stack.example" })).not.toContain("](http://");
    expect(renderSummary(input(0))).toContain("(https://backlnk.com/tools/meta-tags-checker)");
  });
});
