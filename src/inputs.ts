// The action's inputs (action.yml), validated before anything is sent: a mistake in the workflow file fails fast with a
// message that names the input, and never spends a check of the key's quota.
import { API_KEY_PATTERN } from "./api";
import { FAIL_ON, type FailOn } from "./diff";
import data from "./data/checks.generated.json";

export const DEFAULT_CHECKS = ["meta-tags", "page-structure", "ai-crawler-access", "redirects-headers", "entity-schema"] as const;
export const KEYWORD_CHECK = "keyword-page-match";

export interface Inputs {
  url: string;
  apiKey: string;
  checks: string[];
  keyword?: string;
  compareUrl?: string;
  failOn: FailOn;
  comment: boolean;
  githubToken: string;
  waitMinutes: number;
  apiUrl: string;
}

export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

/** An absolute http(s) address without credentials; `https://` is added when the scheme is missing. */
export function parseUrl(name: string, raw: string): string {
  const value = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new InputError(`${name} is not a web address: ${JSON.stringify(raw.slice(0, 100))}.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new InputError(`${name} must start with https:// (or http://).`);
  if (url.username || url.password) throw new InputError(`${name} must not contain a user name or password: previews behind a login are not supported.`);
  if (value.length > 2048) throw new InputError(`${name} is longer than 2,048 characters.`);
  return url.toString();
}

const bool = (name: string, raw: string, fallback: boolean): boolean => {
  if (raw === "") return fallback;
  if (/^(true|yes|1|on)$/i.test(raw)) return true;
  if (/^(false|no|0|off)$/i.test(raw)) return false;
  throw new InputError(`${name} must be true or false, not ${JSON.stringify(raw.slice(0, 20))}.`);
};

export function parseChecks(raw: string, keyword: string | undefined): string[] {
  const listed = raw === "" ? [...DEFAULT_CHECKS] : raw.split(/[\s,]+/).map((c) => c.trim().toLowerCase()).filter(Boolean);
  const checks = [...new Set(listed)];
  const bad = checks.filter((c) => !/^[a-z0-9-]{1,40}$/.test(c));
  if (bad.length > 0) throw new InputError(`checks: ${bad.map((c) => JSON.stringify(c.slice(0, 40))).join(", ")} is not a check id. Ids: ${Object.keys(data.checks).join(", ")}.`);
  const websiteOnly = checks.filter((c) => data.modelAssistedChecks.includes(c));
  if (websiteOnly.length > 0) throw new InputError(`checks: ${websiteOnly.join(", ")} run on backlnk.com only (they call a hosted language model) and never with an API key.`);
  if (checks.includes(KEYWORD_CHECK) && !keyword) throw new InputError(`checks: ${KEYWORD_CHECK} needs the keyword input.`);
  if (keyword && !checks.includes(KEYWORD_CHECK)) checks.push(KEYWORD_CHECK);
  if (checks.length === 0) throw new InputError("checks: name at least one check.");
  if (checks.length > 20) throw new InputError("checks: at most 20 checks per run.");
  return checks;
}

export function parseInputs(input: (name: string) => string): Inputs {
  const urlRaw = input("url");
  if (!urlRaw) throw new InputError("url is required: the preview deployment's address.");
  const apiKey = input("api-key");
  if (!apiKey) throw new InputError("api-key is empty. Store your BACKLNK key as a repository secret and pass it as api-key: ${{ secrets.BACKLNK_API_KEY }}. Workflows started from forks get no secrets. Get a free key at https://backlnk.com/developers.");
  if (!API_KEY_PATTERN.test(apiKey)) throw new InputError("api-key does not look like a BACKLNK key (bk_ followed by 40 to 60 letters, digits, - or _). Get a free key at https://backlnk.com/developers.");
  const keywordRaw = input("keyword").replace(/\s+/g, " ").trim();
  if (keywordRaw.length > 120) throw new InputError("keyword is longer than 120 characters.");
  const keyword = keywordRaw || undefined;
  const failOnRaw = (input("fail-on") || "high").toLowerCase();
  if (!(FAIL_ON as readonly string[]).includes(failOnRaw)) throw new InputError(`fail-on must be one of ${FAIL_ON.join(", ")}, not ${JSON.stringify(failOnRaw.slice(0, 20))}.`);
  const waitRaw = input("wait-minutes") || "10";
  const waitMinutes = Number(waitRaw);
  if (!Number.isInteger(waitMinutes) || waitMinutes < 1 || waitMinutes > 30) throw new InputError("wait-minutes must be a whole number from 1 to 30.");
  const compareRaw = input("compare-url");
  const apiUrl = parseUrl("api-url", input("api-url") || "https://backlnk.com").replace(/\/+$/, "");
  const url = parseUrl("url", urlRaw);
  const compareUrl = compareRaw ? parseUrl("compare-url", compareRaw) : undefined;
  if (compareUrl && compareUrl === url) throw new InputError("compare-url is the same address as url: give the production page to compare with.");
  return {
    url,
    apiKey,
    checks: parseChecks(input("checks"), keyword),
    ...(keyword ? { keyword } : {}),
    ...(compareUrl ? { compareUrl } : {}),
    failOn: failOnRaw as FailOn,
    comment: bool("comment", input("comment"), true),
    githubToken: input("github-token"),
    waitMinutes,
    apiUrl,
  };
}
