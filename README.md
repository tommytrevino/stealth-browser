# stealth-browser

Listing-photo resolver for Redfin, Zillow, and Realtor (Realtor is a fallback). Production: `https://stealth-browser-production.up.railway.app`.

## Health endpoints

Each photo site has its own check. A site page is 200 when that site is ok and 503 when it is down, with a reason.

| URL | Meaning |
| --- | --- |
| `/health/photos` | Overall listing photos. 503 only when **every primary source is down** (Redfin **and** Zillow). Realtor being down never fails this page. |
| `/health/photos/redfin` | Redfin listing photos only. |
| `/health/photos/zillow` | Zillow listing photos only. |
| `/health/photos/realtor` | Realtor listing photos only. Realtor can be down without affecting overall photo health. |
| `/health/redfin` | **Redfin only**: Redfin searches (actives) **and** Redfin listing photos. Zillow and Realtor no longer affect this page. `?test=down` still forces 503. |
| `/health` | Process stats. Always HTTP 200. Realtor failures no longer mark the JSON `status` degraded. |

Sentry uptime monitors:

- Keep or point the existing Redfin monitor at `https://stealth-browser-production.up.railway.app/health/redfin` (now Redfin only).
- Add `https://stealth-browser-production.up.railway.app/health/photos` for user-facing photo availability.
- Add `https://stealth-browser-production.up.railway.app/health/photos/zillow`.
- Optionally add `https://stealth-browser-production.up.railway.app/health/photos/redfin` if photos should be monitored separately from Redfin searches.
- `/health/photos/realtor` is informational while Realtor is blocked; do not page on it until Bright Data KYC is done.

## Photo health rules

- A listing whose record says it has no photos is recorded as `no_photos`, not as an extraction failure.
- Repeated requests for the same listing URL do not inflate a streak by themselves. A streak is detected from unique listing URLs **or** from sustained raw failures/empty pages across at least two listings.
- After an empty streak, the site is **not** marked down until two canary checks fail to load or come back unsettled and empty. Those checks are distinct listings when two or more candidates exist; with a single candidate, the same listing failing twice at least 5 minutes apart counts. A canary that loads with settled no-photos proves scraping works: it is rotated out, does not count as a failure, and clears a canary-based down state. Canary retries back off for 5 minutes. If every candidate settles with no photos, the default URLs are retried after that backoff. Canary results expire with the streak.
- `PHOTO_PROBE_URL_REDFIN`, `_ZILLOW`, and `_REALTOR` still override a site's default canary URLs, and may be a comma-separated list. After deploy, check each default once via `/health/photos/{site}`.
- Per-site JSON uses `status` (`ok`/`down`) and `fallback` (true for Realtor). The old `down` / `failsPage` fields are gone.
- Idle sites are still probed on a URL that recently returned photos.

## Sentry

Set on Railway (do not commit values):

- `SENTRY_DSN` — required for the SDK to send anything. If unset, Sentry is a no-op.
- `SENTRY_ENVIRONMENT` — optional. Defaults to `RAILWAY_ENVIRONMENT_NAME`, then `production`.
- `SENTRY_RELEASE` — optional.

The app sends warnings, errors, failed request traces, and a `photo_health_status_changed` event whenever a site or overall photo health changes. Secrets, proxy credentials, and tokens are scrubbed.
