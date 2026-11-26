import { describe, expect, it } from "vitest";
import { code, link, text } from "../../src/markdown";
import { decodeState, encodeState, type RunState } from "../../src/state";
import { escapeData, fileCommand, readInput } from "../../src/runtime";

describe("untrusted text in Markdown", () => {
  it("cannot mention, reference, link, inject HTML or break the line", () => {
    const out = text("@octocat see #12 <img src=x onerror=alert(1)> [click](https://evil.example) **bold** `code`\n## heading <!-- -->");
    expect(out).not.toMatch(/@|<|>|\n/);
    expect(out.replace(/&#\d+;/g, "")).not.toContain("#");
    expect(out).not.toContain("https://");
    expect(out).toContain("&#64;octocat");
    expect(out).toContain("&#35;12");
    expect(out).toContain("\\[click\\]");
    expect(out).toContain("\\*\\*bold\\*\\*");
  });

  it("clips long text", () => {
    expect(text("a".repeat(500), 10)).toBe("aaaaaaaaa…");
  });

  it("wraps values in a code span long enough for their backticks, without pipes", () => {
    expect(code("meta.title")).toBe("`meta.title`");
    expect(code("a`b")).toBe("``a`b``");
    expect(code("`x`")).toBe("`` `x` ``");
    expect(code("a|b")).not.toContain("|");
    expect(code("")).toBe("");
  });

  it("makes links only to https addresses", () => {
    expect(link("Meta", "https://backlnk.com/tools/meta-tags-checker")).toBe("[Meta](https://backlnk.com/tools/meta-tags-checker)");
    expect(link("Meta", "http://test-stack.example/tools/x")).toBe("Meta");
    expect(link("x", "javascript:alert(1)")).toBe("x");
  });
});

describe("hidden comment state", () => {
  const state: RunState = { v: 1, previewUrl: "https://pr-7.preview.example/", preview: { "meta-tags": "0f8fad5b-d9cb-469f-a165-70867728950e" }, compareUrl: "https://www.example.com/", keyword: "crawl budget", sha: "0123456789abcdef0123456789abcdef01234567" };

  it("round-trips inside an HTML comment that cannot be closed early", () => {
    const encoded = encodeState({ ...state, keyword: "a --> b" });
    expect(encoded.match(/-->/g)).toHaveLength(1);
    expect(decodeState(`text\n${encoded}\n`)).toEqual({ ...state, keyword: "a --> b" });
  });

  it("drops what does not validate (a state anyone could write in a comment)", () => {
    const forge = (v: unknown) => `<!-- backlnk-github-action:state ${Buffer.from(JSON.stringify(v)).toString("base64url")} -->`;
    expect(decodeState(forge({ ...state, v: 2 }))).toBeUndefined();
    expect(decodeState(forge({ ...state, previewUrl: "javascript:alert(1)" }))).toBeUndefined();
    expect(decodeState(forge({ ...state, preview: { "meta-tags": "../../etc" } }))).toBeUndefined();
    expect(decodeState(forge({ ...state, preview: { "Meta Tags!": state.preview["meta-tags"] } }))).toBeUndefined();
    expect(decodeState(forge({ ...state, sha: "zz", keyword: 5 }))).toEqual({ v: 1, previewUrl: state.previewUrl, preview: state.preview, compareUrl: state.compareUrl });
    expect(decodeState("<!-- backlnk-github-action:state !!! -->")).toBeUndefined();
    expect(decodeState("no state here")).toBeUndefined();
  });
});

describe("runner commands", () => {
  it("escapes workflow command data", () => {
    expect(escapeData("50%\r\nnext")).toBe("50%25%0D%0Anext");
  });

  it("writes outputs with a delimiter that is not in the value", () => {
    const out = fileCommand("audits", '{"a":1}\nsecond line');
    const [first, ...rest] = out.trimEnd().split(/\r?\n/);
    const delimiter = first!.split("<<")[1]!;
    expect(first).toBe(`audits<<${delimiter}`);
    expect(rest).toEqual(['{"a":1}', "second line", delimiter]);
  });

  it("reads inputs the way the runner passes them", () => {
    expect(readInput({ "INPUT_API-KEY": "  bk_x  ", "INPUT_FAIL-ON": "issue" }, "api-key")).toBe("bk_x");
    expect(readInput({}, "fail-on")).toBe("");
  });
});
