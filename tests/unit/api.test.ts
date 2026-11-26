import { describe, expect, it } from "vitest";
import { ApiError, BacklnkClient, retryAfterSeconds, type Fetch } from "../../src/api";
import { BACKOFF_MS, waitForAudits } from "../../src/poll";
import { fakeApi, KEY, PREVIEW, sample, type Sample } from "./fakes";

const replay = (s: Sample): Fetch => async () => new Response(JSON.stringify(s.response.body), { status: s.response.status, headers: s.response.headers });
const client = (fetch: Fetch, key = KEY) => new BacklnkClient({ baseUrl: "https://backlnk.com/", key, clientTag: "github-action/1.2.3", userAgent: "backlnk-github-action/1.2.3", fetch });

describe("API client (recorded answers)", () => {
  it("sends the key only as a Bearer header, the client tag and the Idempotency-Key", async () => {
    const api = fakeApi();
    await client(api.fetch).submit({ url: PREVIEW, checks: ["meta-tags"], forceFresh: true }, "gh-1-1-p-0123456789");
    const call = api.calls[0]!;
    expect(call.url).toBe("https://backlnk.com/api/v1/audits");
    expect(call.headers).toMatchObject({ authorization: `Bearer ${KEY}`, "x-backlnk-client": "github-action/1.2.3", "idempotency-key": "gh-1-1-p-0123456789", "content-type": "application/json" });
    expect(call.url).not.toContain(KEY);
    expect(call.body).toEqual({ url: PREVIEW, checks: ["meta-tags"], forceFresh: true });
  });

  it("reads usage", async () => {
    const usage = await client(fakeApi().fetch).usage();
    expect(usage).toMatchObject({ kind: "api", dailyLimit: 100, remainingToday: 90, hourlyLimit: 40, remainingThisHour: 38 });
  });

  it.each(["error-api-key-required", "error-unknown-api-key", "error-invalid-api-key"])("maps the recorded 401 %s to an ApiError with its code", async (name) => {
    const s = sample(name);
    const e = await client(replay(s)).usage().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 401, code: (s.response.body as { error: { code: string } }).error.code });
  });

  it("keeps Retry-After of a 429 (documented daily_limit and rate_limited answers)", async () => {
    const daily = await client(replay(sample("_documented-429-daily-limit"))).submit({ url: PREVIEW, checks: ["meta-tags"], forceFresh: true }, "gh-1-1-p-0123456789").catch((x: unknown) => x);
    expect(daily).toMatchObject({ status: 429, code: "daily_limit", retryAfter: 5400 });
    const hourly = await client(replay(sample("_documented-429-rate-limited"))).submit({ url: PREVIEW, checks: ["meta-tags"], forceFresh: true }, "gh-1-1-p-0123456789").catch((x: unknown) => x);
    expect(hourly).toMatchObject({ status: 429, code: "rate_limited", retryAfter: 30 });
  });

  it.each(["error-unknown-check", "error-check-not-available", "error-invalid-idempotency-key", "error-not-found", "error-verify-not-found"])("maps the recorded refusal %s", async (name) => {
    const s = sample(name);
    const e = (await client(replay(s)).audit("0f8fad5b-d9cb-469f-a165-70867728950e", "actions").catch((x: unknown) => x)) as ApiError;
    expect(e.status).toBe(s.response.status);
    expect(e.message).toBe((s.response.body as { error: { message: string } }).error.message);
  });

  it("reports network errors and bodies that are not JSON", async () => {
    const down: Fetch = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(client(down).usage()).rejects.toMatchObject({ status: 0, code: "network" });
    const html: Fetch = async () => new Response("<html>", { status: 200 });
    await expect(client(html).usage()).rejects.toMatchObject({ code: "invalid_response" });
    const gateway: Fetch = async () => new Response("Bad gateway", { status: 502 });
    await expect(client(gateway).usage()).rejects.toMatchObject({ status: 502, code: "http_502" });
  });

  it("refuses answers in an unexpected shape", async () => {
    const weird: Fetch = async () => new Response(JSON.stringify({ hello: 1 }), { status: 202 });
    await expect(client(weird).submit({ url: PREVIEW, checks: ["meta-tags"], forceFresh: true }, "gh-1-1-p-0123456789")).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("reads Retry-After as seconds or an HTTP date", () => {
    expect(retryAfterSeconds("120")).toBe(120);
    expect(retryAfterSeconds("Wed, 26 Nov 2026 10:01:00 GMT", Date.parse("Wed, 26 Nov 2026 10:00:00 GMT"))).toBe(60);
    expect(retryAfterSeconds("soon")).toBeUndefined();
    expect(retryAfterSeconds(null)).toBeUndefined();
  });
});

describe("polling", () => {
  it("backs off 2, 3, 5 … s until terminal, then reads each audit in full", async () => {
    const api = fakeApi({ pollsBeforeDone: 4 });
    const sub = await client(api.fetch).submit({ url: PREVIEW, checks: ["meta-tags", "page-structure"], forceFresh: true }, "gh-1-1-p-0123456789");
    const slept: number[] = [];
    const results = await waitForAudits(client(api.fetch), sub.audits.map((a) => a.id), { budgetMs: 600_000, sleep: async (ms) => void slept.push(ms) });
    expect(slept).toEqual([2000, 3000, 5000, 8000]);
    expect([...results.values()].every((r) => r.ok && r.audit.state === "Completed")).toBe(true);
    const gets = api.calls.filter((c) => c.method === "GET").map((c) => new URL(c.url).search);
    expect(gets.filter((q) => q === "?detail=actions")).toHaveLength(10);
    expect(gets.filter((q) => q === "")).toHaveLength(2); // one full read per audit
    const full = [...results.values()][0]!;
    expect(full.ok && full.audit.findings.some((f) => f.status === "Pass")).toBe(true);
  });

  it("waits at least Retry-After on a 429 and keeps going", async () => {
    let n = 0;
    const api = fakeApi({ pollsBeforeDone: 0, override: { "GET /audits": () => (n++ === 0 ? new Response(JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }), { status: 429, headers: { "retry-after": "20" } }) : undefined) } });
    const sub = await client(api.fetch).submit({ url: PREVIEW, checks: ["meta-tags"], forceFresh: true }, "gh-1-1-p-0123456789");
    const slept: number[] = [];
    const results = await waitForAudits(client(api.fetch), [sub.audits[0]!.id], { budgetMs: 600_000, sleep: async (ms) => void slept.push(ms) });
    expect(slept).toEqual([20_000]);
    expect([...results.values()][0]!.ok).toBe(true);
  });

  it("stops at the time budget and says which check is still running", async () => {
    const api = fakeApi({ pollsBeforeDone: 1000 });
    const sub = await client(api.fetch).submit({ url: PREVIEW, checks: ["meta-tags"], forceFresh: true }, "gh-1-1-p-0123456789");
    let clock = 0;
    const results = await waitForAudits(client(api.fetch), [sub.audits[0]!.id], { budgetMs: 60_000, now: () => clock, sleep: async (ms) => void (clock += ms) });
    const r = [...results.values()][0]!;
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("timeout");
      expect(r.error.message).toContain("meta-tags is still queued after 1 min");
    }
    expect(clock).toBeLessThanOrEqual(60_000);
    expect(BACKOFF_MS.at(-1)).toBe(15_000);
  });

  it("gives up on an audit at once for a final refusal (404)", async () => {
    const api = fakeApi();
    const results = await waitForAudits(client(api.fetch), ["0f8fad5b-d9cb-469f-a165-70867728950e"], { budgetMs: 600_000, sleep: async () => {} });
    const r = [...results.values()][0]!;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.status).toBe(404);
    expect(api.calls).toHaveLength(1);
  });
});
