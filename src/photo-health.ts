// Whether listing photos (/scrape) are working, for /health/redfin. Judged from real /scrape traffic first, which costs
// nothing; a probe runs only for a site that has had no traffic for an hour, on a URL that recently returned photos.
//
// Checked against production traffic from 2026-12-08 17:17 to 12-09 06:20 (89 requests): Redfin 28 of 28 succeeded and
// Zillow 37 of 40, while Realtor's 4 failures in a row came twice (20:33 and 21:35), each time with Bright Data cut off
// at its 20s timeout. Those two are the only times these rules would have said down. Zillow pages that loaded with no
// photos (16 of 37, listings with none of their own) came at most 5 in a row.

export type PhotoSite = 'redfin' | 'zillow' | 'realtor' | 'homes';
const PHOTO_SITES: readonly string[] = ['redfin', 'zillow', 'realtor', 'homes'];

export const PHOTO_WINDOW_MS = 60 * 60 * 1000; // only requests this recent count
export const FAILURES_DOWN = 4; // a site's last requests failing, this many in a row: down
export const EMPTY_DOWN = 8; // a site's last pages loading with no photos, this many in a row: down (extraction broken)
export const PROBE_IDLE_MS = 60 * 60 * 1000; // a site with no request for this long gets a probe
export const PROBE_EVERY_MS = 60 * 60 * 1000; // at most this often while it passes
export const PROBE_CONFIRM_MS = 10 * 60 * 1000; // and this soon after one fails, on another URL
export const PROBE_FAILURES_DOWN = 2; // probes failing in a row, with no traffic: down
const GOOD_URLS_KEPT = 3; // recent URLs that returned photos, which the probe takes turns with
const OUTCOMES_KEPT = 1000; // per site, so memory stays flat under load

interface Outcome {
  at: number;
  ok: boolean; // HTTP 200: a layer loaded the listing
  photos: number;
  error: string | null;
}

interface SiteState {
  outcomes: Outcome[]; // real requests within the window, oldest first
  lastRequestAt: number | null;
  goodUrls: string[];
  probe: { at: number | null; ok: boolean | null; error: string | null; failures: number; turn: number };
}

export interface PhotoVerdict {
  status: 'ok' | 'down';
  reasons: string[];
  sites: Record<string, unknown>;
}

export class PhotoHealth {
  private readonly sites = new Map<PhotoSite, SiteState>();

  // idleMs: tests only, to see a probe without waiting an hour
  constructor(
    private readonly now: () => number = Date.now,
    private readonly idleMs: number = PROBE_IDLE_MS
  ) {}

  // The sites photos are judged for; any other URL (a site arv-ai doesn't use) is left out
  static siteOf(target: string): PhotoSite | null {
    return PHOTO_SITES.includes(target) ? (target as PhotoSite) : null;
  }

  // A real /scrape request's outcome
  record(site: PhotoSite, url: string, ok: boolean, photos: number, error: string | null = null): void {
    const s = this.state(site);
    const at = this.now();
    s.outcomes.push({ at, ok, photos, error });
    if (s.outcomes.length > OUTCOMES_KEPT) s.outcomes.splice(0, s.outcomes.length - OUTCOMES_KEPT);
    s.lastRequestAt = at;
    if (ok && photos > 0) s.goodUrls = [...s.goodUrls.filter((u) => u !== url), url].slice(-GOOD_URLS_KEPT);
    // Real traffic getting through outweighs earlier probes
    if (ok) s.probe.failures = 0;
  }

  // The probe to run now, if any: a site idle for PROBE_IDLE_MS that has a URL known to have photos
  dueProbe(): { site: PhotoSite; url: string } | null {
    const now = this.now();
    for (const [site, s] of this.sites) {
      if (s.goodUrls.length === 0) continue;
      if (s.lastRequestAt !== null && now - s.lastRequestAt < this.idleMs) continue;
      const wait = s.probe.failures > 0 ? PROBE_CONFIRM_MS : Math.min(PROBE_EVERY_MS, this.idleMs);
      if (s.probe.at !== null && now - s.probe.at < wait) continue;
      return { site, url: s.goodUrls[s.probe.turn % s.goodUrls.length] };
    }
    return null;
  }

  // A probe passes when the page loads with photos: its URL had some when real traffic used it
  recordProbe(site: PhotoSite, ok: boolean, photos: number, error: string | null): void {
    const s = this.state(site);
    const passed = ok && photos > 0;
    s.probe.at = this.now();
    s.probe.ok = passed;
    s.probe.error = passed ? null : error ?? 'the page loaded with no photos';
    s.probe.failures = passed ? 0 : s.probe.failures + 1;
    // The next probe takes another URL, so one listing losing its photos isn't read as an outage
    s.probe.turn++;
  }

  verdict(): PhotoVerdict {
    const now = this.now();
    const reasons: string[] = [];
    const sites: Record<string, unknown> = {};
    for (const [site, s] of this.sites) {
      const recent = s.outcomes.filter((o) => now - o.at <= PHOTO_WINDOW_MS);
      let failRun = 0;
      for (let i = recent.length - 1; i >= 0 && !recent[i].ok; i--) failRun++;
      let emptyRun = 0;
      for (let i = recent.length - 1; i >= 0; i--) {
        if (!recent[i].ok) continue;
        if (recent[i].photos > 0) break;
        emptyRun++;
      }
      if (failRun >= FAILURES_DOWN) {
        reasons.push(`${site}: the last ${failRun} photo requests failed (last: ${recent[recent.length - 1].error})`);
      } else if (emptyRun >= EMPTY_DOWN) {
        reasons.push(`${site}: the last ${emptyRun} listing pages loaded with no photos`);
      }
      if (recent.length === 0 && s.probe.failures >= PROBE_FAILURES_DOWN) {
        reasons.push(`${site}: no requests in the last hour, and ${s.probe.failures} probes in a row failed (last: ${s.probe.error})`);
      }
      sites[site] = {
        lastHour: { requests: recent.length, ok: recent.filter((o) => o.ok).length, withPhotos: recent.filter((o) => o.photos > 0).length },
        failuresInARow: failRun,
        emptyInARow: emptyRun,
        lastRequestSecAgo: s.lastRequestAt === null ? null : Math.round((now - s.lastRequestAt) / 1000),
        probe: {
          ok: s.probe.ok,
          secAgo: s.probe.at === null ? null : Math.round((now - s.probe.at) / 1000),
          failuresInARow: s.probe.failures,
          error: s.probe.error,
        },
      };
    }
    return { status: reasons.length > 0 ? 'down' : 'ok', reasons, sites };
  }

  private state(site: PhotoSite): SiteState {
    let s = this.sites.get(site);
    if (!s) {
      s = { outcomes: [], lastRequestAt: null, goodUrls: [], probe: { at: null, ok: null, error: null, failures: 0, turn: 0 } };
      this.sites.set(site, s);
    }
    return s;
  }
}
