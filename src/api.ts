// BACKLNK public REST API v1 client (contract/api-v1.md; recorded answers in contract/samples/). Only the calls the action
// makes: GET /usage, POST /audits, GET /audits/{id}, POST /audits/{id}/verify. The key travels in the Authorization header
// only and is never part of a message, a URL or a log line.

export type AuditState = "Queued" | "Running" | "Completed" | "Partial" | "Failed" | "Cancelled" | "Expired";
export type FindingStatus = "Pass" | "Issue" | "Warning" | "Informational" | "NotApplicable" | "NotAssessed";
export type Severity = "None" | "Low" | "Medium" | "High";

export const TERMINAL_STATES: readonly AuditState[] = ["Completed", "Partial", "Failed", "Cancelled", "Expired"];
export const isTerminal = (s: AuditState) => TERMINAL_STATES.includes(s);

export interface Usage {
  kind: string;
  dailyLimit: number | null;
  usedToday: number;
  remainingToday: number | null;
  hourlyLimit: number;
  usedThisHour: number;
  remainingThisHour: number;
}

export interface Evidence {
  url?: string;
  excerpt?: string;
  location?: string;
}

export interface Finding {
  ruleId: string;
  status: FindingStatus;
  severity: Severity;
  title: string;
  explanation: string;
  recommendation?: string;
  evidence: Evidence[];
  moreEvidence?: number;
  documentation?: string;
}

export interface Counts {
  issues: number;
  warnings: number;
  informational: number;
  passed: number;
  notAssessed: number;
  notApplicable: number;
}

export interface ComparisonEntry {
  ruleId: string;
  title: string;
  before?: { status: FindingStatus; severity: Severity };
  after?: Finding;
}

export interface Comparison {
  baselineAuditId: string;
  baselineMeasuredAt?: string;
  counts: { fixed: number; new: number; stillOpen: number; notRechecked: number };
  fixed: ComparisonEntry[];
  new: ComparisonEntry[];
  stillOpen: ComparisonEntry[];
  notRechecked: ComparisonEntry[];
  omitted?: number;
}

export interface Audit {
  id: string;
  check: string;
  checkName: string;
  url: string;
  state: AuditState;
  stage?: string;
  submittedAt: string;
  measuredAt?: string;
  completedAt?: string;
  reused: boolean;
  baselineAuditId?: string;
  summary?: string;
  counts?: Counts;
  coverage?: { discovered: number; sampled: number; checked: number; skipped: number; failed: number; limits: string[]; notAssessed: string[] };
  findingsShown?: "actions" | "all";
  findings: Finding[];
  findingsOmitted?: number;
  comparison?: Comparison;
  error?: { code: string; message: string };
}

export interface Submission {
  submissionId: string;
  acceptedAt: string;
  idempotentReplay: boolean;
  audits: { id: string; check: string; state: AuditState; url: string; reused: boolean; baselineAuditId?: string }[];
}

export interface SubmitBody {
  url: string;
  checks: string[];
  options?: { keyphrase?: string };
  forceFresh: boolean;
}

/** An answer of the API that is not a success: its HTTP status, the API's error code and message, and Retry-After. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Seconds from Retry-After (429, 503), when the server sent one. */
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const API_KEY_PATTERN = /^bk_[A-Za-z0-9_-]{40,60}$/;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,100}$/;

/** Retry-After as seconds: delta-seconds or an HTTP date (RFC 9110 §10.2.3); undefined when absent or unreadable. */
export function retryAfterSeconds(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - now) / 1000));
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface ClientOptions {
  baseUrl: string;
  key: string;
  /** X-Backlnk-Client: `github-action/<version>` (counted as the client "ci" in BACKLNK's statistics). */
  clientTag: string;
  userAgent: string;
  fetch?: Fetch;
  /** Per-request time limit. */
  timeoutMs?: number;
}

export class BacklnkClient {
  private readonly base: string;
  private readonly fetchImpl: Fetch;

  constructor(private readonly options: ClientOptions) {
    this.base = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.key}`,
      Accept: "application/json",
      "X-Backlnk-Client": this.options.clientTag,
      "User-Agent": this.options.userAgent,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.base}/api/v1${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      });
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      throw new ApiError(0, "network", `BACKLNK could not be reached (${method} /api/v1${path}): ${reason}`);
    }
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (response.ok) {
      if (parsed === null) throw new ApiError(response.status, "invalid_response", `BACKLNK answered ${method} /api/v1${path} with a body that is not JSON.`);
      return parsed as T;
    }
    const error = isObject(parsed) && isObject(parsed.error) ? parsed.error : {};
    const code = typeof error.code === "string" ? error.code : response.status === 429 ? "rate_limited" : "http_" + response.status;
    const message = typeof error.message === "string" ? error.message : `BACKLNK answered ${method} /api/v1${path} with HTTP ${response.status}.`;
    throw new ApiError(response.status, code, message, retryAfterSeconds(response.headers.get("retry-after")));
  }

  usage(): Promise<Usage> {
    return this.call<Usage>("GET", "/usage");
  }

  submit(body: SubmitBody, idempotencyKey: string): Promise<Submission> {
    return this.call<Submission>("POST", "/audits", body, idempotencyKey).then(checkSubmission);
  }

  audit(id: string, detail: "actions" | "all"): Promise<Audit> {
    return this.call<Audit>("GET", `/audits/${encodeURIComponent(id)}${detail === "actions" ? "?detail=actions" : ""}`).then(checkAudit);
  }

  verify(id: string, idempotencyKey: string): Promise<Submission> {
    return this.call<Submission>("POST", `/audits/${encodeURIComponent(id)}/verify`, undefined, idempotencyKey).then(checkSubmission);
  }
}

function checkSubmission(s: Submission): Submission {
  if (!isObject(s) || typeof s.submissionId !== "string" || !Array.isArray(s.audits) || s.audits.some((a) => !isObject(a) || typeof a.id !== "string" || typeof a.check !== "string"))
    throw new ApiError(200, "invalid_response", "BACKLNK answered the submission in an unexpected shape.");
  return s;
}

function checkAudit(a: Audit): Audit {
  if (!isObject(a) || typeof a.id !== "string" || typeof a.state !== "string" || !Array.isArray(a.findings))
    throw new ApiError(200, "invalid_response", "BACKLNK answered an audit in an unexpected shape.");
  return a;
}
