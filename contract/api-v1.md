# BACKLNK public API v1: the action's contract

What the action relies on in BACKLNK's public REST API (`/api/v1/*`, version 1.2.0; documented at
<https://backlnk.com/developers>). `src/api.ts` implements this contract; `tests/unit/*.test.ts` run the action against
the recorded answers.

Recorded answers are in [`samples/`](samples), recorded from a BACKLNK test stack and normalized (ids, times, the base
URL, the key, quota counts and idempotency keys replaced). The recording ran against `https://example.com/` as the
preview and `https://example.org/` as production, so both sides report the same findings; tests derive differences from
them. Files starting with `_documented-` were not recorded (they would need a spent quota); they say so.

## Requests

| Call | Used for | Notes |
| --- | --- | --- |
| `GET /api/v1/usage` | first call: key valid, quota left | `{ kind, dailyLimit, usedToday, remainingToday, hourlyLimit, usedThisHour, remainingThisHour }` |
| `POST /api/v1/audits` | preview and production runs | body `{ url, checks, options?: { keyphrase }, forceFresh: true }`; 202 `{ submissionId, acceptedAt, idempotentReplay, audits: [{ id, check, state, url, reused }] }` |
| `GET /api/v1/audits/{id}?detail=actions` | polling | only issues and warnings in `findings` |
| `GET /api/v1/audits/{id}` | one full read per finished audit | every finding; `coverage.notAssessed`; `comparison` for a verification |
| `POST /api/v1/audits/{id}/verify` | next push to the same preview | 202 like a submission; the new audit's `baselineAuditId` is the original; once finished its `comparison` has `counts` and `fixed`/`new`/`stillOpen`/`notRechecked` |

Headers sent: `Authorization: Bearer bk_…` (never a query string), `X-Backlnk-Client: github-action/<x.y.z>` (the website
counts it as the client `ci`; any other form is counted as `rest`; statistics only), `Idempotency-Key` on POSTs
(`/^[A-Za-z0-9_-]{8,100}$/`, the action sends `gh-<run id>-<attempt>-<p|c|v>-<10 hex>`), `Content-Type`, `Accept`,
`User-Agent: backlnk-github-action/<x.y.z>`.

## Errors

`{ error: { code, message } }` with the HTTP status. The action reads: 401 `api_key_required` / `invalid_api_key`
(samples `error-*-api-key*`), 429 `daily_limit` / `rate_limited` with `Retry-After` in seconds (`_documented-429-*`),
503 `busy` with `Retry-After`, 400 `unknown_check`, `check_not_available`, `keyword_required`, `invalid_idempotency_key`,
`invalid_target`, 404 `not_found` (also for another key's audit on verify), 409 `not_verifiable`.

## Findings

`{ ruleId, status: Issue|Warning|Informational|Pass|NotAssessed|NotApplicable, severity: High|Medium|Low|None, title,
explanation, recommendation?, evidence: [{ url?, excerpt?, location? }], documentation? }`. `ruleId` is stable across
runs and sites; the action compares by `ruleId` and `status`. Scores (`scores`) are ignored.
