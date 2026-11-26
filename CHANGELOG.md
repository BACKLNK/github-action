# Changelog

## 1.0.2 (2026-11-26)

- Fix: `action.yml` was not valid YAML (an unquoted `: ` in the `comment` input's description), so the runner could not
  start 1.0.0 and 1.0.1 and GitHub Marketplace could not read them. Every description is now quoted, and a test parses
  `action.yml` strictly. Use `@v1` (now 1.0.2) or `@v1.0.2`.

## 1.0.1 (2026-11-26)

- `action.yml` description shortened to 120 characters (GitHub Marketplace accepts at most 125). No change in behaviour.

## 1.0.0 (2026-11-26)

- First version: BACKLNK checks on a pull request's preview deployment (`runs.using: node24`, bundled `dist/index.js`).
- Inputs `url`, `api-key`, `checks`, `keyword`, `compare-url`, `fail-on`, `comment`, `github-token`, `wait-minutes`,
  `api-url`; outputs `result`, `new-count`, `fixed-count`, `not-assessed-count`, `audits`.
- Preview against production by rule id and status (new, fixed, still open); not-assessed rules and checks listed on
  their own and never counted as passed.
- One sticky pull request comment with hidden state; the next push to the same preview address re-checks with
  `POST /audits/{id}/verify` (before and after).
- Job summary with the full lists; clear handling of 401, 429 (`Retry-After`) and quota that cannot cover the run.
- Sends `X-Backlnk-Client: github-action/<version>`, so BACKLNK can count runs from the action (statistics only).
