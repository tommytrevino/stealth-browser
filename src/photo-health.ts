// Whether listing photos (/scrape) are working. Judged from real /scrape traffic first, which costs nothing; a probe
// runs only for a site that has had no traffic for an hour, on a URL that recently returned photos.
//
// Real traffic marks a site down by itself only when requests fail on many listings. Anything weaker is a suspicion
// that a canary settles: a listing known to have photos is scraped, and the site is down only when canaries fail to
// load or come back without photos. Suspicions are a short run of failures (retries of one listing included) and a long
// run of pages with no listing photos, whether or not the page's record said the listing has none: a broken
// extraction (say, photos moved to a new CDN host) reads as "this listing has none" on every page.
//
// Once down, a site stays down until a listing loads with photos (real traffic, a canary or a probe), so an outage
// doesn't read as recovered just because its requests aged out of the window.
//
// Checked against production traffic from 2026-12-08 17:17 to 12-09 06:20 (89 requests): Redfin 28 of 28 succeeded and
// Zillow 37 of 40, while Realtor's 4 failures in a row came twice (20:33 and 21:35), each time with Bright Data cut off
// at its then 20s timeout. Those two are the only times these rules would have said down, and Realtor no longer fails
// the page. Zillow pages that loaded with no photos (16 of 37, listings with none of their own) came at most 5 in a row.
// On 2026-12-31 14 Zillow pages in a row loaded through Bright Data with zero listing photos, retries of the same
// listings lengthened the streak, and /health/redfin went 503 even though every real request succeeded and Redfin
// was healthy.

// The sites arv-ai reads photos from (it never sends homes.com). Per address it asks Redfin and Zillow, and Realtor only
// when both returned fewer than 5 photos, so Realtor down while Redfin or Zillow works still means photos work.
export type PhotoSite = 'redfin' | 'zillow' | 'realtor';
export const PHOTO_SITES: readonly PhotoSite[] = ['redfin', 'zillow', 'realtor'];
export const PRIMARY_PHOTO_SITES: readonly PhotoSite[] = ['redfin', 'zillow'];
const FALLBACK_SITES: ReadonlySet<PhotoSite> = new Set(['realtor']);

// What the probe and canary use for a site with no recent URL of its own, as right after a deploy. PHOTO_PROBE_URL_REDFIN,
// _ZILLOW and _REALTOR replace a site's list; each env var may be one URL or a comma-separated list.
export const FIXED_PROBE_URLS: Record<PhotoSite, readonly string[]> = {
  redfin: [
    // Passing production photo probe at 3:00 AM CT on 2026-12-31, and the original deploy default
    'https://www.redfin.com/TX/San-Antonio/11139-Ranger-Cavern-78254/home/48606101',
    // In test/listing-photos.test.ts; DeSoto, not Austin
    'https://www.redfin.com/TX/Desoto/1519-Silver-Creek-Dr-75115/home/31911111',
  ],
  zillow: [
    // Passing production photo probe at 3:00 AM CT on 2026-12-31
    'https://www.zillow.com/homedetails/817-S-Pioneer-Dr-Abilene-TX-79605/53299787_zpid/',
    // Original deploy default from 2026-12-09
    'https://www.zillow.com/homedetails/10426-Shire-Country-San-Antonio-TX-78254/69652400_zpid/',
  ],
  realtor: [
    // Production probe config; Realtor is currently blocked, so this URL is not a passing probe
    'https://www.realtor.com/realestateandhomes-detail/10706-Pharaoh-Run_San-Antonio_TX_78254_M98624-40772',
    // In test/listing-photos.test.ts and the Realtor fixture
    'https://www.realtor.com/realestateandhomes-detail/1625-Deer-Creek-Dr_Desoto_TX_75115_M77328-35468',
  ],
};

export function parseProbeUrls(value: string | undefined, fallback: readonly string[]): string[] {
  if (!value) return [...fallback];
  const urls = value.split(',').map((part) => part.trim()).filter(Boolean);
  return urls.length > 0 ? urls : [...fallback];
}

export const PHOTO_WINDOW_MS = 60 * 60 * 1000; // only requests this recent count
export const FAILURES_DOWN = 4; // unique listing URLs failing in the current streak: down
export const FAILURES_RAW_DOWN = 8; // raw failures in the current streak, with at least 2 listings: down
export const FAILURES_SUSPECT = 2; // unique listing URLs failing in the current streak: ask a canary
export const FAILURES_RAW_SUSPECT = 4; // raw failures in the current streak, even on one listing: ask a canary
export const EMPTY_DOWN = 8; // unique listing pages loading with no photos: ask a canary
export const EMPTY_RAW_DOWN = 8; // raw pages with no photos, with at least 2 listings: ask a canary
export const CANARY_FAILURES_DOWN = 2; // failed canary checks (within the window) before the site is down
export const PROBE_IDLE_MS = 60 * 60 * 1000; // a site with no request for this long gets a probe
export const PROBE_EVERY_MS = 60 * 60 * 1000; // at most this often while it passes
export const PROBE_CONFIRM_MS = 10 * 60 * 1000; // and this soon after one fails, on another URL
export const PROBE_FAILURES_DOWN = 2; // probes failing in a row, with no traffic: down
export const CANARY_RECHECK_MS = 10 * 60 * 1000; // while traffic stays suspect, re-check a passing canary this often
export const CANARY_BACKOFF_MS = 5 * 60 * 1000; // after a failed canary, or while down, wait this long before the next
const GOOD_URLS_KEPT = 3; // recent URLs that returned photos, which the probe and canary take turns with
const OUTCOMES_KEPT = 1000; // per site, so memory stays flat under load

export type OutcomeKind = 'photos' | 'no_photos' | 'empty' | 'failure';

interface Outcome {
  at: number;
  url: string;
  key: string;
  kind: OutcomeKind;
  photos: number;
  error: string | null;
}

interface ProbeState {
  at: number | null;
  url: string | null;
  ok: boolean | null;
  error: string | null;
  failures: number;
  turn: number;
}

interface CanaryState {
  at: number | null;
  url: string | null;
  ok: boolean | null;
  error: string | null;
  turn: number;
  // Checks that failed to load or loaded without photos, within PHOTO_WINDOW_MS
  failChecks: { key: string; at: number }[];
  // Listings whose own record now says they have no photos: not a canary any more, until the canary is reset
  skippedKeys: string[];
}

interface SiteState {
  outcomes: Outcome[]; // real requests within the window, oldest first
  lastRequestAt: number | null;
  goodUrls: string[]; // oldest first
  fixedUrls: string[];
  probe: ProbeState;
  canary: CanaryState;
  // Set when the site is judged down, cleared only when a listing loads with photos
  held: { since: number; reason: string } | null;
}

// What the current traffic says about a site, before canaries
interface Assessment {
  recent: Outcome[];
  fail: StreakStats;
  empty: StreakStats;
  failuresDown: boolean;
  suspect: boolean;
}

export interface SiteVerdict {
  site: PhotoSite;
  status: 'ok' | 'down';
  fallback: boolean;
  reason: string | null;
  reasons: string[];
  lastHour: { requests: number; ok: number; withPhotos: number; noPhotos: number; empty: number };
  failuresInARow: number;
  failuresRawInARow: number;
  emptyInARow: number;
  emptyRawInARow: number;
  lastRequestSecAgo: number | null;
  probe: {
    ok: boolean | null;
    secAgo: number | null;
    url: string | null;
    failuresInARow: number;
    error: string | null;
  };
  canary: {
    needed: boolean;
    ok: boolean | null;
    secAgo: number | null;
    url: string | null;
    error: string | null;
  };
}

export interface PhotoVerdict {
  status: 'ok' | 'down';
  reasons: string[];
  sites: Record<PhotoSite, SiteVerdict>;
}

export interface PhotoHealthOptions {
  idleMs?: number; // tests only, to see a probe without waiting an hour
  canaryRecheckMs?: number;
  canaryBackoffMs?: number;
  fixedUrls?: Partial<Record<PhotoSite, string | readonly string[]>>;
}

export interface HealthChange {
  site: PhotoSite | 'photos';
  from: 'ok' | 'down';
  to: 'ok' | 'down';
  reason: string | null;
}

/** Host + path, so retries of the same listing count once even if the query string changes. */
export function listingKey(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return url;
  }
}

export class PhotoHealth {
  private readonly sites = new Map<PhotoSite, SiteState>();
  private readonly idleMs: number;
  private readonly canaryRecheckMs: number;
  private readonly canaryBackoffMs: number;
  private readonly lastStatus = new Map<PhotoSite | 'photos', 'ok' | 'down'>();

  constructor(
    private readonly now: () => number = Date.now,
    options: PhotoHealthOptions = {}
  ) {
    this.idleMs = options.idleMs ?? PROBE_IDLE_MS;
    this.canaryRecheckMs = options.canaryRecheckMs ?? CANARY_RECHECK_MS;
    this.canaryBackoffMs = options.canaryBackoffMs ?? CANARY_BACKOFF_MS;
    const fixedUrls = options.fixedUrls ?? FIXED_PROBE_URLS;
    for (const site of PHOTO_SITES) this.state(site).fixedUrls = normalizeUrls(fixedUrls[site]);
    for (const site of PHOTO_SITES) this.lastStatus.set(site, 'ok');
    this.lastStatus.set('photos', 'ok');
  }

  // The sites photos are judged for; any other URL (a site arv-ai doesn't use) is left out
  static siteOf(target: string): PhotoSite | null {
    return (PHOTO_SITES as readonly string[]).includes(target) ? (target as PhotoSite) : null;
  }

  static isFallback(site: PhotoSite): boolean {
    return FALLBACK_SITES.has(site);
  }

  // A real /scrape request's outcome
  record(
    site: PhotoSite,
    url: string,
    ok: boolean,
    photos: number,
    error: string | null = null,
    extra: { noPhotos?: boolean; empty?: boolean } = {}
  ): void {
    const s = this.state(site);
    const at = this.now();
    let kind: OutcomeKind;
    if (extra.empty || (ok && photos === 0 && !extra.noPhotos)) kind = 'empty';
    else if (!ok) kind = 'failure';
    else if (photos === 0 || extra.noPhotos) kind = 'no_photos';
    else kind = 'photos';
    s.outcomes.push({ at, url, key: listingKey(url), kind, photos, error });
    if (s.outcomes.length > OUTCOMES_KEPT) s.outcomes.splice(0, s.outcomes.length - OUTCOMES_KEPT);
    s.lastRequestAt = at;
    // The idle probe judges a site only while it has no traffic; failures from before this request say nothing about
    // the next idle stretch, and the traffic rules (and `held`) cover the time in between
    s.probe.failures = 0;
    if (kind === 'photos') {
      this.rememberGoodUrl(s, url);
      // A listing loaded with photos: every streak is broken and the site works
      this.resetCanary(s);
      s.held = null;
    }
  }

  // The listing record said this listing has no photos of its own: not an extraction failure
  recordNoPhotos(site: PhotoSite, url: string): void {
    this.record(site, url, true, 0, null, { noPhotos: true });
  }

  // The page loaded (or every layer returned) with no listing photos, and the record did not say the listing has none
  recordEmpty(site: PhotoSite, url: string, error: string | null = null): void {
    this.record(site, url, true, 0, error, { empty: true });
  }

  // The probe to run now, if any: a site idle for PROBE_IDLE_MS (or with no traffic yet, as after a deploy), on its
  // recent URLs that returned photos, newest first, and its fixed one
  dueProbe(): { site: PhotoSite; url: string } | null {
    const now = this.now();
    for (const site of PHOTO_SITES) {
      const s = this.state(site);
      // While traffic is suspect or the site is down, canaries do the checking (and back off between them)
      const a = this.assess(s, now);
      if (a.suspect || s.held !== null) continue;
      const urls = this.knownPhotoUrls(s);
      if (urls.length === 0) continue;
      if (s.lastRequestAt !== null && now - s.lastRequestAt < this.idleMs) continue;
      const wait = s.probe.failures > 0 ? PROBE_CONFIRM_MS : Math.min(PROBE_EVERY_MS, this.idleMs);
      if (s.probe.at !== null && now - s.probe.at < wait) continue;
      return { site, url: urls[s.probe.turn % urls.length] };
    }
    return null;
  }

  // A listing known to have photos, scraped while traffic looks suspect or the site is down
  dueCanary(): { site: PhotoSite; url: string } | null {
    const now = this.now();
    for (const site of PHOTO_SITES) {
      const s = this.state(site);
      if (!this.needsCanary(site, s, now)) continue;
      const urls = this.canaryUrls(s);
      if (urls.length === 0) continue;
      return { site, url: urls[s.canary.turn % urls.length] };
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
    if (passed) {
      this.rememberGoodUrl(s, url);
      s.held = null;
    }
    // The next probe takes another URL, so one listing losing its photos isn't read as an outage
    s.probe.turn++;
  }

  // A canary passes only when it loads with photos, and fails when it doesn't load or loads without the photos its own
  // record still lists (a photo host or format change reads as "settled, no photos" on every Zillow page). Map a scrape
  // onto this with recordCanaryResult (src/photo-record.ts).
  recordCanary(site: PhotoSite, url: string, ok: boolean, photos: number, error: string | null): void {
    const s = this.state(site);
    const key = listingKey(url);
    s.canary.at = this.now();
    s.canary.url = url;
    s.canary.turn++;
    if (ok && photos > 0) {
      s.canary.failChecks = [];
      s.canary.ok = true;
      s.canary.error = null;
      this.rememberGoodUrl(s, url);
      s.probe.failures = 0;
      s.held = null;
      return;
    }
    s.canary.ok = false;
    s.canary.error = error ?? (ok ? 'the canary listing loaded with no photos' : 'the canary listing failed to load');
    s.canary.failChecks.push({ key, at: s.canary.at });
  }

  // The canary loaded and its own record says it has no photos now: the listing lost them, which says nothing about the
  // site. Neither a pass nor a failure; it stops being a canary and the next candidate is checked straight away.
  skipCanary(site: PhotoSite, url: string, reason: string): void {
    const s = this.state(site);
    const key = listingKey(url);
    s.canary.at = this.now();
    s.canary.url = url;
    s.canary.turn++;
    s.canary.ok = null;
    s.canary.error = reason;
    if (!s.canary.skippedKeys.includes(key)) s.canary.skippedKeys.push(key);
    s.goodUrls = s.goodUrls.filter((u) => listingKey(u) !== key);
  }

  siteVerdict(site: PhotoSite): SiteVerdict {
    return this.judgeSite(site, this.state(site), this.now());
  }

  verdict(): PhotoVerdict {
    const now = this.now();
    const sites = {} as Record<PhotoSite, SiteVerdict>;
    const failing: string[] = [];
    const reported: string[] = [];
    for (const site of PHOTO_SITES) {
      const judged = this.judgeSite(site, this.state(site), now);
      sites[site] = judged;
      for (const reason of judged.reasons) {
        if (judged.status === 'down' && !judged.fallback) failing.push(`${site}: ${reason}`);
        else if (judged.status === 'down' && judged.fallback) {
          reported.push(`${site} (a fallback, so this doesn't fail overall photo health): ${reason}`);
        } else if (reason) {
          reported.push(`${site}: ${reason}`);
        }
      }
    }
    const primaryDown = PRIMARY_PHOTO_SITES.every((site) => sites[site].status === 'down');
    if (primaryDown) {
      failing.unshift('every primary photo source is down (Redfin and Zillow)');
    }
    return {
      status: primaryDown ? 'down' : 'ok',
      reasons: primaryDown ? [...failing, ...reported] : [...reported, ...failing.filter((r) => !r.startsWith('every primary'))],
      sites,
    };
  }

  // Status changes since the last call, including overall photo health. Used to emit Sentry events.
  takeStatusChanges(): HealthChange[] {
    const changes: HealthChange[] = [];
    const overall = this.verdict();
    for (const site of PHOTO_SITES) {
      const next = overall.sites[site].status;
      const prev = this.lastStatus.get(site) ?? 'ok';
      if (prev !== next) {
        changes.push({ site, from: prev, to: next, reason: overall.sites[site].reason });
        this.lastStatus.set(site, next);
      }
    }
    const prevOverall = this.lastStatus.get('photos') ?? 'ok';
    if (prevOverall !== overall.status) {
      changes.push({
        site: 'photos',
        from: prevOverall,
        to: overall.status,
        reason: overall.reasons[0] ?? null,
      });
      this.lastStatus.set('photos', overall.status);
    }
    return changes;
  }

  private judgeSite(site: PhotoSite, s: SiteState, now: number): SiteVerdict {
    const a = this.assess(s, now);
    const { recent, fail, empty } = a;
    const live: string[] = [];
    const notes: string[] = [];
    if (a.failuresDown) {
      const last = [...recent].reverse().find((o) => o.kind === 'failure');
      live.push(`photo requests failed (${fail.unique} listings, ${fail.raw} attempts; last: ${last?.error ?? 'unknown'})`);
    }
    const canaryNeeded = a.suspect || s.held !== null;
    const canaryFailed = canaryNeeded && this.canaryChecksDown(s);
    const noCanary = canaryNeeded && this.canaryUrls(s).length === 0 ? noCanaryText(site, s) : null;
    if (a.suspect) {
      const what = suspicionText(fail, empty);
      if (canaryFailed) {
        live.push(`${what}, and ${s.canary.failChecks.length} canary checks failed too (last: ${s.canary.error})`);
      } else if (noCanary) {
        notes.push(`${what}, but ${noCanary}`);
      } else if (s.canary.ok === null && s.canary.at !== null) {
        notes.push(`${what}; ${s.canary.error}, so another canary listing is next`);
      } else if (s.canary.ok === true) {
        notes.push(`${what}, but the canary listing still loads with photos`);
      } else if (s.canary.ok === false) {
        notes.push(`${what}; the last canary check failed (${s.canary.error}), confirming on another listing`);
      } else {
        notes.push(`${what}; waiting to confirm with a canary listing that has photos`);
      }
    }
    if (recent.length === 0 && s.probe.failures >= PROBE_FAILURES_DOWN) {
      live.push(`no requests in the last hour, and ${s.probe.failures} probes in a row failed (last: ${s.probe.error})`);
    }
    if (live.length > 0) {
      s.held = { since: s.held?.since ?? now, reason: live[0] };
    }
    const reasons = [...live];
    if (live.length === 0 && s.held !== null) {
      const mins = Math.round((now - s.held.since) / 60000);
      const check = canaryFailed
        ? `, and canaries still fail (last: ${s.canary.error})`
        : noCanary
          ? `, and ${noCanary}`
          : '';
      reasons.push(`down for ${mins} min, until a listing loads with photos (it went down when ${s.held.reason})${check}`);
    }
    reasons.push(...notes);
    const down = s.held !== null;
    return {
      site,
      status: down ? 'down' : 'ok',
      fallback: FALLBACK_SITES.has(site),
      reason: reasons[0] ?? null,
      reasons,
      lastHour: {
        requests: recent.length,
        ok: recent.filter((o) => o.kind !== 'failure').length,
        withPhotos: recent.filter((o) => o.kind === 'photos').length,
        noPhotos: recent.filter((o) => o.kind === 'no_photos').length,
        empty: recent.filter((o) => o.kind === 'empty').length,
      },
      failuresInARow: fail.unique,
      failuresRawInARow: fail.raw,
      emptyInARow: empty.unique,
      emptyRawInARow: empty.raw,
      lastRequestSecAgo: s.lastRequestAt === null ? null : Math.round((now - s.lastRequestAt) / 1000),
      probe: {
        ok: s.probe.ok,
        secAgo: s.probe.at === null ? null : Math.round((now - s.probe.at) / 1000),
        url: s.probe.url,
        failuresInARow: s.probe.failures,
        error: s.probe.error,
      },
      canary: {
        needed: canaryNeeded,
        ok: s.canary.ok,
        secAgo: s.canary.at === null ? null : Math.round((now - s.canary.at) / 1000),
        url: s.canary.url,
        error: s.canary.error,
      },
    };
  }

  // The streaks in the window, and whether they call for a canary. Expires canary checks older than the window, and
  // forgets the canary once nothing is suspect and the site isn't held down.
  private assess(s: SiteState, now: number): Assessment {
    const recent = s.outcomes.filter((o) => now - o.at <= PHOTO_WINDOW_MS);
    const fail = failureStreak(recent);
    const empty = emptyStreak(recent);
    const failuresDown = streakDown(fail, FAILURES_DOWN, FAILURES_RAW_DOWN);
    const suspect =
      failuresDown ||
      fail.unique >= FAILURES_SUSPECT ||
      fail.raw >= FAILURES_RAW_SUSPECT ||
      streakDown(empty, EMPTY_DOWN, EMPTY_RAW_DOWN);
    s.canary.failChecks = s.canary.failChecks.filter((c) => now - c.at <= PHOTO_WINDOW_MS);
    if (!suspect && s.held === null) this.resetCanary(s);
    return { recent, fail, empty, failuresDown, suspect };
  }

  private needsCanary(site: PhotoSite, s: SiteState, now: number): boolean {
    const a = this.assess(s, now);
    if (!a.suspect && s.held === null) return false;
    if (s.canary.at === null) return true;
    if (s.canary.ok === null) return true; // the last canary was skipped: check the next candidate now
    if (s.canary.ok === true) return now - s.canary.at >= this.canaryRecheckMs;
    // Down, with nothing suspect left in the window (traffic aged out, or idle): recheck at the probe's pace, not the
    // backoff's, so a long outage costs a scrape every 10 minutes per site
    const wait = a.suspect ? this.canaryBackoffMs : Math.max(this.canaryBackoffMs, PROBE_CONFIRM_MS);
    return now - s.canary.at >= wait;
  }

  private resetCanary(s: SiteState): void {
    s.canary.at = null;
    s.canary.url = null;
    s.canary.ok = null;
    s.canary.error = null;
    s.canary.failChecks = [];
    s.canary.skippedKeys = [];
  }

  private knownPhotoUrls(s: SiteState): string[] {
    const urls = [...s.goodUrls].reverse();
    for (const url of s.fixedUrls) {
      if (!urls.some((u) => listingKey(u) === listingKey(url))) urls.push(url);
    }
    return urls;
  }

  // Listings known to have photos, less those whose record now says they have none; those not yet failed in this window
  // first
  private canaryUrls(s: SiteState): string[] {
    const skipped = new Set(s.canary.skippedKeys);
    const urls = this.knownPhotoUrls(s).filter((u) => !skipped.has(listingKey(u)));
    const failed = new Set(s.canary.failChecks.map((c) => c.key));
    const unused = urls.filter((u) => !failed.has(listingKey(u)));
    return unused.length > 0 ? unused : urls;
  }

  // Two failed checks: on distinct listings when there are two or more to try, or on the one listing at least the
  // backoff apart
  private canaryChecksDown(s: SiteState): boolean {
    const checks = s.canary.failChecks;
    if (checks.length < CANARY_FAILURES_DOWN) return false;
    const failedKeys = new Set(checks.map((c) => c.key));
    if (failedKeys.size >= CANARY_FAILURES_DOWN) return true;
    const skipped = new Set(s.canary.skippedKeys);
    const candidates = new Set([...this.knownPhotoUrls(s).map(listingKey), ...failedKeys].filter((k) => !skipped.has(k)));
    if (candidates.size >= 2) return false;
    return checks[checks.length - 1].at - checks[0].at >= this.canaryBackoffMs;
  }

  private rememberGoodUrl(s: SiteState, url: string): void {
    s.goodUrls = [...s.goodUrls.filter((u) => listingKey(u) !== listingKey(url)), url].slice(-GOOD_URLS_KEPT);
  }

  private state(site: PhotoSite): SiteState {
    let s = this.sites.get(site);
    if (!s) {
      s = {
        outcomes: [],
        lastRequestAt: null,
        goodUrls: [],
        fixedUrls: [],
        probe: { at: null, url: null, ok: null, error: null, failures: 0, turn: 0 },
        canary: { at: null, url: null, ok: null, error: null, turn: 0, failChecks: [], skippedKeys: [] },
        held: null,
      };
      this.sites.set(site, s);
    }
    return s;
  }
}

function normalizeUrls(value: string | readonly string[] | undefined): string[] {
  if (!value) return [];
  return (typeof value === 'string' ? [value] : [...value]).map((url) => url.trim()).filter(Boolean);
}

interface StreakStats {
  unique: number;
  raw: number;
  noPhotos: number; // of raw, pages whose record said the listing has no photos
}

function streakDown(streak: StreakStats, uniqueNeed: number, rawNeed: number): boolean {
  return streak.unique >= uniqueNeed || (streak.raw >= rawNeed && streak.unique >= 2);
}

function failureStreak(recent: Outcome[]): StreakStats {
  return streakStats(recent, (o) => o.kind === 'failure', (o) => o.kind !== 'failure');
}

// Pages with no listing photos, settled or not; failures in between neither break nor count
function emptyStreak(recent: Outcome[]): StreakStats {
  return streakStats(
    recent,
    (o) => o.kind === 'empty' || o.kind === 'no_photos',
    (o) => o.kind === 'photos',
    (o) => o.kind === 'failure'
  );
}

function noCanaryText(site: PhotoSite, s: SiteState): string {
  if (s.canary.skippedKeys.length === 0) return 'no listing known to have photos is left to check with';
  const env = `PHOTO_PROBE_URL_${site.toUpperCase()}`;
  return `no canary listing is left: every candidate's record now says it has no photos (set ${env} to listings with photos)`;
}

function suspicionText(fail: StreakStats, empty: StreakStats): string {
  const parts: string[] = [];
  if (fail.raw > 0) parts.push(`photo requests failed (${fail.unique} listings, ${fail.raw} attempts)`);
  if (empty.raw > 0) {
    const said = empty.noPhotos > 0 ? `; ${empty.noPhotos} said the listing has none` : '';
    parts.push(`listing pages loaded with no photos (${empty.unique} listings, ${empty.raw} attempts${said})`);
  }
  return parts.join(', and ');
}

// Walk the current streak backward. Unique URLs keep retries of one listing from inflating the count; raw attempts
// still catch a sustained outage that only hits a few listings.
function streakStats(
  recent: Outcome[],
  counts: (o: Outcome) => boolean,
  breaks: (o: Outcome) => boolean,
  skips: (o: Outcome) => boolean = () => false
): StreakStats {
  const seen = new Set<string>();
  let unique = 0;
  let raw = 0;
  let noPhotos = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const outcome = recent[i];
    if (breaks(outcome)) break;
    if (skips(outcome)) continue;
    if (!counts(outcome)) break;
    raw++;
    if (outcome.kind === 'no_photos') noPhotos++;
    if (seen.has(outcome.key)) continue;
    seen.add(outcome.key);
    unique++;
  }
  return { unique, raw, noPhotos };
}
