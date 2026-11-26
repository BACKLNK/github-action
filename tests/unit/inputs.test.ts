import { describe, expect, it } from "vitest";
import { DEFAULT_CHECKS, InputError, parseInputs } from "../../src/inputs";
import { KEY } from "./fakes";

const parse = (inputs: Record<string, string>) => parseInputs((name) => (inputs[name] ?? "").trim());
const base = { url: "https://pr-7.preview.example/blog/", "api-key": KEY };
const refusal = (inputs: Record<string, string>) => {
  try {
    parse(inputs);
  } catch (e) {
    expect(e).toBeInstanceOf(InputError);
    return (e as Error).message;
  }
  throw new Error("accepted");
};

describe("inputs", () => {
  it("has the documented defaults", () => {
    expect(parse(base)).toEqual({ url: "https://pr-7.preview.example/blog/", apiKey: KEY, checks: [...DEFAULT_CHECKS], failOn: "high", comment: true, githubToken: "", waitMinutes: 10, apiUrl: "https://backlnk.com" });
    expect(DEFAULT_CHECKS).toEqual(["meta-tags", "page-structure", "ai-crawler-access", "redirects-headers", "entity-schema"]);
  });

  it("adds keyword-page-match only when a keyword is given", () => {
    expect(parse({ ...base, keyword: "  crawl   budget " })).toMatchObject({ keyword: "crawl budget", checks: [...DEFAULT_CHECKS, "keyword-page-match"] });
    expect(refusal({ ...base, checks: "keyword-page-match" })).toContain("needs the keyword input");
  });

  it("reads check lists separated by commas, spaces or new lines, without duplicates", () => {
    expect(parse({ ...base, checks: "meta-tags,\nindexability  meta-tags" }).checks).toEqual(["meta-tags", "indexability"]);
  });

  it("refuses website-only and malformed checks before spending anything", () => {
    expect(refusal({ ...base, checks: "intent-focus" })).toContain("backlnk.com only");
    expect(refusal({ ...base, checks: "meta_tags" })).toContain("is not a check id");
  });

  it("validates the key, fail-on, comment, wait-minutes and addresses", () => {
    expect(refusal({ url: base.url })).toContain("api-key is empty");
    expect(refusal({ ...base, "api-key": "sk-123" })).toContain("does not look like a BACKLNK key");
    expect(refusal({ ...base, "fail-on": "critical" })).toContain("fail-on must be one of none, high, issue, warning");
    expect(refusal({ ...base, comment: "maybe" })).toContain("comment must be true or false");
    expect(refusal({ ...base, "wait-minutes": "45" })).toContain("1 to 30");
    expect(refusal({ ...base, url: "https://user:pw@preview.example/" })).toContain("previews behind a login are not supported");
    expect(refusal({ ...base, url: "ftp://preview.example/" })).toContain("https://");
    expect(refusal({ ...base, "compare-url": base.url })).toContain("same address");
    expect(refusal({ "api-key": KEY })).toContain("url is required");
  });

  it("adds https:// when the scheme is missing and accepts the other inputs", () => {
    expect(parse({ ...base, url: "pr-7.preview.example", "compare-url": "www.example.com", "fail-on": "WARNING", comment: "false", "github-token": "ghs_x", "wait-minutes": "3" })).toMatchObject({
      url: "https://pr-7.preview.example/",
      compareUrl: "https://www.example.com/",
      failOn: "warning",
      comment: false,
      githubToken: "ghs_x",
      waitMinutes: 3,
    });
  });
});
