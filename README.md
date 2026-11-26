# BACKLNK preview checks (GitHub Action)

Runs [BACKLNK](https://backlnk.com)'s free SEO and AI-visibility checks on a pull request's **preview deployment** and
tells you, in one pull request comment, what the pull request changes: findings **new on this PR**, findings **fixed on
this PR** and findings **still open** (also on production). What could not be assessed is listed on its own and never
counted as passed.

```yaml
name: BACKLNK
on:
  deployment_status:          # Vercel, Netlify and most hosts report previews as deployments
permissions:
  contents: read
  pull-requests: write        # for the comment
jobs:
  seo:
    if: github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    steps:
      - uses: BACKLNK/github-action@v1
        with:
          url: ${{ github.event.deployment_status.environment_url }}
          compare-url: https://www.example.com/     # the same page on production (optional)
          api-key: ${{ secrets.BACKLNK_API_KEY }}
          fail-on: high
```

On a `pull_request` workflow, pass the preview address you know (for example `https://pr-${{ github.event.number
}}.preview.example.com/`).

## Before you start

1. Request a free API key at <https://backlnk.com/developers> (by e-mail) and store it as the repository secret
   `BACKLNK_API_KEY`.
2. The preview must be **publicly reachable**. Previews behind deployment protection (a login, Vercel Deployment
   Protection, Netlify password protection, Cloudflare Access, basic auth) are **not supported**: BACKLNK fetches the page
   like a crawler and does not send credentials. Addresses with a user name or password are refused.
3. Workflows started from **forks** get no secrets and a read-only token: the action stops with a clear message (no key)
   or reports to the job summary only (no comment).

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `url` | (required) | The preview page to check. |
| `api-key` | (required) | Your BACKLNK key (`bk_…`), from a secret. Sent only in the `Authorization` header and masked in the log. |
| `checks` | `meta-tags, page-structure, ai-crawler-access, redirects-headers, entity-schema` | Check ids, separated by commas, spaces or new lines. All ids: `GET https://backlnk.com/api/v1/checks`. |
| `keyword` | – | A keyword (≤ 120 characters). Adds `keyword-page-match` and passes the keyword to the checks that read one. |
| `compare-url` | – | The same page on production. Findings are compared by rule and status; `fail-on` then counts only findings new on this PR. |
| `fail-on` | `high` | `none`, `high` (a high-severity issue or warning), `issue` (any issue) or `warning` (any issue or warning). A check that could not run fails the job unless `fail-on` is `none`. |
| `comment` | `true` | One pull request comment, edited on every push. Needs `pull-requests: write`. |
| `github-token` | `${{ github.token }}` | Token for the comment. |
| `wait-minutes` | `10` | How long to wait for the checks (1 to 30). |
| `api-url` | `https://backlnk.com` | Leave the default (used for BACKLNK's own testing). |

## Outputs

`result` (`passed`, `failed` or `error`), `new-count`, `fixed-count`, `not-assessed-count`, `audits` (JSON: the preview
and production audit ids per check, readable with your key at `GET https://backlnk.com/api/v1/audits/{id}`).

## How it works

1. `GET /api/v1/usage`: checks the key and that its quota covers the run.
2. Preview: when the earlier comment shows the same preview address (a stable branch preview), each check of the earlier
   run is re-run with `POST /api/v1/audits/{id}/verify` (before and after: "Since the last push"); otherwise, or when a
   re-check is refused, `POST /api/v1/audits` with `forceFresh: true` and `Idempotency-Key: gh-<run id>-<attempt>-…`, so a
   retried request never starts the checks twice and a re-run attempt starts new ones.
3. Production (with `compare-url`): `POST /api/v1/audits`, also fresh.
4. Polls `GET /api/v1/audits/{id}?detail=actions` with back-off (2, 3, 5, 8, 13, then 15 s; `Retry-After` is honoured),
   then reads each finished audit once in full.
5. Compares by rule id and status (details in [docs/design.md](docs/design.md)), writes the job summary, creates or edits
   the one comment (found by a hidden marker; it also stores the audit ids for the next push) and exits non-zero per
   `fail-on`.

The comment never shows scores, only findings. Text from the checked page is escaped: it cannot mention people,
reference issues or add links or HTML.

## Quota

A free key runs 100 checks in any 24 hours and 40 per hour. Each run uses one check per check id on the preview, and as
many again with `compare-url`: the default five checks with `compare-url` use 10 per push, so about ten pushes a day and
four an hour. The run stops before starting anything when the quota cannot cover it, and on a `429` it says when to
try again (`Retry-After`); a short wait (≤ 60 s) is waited once.

## Errors

| Message starts with | Meaning |
| --- | --- |
| `api-key is empty` | The secret is missing (or the run comes from a fork). |
| `BACKLNK refused the API key` | HTTP 401: the key is wrong, unknown or was replaced by a newer key for the same address. |
| `BACKLNK's limit for this key was reached` | HTTP 429: daily or hourly limit; the message says when to try again. |
| `This run needs N checks` | The quota left cannot cover the run; nothing was started. |
| `the check could not run` (in the report) | A check failed, expired or did not finish within `wait-minutes`: listed as not assessed and failing the job unless `fail-on: none`. |

## Development

```sh
npm ci
npm run ci           # lint, typecheck, tests, and a check that dist/index.js matches a fresh build
npm run build        # writes dist/index.js (commit it with the change)
```

Tests run against recorded API answers in [`contract/samples/`](contract/samples) ([contract](contract/api-v1.md)); how
the action works is in [docs/design.md](docs/design.md). `src/data/checks.generated.json` is generated from BACKLNK's
server code: please do not edit it by hand.

The action has no runtime dependencies: `dist/index.js` is only this repository's own code, bundled by esbuild and not
minified, so you can read what runs.

## License

[MIT](LICENSE). Questions and problems: [open an issue](https://github.com/BACKLNK/github-action/issues) or write
through <https://backlnk.com/contact>.
