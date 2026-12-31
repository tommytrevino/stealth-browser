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
| `/health/primary` | **What the uptime monitor watches.** 503 when the `/health/redfin` page fails **or** Zillow listing photos are down; `failing` names which one, and `reasons` say why. Realtor never fails it. `?test=down` forces 503. |
| `/health/redfin` | **Redfin only**: Redfin searches (actives) **and** Redfin listing photos. Zillow and Realtor no longer affect this page. `?test=down` still forces 503. |
| `/health` | Process stats. Always HTTP 200. Realtor failures no longer mark the JSON `status` degraded. |

Sentry uptime monitor (the free plan has one; more need a paid plan):

- After this deploys, point the existing monitor from `/health/redfin` to `https://stealth-browser-production.up.railway.app/health/primary`, so one monitor emails for Redfin or Zillow. Check it with `/health/primary?test=down` once.
- `/health/photos/realtor` is informational while Realtor is blocked; do not page on it until Bright Data KYC is done.

## Photo health rules

- Real traffic marks a site down by itself only when requests fail on many listings: 4 unique listing URLs in a row, or 8 failures in a row across at least 2 listings.
- Weaker signs are suspicions that a **canary** settles: a listing known to have photos is scraped, and the site is down when two canary checks fail. The suspicions are a short failure run (2 listings, or 4 attempts even on one listing, such as Redfin answering every retry of one property with a CAPTCHA) and a long run of pages with no listing photos (8 listings, or 8 attempts across at least 2).
- Pages whose record says the listing has no photos (`no_photos`) never mark a site down by themselves, but they count toward the no-photos run: a broken extraction, such as photos moving to a new CDN host, reads as "this listing has none" on every page.
- A canary passes only when it loads **with photos**. When it loads without them, the listing's own record decides:

  | The canary loads with no photos, and its record… | Counts as |
  | --- | --- |
  | says the listing has none (Street View aside) | **Skipped**: the listing lost its photos. It stops being a canary and the next candidate is checked straight away. |
  | still lists photos, none of which were extracted | **Failed check**: what a photo host or format change looks like. A Zillow page in that state still reads as settled, so traffic alone can't tell. |
  | wasn't read (unsettled), or the page failed to load | **Failed check** |

  Two failed checks are on distinct listings when two or more candidates exist; with a single candidate, the same listing failing twice at least 5 minutes apart counts. Canary checks expire after an hour. If every candidate's record says it has no photos, no canary is left, and the site's reason says to set `PHOTO_PROBE_URL_<SITE>` to listings with photos. Redfin pages are never settled, so this only affects Zillow and Realtor.
- Once down, a site stays down until a listing loads with photos: from real traffic, a canary, or a probe. An outage does not read as recovered just because its requests aged out of the hour. While down, canaries recheck every 5 minutes (10 when no traffic is suspect).
- Repeated requests for the same listing URL do not count as more listings.
- `PHOTO_PROBE_URL_REDFIN`, `_ZILLOW`, and `_REALTOR` still override a site's default canary URLs, and may be a comma-separated list. After deploy, check each default once via `/health/photos/{site}`.
- Per-site JSON uses `status` (`ok`/`down`) and `fallback` (true for Realtor). The old `down` / `failsPage` fields are gone.
- Idle sites are still probed on a URL that recently returned photos.

## Sentry

Set on Railway (do not commit values):

- `SENTRY_DSN` — required for the SDK to send anything. If unset, Sentry is a no-op.
- `SENTRY_ENVIRONMENT` — optional. Defaults to `RAILWAY_ENVIRONMENT_NAME`, then `production`.
- `SENTRY_RELEASE` — optional.

The app sends warnings, errors, failed request traces, and a `photo_health_status_changed` event whenever a site or overall photo health changes. Secrets, proxy credentials (and the lane usernames derived from them), and tokens are scrubbed. Tracing is off, and no `sentry-trace` or `baggage` header is added to outgoing requests, so scraper traffic carries nothing from Sentry.
