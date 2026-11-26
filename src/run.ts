// One run of the action (docs/design.md "Flow"):
//   inputs → GET /usage (key and quota) → the pull request and its earlier comment → preview: POST /audits/{id}/verify for
//   each check of the earlier run when the preview address is the same, POST /audits (forceFresh) for the rest →
//   production: POST /audits (forceFresh) when compare-url is set → poll every audit to a terminal state → compare by rule
//   and status → job summary, sticky comment, outputs → exit code from fail-on.
import { createHash, randomUUID } from "node:crypto";
import { ApiError, BacklnkClient, IDEMPOTENCY_KEY_PATTERN, realSleep, type Fetch, type Sleep, type Submission, type SubmitBody, type Usage } from "./api";
import { diffCheck, verdict, type CheckDiff } from "./diff";
import { GitHubClient, GitHubError, pullContext, type Comment } from "./github";
import { InputError, parseInputs, type Inputs } from "./inputs";
import { waitForAudits, type PollResult } from "./poll";
import { renderComment, renderSummary, type ReportInput } from "./render";
import type { Runtime } from "./runtime";
import { decodeState, type RunState } from "./state";
import data from "./data/checks.generated.json";

declare const __VERSION__: string;
export const VERSION = __VERSION__;

export interface Deps {
  fetch?: Fetch;
  githubFetch?: Fetch;
  sleep?: Sleep;
  now?: () => number;
}

export type Outcome = "passed" | "failed" | "error";

/** Idempotency-Key gh-<run id>-<attempt>-<kind>-<10 hex digits>: a re-run attempt starts new checks, a retry of a request does not. */
export function idempotencyKey(env: Runtime["env"], kind: string, ...parts: string[]): string {
  const run = env.GITHUB_RUN_ID && /^\d{1,20}$/.test(env.GITHUB_RUN_ID) ? env.GITHUB_RUN_ID : randomUUID().replace(/-/g, "").slice(0, 20);
  const attempt = env.GITHUB_RUN_ATTEMPT && /^\d{1,6}$/.test(env.GITHUB_RUN_ATTEMPT) ? env.GITHUB_RUN_ATTEMPT : "1";
  const digest = createHash("sha256").update([env.GITHUB_JOB ?? "", ...parts].join("\u0000")).digest("hex").slice(0, 10);
  const key = `gh-${run}-${attempt}-${kind}-${digest}`;
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) throw new Error(`internal: bad idempotency key ${key}`);
  return key;
}

const sameUrl = (a: string, b: string) => {
  try {
    return new URL(a).toString() === new URL(b).toString();
  } catch {
    return false;
  }
};

/** What a refused or failed API call means for the person reading the log. */
export function explain(e: ApiError): string {
  switch (e.status) {
    case 401:
      return `BACKLNK refused the API key (${e.code}): ${e.message} Check the secret passed as api-key; a free key is at https://backlnk.com/developers.`;
    case 429: {
      const wait = e.retryAfter !== undefined ? ` Try again in ${e.retryAfter < 120 ? `${e.retryAfter} s` : `${Math.ceil(e.retryAfter / 60)} min`} (Retry-After).` : "";
      return `BACKLNK's limit for this key was reached (${e.code}): ${e.message}${wait}`;
    }
    case 0:
      return e.message;
    default:
      return `BACKLNK answered HTTP ${e.status} (${e.code}): ${e.message}`;
  }
}

export async function run(rt: Runtime, deps: Deps = {}): Promise<Outcome> {
  const sleep = deps.sleep ?? realSleep;
  const now = deps.now ?? Date.now;
  let inputs: Inputs;
  try {
    inputs = parseInputs((name) => rt.input(name));
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    rt.error(e.message);
    rt.setOutput("result", "error");
    return "error";
  }
  rt.mask(inputs.apiKey);
  if (inputs.githubToken) rt.mask(inputs.githubToken);

  const userAgent = `backlnk-github-action/${VERSION}`;
  const client = new BacklnkClient({ baseUrl: inputs.apiUrl, key: inputs.apiKey, clientTag: `github-action/${VERSION}`, userAgent, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  const ctx = pullContext(rt.env);
  const notes: string[] = [];
  const fail = (message: string): Outcome => {
    rt.error(message);
    rt.appendSummary(`## BACKLNK checks: could not run\n\n${message.replace(/[<>]/g, "")}\n`);
    rt.setOutput("result", "error");
    return "error";
  };

  // 1. The key and its quota.
  let usage: Usage;
  try {
    usage = await client.usage();
  } catch (e) {
    if (e instanceof ApiError) return fail(explain(e));
    throw e;
  }
  const needed = inputs.checks.length * (inputs.compareUrl ? 2 : 1);
  if (usage.remainingToday !== null && usage.remainingToday < needed)
    return fail(`This run needs ${needed} checks, but the key has ${usage.remainingToday} of ${usage.dailyLimit} left in the last 24 hours. Fewer checks, no compare-url, or a later run will fit.`);
  if (usage.remainingThisHour < needed) return fail(`This run needs ${needed} checks, but the key has ${usage.remainingThisHour} of ${usage.hourlyLimit} left this hour. Try again later in the hour.`);
  rt.info(`BACKLNK key: ${usage.usedToday} checks used in the last 24 hours${usage.dailyLimit !== null ? ` of ${usage.dailyLimit}` : ""}; this run needs up to ${needed}.`);

  // 2. The pull request and the earlier comment (its hidden state).
  const github = inputs.comment && inputs.githubToken && ctx.owner ? new GitHubClient(inputs.githubToken, ctx, { apiUrl: rt.env.GITHUB_API_URL, userAgent, ...(deps.githubFetch ? { fetch: deps.githubFetch } : {}) }) : undefined;
  let number = ctx.number;
  let existing: Comment | undefined;
  if (github) {
    try {
      if (number === undefined && ctx.sha) number = await github.pullForCommit(ctx.sha);
      if (number !== undefined) existing = await github.findComment(number);
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      rt.warning(`Could not read the pull request's comments (${e.message}); the report goes to the job summary.`);
    }
    if (number === undefined) rt.info("No pull request for this run: the report goes to the job summary only.");
  }
  const previous: RunState | undefined = existing ? decodeState(existing.body) : undefined;

  // 3. Preview: verify the earlier run's audits when the address, keyword and check are the same; start the rest fresh.
  const previewIds = new Map<string, string>();
  let checksUsed = 0;
  const reusable = previous && sameUrl(previous.previewUrl, inputs.url) && (previous.keyword ?? "") === (inputs.keyword ?? "") ? previous.preview : {};
  const verifyFailed: string[] = [];
  for (const check of inputs.checks) {
    const earlier = reusable[check];
    if (!earlier) continue;
    try {
      const sub = await client.verify(earlier, idempotencyKey(rt.env, "v", earlier));
      const audit = sub.audits[0];
      if (audit && audit.check === check && sameUrl(audit.url, inputs.url)) {
        previewIds.set(check, audit.id);
        checksUsed++;
      } else verifyFailed.push(check);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.status === 401 || e.status === 429) return fail(explain(e));
      verifyFailed.push(check); // 404 (not this key's audit) or 409 (not verifiable): start it fresh
    }
  }
  if (previewIds.size > 0) rt.info(`Re-checking the same preview address: ${[...previewIds.keys()].join(", ")} (before and after).`);
  if (verifyFailed.length > 0) notes.push(`Started fresh instead of re-checking the earlier run: ${verifyFailed.join(", ")}.`);

  const options = inputs.keyword ? { keyphrase: inputs.keyword } : undefined;
  const submit = async (body: SubmitBody, key: string): Promise<Submission> => {
    try {
      return await client.submit(body, key);
    } catch (e) {
      // A short Retry-After (hourly window, busy queue) is waited once, with the same Idempotency-Key.
      if (e instanceof ApiError && (e.status === 429 || e.status === 503) && e.code !== "daily_limit" && e.retryAfter !== undefined && e.retryAfter <= 60) {
        rt.info(`BACKLNK asked to wait ${e.retryAfter} s (${e.code}); retrying once.`);
        await sleep(e.retryAfter * 1000);
        return client.submit(body, key);
      }
      throw e;
    }
  };

  const fresh = inputs.checks.filter((c) => !previewIds.has(c));
  if (fresh.length > 0) {
    try {
      const sub = await submit({ url: inputs.url, checks: fresh, ...(options ? { options } : {}), forceFresh: true }, idempotencyKey(rt.env, "p", inputs.url, ...fresh, inputs.keyword ?? ""));
      for (const a of sub.audits) previewIds.set(a.check, a.id);
      checksUsed += sub.audits.filter((a) => !a.reused).length;
      rt.info(`Started ${sub.audits.length} check(s) on the preview${sub.idempotentReplay ? " (replayed: same request as before)" : ""}.`);
    } catch (e) {
      if (e instanceof ApiError) return fail(explain(e));
      throw e;
    }
  }

  // 4. Production.
  const productionIds = new Map<string, string>();
  let productionError: string | undefined;
  if (inputs.compareUrl) {
    try {
      const sub = await submit({ url: inputs.compareUrl, checks: inputs.checks, ...(options ? { options } : {}), forceFresh: true }, idempotencyKey(rt.env, "c", inputs.compareUrl, ...inputs.checks, inputs.keyword ?? ""));
      for (const a of sub.audits) productionIds.set(a.check, a.id);
      checksUsed += sub.audits.filter((a) => !a.reused).length;
      rt.info(`Started ${sub.audits.length} check(s) on production.`);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      productionError = explain(e);
      rt.warning(`Production could not be checked: ${productionError}`);
    }
  }

  // 5. Wait for everything at once.
  const all = [...previewIds.values(), ...productionIds.values()];
  const results = await rt.group(`Waiting for ${all.length} BACKLNK check(s)`, () => waitForAudits(client, all, { budgetMs: inputs.waitMinutes * 60_000, sleep, now, log: (m) => rt.info(m) }));

  // 6. Compare, decide, report.
  const names = data.checks as Record<string, { name: string } | undefined>;
  const diffs: CheckDiff[] = inputs.checks.map((check) => {
    const p = previewIds.get(check);
    const r = productionIds.get(check);
    const preview: PollResult | undefined = p ? results.get(p) : undefined;
    const production: PollResult | undefined = r ? results.get(r) : productionError ? { ok: false, error: new ApiError(0, "not_started", productionError) } : undefined;
    return diffCheck(check, names[check]?.name ?? check, preview, production, !!inputs.compareUrl);
  });
  const result = verdict(diffs, inputs.failOn);

  const finished = (id: string | undefined) => {
    const r = id ? results.get(id) : undefined;
    return r?.ok && (r.audit.state === "Completed" || r.audit.state === "Partial") ? r.audit.id : undefined;
  };
  const preview = Object.fromEntries(inputs.checks.flatMap((c) => (finished(previewIds.get(c)) ? [[c, finished(previewIds.get(c))!]] : [])));
  const production = Object.fromEntries(inputs.checks.flatMap((c) => (finished(productionIds.get(c)) ? [[c, finished(productionIds.get(c))!]] : [])));
  const state: RunState | undefined =
    Object.keys(preview).length > 0
      ? { v: 1, previewUrl: inputs.url, preview, ...(inputs.compareUrl ? { compareUrl: inputs.compareUrl } : {}), ...(Object.keys(production).length ? { production } : {}), ...(inputs.keyword ? { keyword: inputs.keyword } : {}), ...(ctx.sha ? { sha: ctx.sha } : {}) }
      : undefined;
  const report: ReportInput = {
    diffs,
    verdict: result,
    failOn: inputs.failOn,
    previewUrl: inputs.url,
    ...(inputs.compareUrl ? { compareUrl: inputs.compareUrl } : {}),
    ...(inputs.keyword ? { keyword: inputs.keyword } : {}),
    ...(ctx.sha ? { sha: ctx.sha } : {}),
    usage,
    checksUsed,
    siteUrl: inputs.apiUrl,
    version: VERSION,
    ...(state ? { state } : {}),
    notes,
  };

  rt.appendSummary(renderSummary(report));
  if (github && number !== undefined) {
    try {
      const posted = await github.upsertComment(number, renderComment(report), existing);
      rt.info(`${posted.created ? "Posted" : "Updated"} the pull request comment.`);
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      const hint = e.status === 403 || e.status === 401 ? " The token needs `pull-requests: write` (workflows from forks get a read-only token)." : "";
      rt.warning(`Could not write the pull request comment: ${e.message}.${hint} The report is in the job summary.`);
    }
  }

  const newCount = diffs.reduce((n, d) => n + (d.compared ? d.newItems.length : d.found.length), 0);
  rt.setOutput("new-count", String(newCount));
  rt.setOutput("fixed-count", String(diffs.reduce((n, d) => n + d.fixed.length, 0)));
  rt.setOutput("not-assessed-count", String(diffs.reduce((n, d) => n + d.notAssessed.length + (d.previewOk ? 0 : 1), 0)));
  rt.setOutput("audits", JSON.stringify({ preview: Object.fromEntries(previewIds), production: Object.fromEntries(productionIds) }));
  rt.setOutput("result", result.failed ? "failed" : "passed");

  if (result.failed) {
    const parts = [
      ...(result.failing.length ? [`${result.failing.length} finding(s) at or above fail-on: ${inputs.failOn}${diffs.some((d) => d.compared) ? " new on this pull request" : ""}`] : []),
      ...(result.unassessedChecks.length ? [`${result.unassessedChecks.length} check(s) could not run (${result.unassessedChecks.map((d) => d.check).join(", ")})`] : []),
    ];
    rt.error(`BACKLNK checks failed: ${parts.join("; ")}. See the job summary.`);
    return "failed";
  }
  rt.info("BACKLNK checks passed.");
  return "passed";
}
