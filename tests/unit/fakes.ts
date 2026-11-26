// Test doubles built from the recorded answers in contract/samples/ (recorded from a BACKLNK test stack): a BACKLNK API that
// serves them for any id and address, GitHub's comment API in memory, and a runner that records outputs and logs.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Audit, Fetch, Finding } from "../../src/api";
import type { Runtime } from "../../src/runtime";

const SAMPLES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "contract", "samples");

export interface Sample {
  request: { method: string; path: string; headers: string[]; body?: unknown };
  response: { status: number; headers: Record<string, string>; body: unknown };
}

export const sample = (name: string): Sample => JSON.parse(readFileSync(path.join(SAMPLES, `${name}.json`), "utf8")) as Sample;
export const sampleNames = () => readdirSync(SAMPLES).map((f) => f.replace(/\.json$/, ""));
export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** A recorded audit (full detail) for a check and side. */
export const recordedAudit = (side: "preview" | "production" | "verified", check: string): Audit => clone(sample(`${side}-${check}`).response.body as Audit);

export const KEY = `bk_${"T".repeat(43)}`;
export const PREVIEW = "https://pr-7.preview.example/";
export const PRODUCTION = "https://www.example.com/";

let counter = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const fromSample = (s: Sample, override?: unknown) => json(s.response.status, override ?? s.response.body, s.response.headers);

interface FakeAudit {
  id: string;
  check: string;
  url: string;
  side: "preview" | "production" | "verified";
  polls: number;
  baselineAuditId?: string;
}

export interface FakeApiOptions {
  /** GET /audits/{id} answers "Queued" this many times before the result. */
  pollsBeforeDone?: number;
  /** Changes a preview (or production) audit before it is served. */
  edit?: (audit: Audit, side: "preview" | "production" | "verified") => void;
  usage?: Partial<{ usedToday: number; remainingToday: number | null; dailyLimit: number | null; usedThisHour: number; remainingThisHour: number }>;
  /** A response for a route instead of the fake's own ("POST /audits", "GET /usage", "POST /verify", "GET /audits"). */
  override?: Partial<Record<string, (call: Call, n: number) => Response | undefined>>;
}

/** The BACKLNK API: submissions get new ids; audits answer from the samples of their check and side. */
export function fakeApi(options: FakeApiOptions = {}) {
  const calls: Call[] = [];
  const audits = new Map<string, FakeAudit>();
  const counts = new Map<string, number>();
  const fetch: Fetch = async (url, init) => {
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const call: Call = { method: init.method ?? "GET", url, headers, ...(body !== undefined ? { body } : {}) };
    calls.push(call);
    const route = new URL(url);
    const p = route.pathname.replace(/^\/api\/v1/, "");
    const name = p === "/usage" ? "GET /usage" : p === "/audits" ? "POST /audits" : p.endsWith("/verify") ? "POST /verify" : "GET /audits";
    counts.set(name, (counts.get(name) ?? 0) + 1);
    const forced = options.override?.[name]?.(call, counts.get(name)!);
    if (forced) return forced;
    if (headers.authorization !== `Bearer ${KEY}`) return fromSample(sample("error-unknown-api-key"));

    if (name === "GET /usage") {
      const usage = { ...(sample("usage").response.body as Record<string, unknown>), usedToday: 10, remainingToday: 90, usedThisHour: 2, remainingThisHour: 38, ...options.usage };
      return json(200, usage);
    }
    if (name === "POST /audits") {
      const b = body as { url: string; checks: string[] };
      const side = b.url === PRODUCTION ? "production" : "preview";
      const sub = clone(sample("submission").response.body) as { audits: Record<string, unknown>[] } & Record<string, unknown>;
      sub.audits = b.checks.map((check) => {
        const id = uuid();
        audits.set(id, { id, check, url: b.url, side, polls: 0 });
        return { id, check, state: "Queued", url: b.url, reused: false, links: { self: `https://backlnk.com/api/v1/audits/${id}` } };
      });
      sub.idempotentReplay = false;
      return json(202, sub);
    }
    if (name === "POST /verify") {
      const original = audits.get(p.split("/")[2]!);
      if (!original) return fromSample(sample("error-verify-not-found"));
      const id = uuid();
      audits.set(id, { id, check: original.check, url: original.url, side: "verified", polls: 0, baselineAuditId: original.id });
      const sub = clone(sample("verify").response.body) as { audits: Record<string, unknown>[] } & Record<string, unknown>;
      sub.audits = [{ id, check: original.check, state: "Queued", url: original.url, reused: false, baselineAuditId: original.id, links: { self: "" } }];
      return json(202, sub);
    }
    const a = audits.get(p.split("/")[2]!);
    if (!a) return fromSample(sample("error-not-found"));
    if (a.polls++ < (options.pollsBeforeDone ?? 1)) {
      const polling = clone(sample("preview-polling").response.body) as Audit;
      return json(200, { ...polling, id: a.id, check: a.check, url: a.url, state: "Queued" });
    }
    const recorded = (side: "preview" | "production", check: string): Audit =>
      sampleNames().includes(`${side}-${check}`) ? recordedAudit(side, check) : { ...recordedAudit(side, "entity-schema"), check, checkName: check, findings: [], counts: undefined }; // no recording (keyword-page-match): a finished audit without findings
    const source = a.side === "verified" ? (a.check === "meta-tags" ? recordedAudit("verified", "meta-tags") : { ...recorded("preview", a.check), comparison: clone(recordedAudit("verified", "meta-tags").comparison) }) : recorded(a.side, a.check);
    const audit: Audit = { ...source, id: a.id, check: a.check, url: a.url, ...(a.baselineAuditId ? { baselineAuditId: a.baselineAuditId } : {}) };
    if (audit.comparison && a.baselineAuditId) audit.comparison.baselineAuditId = a.baselineAuditId;
    options.edit?.(audit, a.side);
    if (route.searchParams.get("detail") === "actions") audit.findings = audit.findings.filter((f) => f.status === "Issue" || f.status === "Warning");
    return json(200, audit);
  };
  return { fetch, calls, audits };
}

export interface FakeComment {
  id: number;
  body: string;
  user: { login: string; type: string };
}

/** GitHub's issue comments in memory, for repository octo/site. */
export function fakeGitHub(options: { comments?: FakeComment[]; refuseWrites?: number; pullsForCommit?: number[] } = {}) {
  const comments: FakeComment[] = options.comments ?? [];
  const calls: Call[] = [];
  let next = 1000;
  const fetch: Fetch = async (url, init) => {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as { body: string }) : undefined;
    calls.push({ method: init.method ?? "GET", url, headers: (init.headers ?? {}) as Record<string, string>, ...(body ? { body } : {}) });
    const u = new URL(url);
    if (/\/commits\/[^/]+\/pulls$/.test(u.pathname)) return json(200, (options.pullsForCommit ?? []).map((n) => ({ number: n, state: "open" })));
    if (init.method === "GET") return json(200, comments.slice((Number(u.searchParams.get("page") ?? "1") - 1) * 100).slice(0, 100));
    if (options.refuseWrites) return json(options.refuseWrites, { message: "Resource not accessible by integration" });
    if (init.method === "POST") {
      const c = { id: next++, body: body!.body, user: { login: "github-actions[bot]", type: "Bot" } };
      comments.push(c);
      return json(201, c);
    }
    const id = Number(u.pathname.split("/").pop());
    const c = comments.find((x) => x.id === id);
    if (!c) return json(404, { message: "Not Found" });
    c.body = body!.body;
    return json(200, c);
  };
  return { fetch, comments, calls };
}

/** A runner with fixed inputs that records what the action writes. */
export function fakeRuntime(inputs: Record<string, string>, env: Record<string, string> = {}) {
  const outputs: Record<string, string> = {};
  const logs: string[] = [];
  let summary = "";
  const rt: Runtime = {
    env: { GITHUB_REPOSITORY: "octo/site", GITHUB_RUN_ID: "123456789", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "seo", GITHUB_EVENT_NAME: "pull_request", ...env },
    input: (name) => (inputs[name] ?? "").trim(),
    setOutput: (name, value) => {
      outputs[name] = value;
    },
    appendSummary: (md) => {
      summary += md;
    },
    info: (m) => logs.push(`info ${m}`),
    warning: (m) => logs.push(`warning ${m}`),
    error: (m) => logs.push(`error ${m}`),
    mask: (s) => logs.push(`mask ${s.length}`),
    group: async (title, fn) => {
      logs.push(`group ${title}`);
      return fn();
    },
  };
  return { rt, outputs, logs, summary: () => summary };
}

/** A finding of a recorded audit by rule id. */
export function finding(audit: Audit, ruleId: string): Finding {
  const f = audit.findings.find((x) => x.ruleId === ruleId);
  if (!f) throw new Error(`no finding ${ruleId}`);
  return f;
}

export const noSleep = async () => {};
