# Design

The action (`action.yml`, `runs.using: node24`, `dist/index.js` bundled from `src/`) runs BACKLNK checks on a pull
request's preview deployment through BACKLNK's public REST API v1 ([contract](../contract/api-v1.md)).

## Rules

- **Self-contained.** Nothing outside this folder is imported (eslint `no-restricted-imports`; `scripts/build.mjs` refuses
  bundle inputs outside `src/`). The check names, tool pages and API constants in `src/data/checks.generated.json` are
  generated from BACKLNK's server code; do not edit that file by hand.
- **No runtime dependencies.** The runner features (inputs, outputs, job summary, log commands, masking) are in
  `src/runtime.ts`; GitHub's REST API is called with `fetch` (`src/github.ts`).
- **Never a pass by default.** A rule the preview did not assess, a coverage note, a rule flagged on production that the
  preview did not report, and a check that failed or did not finish are listed under "Not assessed", never as fixed or
  passed. A check that could not run fails the job unless `fail-on: none`.
- **No scores.** BACKLNK does not show how a score is made; the report is about findings only.
- **Untrusted text.** Finding titles, evidence, coverage notes and error messages can quote the checked page, which the
  pull request's author controls. They reach Markdown only through `src/markdown.ts`: one line, HTML entities, Markdown
  escapes, `@` and `#` as entities (no mentions, no cross-references), no autolinks, clipped; addresses and rule ids in
  code spans. Only BACKLNK's own https tool pages and the findings' https documentation become links.
- **The key** travels only in `Authorization: Bearer`, is masked (`::add-mask::`) and is never part of a message, URL or
  output. API requests do not follow redirects.

## Flow (`src/run.ts`)

1. Inputs (`src/inputs.ts`): validated before any request (key format, website-only checks, `keyword-page-match` without a
   keyword, URLs with credentials, fail-on).
2. `GET /api/v1/usage`: 401 stops with an explanation; when `remainingToday` or `remainingThisHour` is below the run's
   checks (checks × 2 with `compare-url`) nothing is started.
3. The pull request: `pull_request` events carry it; other events (`deployment_status`) look it up with
   `GET /repos/{o}/{r}/commits/{sha}/pulls` (the open one). Without one, the report goes to the job summary only.
4. The earlier comment (first comment starting with the marker `<!-- backlnk-github-action -->`, a bot's preferred) and
   its state (`<!-- backlnk-github-action:state <base64url JSON> -->`: preview URL, keyword, audit ids per check).
5. Preview: for each check with an earlier finished audit, when the preview URL and keyword are unchanged,
   `POST /audits/{id}/verify` (Idempotency-Key `gh-<run>-<attempt>-v-<hash>`). The answer is used only when it is for the
   same check and the current preview address (a forged state cannot redirect the run). The other checks, and refused
   re-checks (404, 409), go in one `POST /audits` with `forceFresh: true` (`gh-<run>-<attempt>-p-<hash>`).
6. Production: `POST /audits` with `forceFresh: true` (`gh-<run>-<attempt>-c-<hash>`). A refusal is a warning; the
   preview is then reported without comparison.
7. Polling (`src/poll.ts`): `GET /audits/{id}?detail=actions` for every pending audit per round, back-off 2, 3, 5, 8, 13,
   15 s (at least `Retry-After` on 429/503), transient errors retried until `wait-minutes`, final refusals (404) stop that
   audit. Then one full read (`GET /audits/{id}`, every status) per finished audit.
8. Comparison, verdict, report, outputs, exit code.

The hash in an idempotency key covers `GITHUB_JOB` and the request (URL, checks, keyword): matrix jobs of one run never
share a key; a retried request reuses it; a re-run attempt (`GITHUB_RUN_ATTEMPT`) starts new checks.

## Comparing with production (`src/diff.ts`)

Per check, findings with status Issue or Warning are grouped by rule id and status (a rule reported for several elements
counts once, with its number of occurrences).

| Group | Rule |
| --- | --- |
| New on this PR | flagged on the preview with a rule id and status production does not have; when production flagged the same rule with another status, that status is shown (`production: Issue · High`) |
| Still open | flagged with the same rule id and status on both |
| Fixed on this PR | flagged on production, and the preview reported the same rule as Pass, Informational or NotApplicable |
| Not assessed | NotAssessed findings of the preview, its coverage's "not assessed" notes, rules flagged on production that the preview did not report, checks that could not run, partial checks, production that could not be compared |

Without `compare-url` (or when production failed) every issue and warning of the preview is "Found on the preview".

`fail-on` looks at "New on this PR" when compared, else at everything found: `high` = Issue or Warning with severity High,
`issue` = any Issue, `warning` = any Issue or Warning, `none` = never fails.

"Since the last push" comes from the API's own before-and-after comparison of a verification (`comparison` on the
re-checked audit).

## Report (`src/render.ts`)

Heading with the result, preview/production/keyword/commit, the verdict line, a table per check, then the lists (new
first; fixed and still open collapsed), "Not assessed", "Since the last push" and a footer with the checks used, the
key's quota left and the audit ids. The comment keeps at most 20 items per list and stays under 60,000 characters
(GitHub's limit is 65,536); the job summary lists up to 200 per list.

## Not supported

- Previews behind deployment protection or any login (see README).
- Pages that need a keyword per page, several URLs per run (use a matrix job), or private networks (BACKLNK refuses them).
