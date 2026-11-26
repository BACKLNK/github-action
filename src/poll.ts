// Waits for audits to reach a terminal state: GET /audits/{id}?detail=actions with back-off (2, 3, 5, 8, 13, then 15 s),
// honouring Retry-After on 429 and 503; then reads each finished audit once in full (every finding, so a rule that passes
// on the preview can be told apart from one that was not assessed).
import { ApiError, isTerminal, type Audit, type BacklnkClient, type Sleep } from "./api";

export const BACKOFF_MS = [2000, 3000, 5000, 8000, 13000, 15000] as const;

/** The outcome per audit id: the full audit, or why it could not be read or did not finish in time. */
export type PollResult = { ok: true; audit: Audit } | { ok: false; error: ApiError; last?: Audit };

export interface PollOptions {
  budgetMs: number;
  sleep: Sleep;
  now?: () => number;
  log?: (message: string) => void;
}

/** Transient answers worth another try: network errors, 429, 502, 503, 504. */
export const isTransient = (e: ApiError) => e.status === 0 || e.status === 429 || e.status === 502 || e.status === 503 || e.status === 504;

export async function waitForAudits(client: Pick<BacklnkClient, "audit">, ids: string[], options: PollOptions): Promise<Map<string, PollResult>> {
  const now = options.now ?? Date.now;
  const deadline = now() + options.budgetMs;
  const latest = new Map<string, Audit>();
  const failed = new Map<string, ApiError>();
  const pending = () => ids.filter((id) => !failed.has(id) && !(latest.has(id) && isTerminal(latest.get(id)!.state)));
  let round = 0;
  let lastTransient: ApiError | undefined;

  while (pending().length > 0) {
    let waitMs: number = BACKOFF_MS[Math.min(round, BACKOFF_MS.length - 1)]!;
    lastTransient = undefined;
    for (const id of pending()) {
      try {
        latest.set(id, await client.audit(id, "actions"));
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        if (!isTransient(e)) {
          failed.set(id, e);
          continue;
        }
        lastTransient = e;
        if (e.retryAfter !== undefined) waitMs = Math.max(waitMs, e.retryAfter * 1000);
      }
    }
    const left = pending();
    if (left.length === 0) break;
    if (now() + waitMs > deadline) break;
    options.log?.(`waiting ${Math.round(waitMs / 1000)} s for ${left.length} check(s): ${left.map((id) => latest.get(id)?.check ?? id).join(", ")}`);
    await options.sleep(waitMs);
    round++;
  }

  const results = new Map<string, PollResult>();
  for (const id of ids) {
    const error = failed.get(id);
    const audit = latest.get(id);
    if (error) {
      results.set(id, { ok: false, error, ...(audit ? { last: audit } : {}) });
    } else if (!audit || !isTerminal(audit.state)) {
      const minutes = Math.round(options.budgetMs / 60000);
      const why = audit ? `still ${audit.state.toLowerCase()} after ${minutes} min` : `not readable within ${minutes} min${lastTransient ? ` (${lastTransient.message})` : ""}`;
      results.set(id, { ok: false, error: new ApiError(0, "timeout", `The check ${audit?.check ?? id} is ${why}.`), ...(audit ? { last: audit } : {}) });
    } else {
      results.set(id, { ok: true, audit });
    }
  }

  // Full read of each finished audit (findings of every status), with one retry for a transient answer.
  for (const [id, result] of results) {
    if (!result.ok) continue;
    for (let attempt = 0; ; attempt++) {
      try {
        results.set(id, { ok: true, audit: await client.audit(id, "all") });
        break;
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        if (isTransient(e) && attempt === 0 && now() + 5000 <= deadline + 60_000) {
          await options.sleep(Math.max(2000, (e.retryAfter ?? 0) * 1000));
          continue;
        }
        results.set(id, { ok: false, error: e, last: result.audit });
        break;
      }
    }
  }
  return results;
}
