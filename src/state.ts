// The sticky comment's hidden state: which preview and production audits the last run made, so the next push can re-check
// the same preview with POST /audits/{id}/verify when its address has not changed. Stored as base64url JSON inside an HTML
// comment (never shown). Anyone who can comment on the pull request could write such a comment, so a parsed state is only
// a hint: every value is validated here, and run.ts checks that a verification really ran on the current preview address.

export const MARKER = "<!-- backlnk-github-action -->";
const STATE = /<!-- backlnk-github-action:state ([A-Za-z0-9_-]{1,8000}) -->/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHECK = /^[a-z0-9-]{1,40}$/;

export interface RunState {
  v: 1;
  previewUrl: string;
  compareUrl?: string;
  keyword?: string;
  /** Check id → the preview audit id of that run (finished ones only: they can be verified). */
  preview: Record<string, string>;
  /** Check id → the production audit id. */
  production?: Record<string, string>;
  /** The commit the run checked. */
  sha?: string;
}

const toBase64Url = (s: string) => Buffer.from(s, "utf8").toString("base64url");

export function encodeState(state: RunState): string {
  return `<!-- backlnk-github-action:state ${toBase64Url(JSON.stringify(state))} -->`;
}

function idMap(v: unknown): Record<string, string> | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const entries = Object.entries(v as Record<string, unknown>).filter(([k, id]) => CHECK.test(k) && typeof id === "string" && ID.test(id));
  return entries.length > 0 && entries.length <= 30 ? (Object.fromEntries(entries) as Record<string, string>) : undefined;
}

const httpUrl = (v: unknown) => (typeof v === "string" && v.length <= 2048 && /^https?:\/\/\S+$/i.test(v) ? v : undefined);

/** The state in a comment body, or undefined when there is none or it does not validate. */
export function decodeState(body: string): RunState | undefined {
  const m = STATE.exec(body);
  if (!m) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(m[1]!, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const previewUrl = httpUrl(r.previewUrl);
  const preview = idMap(r.preview);
  if (r.v !== 1 || !previewUrl || !preview) return undefined;
  const compareUrl = httpUrl(r.compareUrl);
  const production = idMap(r.production);
  const keyword = typeof r.keyword === "string" && r.keyword.length <= 120 ? r.keyword : undefined;
  const sha = typeof r.sha === "string" && /^[0-9a-f]{7,64}$/i.test(r.sha) ? r.sha : undefined;
  return { v: 1, previewUrl, preview, ...(compareUrl ? { compareUrl } : {}), ...(production ? { production } : {}), ...(keyword ? { keyword } : {}), ...(sha ? { sha } : {}) };
}
