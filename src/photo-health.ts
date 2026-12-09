// Whether listing photos (/scrape) are working, for /health/redfin. Judged from real /scrape traffic first, which costs
// nothing; a probe runs only for a site that has had no traffic for an hour, on a URL that recently returned photos.
//
// Checked against production traffic from 2026-12-08 17:17 to 12-09 06:20 (89 requests): Redfin 28 of 28 succeeded and
// Zillow 37 of 40, while Realtor's 4 failures in a row came twice (20:33 and 21:35), each time with Bright Data cut off
// at its then 20s timeout. Those two are the only times these rules would have said down, and Realtor no longer fails
// the page. Zillow pages that loaded with no photos (16 of 37, listings with none of their own) came at most 5 in a row.

// The sites arv-ai reads photos from (it never sends homes.com). Per address it asks Redfin and Zillow, and Realtor only
// when both returned fewer than 5 photos, so Realtor down while Redfin and Zillow work still means photos work: it's
// reported, but only Redfin or Zillow down fails the page.
export type PhotoSite = 'redfin' | 'zillow' | 'realtor';
const PHOTO_SITES: readonly PhotoSite[] = ['redfin', 'zillow', 'realtor'];
const PAGE_FAILING_SITES: ReadonlySet<PhotoSite> = new Set(['redfin', 'zillow']);

// What the probe uses for a site with no recent URL of its own, as right after a deploy: listings that returned photos
// through the resolver on 2026-12-09. PHOTO_PROBE_URL_REDFIN, _ZILLOW and _REALTOR replace one that stops having photos.
export const FIXED_PROBE_URLS: Record<PhotoSite, string> = {
  redfin: 'https://www.redfin.com/TX/San-Antonio/11139-Ranger-Cavern-78254/home/48606101',
  zillow: 'https://www.zillow.com/homedetails/10426-Shire-Country-San-Antonio-TX-78254/69652400_zpid/',
  realtor: 'https://www.realtor.com/realestateandhomes-detail/10706-Pharaoh-Run_San-Antonio_TX_78254_M98624-40772',
};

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
  goodUrls: string[]; // oldest first
  fixedUrl: string | null;
  probe: { at: number | null; url: string | null; ok: boolean | null; error: string | null; failures: number; turn: number };
}

export interface PhotoVerdict {
  status: 'ok' | 'down';
  reasons: string[]; // the ones that fail the page first, then Realtor's, which are only reported
  sites: Record<string, unknown>;
}

export interface PhotoHealthOptions {
  idleMs?: number; // tests only, to see a probe without waiting an hour
  fixedUrls?: Partial<Record<PhotoSite, string>>;
}

export class PhotoHealth {
  private readonly sites = new Map<PhotoSite, SiteState>();
  private readonly idleMs: number;

  constructor(
    private readonly now: () => number = Date.now,
    options: PhotoHealthOptions = {}
  ) {
    this.idleMs = options.idleMs ?? PROBE_IDLE_MS;
    const fixedUrls = options.fixedUrls ?? FIXED_PROBE_URLS;
    for (const site of PHOTO_SITES) this.state(site).fixedUrl = fixedUrls[site] ?? null;
  }

  // The sites photos are judged for; any other URL (a site arv-ai doesn't use) is left out
  static siteOf(target: string): PhotoSite | null {
    return (PHOTO_SITES as readonly string[]).includes(target) ? (target as PhotoSite) : null;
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

  // The probe to run now, if any: a site idle for PROBE_IDLE_MS (or with no traffic yet, as after a deploy), on its
  // recent URLs that returned photos, newest first, and its fixed one
  dueProbe(): { site: PhotoSite; url: string } | null {
    const now = this.now();
    for (const [site, s] of this.sites) {
      const urls = [...s.goodUrls].reverse();
      if (s.fixedUrl && !urls.includes(s.fixedUrl)) urls.push(s.fixedUrl);
      if (urls.length === 0) continue;
      if (s.lastRequestAt !== null && now - s.lastRequestAt < this.idleMs) continue;
      const wait = s.probe.failures > 0 ? PROBE_CONFIRM_MS : Math.min(PROBE_EVERY_MS, this.idleMs);
      if (s.probe.at !== null && now - s.probe.at < wait) continue;
      return { site, url: urls[s.probe.turn % urls.length] };
    }
    return null;
  }

  // A probe passes when the page loads with photos: its URL had some when real traffic used it
  recordProbe(site: PhotoSite, url: string, ok: boolean, photos: number, error: string | null): void {
    const s = this.state(site);
    const passed = ok && photos > 0;
    s.probe.at = this.now();
    s.probe.url = url;
    s.probe.ok = passed;
    s.probe.error = passed ? null : error ?? 'the page loaded with no photos';
    s.probe.failures = passed ? 0 : s.probe.failures + 1;
    // The next probe takes another URL, so one listing losing its photos isn't read as an outage
    s.probe.turn++;
  }

  verdict(): PhotoVerdict {
    const now = this.now();
    const failing: string[] = [];
    const reported: string[] = [];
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
      const problems: string[] = [];
      if (failRun >= FAILURES_DOWN) {
        problems.push(`the last ${failRun} photo requests failed (last: ${recent[recent.length - 1].error})`);
      } else if (emptyRun >= EMPTY_DOWN) {
        problems.push(`the last ${emptyRun} listing pages loaded with no photos`);
      }
      if (recent.length === 0 && s.probe.failures >= PROBE_FAILURES_DOWN) {
        problems.push(`no requests in the last hour, and ${s.probe.failures} probes in a row failed (last: ${s.probe.error})`);
      }
      const failsPage = PAGE_FAILING_SITES.has(site);
      for (const problem of problems) {
        if (failsPage) failing.push(`${site}: ${problem}`);
        else reported.push(`${site} (a fallback, so this doesn't fail the page): ${problem}`);
      }
      sites[site] = {
        failsPage,
        down: problems.length > 0,
        lastHour: { requests: recent.length, ok: recent.filter((o) => o.ok).length, withPhotos: recent.filter((o) => o.photos > 0).length },
        failuresInARow: failRun,
        emptyInARow: emptyRun,
        lastRequestSecAgo: s.lastRequestAt === null ? null : Math.round((now - s.lastRequestAt) / 1000),
        probe: {
          ok: s.probe.ok,
          secAgo: s.probe.at === null ? null : Math.round((now - s.probe.at) / 1000),
          url: s.probe.url,
          failuresInARow: s.probe.failures,
          error: s.probe.error,
        },
      };
    }
    return { status: failing.length > 0 ? 'down' : 'ok', reasons: [...failing, ...reported], sites };
  }

  private state(site: PhotoSite): SiteState {
    let s = this.sites.get(site);
    if (!s) {
      s = {
        outcomes: [],
        lastRequestAt: null,
        goodUrls: [],
        fixedUrl: null,
        probe: { at: null, url: null, ok: null, error: null, failures: 0, turn: 0 },
      };
      this.sites.set(site, s);
    }
    return s;
  }
}
