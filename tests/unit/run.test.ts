import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Audit } from "../../src/api";
import { idempotencyKey, run } from "../../src/run";
import { MARKER, decodeState } from "../../src/state";
import { fakeApi, fakeGitHub, fakeRuntime, finding, KEY, noSleep, PREVIEW, PRODUCTION, sample, type FakeApiOptions } from "./fakes";

function eventFile(payload: unknown): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bk-gha-"));
  const file = path.join(dir, "event.json");
  writeFileSync(file, JSON.stringify(payload));
  return file;
}

const PR = { pull_request: { number: 7, head: { sha: "abcdef0123456789abcdef0123456789abcdef01", repo: { full_name: "octo/site" } }, base: { repo: { full_name: "octo/site" } } } };

function setup(inputs: Record<string, string> = {}, api: FakeApiOptions = {}, github = fakeGitHub(), event: unknown = PR) {
  const backlnk = fakeApi(api);
  const runner = fakeRuntime({ url: PREVIEW, "api-key": KEY, "github-token": "ghs_test", comment: "true", ...inputs }, { GITHUB_EVENT_PATH: eventFile(event), GITHUB_API_URL: "https://api.github.test" });
  const go = () => run(runner.rt, { fetch: backlnk.fetch, githubFetch: github.fetch, sleep: noSleep });
  return { backlnk, github, runner, go };
}

/** The preview gains a high issue (title) and fixes the share image, against the recorded production audit. */
const prChanges = (audit: Audit, side: string) => {
  if (side !== "preview" || audit.check !== "meta-tags") return;
  Object.assign(finding(audit, "meta.title"), { status: "Issue", severity: "High", title: "The page has no title" });
  Object.assign(finding(audit, "og.image"), { status: "Pass", severity: "None" });
};

describe("a run on a pull request", () => {
  it("checks preview and production, posts one comment with the diff and its state, and fails per fail-on", async () => {
    const { backlnk, github, runner, go } = setup({ "compare-url": PRODUCTION }, { edit: prChanges });
    expect(await go()).toBe("failed");

    // GET /usage first, then two submissions with forceFresh and gh-<run>-<attempt> idempotency keys.
    expect(backlnk.calls[0]!.url).toMatch(/\/api\/v1\/usage$/);
    const posts = backlnk.calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => (c.body as { url: string }).url)).toEqual([PREVIEW, PRODUCTION]);
    expect(posts.every((c) => (c.body as { forceFresh: boolean }).forceFresh === true)).toBe(true);
    expect(posts.map((c) => c.headers["idempotency-key"])).toEqual([expect.stringMatching(/^gh-123456789-1-p-[0-9a-f]{10}$/), expect.stringMatching(/^gh-123456789-1-c-[0-9a-f]{10}$/)]);
    expect(posts.every((c) => c.headers["x-backlnk-client"] === "github-action/0.0.0-test")).toBe(true);

    expect(github.comments).toHaveLength(1);
    const body = github.comments[0]!.body;
    expect(body.startsWith(MARKER)).toBe(true);
    expect(body).toContain("## BACKLNK checks: 1 new finding on this PR, 1 fixed");
    expect(body).toMatch(/### New on this PR \(1\)\n\n- \*\*Issue · High\*\* · \[Meta &amp; social preview\]\(https:\/\/backlnk\.com\/tools\/meta-tags-checker\): The page has no title · `meta\.title`.* ⛔/);
    expect(body).toContain("<summary>Fixed on this PR (1)</summary>");
    expect(body).toContain("Result: **failed** (`fail-on: high`): 1 finding marked ⛔.");
    expect(body).not.toMatch(/\/100|BACKLNK metric|\bscores?\b(?!`)/i); // rule ids such as `readability.score` are fine
    const state = decodeState(body)!;
    expect(state.previewUrl).toBe(PREVIEW);
    expect(Object.keys(state.preview)).toEqual(["meta-tags", "page-structure", "ai-crawler-access", "redirects-headers", "entity-schema"]);
    expect(state.sha).toBe(PR.pull_request.head.sha);

    expect(runner.summary()).toContain("## BACKLNK checks: 1 new finding on this PR, 1 fixed");
    expect(runner.summary()).not.toContain(MARKER);
    expect(runner.outputs).toMatchObject({ result: "failed", "new-count": "1", "fixed-count": "1" });
    expect(JSON.parse(runner.outputs.audits!).production["meta-tags"]).toBeTruthy();
    expect(runner.logs.some((l) => l.startsWith("error BACKLNK checks failed: 1 finding(s) at or above fail-on: high new on this pull request"))).toBe(true);
    expect(runner.logs).toContain(`mask ${KEY.length}`);
  });

  it("passes when nothing new reaches fail-on (the recorded audits: production has the same findings)", async () => {
    const { runner, go } = setup({ "compare-url": PRODUCTION, "fail-on": "warning" });
    expect(await go()).toBe("passed");
    expect(runner.outputs).toMatchObject({ result: "passed", "new-count": "0", "fixed-count": "0" });
    expect(runner.summary()).toContain("No new findings on this PR");
  });

  it("without compare-url gates on every preview finding", async () => {
    const { runner, go } = setup({ "fail-on": "issue" });
    expect(await go()).toBe("failed");
    expect(runner.summary()).toContain("## BACKLNK checks: 4 issues and 11 warnings on the preview");
    expect(runner.summary()).toContain("| Check | Issues | Warnings | Not assessed |");
  });

  it("on the next push to the same preview address, verifies the earlier audits and edits the same comment", async () => {
    const github = fakeGitHub();
    const first = setup({}, {}, github);
    await first.go();
    expect(github.comments).toHaveLength(1);
    const ids = decodeState(github.comments[0]!.body)!.preview;

    const second = setup({}, {}, github);
    // The second run talks to a fresh fake API: give it the first run's audits so they can be verified.
    for (const [id, a] of first.backlnk.audits) second.backlnk.audits.set(id, a);
    expect(await second.go()).toBe("failed");
    const verifies = second.backlnk.calls.filter((c) => c.url.endsWith("/verify"));
    expect(verifies.map((c) => c.url.split("/").at(-2))).toEqual(Object.values(ids));
    expect(verifies.every((c) => /^gh-123456789-1-v-[0-9a-f]{10}$/.test(c.headers["idempotency-key"]!))).toBe(true);
    expect(second.backlnk.calls.some((c) => c.method === "POST" && c.url.endsWith("/audits"))).toBe(false);
    expect(github.comments).toHaveLength(1);
    expect(github.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
    expect(github.comments[0]!.body).toContain("Since the last push: 0 fixed, 0 new, 35 still open, 0 not re-checked");
    expect(Object.values(decodeState(github.comments[0]!.body)!.preview)).not.toEqual(Object.values(ids));
  });

  it("starts fresh when the preview address changed, and when a verification is refused", async () => {
    const github = fakeGitHub();
    await setup({}, {}, github).go();
    const moved = setup({ url: "https://pr-7-b.preview.example/" }, {}, github);
    await moved.go();
    expect(moved.backlnk.calls.some((c) => c.url.endsWith("/verify"))).toBe(false);

    const refused = setup({ url: "https://pr-7-b.preview.example/" }, {}, github); // its fake API does not know the earlier audits: 404
    await refused.go();
    expect(refused.backlnk.calls.filter((c) => c.url.endsWith("/verify"))).toHaveLength(5);
    expect(refused.backlnk.calls.filter((c) => c.method === "POST" && c.url.endsWith("/audits"))).toHaveLength(1);
    expect(github.comments[0]!.body).toContain("Started fresh instead of re-checking the earlier run: meta-tags, page-structure");
  });

  it("does not trust a forged state: a verification on another address is dropped", async () => {
    const forged = setup();
    const audits = forged.backlnk.audits;
    audits.set("0f8fad5b-d9cb-469f-a165-70867728950e", { id: "0f8fad5b-d9cb-469f-a165-70867728950e", check: "meta-tags", url: "https://someone-else.example/", side: "preview", polls: 0 });
    const state = Buffer.from(JSON.stringify({ v: 1, previewUrl: PREVIEW, preview: { "meta-tags": "0f8fad5b-d9cb-469f-a165-70867728950e" } })).toString("base64url");
    forged.github.comments.push({ id: 1, body: `${MARKER}\nhello\n<!-- backlnk-github-action:state ${state} -->`, user: { login: "mallory", type: "User" } });
    await forged.go();
    expect(forged.backlnk.calls.filter((c) => c.method === "POST" && c.url.endsWith("/audits")).map((c) => (c.body as { checks: string[] }).checks)).toEqual([["meta-tags", "page-structure", "ai-crawler-access", "redirects-headers", "entity-schema"]]);
  });

  it("adds keyword-page-match and passes the keyword as keyphrase", async () => {
    const { backlnk, go } = setup({ keyword: "example domain", checks: "meta-tags", "fail-on": "none" });
    expect(await go()).toBe("passed");
    const post = backlnk.calls.find((c) => c.method === "POST")!;
    expect(post.body).toMatchObject({ checks: ["meta-tags", "keyword-page-match"], options: { keyphrase: "example domain" } });
  });
});

describe("errors", () => {
  it("explains a refused key (recorded 401) and starts nothing", async () => {
    const { backlnk, runner, go } = setup({ "api-key": `bk_${"Z".repeat(43)}` });
    expect(await go()).toBe("error");
    expect(runner.logs.find((l) => l.startsWith("error"))).toContain("BACKLNK refused the API key (invalid_api_key)");
    expect(backlnk.calls).toHaveLength(1);
    expect(runner.outputs.result).toBe("error");
  });

  it("stops before submitting when the key's quota cannot cover the run", async () => {
    const { backlnk, runner, go } = setup({ "compare-url": PRODUCTION }, { usage: { remainingToday: 6 } });
    expect(await go()).toBe("error");
    expect(runner.logs.find((l) => l.startsWith("error"))).toContain("needs 10 checks, but the key has 6 of 100 left in the last 24 hours");
    expect(backlnk.calls).toHaveLength(1);
    const hourly = setup({}, { usage: { remainingThisHour: 2 } });
    expect(await hourly.go()).toBe("error");
    expect(hourly.runner.logs.find((l) => l.startsWith("error"))).toContain("2 of 40 left this hour");
  });

  it("reports a daily limit with Retry-After (documented 429) without waiting", async () => {
    const daily = sample("_documented-429-daily-limit").response;
    const slept: number[] = [];
    const backlnk = fakeApi({ override: { "POST /audits": () => new Response(JSON.stringify(daily.body), { status: 429, headers: daily.headers }) } });
    const runner = fakeRuntime({ url: PREVIEW, "api-key": KEY, comment: "false" });
    expect(await run(runner.rt, { fetch: backlnk.fetch, sleep: async (ms) => void slept.push(ms) })).toBe("error");
    expect(runner.logs.find((l) => l.startsWith("error"))).toMatch(/limit for this key was reached \(daily_limit\).*Try again in 90 min \(Retry-After\)/);
    expect(slept).toEqual([]);
    expect(runner.summary()).toContain("could not run");
  });

  it("waits a short Retry-After once and retries with the same Idempotency-Key (documented 429 rate_limited)", async () => {
    const hourly = sample("_documented-429-rate-limited").response;
    const slept: number[] = [];
    const backlnk = fakeApi({ override: { "POST /audits": (_c, n) => (n === 1 ? new Response(JSON.stringify(hourly.body), { status: 429, headers: hourly.headers }) : undefined) } });
    const runner = fakeRuntime({ url: PREVIEW, "api-key": KEY, comment: "false", "fail-on": "none" });
    expect(await run(runner.rt, { fetch: backlnk.fetch, sleep: async (ms) => void slept.push(ms) })).toBe("passed");
    expect(slept[0]).toBe(30_000);
    const keys = backlnk.calls.filter((c) => c.method === "POST").map((c) => c.headers["idempotency-key"]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("keeps going when production cannot be checked, and says so", async () => {
    const { runner, go } = setup({ "compare-url": PRODUCTION, "fail-on": "none" }, { override: { "POST /audits": (c) => ((c.body as { url: string }).url === PRODUCTION ? new Response(JSON.stringify({ error: { code: "invalid_target", message: "The address resolves to a private network." } }), { status: 400 }) : undefined) } });
    expect(await go()).toBe("passed");
    expect(runner.logs.some((l) => l.startsWith("warning Production could not be checked"))).toBe(true);
    expect(runner.summary()).toContain("not compared with production: BACKLNK answered HTTP 400 (invalid\\_target)");
  });

  it("fails a check that does not finish in time instead of calling it passed", async () => {
    let clock = 0;
    const backlnk = fakeApi({ pollsBeforeDone: 10_000 });
    const runner = fakeRuntime({ url: PREVIEW, "api-key": KEY, comment: "false", "wait-minutes": "1", checks: "meta-tags" });
    expect(await run(runner.rt, { fetch: backlnk.fetch, now: () => clock, sleep: async (ms) => void (clock += ms) })).toBe("failed");
    expect(runner.summary()).toContain("the check could not run: The check meta-tags is still queued after 1 min.");
    expect(runner.outputs["not-assessed-count"]).toBe("1");
  });

  it("writes the summary when the comment cannot be written (fork pull request: read-only token)", async () => {
    const { runner, go } = setup({ "fail-on": "none" }, {}, fakeGitHub({ refuseWrites: 403 }));
    expect(await go()).toBe("passed");
    expect(runner.logs.some((l) => l.startsWith("warning Could not write the pull request comment") && l.includes("pull-requests: write"))).toBe(true);
    expect(runner.summary()).toContain("## BACKLNK checks:");
  });

  it("refuses bad inputs before any request", async () => {
    const { backlnk, runner, go } = setup({ "fail-on": "sometimes" });
    expect(await go()).toBe("error");
    expect(backlnk.calls).toHaveLength(0);
    expect(runner.outputs.result).toBe("error");
  });
});

describe("pull request discovery", () => {
  it("finds the open pull request of a deployment_status run by its commit", async () => {
    const github = fakeGitHub({ pullsForCommit: [42] });
    const { go } = setup({ "fail-on": "none" }, {}, github, { deployment: { sha: "1234567abcdef" }, deployment_status: { environment_url: PREVIEW } });
    await go();
    expect(github.calls[0]!.url).toBe("https://api.github.test/repos/octo/site/commits/1234567abcdef/pulls");
    expect(github.calls.find((c) => c.method === "POST")!.url).toBe("https://api.github.test/repos/octo/site/issues/42/comments");
  });

  it("reports to the job summary only when the run has no pull request", async () => {
    const github = fakeGitHub();
    const { runner, go } = setup({ "fail-on": "none" }, {}, github, {});
    await go();
    expect(github.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
    expect(runner.logs).toContain("info No pull request for this run: the report goes to the job summary only.");
  });
});

describe("idempotency keys", () => {
  it("are gh-<run id>-<attempt>-<kind>-<hash>, differ per job and request, and fit the API's pattern", () => {
    const env = { GITHUB_RUN_ID: "987", GITHUB_RUN_ATTEMPT: "3", GITHUB_JOB: "a" };
    const k = idempotencyKey(env, "p", PREVIEW, "meta-tags");
    expect(k).toMatch(/^gh-987-3-p-[0-9a-f]{10}$/);
    expect(idempotencyKey(env, "p", PREVIEW, "meta-tags")).toBe(k);
    expect(idempotencyKey({ ...env, GITHUB_JOB: "b" }, "p", PREVIEW, "meta-tags")).not.toBe(k);
    expect(idempotencyKey({ ...env, GITHUB_RUN_ATTEMPT: "4" }, "p", PREVIEW, "meta-tags")).not.toBe(k);
    expect(idempotencyKey({}, "p")).toMatch(/^gh-[0-9a-f]{20}-1-p-[0-9a-f]{10}$/);
  });
});
