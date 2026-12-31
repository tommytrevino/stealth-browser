import './instrument.js';
import express, { Request, Response } from 'express';
import { randomInt, randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { Camoufox } from 'camoufox-js';
import { request, type APIRequestContext, type Browser, type BrowserContext } from 'playwright-core';
import { photosFromHtml, photosFromRenderedPage, type PhotoScope } from './listing-photos.js';
import { FIXED_PROBE_URLS, PhotoHealth, parseProbeUrls, type PhotoSite } from './photo-health.js';
import {
  primaryPageStatus,
  recordCanaryResult,
  recordScrapeFailure,
  recordScrapeSuccess,
  redfinPageStatus,
} from './photo-record.js';
import { captureException, emitHealthChange, emitLog, Sentry, sentryEnabled } from './instrument.js';
import {
  bandwidthUsedBytes,
  getPlans,
  getProxyCredentials,
  hasWebshareKey,
  listStaticProxies,
  replacementsSince,
  replaceIp,
  type StaticProxy,
  type WebsharePlan,
} from './webshare.js';

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 9377;
const ACCESS_KEY = process.env.PHOTO_RESOLVER_TOKEN || process.env.CAMOFOX_ACCESS_KEY;

// Browser launch options
const LAUNCH_OPTIONS: Record<string, any> = {
  headless: process.env.DISPLAY ? false : true,
  geoip: false,
  args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  firefoxUserPrefs: {
    'security.sandbox.content.level': 0,
    'security.sandbox.plugin.level': 0,
    'security.sandbox.level': 0,
    'webgl.disabled': true,
    'layers.acceleration.disabled': true,
    'gfx.webrender.software': true,
    'browser.cache.disk.enable': false,
    'browser.cache.memory.enable': true,
  },
};

// Configure proxy support if PROXY_URL is defined (crucial for scaling to 1000s of users)
if (process.env.PROXY_URL) {
  try {
    const proxyUrl = new URL(process.env.PROXY_URL);
    LAUNCH_OPTIONS.proxy = {
      server: `${proxyUrl.protocol}//${proxyUrl.host}`,
    };
    if (proxyUrl.username) {
      LAUNCH_OPTIONS.proxy.username = decodeURIComponent(proxyUrl.username);
    }
    if (proxyUrl.password) {
      LAUNCH_OPTIONS.proxy.password = decodeURIComponent(proxyUrl.password);
    }
    console.log(`[Scraper] Stealth proxy loaded: ${LAUNCH_OPTIONS.proxy.server}`);
  } catch (error) {
    console.error(`[Scraper] Failed to parse PROXY_URL environment variable:`, error);
  }
}

const BRIGHTDATA_API_KEY = process.env.BRIGHTDATA_API_KEY;
const BRIGHTDATA_ZONE = process.env.BRIGHTDATA_ZONE || 'web_unlocker1';
const BRIGHTDATA_TARGETS = ['zillow', 'realtor', 'homes', 'redfin'];

// Sites whose /scrape asks Bright Data before the fast HTTP GET, e.g. BRIGHTDATA_FIRST=zillow,realtor
const BRIGHTDATA_FIRST = new Set(
  (process.env.BRIGHTDATA_FIRST || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
);
for (const site of BRIGHTDATA_FIRST) {
  if (!BRIGHTDATA_TARGETS.includes(site)) {
    console.warn(`[Scraper] BRIGHTDATA_FIRST names "${site}", which is not a Bright Data site (${BRIGHTDATA_TARGETS.join(', ')}). Ignored.`);
  }
}
if (BRIGHTDATA_FIRST.size > 0 && !BRIGHTDATA_API_KEY) {
  console.warn('[Scraper] BRIGHTDATA_FIRST is set but BRIGHTDATA_API_KEY is not, so it has no effect.');
}

function usesBrightData(target: string): boolean {
  return BRIGHTDATA_TARGETS.includes(target) && !!BRIGHTDATA_API_KEY;
}

class TargetBlockedError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'TargetBlockedError';
  }
}

// Redfin blocked a lane's IP on its homepage: an IP it has flagged gets a CAPTCHA (405) even there. Counts toward
// replacing the IP; a network error or timeout doesn't.
class HomepageBlockedError extends TargetBlockedError {
  constructor(status: number) {
    super(status, `Redfin answered its homepage with HTTP ${status}${status === 405 ? ' (CAPTCHA)' : ''} on this IP`);
    this.name = 'HomepageBlockedError';
  }
}

class CircuitOpenError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'CircuitOpenError';
  }
}

class FetchTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FetchTimeoutError';
  }
}

// A page that passed the block checks but held no photos. It stays a TargetBlockedError so every
// existing check treats it as before; the trace is what tells it apart from a block.
class EmptyPageError extends TargetBlockedError {
  constructor(message: string) {
    super(429, message);
    this.name = 'EmptyPageError';
  }
}

// Bright Data answered with an HTTP error that isn't one of the block statuses
class UpstreamStatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'UpstreamStatusError';
  }
}

// Bright Data answered 200, but with its own refusal in place of the page
class BrightDataRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrightDataRefusalError';
  }
}

// Redfin answered /fetch with a body that isn't its JSON: no answer, rather than an empty one
class InvalidResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidResponseError';
  }
}

// The proxy refused to connect. Playwright reports a refused CONNECT as an HTTP 429 with an empty body (checked
// 2026-10-27), which would otherwise read as the site blocking us
class ProxyRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProxyRefusedError';
  }
}

// A /scrape nobody is waiting for any more: the app hung up (its own deadline, counted from when its request started,
// passed), or the 90s budget ran out. The work stops at the next layer, so it stops using Bright Data and a browser slot.
// It says nothing about the site, so it isn't retried or counted against it.
class RequestAbandonedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestAbandonedError';
  }
}

function abandonReason(signal: AbortSignal): RequestAbandonedError {
  return signal.reason instanceof RequestAbandonedError ? signal.reason : new RequestAbandonedError('The request was abandoned');
}

function stopIfAbandoned(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abandonReason(signal);
}

function isProxyRefusal(status: number, body: string): boolean {
  return status === 429 && body.length === 0;
}

// Seen 2026-10-24 for every Redfin /stingray/ URL, on a zone without KYC: "Residential Failed (bad_endpoint): Requested
// site is not available for immediate residential (no KYC) access mode in accordance with robots.txt. ..."
function brightDataRefusal(body: string): BrightDataRefusalError | null {
  const text = body.trimStart();
  if (!text.startsWith('Residential Failed (')) return null;
  return new BrightDataRefusalError(`Bright Data refused the URL: ${text.split('\n')[0].slice(0, 160)}`);
}

interface ScrapeRecord {
  timestamp: number;
  target: string;
  success: boolean;
  blocked: boolean;
}

interface TargetStats {
  attempts: number;
  successes: number;
  blocks: number;
}

interface TargetState {
  circuit: 'closed' | 'open' | 'half-open';
  lastStateChange: number;
  consecutiveBlocks: number;
  lastProbeAt: number | null;
}

// Global rolling history array (last 24 hours)
const scrapeHistory: ScrapeRecord[] = [];
const HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000; // 24-hour rolling window

// redfin is /scrape's listing pages and redfin_fetch is /fetch's searches: each has its own circuit, so failing
// page loads can't shut off searches
const targetStates: Record<string, TargetState> = {
  redfin: { circuit: 'closed', lastStateChange: Date.now(), consecutiveBlocks: 0, lastProbeAt: null },
  redfin_fetch: { circuit: 'closed', lastStateChange: Date.now(), consecutiveBlocks: 0, lastProbeAt: null },
  zillow: { circuit: 'closed', lastStateChange: Date.now(), consecutiveBlocks: 0, lastProbeAt: null },
  realtor: { circuit: 'closed', lastStateChange: Date.now(), consecutiveBlocks: 0, lastProbeAt: null },
  homes: { circuit: 'closed', lastStateChange: Date.now(), consecutiveBlocks: 0, lastProbeAt: null },
  other: { circuit: 'closed', lastStateChange: Date.now(), consecutiveBlocks: 0, lastProbeAt: null },
};

const CIRCUIT_OPEN_DURATION_MS = 45 * 1000; // 45 seconds in Open state before testing Half-Open
const BLOCK_THRESHOLD = 5; // 5 consecutive real target blocks opens the circuit

function isTargetBlockResponse(error: any): boolean {
  if (error instanceof TargetBlockedError) {
    const msg = error.message.toLowerCase();
    // Exclude self-inflicted timeouts or queue wait errors from circuit breaker block count
    if (msg.includes('ceiling') || msg.includes('queue') || msg.includes('timed out')) {
      return false;
    }
    return true;
  }
  return false;
}

function getUrlTarget(url: string): string {
  const lowercase = url.toLowerCase();
  if (lowercase.includes('redfin.com')) return 'redfin';
  if (lowercase.includes('zillow.com')) return 'zillow';
  if (lowercase.includes('realtor.com')) return 'realtor';
  if (lowercase.includes('homes.com')) return 'homes';
  return 'other';
}

function updateCircuitOnSuccess(target: string) {
  const state = targetStates[target];
  state.consecutiveBlocks = 0;
  if (state.circuit !== 'closed') {
    console.log(`[Circuit Breaker] ${target} is recovered! Closing circuit.`);
    state.circuit = 'closed';
    state.lastStateChange = Date.now();
  }
}

function updateCircuitOnBlock(target: string) {
  const state = targetStates[target];
  state.consecutiveBlocks++;
  if (state.circuit === 'closed' && state.consecutiveBlocks >= BLOCK_THRESHOLD) {
    console.warn(`[Circuit Breaker] ${target} hit ${state.consecutiveBlocks} consecutive real blocks. Opening circuit.`);
    state.circuit = 'open';
    state.lastStateChange = Date.now();
  } else if (state.circuit === 'half-open') {
    console.warn(`[Circuit Breaker] ${target} probe failed in half-open state. Re-opening circuit.`);
    state.circuit = 'open';
    state.lastStateChange = Date.now();
  }
}

function checkCircuit(target: string): 'closed' | 'open' | 'half-open' {
  const state = targetStates[target];
  if (state.circuit === 'open') {
    const elapsed = Date.now() - state.lastStateChange;
    if (elapsed >= CIRCUIT_OPEN_DURATION_MS) {
      console.log(`[Circuit Breaker] ${target} open duration expired. Moving to half-open to probe.`);
      state.circuit = 'half-open';
      state.lastStateChange = Date.now();
      state.lastProbeAt = Date.now();
    }
  }
  return state.circuit;
}

function recordScrapeResult(url: string, success: boolean, blocked: boolean, target = getUrlTarget(url)) {
  scrapeHistory.push({
    timestamp: Date.now(),
    target,
    success,
    blocked,
  });
  pruneHistory();
}

function pruneHistory() {
  const cutoff = Date.now() - HISTORY_WINDOW_MS;
  while (scrapeHistory.length > 0 && scrapeHistory[0].timestamp < cutoff) {
    scrapeHistory.shift();
  }
}

function getRollingStats(): Record<string, TargetStats> {
  pruneHistory();
  const rolling: Record<string, TargetStats> = {
    redfin: { attempts: 0, successes: 0, blocks: 0 },
    redfin_fetch: { attempts: 0, successes: 0, blocks: 0 },
    zillow: { attempts: 0, successes: 0, blocks: 0 },
    realtor: { attempts: 0, successes: 0, blocks: 0 },
    homes: { attempts: 0, successes: 0, blocks: 0 },
    other: { attempts: 0, successes: 0, blocks: 0 },
  };

  for (const entry of scrapeHistory) {
    rolling[entry.target].attempts++;
    if (entry.success) rolling[entry.target].successes++;
    if (entry.blocked) rolling[entry.target].blocks++;
  }

  return rolling;
}

function deriveStatus(): string {
  pruneHistory();
  if (scrapeHistory.length === 0) return 'ok';

  const rolling = getRollingStats();
  const targets = Object.keys(rolling).filter((t) => rolling[t].attempts > 0 && t !== 'realtor');
  if (targets.length === 0) return 'ok';
  const totalSuccesses = targets.reduce((sum, t) => sum + rolling[t].successes, 0);

  if (totalSuccesses === 0) {
    return 'down'; // Completely down (zero successes across all recent attempts)
  }

  let degraded = false;
  for (const t of targets) {
    // Realtor is a fallback: arv-ai still gets photos from Redfin and Zillow when it is blocked
    if (t === 'realtor') continue;
    // If a specific target has at least 3 attempts but 0 successes, the service is degraded
    if (rolling[t].attempts >= 3 && rolling[t].successes === 0) {
      degraded = true;
    }
  }

  return degraded ? 'degraded' : 'ok';
}

type StepResult = 'ok' | 'blocked' | 'empty' | 'http_error' | 'timeout' | 'error';

interface TraceStep {
  layer: string;
  attempt: number; // 0 for steps outside the retry loop, such as the Redfin queue
  result: StepResult;
  ms: number;
  status?: number;
  detail?: string;
  tokenAgeMs?: number; // age of the Redfin WAF token sent with the request, when one was
  lane?: number; // the Redfin lane (fixed proxy IP and its token) the step went through
}

type StepExtra = Pick<TraceStep, 'status' | 'detail' | 'tokenAgeMs' | 'lane'>;

const BLOCK_STATUSES = new Set([403, 405, 429, 503]);

// One request's path through the layers, logged as a single JSON line when its response is sent
class RequestTrace {
  readonly steps: TraceStep[] = [];
  readonly notes: string[] = [];
  readonly startedAt = Date.now();
  reason = 'ok';
  error: string | null = null;
  photos: number | null = null;

  constructor(readonly endpoint: '/scrape' | '/fetch' | '/probe', readonly url: string, readonly site: string) {}

  record(layer: string, attempt: number, result: StepResult, startedAt: number, extra: StepExtra = {}) {
    const step: TraceStep = { layer, attempt, result, ms: Date.now() - startedAt, ...extra };
    this.steps.push(step);
    recordLayerStep(this.endpoint, this.site, step);
  }

  recordError(layer: string, attempt: number, err: unknown, startedAt: number, extra: StepExtra = {}) {
    const { result, status } = classifyError(err);
    this.record(layer, attempt, result, startedAt, { status, detail: errorDetail(err), ...extra });
  }

  log(status: number) {
    const line = {
      msg: 'request_trace',
      endpoint: this.endpoint,
      site: this.site,
      url: this.url,
      status,
      reason: this.reason,
      error: this.error,
      photos: this.photos,
      totalMs: Date.now() - this.startedAt,
      notes: this.notes,
      steps: this.steps,
    };
    console.log(JSON.stringify(line));
    // Successful traces stay on stdout. Failures go to Sentry so incidents can be reconstructed without 8,000 lines/day.
    if (status >= 400 || this.reason !== 'ok') {
      emitLog(status >= 500 ? 'error' : 'warn', 'request_trace', {
        endpoint: this.endpoint,
        site: this.site,
        url: this.url,
        status,
        reason: this.reason,
        error: this.error,
        photos: this.photos,
        total_ms: line.totalMs,
      });
    }
  }
}

function classifyError(err: unknown): { result: StepResult; status?: number } {
  if (err instanceof EmptyPageError) return { result: 'empty' };
  if (err instanceof TargetBlockedError) {
    return { result: BLOCK_STATUSES.has(err.status) ? 'blocked' : 'http_error', status: err.status };
  }
  if (err instanceof UpstreamStatusError) return { result: 'http_error', status: err.status };
  const e = err as { name?: string; message?: string } | null;
  const msg = e?.message?.toLowerCase() || '';
  if (e?.name === 'TimeoutError' || msg.includes('timeout') || msg.includes('timed out')) return { result: 'timeout' };
  return { result: 'error' };
}

function errorDetail(err: unknown): string {
  return toStatusMessage(String((err as Error | null)?.message ?? err)).slice(0, 200);
}

interface LayerStepRecord {
  at: number;
  endpoint: string;
  site: string;
  layer: string;
  result: StepResult;
  ms: number;
}

// The most recent layer steps, for the per-layer numbers on /health. Bounded so memory stays flat
// under load; the request_trace log lines are the complete record.
const LAYER_STEP_LIMIT = 10000;
const layerSteps: LayerStepRecord[] = [];
let nextLayerStep = 0;

function recordLayerStep(endpoint: string, site: string, step: TraceStep) {
  const record: LayerStepRecord = { at: Date.now(), endpoint, site, layer: step.layer, result: step.result, ms: step.ms };
  if (layerSteps.length < LAYER_STEP_LIMIT) {
    layerSteps.push(record);
  } else {
    layerSteps[nextLayerStep] = record;
  }
  nextLayerStep = (nextLayerStep + 1) % LAYER_STEP_LIMIT;
}

// Nearest-rank percentile of an ascending array
function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function getLayerStats() {
  const cutoff = Date.now() - HISTORY_WINDOW_MS;
  const groups = new Map<string, LayerStepRecord[]>();
  let since: number | null = null;
  let steps = 0;
  for (const record of layerSteps) {
    if (record.at < cutoff) continue;
    steps++;
    if (since === null || record.at < since) since = record.at;
    const key = `${record.endpoint}|${record.site}|${record.layer}`;
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }

  const byEndpoint: Record<string, Record<string, Record<string, any>>> = {};
  for (const [key, records] of groups) {
    const [endpoint, site, layer] = key.split('|');
    const counts: Record<StepResult, number> = { ok: 0, blocked: 0, empty: 0, http_error: 0, timeout: 0, error: 0 };
    for (const record of records) counts[record.result]++;
    const ms = records.map((r) => r.ms).sort((a, b) => a - b);
    byEndpoint[endpoint] ??= {};
    byEndpoint[endpoint][site] ??= {};
    byEndpoint[endpoint][site][layer] = {
      attempts: records.length,
      ...counts,
      okRate: Math.round((counts.ok / records.length) * 1000) / 1000,
      p50Ms: percentile(ms, 0.5),
      p95Ms: percentile(ms, 0.95),
    };
  }

  return {
    window: `last 24h, at most ${LAYER_STEP_LIMIT} steps`,
    since,
    steps,
    brightDataFirst: Array.from(BRIGHTDATA_FIRST).filter((site) => BRIGHTDATA_TARGETS.includes(site)),
    byEndpoint,
  };
}

class Semaphore {
  private activeCount = 0;
  private queue: (() => void)[] = [];

  constructor(private maxConcurrency: number) {}

  async acquire(): Promise<void> {
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount++;
      return;
    }
    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    this.activeCount--;
    const next = this.queue.shift();
    if (next) {
      this.activeCount++;
      next();
    }
  }
}

// Guarantee maximum 3 browser instances at once, and allow 2 concurrent Redfin requests of each kind with light pacing.
// /fetch's searches and /scrape's listing pages queue separately: a failing page load holds its slot for 25-70s
// (2026-10-27: searches waited 41-51s behind them and missed arv-ai's 45s deadline).
type RedfinQueue = 'fetch' | 'scrape';
const browserSemaphore = new Semaphore(3);
// Lane token refreshes run one at a time: several browsers loading redfin.com at once through the proxy got
// NS_ERROR_PROXY_TOO_MANY_REQUESTS from Webshare (2026-10-27)
const laneRefreshSemaphore = new Semaphore(1);
const redfinSemaphores: Record<RedfinQueue, Semaphore> = { fetch: new Semaphore(2), scrape: new Semaphore(2) };

const lastRedfinLaunchTime: Record<RedfinQueue, number> = { fetch: 0, scrape: 0 };
const REDFIN_MIN_LAUNCH_INTERVAL_MS = 1000; // 1.0s launch interval pacing for each Redfin queue

async function paceRedfinRequest(queue: RedfinQueue): Promise<void> {
  const now = Date.now();
  const elapsed = now - lastRedfinLaunchTime[queue];
  if (elapsed < REDFIN_MIN_LAUNCH_INTERVAL_MS) {
    const delay = REDFIN_MIN_LAUNCH_INTERVAL_MS - elapsed;
    console.log(`[Scraper] Pacing Redfin ${queue} request: waiting ${delay}ms to maintain ${REDFIN_MIN_LAUNCH_INTERVAL_MS / 1000}s launch interval...`);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  lastRedfinLaunchTime[queue] = Date.now();
}

function isCaptchaOrBlockPage(html: string): boolean {
  const lowercase = html.toLowerCase();
  return (
    lowercase.includes('px-captcha') ||
    lowercase.includes('g-recaptcha') ||
    lowercase.includes('h-captcha') ||
    lowercase.includes('sec-cpt') ||
    lowercase.includes('captcha-container') ||
    lowercase.includes('pardon our interruption') ||
    lowercase.includes('robot or human') ||
    lowercase.includes('verify you are human') ||
    lowercase.includes('access denied') ||
    lowercase.includes('unusual traffic') ||
    lowercase.includes('405 method not allowed') ||
    lowercase.includes('405 forbidden') ||
    lowercase.includes('request blocked')
  );
}

function getLaunchOptionsForAttempt(attempt: number): Record<string, any> {
  const options = JSON.parse(JSON.stringify(LAUNCH_OPTIONS));
  if (options.proxy && options.proxy.username) {
    const baseUsername = options.proxy.username;
    // Strip any existing session/id/zone suffixes to get the clean base username
    const cleanUsername = baseUsername.replace(/(-session-|-id-|-zone-|-sessionid-).*/i, '');
    
    // Generate a unique session ID per request attempt for residential/datacenter proxy IP rotation
    const randomId = `${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 7)}`;
    if (options.proxy.server.includes('smartproxy') || options.proxy.server.includes('gate.')) {
      options.proxy.username = `${cleanUsername}-session-${randomId}`;
    } else if (options.proxy.server.includes('brightdata') || options.proxy.server.includes('luminati')) {
      options.proxy.username = `${cleanUsername}-session-${randomId}`;
    } else if (options.proxy.server.includes('webshare')) {
      // For Webshare rotating proxy endpoints or standard proxy credentials
      options.proxy.username = cleanUsername;
    } else {
      options.proxy.username = `${cleanUsername}-session-${randomId}`;
    }
    console.log(`[Scraper] Attempt ${attempt}: Using a rotating proxy session`);
  }
  return options;
}

type ProxySettings = { server: string; username?: string; password?: string };

// Launch options sending everything through one given proxy (a Redfin lane's), or none
function launchOptionsWithProxy(proxy: ProxySettings | undefined): Record<string, any> {
  const options = JSON.parse(JSON.stringify(LAUNCH_OPTIONS));
  if (proxy) options.proxy = { ...proxy };
  else delete options.proxy;
  return options;
}

// Every browser runs through withBrowser, which always gets rid of it: closed normally, or killed when the work or the
// close takes too long. Playwright's close() waits for the browser process to exit with no time limit, so a wedged
// browser used to hold its queue slots for good: from 2026-11-03 a token refresh never returned, every Redfin search
// waited on it, and actives were down for a week. Playwright doesn't expose the browser's PID, so each browser carries
// an ID in its environment (inherited by its child processes) and is found in /proc by it.
const BROWSER_ID_ENV = 'STEALTH_BROWSER_ID';
const BROWSER_CLOSE_TIMEOUT_MS = 10000;
// Launch, a 4s request, a 7s page load and extraction normally finish well inside these
const BROWSER_LAYER_DEADLINE_MS = 40000;
const ZIPCODE_RENDER_DEADLINE_MS = 45000; // its page load uses Playwright's default 30s timeout, then waits 3s
const browserCounts = { open: 0, killed: 0 };

class BrowserDeadlineError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} timed out after ${ms / 1000}s`);
    this.name = 'BrowserDeadlineError';
  }
}

// signal: the request was abandoned, which ends the browser like the deadline does
async function withBrowser<T>(
  options: Record<string, any>,
  deadlineMs: number,
  label: string,
  work: (browser: Browser) => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  stopIfAbandoned(signal);
  const id = randomUUID();
  let browser: Browser | undefined;
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  let onAbandon: (() => void) | undefined;
  browserCounts.open++;
  const run = (async () => {
    const launched: Browser = await Camoufox({ ...options, env: { ...process.env, [BROWSER_ID_ENV]: id } });
    browser = launched;
    // The launch finished after the deadline, once the cleanup below had already run
    if (expired) {
      await disposeBrowser(id, launched, label);
      throw new BrowserDeadlineError(label, deadlineMs);
    }
    return await work(launched);
  })();
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new BrowserDeadlineError(label, deadlineMs));
    }, deadlineMs);
    if (signal) {
      onAbandon = () => {
        expired = true;
        reject(abandonReason(signal));
      };
      signal.addEventListener('abort', onAbandon, { once: true });
    }
  });
  try {
    return await Promise.race([run, deadline]);
  } finally {
    clearTimeout(timer);
    if (signal && onAbandon) signal.removeEventListener('abort', onAbandon);
    // After a deadline the work is still pending; it fails once its browser is gone
    run.catch(() => {});
    await disposeBrowser(id, browser, label);
    browserCounts.open--;
  }
}

async function disposeBrowser(id: string, browser: Browser | undefined, label: string): Promise<void> {
  if (browser) {
    const closed = await Promise.race([
      browser.close().then(() => true, () => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), BROWSER_CLOSE_TIMEOUT_MS)),
    ]);
    if (closed) return;
    console.warn(`[Browser] ${label}: close() took longer than ${BROWSER_CLOSE_TIMEOUT_MS / 1000}s`);
  }
  // A launch that failed on its own leaves nothing behind (Playwright kills it), so this only finds something after a
  // deadline or a close that hung
  const killed = killBrowserProcesses(id);
  if (killed > 0) {
    browserCounts.killed++;
    console.warn(`[Browser] ${label}: killed ${killed} browser process(es)`);
  }
}

// SIGKILLs every process whose environment carries this browser's ID. Linux only (/proc); elsewhere it finds nothing.
function killBrowserProcesses(id: string): number {
  if (process.platform !== 'linux') return 0;
  const marker = `${BROWSER_ID_ENV}=${id}`;
  let killed = 0;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let environ: string;
    try {
      environ = readFileSync(`/proc/${entry}/environ`, 'latin1');
    } catch {
      continue;
    }
    if (!environ.split('\0').includes(marker)) continue;
    try {
      process.kill(Number(entry), 'SIGKILL');
      killed++;
    } catch {}
  }
  return killed;
}

// Processes in the container, and the cgroup's limit on processes plus threads. Every browser launch used to leave 4
// zombies (orphaned Firefox helpers that node, as PID 1, never reaped: 28 after 7 launches on 2026-11-11), and
// pids.max is 1000: the limit was reached on 2026-11-04 and every launch after it crashed. tini reaps them now.
function processStats(): { processes: number; zombies: number; pidsCurrent: number | null; pidsMax: string | null } | null {
  if (process.platform !== 'linux') return null;
  let processes = 0;
  let zombies = 0;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    processes++;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      // The state follows the parenthesised command name, which may itself contain spaces or parentheses
      if (stat.charAt(stat.lastIndexOf(')') + 2) === 'Z') zombies++;
    } catch {}
  }
  const read = (path: string) => {
    try {
      return readFileSync(path, 'utf8').trim();
    } catch {
      return null;
    }
  };
  const current = read('/sys/fs/cgroup/pids.current');
  return { processes, zombies, pidsCurrent: current === null ? null : Number(current), pidsMax: read('/sys/fs/cgroup/pids.max') };
}

export interface SaleHistoryEntry {
  date: string;
  event: string;
  price: number | null;
  source: string | null;
}

export interface ScrapeResult {
  photos: string[];
  // 'listing' when the photos were read from the page's own record of the listing (Zillow, Realtor), 'page' when they
  // are every photo URL of the site's CDN on the page (src/listing-photos.ts)
  photoScope: PhotoScope;
  // True when an empty photo list is the listing's own answer (its record was read and holds none)
  settled: boolean;
  // How many photos the listing's own record says it has, Street View aside; null when the page has no such count
  listedPhotos: number | null;
  daysOnMarket: number | null;
  listPrice: number | null;
  saleHistory: SaleHistoryEntry[];
}

function extractRedfinMetadata(html: string): {
  daysOnMarket: number | null;
  listPrice: number | null;
  saleHistory: SaleHistoryEntry[];
} {
  let daysOnMarket: number | null = null;
  let listPrice: number | null = null;
  const saleHistory: SaleHistoryEntry[] = [];

  try {
    // 1. Days On Market
    const domRegexes = [
      /"daysOnMarket"\s*:\s*(\d+)/i,
      /"timeOnRedfin"\s*:\s*\{\s*"value"\s*:\s*(\d+)/i,
      /"timeOnMarket"\s*:\s*(\d+)/i,
      /Days\s+On\s+Market:\s*(\d+)/i,
      /Days\s+on\s+Redfin:\s*(\d+)/i,
      /"amenityName"\s*:\s*"Days\s+On\s+Market".*?"amenityValues"\s*:\s*\["(\d+)"\]/i,
      /"label"\s*:\s*"Days\s+on\s+Redfin".*?"value"\s*:\s*"(\d+)/i,
      />\s*(\d+)\s*<\/span>\s*<span[^>]*>\s*Days\s+on\s+(?:Market|Redfin)\s*<\/span>/i,
      /<span[^>]*>\s*Days\s+on\s+(?:Market|Redfin)\s*<\/span>\s*<span[^>]*>\s*(\d+)\s*<\/span>/i,
      /(\d+)\s+days?\s+on\s+(?:Redfin|market)/i,
      /<li[^>]*>\s*Days On Market\s*:\s*(\d+)\s*<\/li>/i,
    ];

    for (const rx of domRegexes) {
      const match = html.match(rx);
      if (match && match[1]) {
        const val = parseInt(match[1], 10);
        if (!isNaN(val)) {
          daysOnMarket = val;
          break;
        }
      }
    }

    // 2. Sale History
    const tableIdx = html.indexOf('PropertyHistoryEventTable');
    if (tableIdx !== -1) {
      const tableHtml = html.substring(tableIdx, tableIdx + 30000);
      const rowRegex = /<div class="BasicTable__row([^"]*)"[^>]*>([\s\S]*?)<\/div>(?=<div class="BasicTable__row|<div class="ExpandablePreview|$)/g;
      let currentSource: string | null = null;
      let match: RegExpExecArray | null;

      while ((match = rowRegex.exec(tableHtml)) !== null) {
        const rowClasses = match[1];
        const rowContent = match[2];

        if (rowClasses.includes('mlsAttr')) {
          const subtextMatch = rowContent.match(/<div class="subtext">([\s\S]*?)<\/div>/i);
          if (subtextMatch) {
            currentSource = subtextMatch[1].replace(/<[^>]+>/g, '').trim() || null;
          }
        } else if (!rowClasses.includes('BasicTable__headerRow')) {
          const dateMatch = rowContent.match(/<div class="BasicTable__col date">([\s\S]*?)<\/div>/i);
          const eventMatch = rowContent.match(/<div class="BasicTable__col event">([\s\S]*?)<\/div>/i);
          const priceMatch = rowContent.match(/<div class="BasicTable__col price">([\s\S]*?)<\/div>/i);

          if (dateMatch && eventMatch) {
            const date = dateMatch[1].replace(/<[^>]+>/g, '').trim();
            const eventText = eventMatch[1].replace(/<[^>]+>/g, '').trim();

            let price: number | null = null;
            if (priceMatch) {
              let priceCell = priceMatch[1].replace(/<p class="subtext">[\s\S]*?<\/p>/gi, '');
              priceCell = priceCell.replace(/<[^>]+>/g, '').trim();
              const digits = priceCell.replace(/[^0-9]/g, '');
              if (digits.length > 0) {
                price = parseInt(digits, 10);
              }
            }

            if (date && eventText) {
              saleHistory.push({
                date,
                event: eventText,
                price,
                source: currentSource
              });
            }
          }
        }
      }
    }

    // 3. List Price (price on the most recent row whose event is "Listed")
    const listedEntry = saleHistory.find(e => e.event.toLowerCase() === 'listed' && e.price !== null);
    if (listedEntry) {
      listPrice = listedEntry.price;
    } else {
      const priceMatch1 = html.match(/data-rf-test-name="stat-price"[^>]*>[\s\S]*?\$([\d,]+)/i);
      if (priceMatch1) {
        listPrice = parseInt(priceMatch1[1].replace(/,/g, ''), 10);
      } else {
        const priceMatch2 = html.match(/"price"\s*:\s*(\d+)/i);
        if (priceMatch2) {
          listPrice = parseInt(priceMatch2[1], 10);
        }
      }
    }
  } catch (err) {
    console.warn('[Scraper] Failed to extract Redfin metadata:', (err as Error).message);
  }

  return {
    daysOnMarket,
    listPrice,
    saleHistory
  };
}

// Realtor through Bright Data took 13.8-19.9s whenever it succeeded (2026-12-08/09), and 17 of 21 were cut off at the
// old 20s; arv-ai gives a realtor /scrape what's left of its route's deadline (105s for report photos), and an
// abandoned one is stopped (signal), so the longer limit costs the app nothing
const BRIGHTDATA_TIMEOUT_MS: Record<string, number> = { realtor: 30000 };
const BRIGHTDATA_TIMEOUT_DEFAULT_MS = 25000;

async function scrapeWithBrightData(url: string, attempt: number, trace: RequestTrace, signal?: AbortSignal): Promise<ScrapeResult> {
  if (!BRIGHTDATA_API_KEY) {
    throw new Error('BRIGHTDATA_API_KEY is not defined');
  }
  stopIfAbandoned(signal);

  const target = getUrlTarget(url);
  const timeoutMs = BRIGHTDATA_TIMEOUT_MS[target] ?? BRIGHTDATA_TIMEOUT_DEFAULT_MS;
  const startedAt = Date.now();

  try {
    console.log(`[Scraper] Querying Bright Data Web Unlocker for URL: ${url} (Timeout: ${timeoutMs / 1000}s)`);
    const response = await fetch('https://api.brightdata.com/request', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${BRIGHTDATA_API_KEY}`
      },
      body: JSON.stringify({
        zone: BRIGHTDATA_ZONE,
        url: url,
        format: 'raw',
        country: 'us'
      }),
      signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[Scraper] Bright Data API returned status ${response.status}: ${errorText}`);

      if (response.status === 403 || response.status === 405 || response.status === 429 || response.status === 503) {
        throw new TargetBlockedError(response.status, `Target page returned HTTP status ${response.status}`);
      }
      throw new UpstreamStatusError(response.status, `Bright Data API request failed with status ${response.status}`);
    }

    const html = await response.text();

    const refusal = brightDataRefusal(html);
    if (refusal) throw refusal;

    if (isCaptchaOrBlockPage(html)) {
      throw new TargetBlockedError(429, 'Target page returned HTTP status 429');
    }

    const page = photosFromHtml(html, url);
    if (page.photos.length === 0 && !page.settled) {
      throw new EmptyPageError('Target page returned block page or no content');
    }

    console.log(`[Scraper] Bright Data Web Unlocker successful. Extracted ${page.photos.length} photos (${page.photoScope}).`);
    const metadata = target === 'redfin' ? extractRedfinMetadata(html) : { daysOnMarket: null, listPrice: null, saleHistory: [] };
    trace.record('brightdata', attempt, 'ok', startedAt);
    return {
      photos: page.photos,
      photoScope: page.photoScope,
      settled: page.settled,
      listedPhotos: page.listed,
      ...metadata
    };
  } catch (err) {
    trace.recordError('brightdata', attempt, err, startedAt);
    throw err;
  }
}

// Layer 1: Fast standalone HTTP GET via the proxy (~900ms); a Redfin page goes through its lane, with the lane's
// token. Null when it produced no photos.
async function scrapeWithFastGet(
  url: string,
  attempt: number,
  options: Record<string, any>,
  trace: RequestTrace,
  lane?: RedfinLane,
  signal?: AbortSignal
): Promise<ScrapeResult | null> {
  const target = getUrlTarget(url);
  stopIfAbandoned(signal);

  if (lane) {
    // Without a token Redfin answers a listing page with a challenge or a CAPTCHA (2026-10-27), so wait for the lane's
    // refresh; when it can't get one, the page goes to the next layer without being sent
    if (!lane.hasToken()) await waitForCookieRefresh(lane, trace, attempt);
    else if (lane.needsRefreshSoon()) lane.refreshInBackground();
    stopIfAbandoned(signal);
    if (!lane.hasToken()) return null;
  }

  const startedAt = Date.now();
  const tokenAgeMs = lane?.tokenAgeMs() ?? undefined;
  const laneId = lane?.id;
  let outcome: LaneOutcome = 'error';
  const sentToken = lane?.begin();

  try {
    console.log(`[Scraper] Attempt ${attempt}: Layer 1 fast HTTP GET for URL: ${url}${lane ? ` (Redfin lane ${lane.id})` : ''}`);
    const cookieHeader = lane?.cookieHeader();
    const extraHeaders: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:130.0) Gecko/20100101 Firefox/130.0',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.5',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1',
      'Referer': target === 'redfin' ? 'https://www.redfin.com/' : (target === 'zillow' ? 'https://www.zillow.com/' : 'https://www.google.com/')
    };
    if (cookieHeader) {
      extraHeaders['Cookie'] = cookieHeader;
    }

    const requestContext = await request.newContext({
      proxy: options.proxy,
      extraHTTPHeaders: extraHeaders
    });

    try {
      const response = await requestContext.get(url, { timeout: 6000 });
      const status = response.status();
      console.log(`[Scraper] Attempt ${attempt}: Layer 1 HTTP response status: ${status}`);
      lane?.absorbSetCookie(response.headers()['set-cookie']);

      if (status === 200) {
        const html = await response.text();

        if (!isCaptchaOrBlockPage(html)) {
          const page = photosFromHtml(html, url);
          if (page.photos.length > 0 || page.settled) {
            console.log(`[Scraper] Attempt ${attempt}: Layer 1 successful in fast path. Extracted ${page.photos.length} photos (${page.photoScope}).`);
            const metadata = target === 'redfin' ? extractRedfinMetadata(html) : { daysOnMarket: null, listPrice: null, saleHistory: [] };
            trace.record('fast', attempt, 'ok', startedAt, { status, tokenAgeMs, lane: laneId });
            outcome = 'ok';
            return {
              photos: page.photos,
              photoScope: page.photoScope,
              settled: page.settled,
              listedPhotos: page.listed,
              ...metadata
            };
          }
          trace.record('fast', attempt, 'empty', startedAt, { status, tokenAgeMs, lane: laneId });
        } else {
          console.log(`[Scraper] Attempt ${attempt}: Layer 1 hit captcha/block page.`);
          trace.record('fast', attempt, 'blocked', startedAt, { status, detail: 'block page', tokenAgeMs, lane: laneId });
          outcome = 'blocked';
        }
      } else if (isProxyRefusal(status, await response.text())) {
        console.warn(`[Scraper] Attempt ${attempt}: Layer 1 connection refused by the proxy (HTTP 429, empty body).`);
        trace.record('fast', attempt, 'http_error', startedAt, { status, detail: 'proxy refused', tokenAgeMs, lane: laneId });
      } else {
        console.warn(`[Scraper] Attempt ${attempt}: Layer 1 returned HTTP status ${status}.`);
        trace.record('fast', attempt, BLOCK_STATUSES.has(status) ? 'blocked' : 'http_error', startedAt, { status, tokenAgeMs, lane: laneId });
        // 202 is AWS WAF's challenge: Redfin didn't accept the token either
        if (BLOCK_STATUSES.has(status) || status === 202) outcome = 'blocked';
      }
    } finally {
      // Disposed on every path, a timeout included, so contexts don't pile up for the life of the process
      await requestContext.dispose().catch(() => {});
    }
  } catch (err: any) {
    console.warn(`[Scraper] Attempt ${attempt}: Layer 1 failed (${err.message}).`);
    trace.recordError('fast', attempt, err, startedAt, { tokenAgeMs, lane: laneId });
  } finally {
    lane?.end(outcome, sentToken, 'scrape');
  }
  return null;
}

// Layer 2: Bright Data Web Unlocker. Its block ends the attempt without the browser; its other failures don't.
async function tryBrightData(
  url: string,
  attempt: number,
  trace: RequestTrace,
  signal?: AbortSignal
): Promise<{ result: ScrapeResult | null; block: TargetBlockedError | null }> {
  try {
    console.log(`[Scraper] Attempt ${attempt}: Trying Layer 2 (Bright Data Web Unlocker) for ${url}`);
    return { result: await scrapeWithBrightData(url, attempt, trace, signal), block: null };
  } catch (error) {
    if (signal?.aborted) throw abandonReason(signal);
    console.warn(`[Scraper] Bright Data Web Unlocker failed for ${url}: ${(error as Error).message}.`);
    return { result: null, block: error instanceof TargetBlockedError ? error : null };
  }
}

// A Redfin page's attempt runs every layer that leaves from our IPs (fast GET, browser) through its lane's proxy
async function scrapePhotosAttempt(
  url: string,
  attempt: number,
  options: Record<string, any>,
  trace: RequestTrace,
  lane?: RedfinLane,
  signal?: AbortSignal
): Promise<ScrapeResult> {
  const target = getUrlTarget(url);
  let brightDataBlock: TargetBlockedError | null = null;

  // Fast GET then Bright Data by default; BRIGHTDATA_FIRST swaps the two for the sites it names
  if (usesBrightData(target) && BRIGHTDATA_FIRST.has(target)) {
    const brightData = await tryBrightData(url, attempt, trace, signal);
    if (brightData.result) return brightData.result;
    brightDataBlock = brightData.block;
    const fast = await scrapeWithFastGet(url, attempt, options, trace, lane, signal);
    if (fast) return fast;
  } else {
    const fast = await scrapeWithFastGet(url, attempt, options, trace, lane, signal);
    if (fast) return fast;
    if (usesBrightData(target)) {
      const brightData = await tryBrightData(url, attempt, trace, signal);
      if (brightData.result) return brightData.result;
      brightDataBlock = brightData.block;
    }
  }

  // A block from Bright Data ends the attempt: the browser only runs when Bright Data failed some other way
  if (brightDataBlock) throw brightDataBlock;

  // Layer 3: Launch browser & try browser-context request
  stopIfAbandoned(signal);
  console.log(`[Scraper] Attempt ${attempt}: Entering browser queue for URL: ${url}`);
  const queueStart = Date.now();
  await browserSemaphore.acquire();
  trace.record('browser_queue', attempt, 'ok', queueStart);

  console.log(`[Scraper] Attempt ${attempt}: Launching Camoufox browser for URL: ${url}${lane ? ` (Redfin lane ${lane.id})` : ''}`);
  const launchStart = Date.now();
  let launched = false;
  try {
    // Abandoned while it waited in the queue: the slot goes straight to the next request
    stopIfAbandoned(signal);
    return await withBrowser(options, BROWSER_LAYER_DEADLINE_MS, `Browser layer for ${url}`, async (browser) => {
      launched = true;
      trace.record('browser_launch', attempt, 'ok', launchStart, { lane: lane?.id });
      const requestStart = Date.now();
      try {
        console.log(`[Scraper] Attempt ${attempt}: Attempting browser-context HTTP GET...`);
        const context = await browser.newContext();
        
        const response = await context.request.get(url, { timeout: 4000 });
        const status = response.status();
        console.log(`[Scraper] Attempt ${attempt}: Browser-context HTTP GET response status: ${status}`);

        if (status === 405 || status === 403 || status === 429 || status === 503) {
          await context.close();
          throw new TargetBlockedError(status, `Target page returned HTTP status ${status}`);
        }

        if (status === 200) {
          const html = await response.text();
          
          if (isCaptchaOrBlockPage(html)) {
            await context.close();
            throw new TargetBlockedError(429, 'Target page returned HTTP status 429');
          }

          const page = photosFromHtml(html, url);
          await context.close();

          if (page.photos.length > 0 || page.settled) {
            console.log(`[Scraper] Attempt ${attempt}: Browser-context HTTP GET successful. Extracted ${page.photos.length} photos (${page.photoScope}).`);
            const metadata = target === 'redfin' ? extractRedfinMetadata(html) : { daysOnMarket: null, listPrice: null, saleHistory: [] };
            trace.record('browser_request', attempt, 'ok', requestStart, { status });
            return {
              photos: page.photos,
              photoScope: page.photoScope,
              settled: page.settled,
              listedPhotos: page.listed,
              ...metadata
            };
          }
          trace.record('browser_request', attempt, 'empty', requestStart, { status });
        } else {
          await context.close();
          trace.record('browser_request', attempt, 'http_error', requestStart, { status });
        }
      } catch (err) {
        trace.recordError('browser_request', attempt, err, requestStart);
        if (err instanceof TargetBlockedError) throw err;
        console.warn(`[Scraper] Attempt ${attempt}: Browser-context HTTP GET failed or blocked: ${(err as Error).message}`);
      }

      // Full browser page loading and rendering
      const renderStart = Date.now();
      try {
        const rendered = await renderListingPage(browser, url, attempt);
        trace.record('browser_render', attempt, 'ok', renderStart);
        return rendered;
      } catch (err) {
        trace.recordError('browser_render', attempt, err, renderStart);
        throw err;
      }
    }, signal);
  } catch (err) {
    if (err instanceof RequestAbandonedError) trace.recordError('abandoned', attempt, err, launchStart, { lane: lane?.id });
    else if (!launched) trace.recordError('browser_launch', attempt, err, launchStart, { lane: lane?.id });
    else if (err instanceof BrowserDeadlineError) trace.recordError('browser_deadline', attempt, err, launchStart, { lane: lane?.id });
    throw err;
  } finally {
    browserSemaphore.release();
    console.log(`[Scraper] Attempt ${attempt}: Released browser queue for URL: ${url}`);
  }
}

// Loads the listing in a browser tab and reads photos from its scripts, images and HTML
async function renderListingPage(
  browser: Browser,
  url: string,
  attempt: number
): Promise<ScrapeResult> {
  const target = getUrlTarget(url);
  console.log(`[Scraper] Attempt ${attempt}: Opening page tab for rendering...`);
  const page = await browser.newPage();

  // Block heavy resources (images, stylesheets, fonts, media) to save memory and bandwidth
  await page.route('**/*', (route) => {
    const type = route.request().resourceType();
    if (['image', 'stylesheet', 'media', 'font'].includes(type)) {
      route.abort();
    } else {
      route.continue();
    }
  });

  // Navigate to listing page (with 7s timeout)
  console.log(`[Scraper] Attempt ${attempt}: Navigating to page...`);
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 7000 });
  const status = response?.status() ?? 0;
  if (status === 405 || status === 403 || status === 429 || status === 503 || status >= 400) {
    throw new TargetBlockedError(status >= 400 ? status : 429, `Target page returned HTTP status ${status}`);
  }

  const html = await page.content();
  if (isCaptchaOrBlockPage(html)) {
    throw new TargetBlockedError(429, 'Target page returned HTTP status 429');
  }

  // Wait safely for navigation/rendering to settle
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForTimeout(500);

  console.log(`[Scraper] Attempt ${attempt}: Extracting page content...`);
  let result: { scriptTexts: string[]; imgs: string[] } | null = null;
  try {
    result = await page.evaluate(() => {
      const scriptTexts = Array.from(document.querySelectorAll('script'))
        .map((s) => s.textContent || '');
      const imgs = Array.from(document.images).map((img: HTMLImageElement) => img.src);
      return { scriptTexts, imgs };
    });
  } catch (evalErr) {
    console.warn(`[Scraper] Attempt ${attempt}: page.evaluate failed (${(evalErr as Error).message}). Extracting directly from html string.`);
  }

  // Zillow: the listing's record in the HTML and nothing else. Realtor: every source, kept to the listing's key.
  // Redfin: every Redfin photo URL in any of them (src/listing-photos.ts).
  const found = photosFromRenderedPage(url, html, result?.scriptTexts ?? [], result?.imgs ?? []);

  if (found.photos.length === 0 && !found.settled) {
    throw new EmptyPageError('Target page returned block page or no content');
  }

  console.log(`[Scraper] Attempt ${attempt}: Successfully extracted ${found.photos.length} photos (${found.photoScope}).`);
  const metadata = target === 'redfin' ? extractRedfinMetadata(html) : { daysOnMarket: null, listPrice: null, saleHistory: [] };
  return {
    photos: found.photos,
    photoScope: found.photoScope,
    settled: found.settled,
    listedPhotos: found.listed,
    ...metadata
  };
}

/**
 * Scrapes photos from Zillow or Redfin URL using Camoufox with automatic retries and proxy session rotation.
 * Integrates an internal Circuit Breaker to prevent consecutive dead target latency from blocking requests.
 */
function isBlockOrTimeoutError(error: any): boolean {
  if (error instanceof TargetBlockedError) return true;
  const msg = error?.message?.toLowerCase() || '';
  return (
    error?.name === 'TimeoutError' ||
    error?.name === 'AbortError' ||
    msg.includes('timeout') ||
    msg.includes('abort') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('socket hang up')
  );
}

async function executeScrapeWithRetries(url: string, target: string, trace: RequestTrace, signal?: AbortSignal): Promise<ScrapeResult> {
  const circuit = checkCircuit(target);

  if (circuit === 'open') {
    console.log(`[Circuit Breaker] Skipping request for ${url} (Circuit is OPEN).`);
    recordScrapeResult(url, false, true);
    throw new CircuitOpenError(429, `Target page returned HTTP status 429 [Circuit is OPEN]`);
  }

  // Redfin allowed 1 retry (max 2 attempts); BrightData allowed 1 attempt; others 3 attempts
  const maxAttempts = (circuit === 'half-open' || usesBrightData(target)) ? 1 : (target === 'redfin' ? 2 : 3);
  let lastError: Error | null = null;
  let hasRealBlock = false;
  let lane: RedfinLane | undefined;
  const renderStartTime = Date.now();

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    stopIfAbandoned(signal);
    if (Date.now() - renderStartTime > 20000) {
      throw new TargetBlockedError(429, 'Request timed out rendering target (20s ceiling exceeded)');
    }

    // A Redfin retry moves to another lane: a blocked lane is refreshing its token in the background
    lane = target === 'redfin' ? pickRedfinLane(lane) : undefined;
    const options = lane ? launchOptionsWithProxy(lane.proxy) : getLaunchOptionsForAttempt(attempt);
    try {
      const result = await scrapePhotosAttempt(url, attempt, options, trace, lane, signal);
      recordScrapeResult(url, true, false);
      updateCircuitOnSuccess(target);
      return result;
    } catch (error) {
      // Nobody is waiting: not the site's failure, so no retry, stats or circuit
      if (signal?.aborted) throw abandonReason(signal);
      if (isBlockOrTimeoutError(error)) {
        console.warn(`[Scraper] Attempt ${attempt}/${maxAttempts} blocked or timed out for ${target}: ${(error as Error).message}`);
        const isRealBlock = isTargetBlockResponse(error);
        if (isRealBlock) hasRealBlock = true;

        recordScrapeResult(url, false, isRealBlock);
        lastError = error instanceof TargetBlockedError ? error : new TargetBlockedError(408, (error as Error).message);
        
        if (attempt < maxAttempts) {
          const backoffMs = target === 'redfin'
            ? Math.floor(2000 + Math.random() * 2000)
            : attempt * 500;
          console.log(`[Scraper] Retrying ${url} in ${backoffMs}ms (attempt ${attempt + 1}/${maxAttempts})...`);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        }
      } else {
        recordScrapeResult(url, false, false);
        throw error;
      }
    }
  }

  if (hasRealBlock) {
    updateCircuitOnBlock(target);
  }
  throw lastError || new TargetBlockedError(429, 'Target page returned block page or no content after retries');
}

async function scrapePhotos(url: string, trace: RequestTrace, signal?: AbortSignal): Promise<ScrapeResult> {
  const target = getUrlTarget(url);
  const startTime = Date.now();

  if (target === 'redfin') await redfinSemaphores.scrape.acquire();
  try {
    if (target === 'redfin') {
      // Abandoned while it waited in the queue: the slot goes straight to the next request
      stopIfAbandoned(signal);
      await paceRedfinRequest('scrape');
      trace.record('redfin_queue', 0, 'ok', startTime);
    }
    return await executeScrapeWithRetries(url, target, trace, signal);
  } finally {
    if (target === 'redfin') {
      redfinSemaphores.scrape.release();
    }
  }
}

// clientSignal: the app hung up. Either that or the 90s budget stops the work (see RequestAbandonedError).
async function scrapePhotosWithTimeout(url: string, trace: RequestTrace, clientSignal?: AbortSignal): Promise<ScrapeResult> {
  const QUEUE_WAIT_TIMEOUT_MS = 90000; // 90s budget for queue wait + pacing
  let timerId: NodeJS.Timeout;
  const work = new AbortController();
  const onClientClosed = () => work.abort(new RequestAbandonedError('The client closed the request'));
  if (clientSignal?.aborted) onClientClosed();
  else clientSignal?.addEventListener('abort', onClientClosed, { once: true });

  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => {
      work.abort(new RequestAbandonedError('The 90s budget ran out'));
      reject(new TargetBlockedError(429, 'Request timed out waiting in queue (90s budget exceeded)'));
    }, QUEUE_WAIT_TIMEOUT_MS);
  });

  try {
    return await Promise.race([scrapePhotos(url, trace, work.signal), timeoutPromise]);
  } finally {
    clearTimeout(timerId!);
    clientSignal?.removeEventListener('abort', onClientClosed);
  }
}

// Node throws on a status message containing newlines or non-ASCII (Playwright error
// messages contain both), which crashes the process, so only the first line is used
function toStatusMessage(message: string): string {
  return message.split('\n')[0].replace(/[^\x20-\x7e]/g, '').trim();
}

// Whether photos work, from /scrape's own traffic (and a probe while a site is idle), for /health/redfin
const photoHealth = new PhotoHealth(Date.now, {
  idleMs: envNumber('PHOTO_PROBE_IDLE_MS', 60 * 60 * 1000),
  fixedUrls: {
    redfin: parseProbeUrls(process.env.PHOTO_PROBE_URL_REDFIN, FIXED_PROBE_URLS.redfin),
    zillow: parseProbeUrls(process.env.PHOTO_PROBE_URL_ZILLOW, FIXED_PROBE_URLS.zillow),
    realtor: parseProbeUrls(process.env.PHOTO_PROBE_URL_REALTOR, FIXED_PROBE_URLS.realtor),
  },
});

// Scrape API endpoint
app.post('/scrape', async (req: Request, res: Response) => {
  // Simple Authorization header check
  if (ACCESS_KEY) {
    const authHeader = req.headers.authorization;
    if (authHeader !== `Bearer ${ACCESS_KEY}`) {
      console.warn(`[Scraper] Unauthorized access attempt blocked.`);
      return res.status(401).json({ error: 'Unauthorized' });
    }
  }

  const { url } = req.body;
  if (!url) {
    return res.status(400).json({ error: 'Missing parameter "url" in request body.' });
  }
  if (typeof url !== 'string') {
    return res.status(400).json({ error: 'Parameter "url" must be a string.' });
  }

  const trace = new RequestTrace('/scrape', url, getUrlTarget(url));
  const photoSite = PhotoHealth.siteOf(getUrlTarget(url));
  // 'close' also comes after a response is sent; before one, it means the app hung up
  const clientClosed = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) clientClosed.abort();
  });
  try {
    const result = await scrapePhotosWithTimeout(url, trace, clientClosed.signal);
    trace.photos = result.photos.length;
    if (photoSite) recordPhotoOutcome(photoSite, url, result);
    notePhotoHealthChanges();
    if (photoHealth.dueCanary()) void runPhotoProbe();
    res.json(result);
  } catch (error) {
    trace.error = errorDetail(error);
    if (error instanceof RequestAbandonedError && clientClosed.signal.aborted) {
      // Nobody to answer; 499 (client closed request) is for the log, and the site isn't judged on it
      console.warn(`[Scraper] Stopped ${url}: the client closed the request after ${Date.now() - trace.startedAt}ms`);
      trace.reason = 'client_closed';
      res.statusCode = 499;
      return;
    }
    console.error(`[Scraper] Scrape failed for ${url}:`, error);
    if (photoSite) recordPhotoFailure(photoSite, url, error, trace.error);
    notePhotoHealthChanges();
    if (photoHealth.dueCanary()) void runPhotoProbe();
    if (!(error instanceof TargetBlockedError) && !(error instanceof CircuitOpenError)) {
      captureException(error);
    }

    if (error instanceof CircuitOpenError) {
      trace.reason = 'circuit_open';
      res.statusMessage = error.message;
      res.status(429).json({
        error: error.message,
        reason: 'circuit_open',
        status: 429
      });
    } else if (error instanceof TargetBlockedError) {
      trace.reason = 'target_blocked';
      res.statusMessage = toStatusMessage(error.message);
      res.status(error.status).json({
        error: error.message,
        reason: 'target_blocked',
        status: error.status
      });
    } else {
      trace.reason = 'resolver_error';
      res.status(500).json({
        error: (error as Error).message,
        reason: 'resolver_error'
      });
    }
  } finally {
    trace.log(res.statusCode);
  }
});

function isAllowedFetchUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname !== 'www.redfin.com') return false;
    const path = parsed.pathname;
    if (path === '/stingray/api/gis' || path === '/stingray/do/location-autocomplete') return true;
    if (/^\/zipcode\/\d{5}\/?$/.test(path)) return true;
    return false;
  } catch {
    return false;
  }
}

interface FetchResult {
  status: number;
  data: any;
}

const COOKIE_REFRESH_AHEAD_MS = 15 * 60 * 1000; // past this age, a request starts a background refresh
const COOKIE_TOKEN_WAIT_MS = 10 * 1000; // how long a refresh waits for aws-waf-token once the page has loaded
// A whole refresh (launch, homepage, token, close) normally takes 5-25s; past this its browser is killed
const COOKIE_REFRESH_DEADLINE_MS = 45 * 1000;
// How long one request waits on refreshes in total, so a /fetch answers inside arv-ai's 45s even when they fail
const COOKIE_WAIT_MAX_MS = 20 * 1000;
const COOKIE_REFRESH_BACKOFF_BASE_MS = 30 * 1000; // doubles with each failure, up to the max
const COOKIE_REFRESH_BACKOFF_MAX_MS = 5 * 60 * 1000;
const FRESH_TOKEN_BLOCK_MS = 60 * 1000; // a token blocked this soon after it arrived counts as a failed refresh

type LaneOutcome = 'ok' | 'blocked' | 'error';

// isp: one IP of the Webshare ISP plan, listed by its API. residential: a sticky session on the residential plan, the
// backup when too few ISP IPs work. static: a fixed IP from PROXY_URL's "-us-N" usernames, when the API isn't available.
type LaneKind = 'isp' | 'residential' | 'static';

function envNumber(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return n;
  console.warn(`[Redfin] ${name}="${value}" is not a number. Using ${fallback}.`);
  return fallback;
}

// An IP is replaced once Redfin has flagged it REDFIN_FLAG_COUNT times in a row, over at least REDFIN_FLAG_MIN_MS
// (shorter only for tests): an IP's standing with Redfin can change within the hour (2026-10-27), so one CAPTCHA
// doesn't spend one of the plan's replacements
const REDFIN_FLAG_COUNT = 3;
const REDFIN_FLAG_MIN_MS = envNumber('REDFIN_FLAG_MIN_MS', 15 * 60 * 1000);

// Shown on the public /health without the third number of each IP
function maskIp(ip: string | null): string | null {
  return ip === null ? null : ip.replace(/^(\d+\.\d+\.)\d+(\.\d+)$/, '$1*$2');
}

// One Redfin lane: a fixed proxy IP, and the session cookies (above all the AWS WAF token) obtained through it.
// Redfin's firewall cancels a token it sees from more than a couple of IPs within 5 minutes (AWS WAF Bot Control,
// TGT_TokenReuseIp), so a lane's token is only ever sent through the lane's own proxy. Measured 2026-10-27: one token
// shared over Webshare's rotating IPs was blocked after 2-3 uses, even from the IP it came from; a token kept on one
// fixed IP got through 9 of 9 (6 searches, 3 listing pages).
// All session state lives here, so sharing it across replicas (e.g. Redis) changes only this class.
class RedfinLane {
  private cookies = new Map<string, string>();
  private tokenReceivedAt: number | null = null;
  private refreshing: Promise<Error | null> | null = null;
  // Refreshes in a row that didn't produce a working token; reset when a request gets through
  private failures = 0;
  private nextRefreshAt = 0;
  // For choosing a lane, and for /health
  inFlight = 0;
  lastPickedAt = 0;
  private tokenUses = 0;
  private counts: Record<LaneOutcome, number> = { ok: 0, blocked: 0, error: 0 };
  private lastBlockAt: number | null = null;
  // Signs Redfin has flagged this IP: a refresh blocked on the homepage, or a fresh token blocked on a search. Cleared
  // when a request gets through. Network errors and timeouts don't count: those are the proxy's, and Webshare replaces
  // a dead proxy itself.
  private flagCount = 0;
  private firstFlagAt: number | null = null;
  // Set when the lane leaves the pool (its IP was replaced, or a residential session dropped); requests already out on
  // it finish
  retired = false;
  // When replacing this lane's IP was last tried, so a failed attempt isn't repeated every minute
  replaceTriedAt: number | null = null;

  constructor(
    readonly id: number,
    readonly proxy: ProxySettings | undefined,
    readonly kind: LaneKind = 'static',
    readonly ip: string | null = null
  ) {}

  flags(): number {
    return this.flagCount;
  }

  // Flagged long enough to be worth replacing
  flagged(): boolean {
    return this.flagCount >= REDFIN_FLAG_COUNT && this.firstFlagAt !== null && Date.now() - this.firstFlagAt >= REDFIN_FLAG_MIN_MS;
  }

  refreshFailures(): number {
    return this.failures;
  }

  // No token, not refreshing and not backing off: a refresh now would retest the IP
  readyToRetest(): boolean {
    return !this.hasToken() && this.refreshing === null && Date.now() >= this.nextRefreshAt;
  }

  cookieHeader(): string | undefined {
    if (this.cookies.size === 0) return undefined;
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  hasToken(): boolean {
    return this.cookies.has('aws-waf-token');
  }

  tokenAgeMs(): number | null {
    return this.hasToken() && this.tokenReceivedAt !== null ? Date.now() - this.tokenReceivedAt : null;
  }

  // No token, or old enough that the next request should start a background refresh
  needsRefreshSoon(): boolean {
    const age = this.tokenAgeMs();
    return age === null || age > COOKIE_REFRESH_AHEAD_MS;
  }

  isRefreshing(): boolean {
    return this.refreshing !== null;
  }

  // No token, and refreshing is backing off after failures: a request here would go without one
  coolingDown(): boolean {
    return !this.hasToken() && Date.now() < this.nextRefreshAt;
  }

  // A request is going out through this lane; returns the token it carries, for end()
  begin(): string | undefined {
    this.inFlight++;
    const token = this.cookies.get('aws-waf-token');
    if (token !== undefined) this.tokenUses++;
    return token;
  }

  // How it went. A block cancels the token the request carried and starts getting a new one through the same IP; a
  // token that already replaced it, while the request was out, is kept. A listing page blocked on a token younger than
  // FRESH_TOKEN_BLOCK_MS keeps it: that says more about the page than the token, and cancelling would put the lane into
  // backoff, taking it from /fetch. Only a search blocked on a fresh token backs the lane off.
  end(outcome: LaneOutcome, sentToken: string | undefined, queue: RedfinQueue): void {
    this.inFlight--;
    this.counts[outcome]++;
    if (outcome === 'ok') this.markWorked();
    if (outcome !== 'blocked') return;
    this.lastBlockAt = Date.now();
    if (sentToken === undefined || this.cookies.get('aws-waf-token') !== sentToken) return;
    const age = this.tokenAgeMs();
    if (queue === 'scrape' && age !== null && age < FRESH_TOKEN_BLOCK_MS) return;
    this.invalidateToken();
    this.refreshInBackground();
  }

  // A request got through to Redfin, so refreshing is working again
  markWorked(): void {
    this.failures = 0;
    this.nextRefreshAt = 0;
    this.flagCount = 0;
    this.firstFlagAt = null;
  }

  // After a block. A token blocked within FRESH_TOKEN_BLOCK_MS of arriving means refreshing isn't helping,
  // so it backs off rather than launching a browser after every block.
  invalidateToken(): void {
    const age = this.tokenAgeMs();
    this.cookies.delete('aws-waf-token');
    this.tokenReceivedAt = null;
    this.tokenUses = 0;
    if (age !== null && age < FRESH_TOKEN_BLOCK_MS) {
      this.recordFailure();
      this.recordFlag();
    }
  }

  // Cookies from a browser context on this lane's IP; returns whether an aws-waf-token was among them
  absorb(cookies: { name: string; value: string; domain: string }[]): boolean {
    let receivedToken = false;
    for (const cookie of cookies) {
      if (cookie.domain.includes('redfin.com')) {
        this.cookies.set(cookie.name, cookie.value);
        if (cookie.name === 'aws-waf-token') receivedToken = true;
      }
    }
    if (receivedToken) this.tokenReceived();
    return receivedToken;
  }

  absorbSetCookie(setCookieHeader?: string): void {
    if (!setCookieHeader) return;
    const lines = setCookieHeader.split(/\r?\n|, (?=[a-zA-Z0-9_-]+=)/);
    for (const line of lines) {
      const parts = line.split(';')[0]?.trim();
      if (parts && parts.includes('=')) {
        const [name, ...val] = parts.split('=');
        if (name && val) {
          this.cookies.set(name.trim(), val.join('=').trim());
          if (name.trim() === 'aws-waf-token') this.tokenReceived();
        }
      }
    }
  }

  // One refresh at a time; while backing off it resolves at once with the reason instead of launching a browser.
  // Resolves to null when the refresh received an aws-waf-token.
  refresh(): Promise<Error | null> {
    if (this.refreshing) return this.refreshing;
    const waitMs = this.nextRefreshAt - Date.now();
    if (waitMs > 0) {
      return Promise.resolve(new Error(`Redfin lane ${this.id} cookie refresh backing off for ${Math.ceil(waitMs / 1000)}s after ${this.failures} failure(s)`));
    }

    const startedAt = Date.now();
    this.refreshing = this.loadHomepage().then((failure) => {
      if (failure) this.recordFailure();
      if (failure instanceof HomepageBlockedError) this.recordFlag();
      this.refreshing = null;
      const result = failure ? classifyError(failure).result : 'ok';
      const ms = Date.now() - startedAt;
      recordLayerStep('lanes', 'redfin', { layer: 'cookie_refresh', attempt: 0, result, ms, lane: this.id });
      console.log(JSON.stringify({
        msg: 'cookie_refresh',
        lane: this.id,
        kind: this.kind,
        ip: this.ip,
        result,
        ms,
        error: failure ? errorDetail(failure) : null,
        failures: this.failures,
        flags: this.flagCount,
        backoffSec: Math.max(0, Math.ceil((this.nextRefreshAt - Date.now()) / 1000)),
      }));
      return failure;
    });
    return this.refreshing;
  }

  refreshInBackground(): void {
    if (this.retired || this.refreshing || Date.now() < this.nextRefreshAt) return;
    void this.refresh();
  }

  status() {
    const age = this.tokenAgeMs();
    return {
      lane: this.id,
      kind: this.kind,
      ip: maskIp(this.ip),
      flags: this.flagCount,
      flaggedSecAgo: this.firstFlagAt === null ? null : Math.round((Date.now() - this.firstFlagAt) / 1000),
      hasToken: this.hasToken(),
      tokenAgeSec: age === null ? null : Math.round(age / 1000),
      tokenUses: this.tokenUses,
      refreshing: this.refreshing !== null,
      failures: this.failures,
      backoffSec: Math.max(0, Math.ceil((this.nextRefreshAt - Date.now()) / 1000)),
      inFlight: this.inFlight,
      ok: this.counts.ok,
      blocked: this.counts.blocked,
      errors: this.counts.error,
      lastBlockSecAgo: this.lastBlockAt === null ? null : Math.round((Date.now() - this.lastBlockAt) / 1000),
    };
  }

  private tokenReceived(): void {
    this.tokenReceivedAt = Date.now();
    this.tokenUses = 0;
  }

  private recordFlag(): void {
    this.flagCount++;
    this.firstFlagAt ??= Date.now();
  }

  private recordFailure(): void {
    this.failures++;
    this.nextRefreshAt = Date.now() + Math.min(COOKIE_REFRESH_BACKOFF_MAX_MS, COOKIE_REFRESH_BACKOFF_BASE_MS * 2 ** (this.failures - 1));
  }

  private async loadHomepage(): Promise<Error | null> {
    await laneRefreshSemaphore.acquire();
    await browserSemaphore.acquire();
    try {
      console.log(`[Fetcher] Warming Redfin lane ${this.id} session and WAF tokens via Camoufox...`);
      return await withBrowser(launchOptionsWithProxy(this.proxy), COOKIE_REFRESH_DEADLINE_MS, `Redfin lane ${this.id} token refresh`, (browser) => this.readToken(browser));
    } catch (err) {
      console.error(`[Fetcher] Error warming Redfin lane ${this.id} cookies:`, err);
      return err instanceof Error ? err : new Error(String(err));
    } finally {
      browserSemaphore.release();
      laneRefreshSemaphore.release();
    }
  }

  private async readToken(browser: Browser): Promise<Error | null> {
    const context = await browser.newContext();
    if (this.kind === 'residential') await loadOnlyTokenRequests(context);
    const page = await context.newPage();
    const response = await page.goto('https://www.redfin.com', { waitUntil: 'domcontentloaded', timeout: 20000 });
    // An IP Redfin has flagged gets a CAPTCHA (405) even on the homepage. A token still appears there, but it opens
    // nothing: 6 of 6 searches 403 and 3 of 3 pages 405 with it (2026-10-27). 202 is the silent challenge, which the
    // page solves itself.
    const status = response?.status() ?? 0;
    if (status === 403 || status === 405 || status === 429) {
      return new HomepageBlockedError(status);
    }

    // The token is set by a script shortly after the page loads, so wait for the cookie itself
    // rather than for the network to go idle
    const hasToken = (cookies: { name: string; domain: string }[]) =>
      cookies.some((c) => c.name === 'aws-waf-token' && c.domain.includes('redfin.com'));
    const deadline = Date.now() + COOKIE_TOKEN_WAIT_MS;
    let cookies = await context.cookies();
    while (!hasToken(cookies) && Date.now() < deadline) {
      await page.waitForTimeout(250);
      cookies = await context.cookies();
    }

    const receivedToken = this.absorb(cookies);
    console.log(`[Fetcher] Warmed Redfin lane ${this.id} cookies (${this.cookies.size} cookies cached, aws-waf-token received: ${receivedToken})`);
    return receivedToken ? null : new Error(`No aws-waf-token cookie within ${COOKIE_TOKEN_WAIT_MS / 1000}s of the page loading`);
  }
}

// A residential lane's token refresh loads only what the token needs: Redfin's own page and AWS WAF's challenge
// scripts, without images, styles, fonts or media. The residential plan is metered by the GB (1 GB a month). Measured
// 2026-12-08 through residential IPs (Playwright's request sizes): 0.85-0.91 MB this way against 5.7 MB in full, and
// the token still opened an actives search (133 homes) from the same IP.
const TRIMMED_RESOURCE_TYPES = new Set(['image', 'stylesheet', 'font', 'media']);

async function loadOnlyTokenRequests(context: BrowserContext): Promise<void> {
  await context.route('**/*', (route) => {
    const req = route.request();
    let host = '';
    try {
      host = new URL(req.url()).hostname;
    } catch {
      // not a URL the token needs
    }
    const needed = (host === 'www.redfin.com' || host.endsWith('.awswaf.com')) && !TRIMMED_RESOURCE_TYPES.has(req.resourceType());
    return needed ? route.continue() : route.abort();
  });
}

// REDFIN_PROXY_LANES caps how many lanes there are; without it, every IP on the ISP plan is a lane
const REDFIN_LANES_CAP: number | null = (() => {
  const configured = process.env.REDFIN_PROXY_LANES;
  if (configured === undefined) return null;
  const n = Number(configured);
  if (Number.isInteger(n) && n >= 1 && n <= 100) return n;
  console.warn(`[Redfin] REDFIN_PROXY_LANES="${configured}" is not a whole number from 1 to 100, so it's ignored.`);
  return null;
})();

// Lanes from PROXY_URL, used only when Webshare's API isn't available. Webshare gives a fixed IP when the username ends
// in a number instead of "rotate": "-us-N" is the Nth IP in the plan's list. That order isn't fixed (Webshare replaces
// IPs itself), so the API's list is preferred.
const REDFIN_PROXY_URL_LANES_DEFAULT = 6;

function proxyUrlLaneProxies(): (ProxySettings | undefined)[] {
  const proxy = LAUNCH_OPTIONS.proxy as ProxySettings | undefined;
  if (!proxy) return [undefined];
  const username = proxy.username ?? '';
  if (!proxy.server.includes('webshare') || !/-rotate$/i.test(username)) {
    console.warn('[Redfin] PROXY_URL is not a Webshare "-rotate" username, so Redfin runs on one lane through the proxy as configured. If that proxy changes IPs, Redfin will cancel the lane\'s token.');
    return [{ ...proxy }];
  }
  const count = REDFIN_LANES_CAP ?? REDFIN_PROXY_URL_LANES_DEFAULT;
  return Array.from({ length: count }, (_, i) => ({ ...proxy, username: username.replace(/rotate$/i, String(i + 1)) }));
}

function staticProxySettings(p: StaticProxy): ProxySettings {
  return { server: `http://${p.ip}:${p.port}`, username: p.username, password: p.password };
}

function sameProxy(a: ProxySettings | undefined, b: ProxySettings): boolean {
  return a !== undefined && a.server === b.server && a.username === b.username && a.password === b.password;
}

const LANE_SYNC_MS = 10 * 60 * 1000; // re-read Webshare's plans, IPs and bandwidth
const LANE_MAINTAIN_MS = 60 * 1000; // retest, replace, residential in or out
const LANE_STARTUP_API_MS = 20 * 1000; // past this, the server starts on PROXY_URL lanes and switches when the API answers
// While the lanes get their first tokens (about 7s each, one at a time), too few with one isn't a failure
const LANE_STARTUP_GRACE_MS = 3 * 60 * 1000;
// Replacing: at most this many a day, whatever the plan has left (10 a month), and a failed attempt for an IP is retried
// after an hour
const REPLACEMENTS_PER_DAY_MAX = 4;
const REPLACE_RETRY_MS = 60 * 60 * 1000;
// Fewer ISP lanes with a token than this brings in residential lanes, which stay until this many more have one again
const MIN_ISP_LANES_WITH_TOKEN = 3;
const RESIDENTIAL_OFF_AT = 5;
const RESIDENTIAL_LANES = 2;
// Each new session costs a token refresh (about 0.8 MB), so a runaway can't use up the plan
const RESIDENTIAL_SESSIONS_PER_HOUR_MAX = 20;
const RESIDENTIAL_SERVER = 'http://p.webshare.io:80';
const BANDWIDTH_WARN_SHARE = 0.8;
const API_FAILING_WARN_MS = 30 * 60 * 1000;
// Tests only: keep residential lanes in use
const FORCE_RESIDENTIAL = process.env.REDFIN_FORCE_RESIDENTIAL === '1';

// Real replacements happen only on Railway (or with REDFIN_AUTO_REPLACE=on): a server run anywhere else shares the
// same plan, so it dry-runs, which spends nothing. REDFIN_AUTO_REPLACE=off turns replacing off.
type ReplaceMode = 'on' | 'dry-run' | 'off';
const REPLACE_MODE: ReplaceMode = (() => {
  const configured = process.env.REDFIN_AUTO_REPLACE;
  if (configured === 'on' || configured === 'dry-run' || configured === 'off') return configured;
  if (configured !== undefined) console.warn(`[Redfin] REDFIN_AUTO_REPLACE="${configured}" isn't on, dry-run or off, so it's ignored.`);
  return process.env.RAILWAY_ENVIRONMENT ? 'on' : 'dry-run';
})();

interface ReplacementRecord {
  ip: string;
  lane: number;
  at: number;
  dryRun: boolean;
  state: string;
  error: string | null;
}

// The Redfin lanes in use. With WEBSHARE_API_KEY, one lane per IP on the Webshare ISP plan, kept in step with the plan:
// an IP Redfin keeps flagging is replaced through the API, the new IP becomes a new lane, and when too few ISP IPs work,
// residential sticky sessions stand in. Without the key (or while the API is down at startup), lanes come from PROXY_URL.
class LanePool {
  private lanes: RedfinLane[] = [];
  private nextId = 1;
  private started = false;
  private syncing = false;
  private maintaining = false;
  source: 'webshare' | 'proxy_url' = 'proxy_url';
  massFailure = false;
  private ispPlan: WebsharePlan | null = null;
  private residentialPlan: WebsharePlan | null = null;
  private residentialCreds: { username: string; password: string } | null = null;
  private apiFailure: { since: number; error: string } | null = null;
  private replacing: RedfinLane | null = null;
  private replacements: ReplacementRecord[] = [];
  private residentialStarts: number[] = [];
  private bandwidth: { plan: 'isp' | 'residential'; usedBytes: number; limitBytes: number }[] = [];
  private bandwidthAt: number | null = null;
  private readonly startedAt = Date.now();

  active(): RedfinLane[] {
    return this.lanes;
  }

  private starting(): boolean {
    return Date.now() - this.startedAt < LANE_STARTUP_GRACE_MS;
  }

  // Every lane then gets its token, one at a time, so a flagged IP is found (and backed off) before a request waits on
  // it: on 2026-10-27, 3 of the 6 IPs got a CAPTCHA on the homepage, and the first searches waited 28s finding that out
  async start(): Promise<void> {
    if (hasWebshareKey()) {
      let timer: NodeJS.Timeout | undefined;
      const gaveUp = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Webshare's API didn't answer within ${LANE_STARTUP_API_MS / 1000}s`)), LANE_STARTUP_API_MS);
      });
      try {
        await Promise.race([this.syncWithWebshare(), gaveUp]);
      } catch (err) {
        this.noteApiFailure(err);
      } finally {
        clearTimeout(timer);
      }
    }
    if (this.lanes.length === 0) {
      for (const proxy of proxyUrlLaneProxies()) this.add('static', proxy, null);
      console.warn(`[Redfin] Lanes come from PROXY_URL: ${hasWebshareKey() ? "Webshare's API didn't answer" : 'WEBSHARE_API_KEY is not set'}`);
    }
    console.log(`[Redfin] ${this.lanes.length} lane(s) from ${this.source}: ${this.lanes.map((l) => l.ip ?? (l.proxy ? `PROXY_URL lane ${l.id}` : 'no proxy')).join(', ')}. Replacing flagged IPs: ${REPLACE_MODE}`);
    this.started = true;
    for (const lane of this.lanes) lane.refreshInBackground();
    setInterval(() => void this.sync(), LANE_SYNC_MS).unref();
    setInterval(() => void this.maintain(), LANE_MAINTAIN_MS).unref();
    void this.readBandwidth().catch((err) => this.noteApiFailure(err));
  }

  // Re-reads the plans, the ISP plan's IPs and bandwidth used
  async sync(): Promise<void> {
    if (!hasWebshareKey() || this.syncing) return;
    this.syncing = true;
    try {
      await this.syncWithWebshare();
      await this.readBandwidth();
    } catch (err) {
      this.noteApiFailure(err);
    } finally {
      this.syncing = false;
    }
  }

  private async syncWithWebshare(): Promise<void> {
    const plans = await getPlans();
    this.ispPlan = plans.isp;
    this.residentialPlan = plans.residential;
    if (plans.residential && !this.residentialCreds) this.residentialCreds = await getProxyCredentials(plans.residential.id);
    if (plans.isp) {
      const proxies = await listStaticProxies(plans.isp.id);
      if (proxies.length > 0) this.matchIspLanes(proxies);
    }
    this.apiFailure = null;
  }

  // One lane per listed IP: a new IP becomes a lane, and a lane whose IP has left the plan (replaced, by us or by
  // Webshare) is retired
  private matchIspLanes(proxies: StaticProxy[]): void {
    const listed = new Map(proxies.map((p) => [p.ip, p]));
    for (const lane of [...this.lanes]) {
      if (lane.kind === 'static') {
        this.retire(lane, "Webshare's API lists the IPs now");
      } else if (lane.kind === 'isp') {
        const p = listed.get(lane.ip ?? '');
        if (!p) this.retire(lane, 'no longer on the Webshare plan');
        else if (!sameProxy(lane.proxy, staticProxySettings(p))) this.retire(lane, 'its port or credentials changed');
      }
    }
    this.source = 'webshare';
    const have = new Set(this.lanes.filter((l) => l.kind === 'isp').map((l) => l.ip));
    for (const p of proxies) {
      if (have.has(p.ip)) continue;
      if (REDFIN_LANES_CAP !== null && this.lanes.filter((l) => l.kind === 'isp').length >= REDFIN_LANES_CAP) break;
      const lane = this.add('isp', staticProxySettings(p), p.ip);
      if (this.started) lane.refreshInBackground();
    }
  }

  // Every minute: retest one lane that has no token, bring residential lanes in or out, and replace an IP Redfin keeps
  // flagging
  async maintain(): Promise<void> {
    if (this.maintaining) return;
    this.maintaining = true;
    try {
      if (!this.lanes.some((l) => l.isRefreshing())) {
        const next = this.lanes.filter((l) => l.readyToRetest()).sort((a, b) => a.lastPickedAt - b.lastPickedAt)[0];
        next?.refreshInBackground();
      }

      // Half or more of the IPs flagged at once isn't the IPs (Redfin changed something, or a bug here), so no
      // replacement is spent on it; residential lanes carry the traffic instead
      const isp = this.lanes.filter((l) => l.kind === 'isp');
      const withFlags = isp.filter((l) => l.flags() > 0 && !l.hasToken());
      this.massFailure = isp.length >= 4 && withFlags.length * 2 >= isp.length;
      this.balanceResidential();

      if (REPLACE_MODE === 'off' || this.massFailure || this.replacing !== null || !this.ispPlan) return;
      const due = isp
        .filter((l) => l.flagged() && (l.replaceTriedAt === null || Date.now() - l.replaceTriedAt >= REPLACE_RETRY_MS))
        .sort((a, b) => b.flags() - a.flags());
      if (due.length === 0) return;
      if (REPLACE_MODE === 'on') {
        if (this.ispPlan.proxy_replacements_available <= 0) return;
        const lastDay = await replacementsSince(this.ispPlan.id, Date.now() - 24 * 60 * 60 * 1000);
        if (lastDay >= REPLACEMENTS_PER_DAY_MAX) return;
      }
      // Takes up to 5 minutes; the next ticks go on meanwhile, and this.replacing keeps it to one at a time
      void this.replace(due[0]);
    } catch (err) {
      this.noteApiFailure(err);
    } finally {
      this.maintaining = false;
    }
  }

  private async replace(lane: RedfinLane): Promise<void> {
    const plan = this.ispPlan!;
    const ip = lane.ip!;
    const dryRun = REPLACE_MODE !== 'on';
    const record: ReplacementRecord = { ip, lane: lane.id, at: Date.now(), dryRun, state: 'started', error: null };
    this.replacements = [...this.replacements, record].slice(-20);
    this.replacing = lane;
    lane.replaceTriedAt = Date.now();
    console.log(JSON.stringify({ msg: 'ip_replace', lane: lane.id, ip, dryRun, flags: lane.flags(), state: 'started' }));
    try {
      const r = await replaceIp(plan.id, ip, dryRun);
      record.state = r.state;
      if (r.state === 'failed') record.error = `${r.error_code ?? 'error'}: ${r.error ?? ''}`.slice(0, 200);
      console.log(JSON.stringify({ msg: 'ip_replace', lane: lane.id, ip, dryRun, state: r.state, removed: r.proxies_removed, added: r.proxies_added, error: record.error }));
      // The new IP comes in as a new lane and gets its token; the old lane is retired
      if (!dryRun) await this.syncWithWebshare();
    } catch (err) {
      record.state = 'error';
      record.error = errorDetail(err);
      this.noteApiFailure(err);
    } finally {
      this.replacing = null;
    }
  }

  private balanceResidential(): void {
    const ispWithToken = this.lanes.filter((l) => l.kind !== 'residential' && l.hasToken()).length;
    let residential = this.lanes.filter((l) => l.kind === 'residential');
    if (!FORCE_RESIDENTIAL && ispWithToken >= RESIDENTIAL_OFF_AT) {
      for (const lane of residential) this.retire(lane, `${ispWithToken} ISP lanes have a token again`);
      return;
    }
    const needed = FORCE_RESIDENTIAL || residential.length > 0 || (!this.starting() && ispWithToken < MIN_ISP_LANES_WITH_TOKEN);
    if (!needed) return;
    // A blocked residential IP is dropped for a new session at once: a session costs nothing but its bandwidth
    for (const lane of residential) {
      if (lane.flags() > 0) this.retire(lane, 'Redfin blocked this residential IP');
      else if (lane.refreshFailures() >= 2) this.retire(lane, 'two token refreshes in a row failed');
    }
    residential = this.lanes.filter((l) => l.kind === 'residential');
    const hourAgo = Date.now() - 60 * 60 * 1000;
    this.residentialStarts = this.residentialStarts.filter((t) => t > hourAgo);
    while (residential.length < RESIDENTIAL_LANES && this.residentialCreds && this.residentialStarts.length < RESIDENTIAL_SESSIONS_PER_HOUR_MAX) {
      const session = randomInt(1_000_000, 1_000_000_000);
      const proxy = { server: RESIDENTIAL_SERVER, username: `${this.residentialCreds.username}-us-${session}`, password: this.residentialCreds.password };
      const lane = this.add('residential', proxy, null);
      this.residentialStarts.push(Date.now());
      residential.push(lane);
      lane.refreshInBackground();
    }
  }

  private async readBandwidth(): Promise<void> {
    const readings: { plan: 'isp' | 'residential'; usedBytes: number; limitBytes: number }[] = [];
    for (const [name, plan] of [['isp', this.ispPlan], ['residential', this.residentialPlan]] as const) {
      // bandwidth_limit is in GB; counted as 10^9 bytes, the smaller reading, so a warning comes early rather than late
      if (plan) readings.push({ plan: name, usedBytes: await bandwidthUsedBytes(plan.id), limitBytes: plan.bandwidth_limit * 1e9 });
    }
    this.bandwidth = readings;
    this.bandwidthAt = Date.now();
  }

  private add(kind: LaneKind, proxy: ProxySettings | undefined, ip: string | null): RedfinLane {
    const lane = new RedfinLane(this.nextId++, proxy, kind, ip);
    this.lanes.push(lane);
    if (this.started) console.log(JSON.stringify({ msg: 'lane_added', lane: lane.id, kind, ip }));
    return lane;
  }

  private retire(lane: RedfinLane, why: string): void {
    lane.retired = true;
    this.lanes = this.lanes.filter((l) => l !== lane);
    console.log(JSON.stringify({ msg: 'lane_retired', lane: lane.id, kind: lane.kind, ip: lane.ip, why }));
  }

  private noteApiFailure(err: unknown): void {
    this.apiFailure = { since: this.apiFailure?.since ?? Date.now(), error: errorDetail(err) };
    console.error(`[Redfin] Webshare API: ${this.apiFailure.error}`);
  }

  // What's wrong, for /health/redfin: "down" means searches can't work, "degraded" means they work but something needs
  // a person (no replacements left, the backup in use, bandwidth running out)
  problems(): { down: string[]; degraded: string[] } {
    const down: string[] = [];
    const degraded: string[] = [];
    if (!this.starting()) {
      const withToken = this.lanes.filter((l) => l.hasToken()).length;
      if (withToken === 0) down.push('no lane has a Redfin token');
      const fixed = this.lanes.filter((l) => l.kind !== 'residential');
      const fixedWithToken = fixed.filter((l) => l.hasToken()).length;
      if (withToken > 0 && fixed.length >= MIN_ISP_LANES_WITH_TOKEN && fixedWithToken < MIN_ISP_LANES_WITH_TOKEN) {
        degraded.push(`only ${fixedWithToken} of ${fixed.length} ISP lanes have a Redfin token`);
      }
    }
    const residential = this.lanes.filter((l) => l.kind === 'residential').length;
    if (residential > 0) degraded.push(`${residential} residential backup lane(s) in use`);
    if (this.massFailure) degraded.push('half or more of the ISP IPs are flagged at once, so no replacements are being spent on them');
    const flagged = this.lanes.filter((l) => l.kind === 'isp' && l.flagged()).length;
    if (flagged > 0 && REPLACE_MODE === 'on' && this.ispPlan && this.ispPlan.proxy_replacements_available <= 0) {
      degraded.push(`${flagged} flagged IP(s) and no replacements left on the plan`);
    }
    if (this.apiFailure && Date.now() - this.apiFailure.since >= API_FAILING_WARN_MS) {
      degraded.push(`Webshare's API has been failing for ${Math.round((Date.now() - this.apiFailure.since) / 60000)} min, so flagged IPs aren't replaced: ${this.apiFailure.error}`);
    }
    for (const b of this.bandwidth) {
      if (b.usedBytes >= BANDWIDTH_WARN_SHARE * b.limitBytes) {
        degraded.push(`the ${b.plan} plan has used ${Math.round((b.usedBytes / b.limitBytes) * 100)}% of its ${Math.round(b.limitBytes / 1e9)} GB this billing period`);
      }
    }
    return { down, degraded };
  }

  summary() {
    const isp = this.lanes.filter((l) => l.kind === 'isp');
    return {
      source: this.source,
      autoReplace: REPLACE_MODE,
      lanes: {
        total: this.lanes.length,
        withToken: this.lanes.filter((l) => l.hasToken()).length,
        isp: isp.length,
        ispWithToken: isp.filter((l) => l.hasToken()).length,
        flagged: isp.filter((l) => l.flagged()).length,
        residential: this.lanes.filter((l) => l.kind === 'residential').length,
      },
      massFailure: this.massFailure,
      replacements: {
        available: this.ispPlan?.proxy_replacements_available ?? null,
        replacing: maskIp(this.replacing?.ip ?? null),
        recent: this.replacements.slice(-5).map((r) => ({ ...r, ip: maskIp(r.ip), secAgo: Math.round((Date.now() - r.at) / 1000) })),
      },
      bandwidth: this.bandwidth.map((b) => ({
        plan: b.plan,
        usedMB: Math.round(b.usedBytes / 1e6),
        limitMB: Math.round(b.limitBytes / 1e6),
        share: Math.round((b.usedBytes / b.limitBytes) * 1000) / 1000,
      })),
      bandwidthSecAgo: this.bandwidthAt === null ? null : Math.round((Date.now() - this.bandwidthAt) / 1000),
      webshareApi: this.apiFailure ? { failingSinceSec: Math.round((Date.now() - this.apiFailure.since) / 1000), error: this.apiFailure.error } : 'ok',
    };
  }
}

const lanePool = new LanePool();

// The lane for the next Redfin request: one with a token if any has, the least busy and then the longest unused, so
// traffic spreads over every IP. A lane cooling down after failed refreshes is skipped while another can serve.
// exclude is the lane a retry is leaving.
function pickRedfinLane(exclude?: RedfinLane): RedfinLane {
  const lanes = lanePool.active();
  if (lanes.length === 0) throw new TargetBlockedError(503, 'No Redfin lanes');
  const others = lanes.filter((l) => l !== exclude);
  const pool = others.length > 0 ? others : lanes;
  const usable = pool.filter((l) => !l.coolingDown());
  const candidates = usable.length > 0 ? usable : pool;
  const withToken = candidates.filter((l) => l.hasToken());
  // While some lanes have no token, warm the longest-unused one in the background, one at a time, so every IP comes
  // into use
  if (withToken.length > 0 && !lanes.some((l) => l.isRefreshing())) {
    const cold = candidates.filter((l) => !l.hasToken() && !l.isRefreshing()).sort((a, b) => a.lastPickedAt - b.lastPickedAt)[0];
    cold?.refreshInBackground();
  }
  // Residential lanes are the backup: used only while no ISP lane has a token
  const fixedWithToken = withToken.filter((l) => l.kind !== 'residential');
  const tokenChoices = fixedWithToken.length > 0 ? fixedWithToken : withToken;
  // With no token anywhere, a request joins a refresh already running rather than starting another
  const refreshing = candidates.filter((l) => l.isRefreshing());
  const choices = tokenChoices.length > 0 ? tokenChoices : refreshing.length > 0 ? refreshing : candidates;
  const lane = choices.sort((a, b) => a.inFlight - b.inFlight || a.lastPickedAt - b.lastPickedAt)[0];
  lane.lastPickedAt = Date.now();
  return lane;
}

// A request waiting on its lane's refresh, with no token or after a block, for at most maxMs; the refresh itself goes
// on and is logged as cookie_refresh
async function waitForCookieRefresh(lane: RedfinLane, trace: RequestTrace, attempt: number, maxMs = COOKIE_WAIT_MAX_MS): Promise<void> {
  const startedAt = Date.now();
  if (maxMs <= 0) return;
  let timer: NodeJS.Timeout | undefined;
  const gaveUp = new Promise<Error>((resolve) => {
    timer = setTimeout(() => resolve(new Error(`Gave up after ${Math.round(maxMs / 1000)}s waiting for Redfin lane ${lane.id}'s token refresh`)), maxMs);
  });
  const failure = await Promise.race([lane.refresh(), gaveUp]);
  clearTimeout(timer);
  if (failure) trace.recordError('cookie_wait', attempt, failure, startedAt, { lane: lane.id });
  else trace.record('cookie_wait', attempt, 'ok', startedAt, { lane: lane.id });
}

// A /zipcode/ page, after the browser failed. Not used for /stingray/: Bright Data refuses those (see brightDataRefusal).
async function fetchZipcodeWithBrightData(url: string, trace: RequestTrace, attempt: number): Promise<FetchResult> {
  if (!BRIGHTDATA_API_KEY) {
    throw new Error('BRIGHTDATA_API_KEY is not defined');
  }

  const timeoutMs = 25000;
  const startedAt = Date.now();
  try {
    console.log(`[Fetcher] Querying Bright Data Web Unlocker for URL: ${url}`);
    const response = await fetch('https://api.brightdata.com/request', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${BRIGHTDATA_API_KEY}`
      },
      body: JSON.stringify({
        zone: BRIGHTDATA_ZONE,
        url: url,
        format: 'raw',
        country: 'us'
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[Fetcher] Bright Data API returned status ${response.status}: ${errorText}`);
      if (response.status === 403 || response.status === 405 || response.status === 429 || response.status === 503) {
        throw new TargetBlockedError(response.status, `Target page returned HTTP status ${response.status}`);
      }
      throw new UpstreamStatusError(response.status, `Bright Data API request failed with status ${response.status}`);
    }

    const text = await response.text();
    const refusal = brightDataRefusal(text);
    if (refusal) throw refusal;
    if (isCaptchaOrBlockPage(text)) {
      throw new TargetBlockedError(429, 'Target page returned block page');
    }

    const match = text.match(/\/stingray\/api\/gis\?[^"'\s<>]+/);
    let region_id: string | null = null;
    let region_type: string | null = null;
    let market: string | null = null;
    if (match) {
      try {
        const u = new URL('https://www.redfin.com' + match[0].replace(/&amp;/g, '&'));
        region_id = u.searchParams.get('region_id');
        region_type = u.searchParams.get('region_type');
        market = u.searchParams.get('market');
      } catch (e) {}
    }
    if (!region_id) {
      throw new Error('Redfin region id not found on zipcode page');
    }
    const titleMatch = text.match(/<title>([^<]+)<\/title>/i);
    recordScrapeResult(url, true, false, 'redfin_fetch');
    updateCircuitOnSuccess('redfin_fetch');
    trace.record('brightdata', attempt, 'ok', startedAt);
    return {
      status: 200,
      data: {
        region_id,
        region_type: region_type || '2',
        market,
        title: titleMatch ? titleMatch[1] : 'Redfin Zipcode',
        url: url
      }
    };
  } catch (err) {
    trace.recordError('brightdata', attempt, err, startedAt);
    throw err;
  }
}

async function renderZipcodePage(url: string, trace: RequestTrace): Promise<FetchResult> {
  const startedAt = Date.now();
  // Through a lane, so the cookies the page sets are kept by the lane whose IP they came from
  const lane = pickRedfinLane();
  try {
    const extracted = await withBrowser(launchOptionsWithProxy(lane.proxy), ZIPCODE_RENDER_DEADLINE_MS, `Zipcode page ${url}`, (browser) => readZipcodePage(browser, url, lane));

    if (!extracted.region_id) {
      throw new Error('Redfin region id not found on zipcode page');
    }

    recordScrapeResult(url, true, false, 'redfin_fetch');
    updateCircuitOnSuccess('redfin_fetch');
    trace.record('browser', 1, 'ok', startedAt, { lane: lane.id });
    return {
      status: 200,
      data: extracted
    };
  } catch (err: any) {
    trace.recordError('browser', 1, err, startedAt, { lane: lane.id });
    if (BRIGHTDATA_API_KEY) {
      console.warn(`[Fetcher] Camoufox failed for ${url} (${err.message}). Escalating to Bright Data Web Unlocker...`);
      return await fetchZipcodeWithBrightData(url, trace, 1);
    }
    throw err;
  }
}

async function readZipcodePage(browser: Browser, url: string, lane: RedfinLane) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);

  lane.absorb(await context.cookies());

  return await page.evaluate(() => {
    const state = (window as any).__reactServerState;
    const cache = state?.InitialContext?.['ReactServerAgent.cache']?.dataCache || {};
    const gisKey = Object.keys(cache).find(k => k.includes('gis'));
    let region_id: string | null = null;
    let region_type: string | null = null;
    let market: string | null = null;
    if (gisKey) {
      try {
        const u = new URL('https://www.redfin.com' + gisKey);
        region_id = u.searchParams.get('region_id');
        region_type = u.searchParams.get('region_type');
        market = u.searchParams.get('market');
      } catch (e) {}
    }
    return {
      region_id,
      region_type: region_type || '2',
      market,
      title: document.title,
      url: window.location.href
    };
  });
}

// The /fetch request to Redfin, through the lane's proxy with the lane's cookies
async function fetchRedfinDirect(
  url: string,
  lane: RedfinLane,
  trace: RequestTrace,
  attempt: number
): Promise<
  | { kind: 'ok'; result: FetchResult }
  | { kind: 'blocked'; status: number; finalUrl: string }
  | { kind: 'refused'; err: ProxyRefusedError }
  | { kind: 'error'; err: unknown }
> {
  const FETCH_TIMEOUT_MS = 15000;
  const tokenAgeMs = lane.tokenAgeMs() ?? undefined;
  const startedAt = Date.now();
  let outcome: LaneOutcome = 'error';
  const sentToken = lane.begin();

  console.log(`[Fetcher] Executing proxied fetch on Redfin lane ${lane.id} for URL: ${url}`);
  let requestContext: APIRequestContext | undefined;
  try {
    const cookieHeader = lane.cookieHeader();
    const extraHeaders: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:130.0) Gecko/20100101 Firefox/130.0',
      'Accept': '*/*',
      'Accept-Language': 'en-US,en;q=0.5',
      'Referer': 'https://www.redfin.com/'
    };
    if (cookieHeader) {
      extraHeaders['Cookie'] = cookieHeader;
    }

    requestContext = await request.newContext({
      proxy: lane.proxy,
      extraHTTPHeaders: extraHeaders
    });

    const response = await requestContext.get(url, { timeout: FETCH_TIMEOUT_MS });
    const status = response.status();
    const finalUrl = response.url();
    lane.absorbSetCookie(response.headers()['set-cookie']);
    const text = await response.text();

    if (isProxyRefusal(status, text)) {
      const err = new ProxyRefusedError('The proxy refused the connection (HTTP 429, empty body)');
      trace.recordError('fast', attempt, err, startedAt, { status, detail: 'proxy refused', tokenAgeMs, lane: lane.id });
      return { kind: 'refused', err };
    }

    // 202 and 405 are AWS WAF's challenge and CAPTCHA: Redfin didn't accept the token
    const blockedBy = finalUrl.includes('ratelimited.redfin.com') ? 'ratelimited redirect' : isCaptchaOrBlockPage(text) ? 'block page' : undefined;
    if (BLOCK_STATUSES.has(status) || status === 202 || blockedBy) {
      trace.record('fast', attempt, 'blocked', startedAt, { status, detail: blockedBy, tokenAgeMs, lane: lane.id });
      outcome = 'blocked';
      return { kind: 'blocked', status, finalUrl };
    }

    let data: unknown;
    try {
      data = JSON.parse(text.trim().replace(/^\{\}&&/, ''));
    } catch {
      const err = new InvalidResponseError(`Redfin answered HTTP ${status} with a body that isn't JSON`);
      trace.recordError('fast', attempt, err, startedAt, { status, tokenAgeMs, lane: lane.id });
      return { kind: 'error', err };
    }

    const ok = status >= 200 && status < 300;
    trace.record('fast', attempt, ok ? 'ok' : 'http_error', startedAt, { status, tokenAgeMs, lane: lane.id });
    if (ok) outcome = 'ok';
    return { kind: 'ok', result: { status, data } };
  } catch (err) {
    trace.recordError('fast', attempt, err, startedAt, { tokenAgeMs, lane: lane.id });
    return { kind: 'error', err };
  } finally {
    lane.end(outcome, sentToken, 'fetch');
    await requestContext?.dispose().catch(() => {});
  }
}

// probe: the health probe's search, which goes on the lane with the freshest token and never starts a refresh of its
// own, so checking every few minutes doesn't cost a token refresh (about 4 MB) each time
interface FetchOptions {
  probe?: boolean;
}

function pickProbeLane(): RedfinLane | undefined {
  const withToken = lanePool.active().filter((l) => l.hasToken());
  const fixed = withToken.filter((l) => l.kind !== 'residential');
  return (fixed.length > 0 ? fixed : withToken).sort((a, b) => (a.tokenAgeMs() ?? Infinity) - (b.tokenAgeMs() ?? Infinity))[0];
}

// Redfin directly, never Bright Data: it refuses every /stingray/ URL (see brightDataRefusal). A block moves the retry to
// another lane at once, while the blocked lane gets a new token through its own IP in the background.
async function fetchRedfinLayers(url: string, trace: RequestTrace, opts: FetchOptions = {}): Promise<FetchResult> {
  let lane = (opts.probe ? pickProbeLane() : undefined) ?? pickRedfinLane();
  let lastBlock: { status: number; finalUrl: string } | null = null;
  let lastRefusal: ProxyRefusedError | null = null;
  // Both attempts share one wait budget
  const waitUntil = Date.now() + COOKIE_WAIT_MAX_MS;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt === 2) lane = pickRedfinLane(lane);
    if (!lane.hasToken()) {
      await waitForCookieRefresh(lane, trace, attempt, waitUntil - Date.now());
    } else if (lane.needsRefreshSoon() && !opts.probe) {
      // An old token is used as it is, since one past 20 minutes still got through 8 of 10 times in production
      // (2026-10-23/24); the refresh runs alongside, and a block still moves the retry to another lane
      lane.refreshInBackground();
    }
    // Without a token Redfin refuses every /stingray/ URL (403, 2026-10-27), so nothing is sent
    if (!lane.hasToken()) continue;

    const direct = await fetchRedfinDirect(url, lane, trace, attempt);
    if (direct.kind === 'ok') {
      recordScrapeResult(url, true, false, 'redfin_fetch');
      updateCircuitOnSuccess('redfin_fetch');
      return direct.result;
    }
    if (direct.kind === 'error') {
      throw direct.err;
    }
    if (direct.kind === 'refused') {
      // Not Redfin: the lane keeps its token, and the retry goes to another IP
      lastRefusal = direct.err;
      console.warn(`[Fetcher] The proxy refused Redfin lane ${lane.id}${attempt === 1 ? ', retrying on another lane' : ''}`);
      continue;
    }
    lastBlock = direct;
    console.warn(`[Fetcher] Redfin lane ${lane.id} blocked with status ${direct.status}${attempt === 1 ? ', retrying on another lane' : ''}`);
  }

  if (lastBlock === null) {
    // Redfin refused nothing, so the circuit is left alone
    if (lastRefusal) throw lastRefusal;
    throw new TargetBlockedError(503, 'No Redfin token: every lane is refreshing or backing off');
  }
  console.warn(`[Fetcher] Target blocked with status ${lastBlock.status}, url: ${lastBlock.finalUrl}`);
  recordScrapeResult(url, false, true, 'redfin_fetch');
  updateCircuitOnBlock('redfin_fetch');
  throw new TargetBlockedError(429, `Target page returned HTTP status ${lastBlock.status}`);
}

// Errors leave /fetch as a block, an open circuit, a timeout, an invalid response, or as they are
function toFetchError(err: any, url: string): unknown {
  if (err instanceof TargetBlockedError || err instanceof CircuitOpenError || err instanceof FetchTimeoutError || err instanceof InvalidResponseError || err instanceof ProxyRefusedError) {
    return err;
  }
  const msg = err?.message?.toLowerCase() || '';
  if (err?.name === 'TimeoutError' || msg.includes('timeout') || msg.includes('timed out')) {
    console.warn(`[Fetcher] Request timed out for URL: ${url}`);
    return new FetchTimeoutError('Request timed out');
  }
  return err;
}

async function executeFetchRequest(url: string, trace: RequestTrace, opts: FetchOptions = {}): Promise<FetchResult> {
  const parsed = new URL(url);
  if (parsed.pathname.startsWith('/zipcode/')) {
    return await renderZipcodePage(url, trace);
  }

  try {
    return await fetchRedfinLayers(url, trace, opts);
  } catch (err) {
    throw toFetchError(err, url);
  }
}

async function fetchRedfinWithQueue(url: string, trace: RequestTrace, opts: FetchOptions = {}): Promise<FetchResult> {
  const circuit = checkCircuit('redfin_fetch');
  if (circuit === 'open') {
    console.log(`[Circuit Breaker] Skipping fetch for ${url} (Circuit is OPEN).`);
    recordScrapeResult(url, false, true, 'redfin_fetch');
    throw new CircuitOpenError(429, `Target page returned HTTP status 429 [Circuit is OPEN]`);
  }

  const QUEUE_WAIT_TIMEOUT_MS = 90000;
  let timerId: NodeJS.Timeout;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => {
      reject(new TargetBlockedError(429, 'Request timed out waiting in queue (90s budget exceeded)'));
    }, QUEUE_WAIT_TIMEOUT_MS);
  });

  const worker = async () => {
    const queueStart = Date.now();
    await redfinSemaphores.fetch.acquire();
    try {
      await paceRedfinRequest('fetch');
      trace.record('redfin_queue', 0, 'ok', queueStart);
      return await executeFetchRequest(url, trace, opts);
    } finally {
      redfinSemaphores.fetch.release();
    }
  };

  try {
    return await Promise.race([worker(), timeoutPromise]);
  } finally {
    clearTimeout(timerId!);
  }
}

// Proxied JSON fetch API endpoint for Redfin search data
app.post('/fetch', async (req: Request, res: Response) => {
  // Simple Authorization header check
  if (ACCESS_KEY) {
    const authHeader = req.headers.authorization;
    if (authHeader !== `Bearer ${ACCESS_KEY}`) {
      console.warn(`[Fetcher] Unauthorized access attempt blocked.`);
      return res.status(401).json({ error: 'Unauthorized' });
    }
  }

  const { url } = req.body;
  if (!url || typeof url !== 'string' || !isAllowedFetchUrl(url)) {
    return res.status(400).json({ error: 'url not allowed', reason: 'not_allowed' });
  }

  const trace = new RequestTrace('/fetch', url, 'redfin');
  try {
    const result = await fetchRedfinWithQueue(url, trace);
    return res.status(200).json({ status: 200, data: result.data });
  } catch (error) {
    console.error(`[Fetcher] Fetch failed for ${url}:`, error);
    if (!(error instanceof TargetBlockedError) && !(error instanceof CircuitOpenError) && !(error instanceof InvalidResponseError)) {
      captureException(error);
    }
    trace.error = errorDetail(error);

    if (error instanceof CircuitOpenError) {
      trace.reason = 'circuit_open';
      res.statusMessage = error.message;
      res.status(429).json({
        error: error.message,
        reason: 'circuit_open',
        status: 429
      });
    } else if (error instanceof TargetBlockedError) {
      trace.reason = 'target_blocked';
      res.statusMessage = toStatusMessage(error.message);
      res.status(error.status || 429).json({
        error: error.message,
        reason: 'target_blocked',
        status: error.status || 429
      });
    } else if (error instanceof FetchTimeoutError) {
      trace.reason = 'timeout';
      res.status(504).json({
        reason: 'timeout'
      });
    } else if (error instanceof ProxyRefusedError) {
      trace.reason = 'proxy_refused';
      res.status(503).json({
        error: error.message,
        reason: 'proxy_refused',
        status: 503
      });
    } else if (error instanceof InvalidResponseError) {
      trace.reason = 'invalid_response';
      res.status(502).json({
        error: error.message,
        reason: 'invalid_response',
        status: 502
      });
    } else {
      trace.reason = 'resolver_error';
      res.status(500).json({
        error: (error as Error).message,
        reason: 'resolver_error'
      });
    }
  } finally {
    trace.log(res.statusCode);
  }
});

// Health check with dynamic status, rolling statistics, and circuit state
app.get('/health', (_req: Request, res: Response) => {
  const rolling = getRollingStats();
  
  // Format stats with current circuit state and lastProbeAt timestamp
  const formattedStats = Object.keys(rolling).reduce((acc, key) => {
    acc[key] = {
      ...rolling[key],
      circuit: targetStates[key].circuit,
      lastProbeAt: targetStates[key].lastProbeAt,
    };
    return acc;
  }, {} as Record<string, any>);

  // Redfin requests aren't sent without a token, so they never reach the stats deriveStatus reads: with no lane holding
  // one, actives were down for a week while this said "ok" (2026-11-04 to 11-11)
  const status = deriveStatus();
  const anyToken = lanePool.active().some((lane) => lane.hasToken());

  res.json({
    status: status === 'ok' && !anyToken ? 'degraded' : status,
    uptime: process.uptime(),
    stats: formattedStats,
    redfin: { ...redfinVerdict(), pool: lanePool.summary() },
    photos: photoHealth.verdict(),
    redfinLanes: lanePool.active().map((lane) => lane.status()),
    browsers: { ...browserCounts, processes: processStats() },
    layers: getLayerStats(),
  });
});

// Every few minutes a real search goes through the whole /fetch path (queue, lane, proxy, Redfin), so a failure anywhere
// shows on /health/redfin. In November requests sat in a stuck queue for a week, and nothing that only counted tokens or
// finished requests showed it.
// An autocomplete is about 10 KB, on a lane whose token is already fresh
const PROBE_INTERVAL_MS = envNumber('REDFIN_PROBE_INTERVAL_MS', 2 * 60 * 1000);
const PROBE_URL = 'https://www.redfin.com/stingray/do/location-autocomplete?location=76104&v=2';
const PROBE_FAILURES_DOWN = 2; // in a row: down within about 4 minutes
const probeState = {
  running: false,
  at: null as number | null,
  ok: null as boolean | null,
  ms: null as number | null,
  error: null as string | null,
  consecutiveFailures: 0,
};

async function runProbe(): Promise<void> {
  if (probeState.running) return;
  probeState.running = true;
  const trace = new RequestTrace('/probe', PROBE_URL, 'redfin');
  const startedAt = Date.now();
  let status = 200;
  try {
    const result = await fetchRedfinWithQueue(PROBE_URL, trace, { probe: true });
    if ((result.data as any)?.payload === undefined) throw new InvalidResponseError('Redfin answered the probe search without a payload');
    probeState.ok = true;
    probeState.error = null;
    probeState.consecutiveFailures = 0;
  } catch (err) {
    status = 503;
    probeState.ok = false;
    probeState.error = errorDetail(err);
    probeState.consecutiveFailures++;
    trace.reason = 'probe_failed';
    trace.error = probeState.error;
  } finally {
    probeState.at = Date.now();
    probeState.ms = Date.now() - startedAt;
    probeState.running = false;
    trace.log(status);
  }
}

function redfinVerdict() {
  const { down, degraded } = lanePool.problems();
  if (probeState.consecutiveFailures >= PROBE_FAILURES_DOWN) {
    down.unshift(`the probe search failed ${probeState.consecutiveFailures} times in a row (last: ${probeState.error})`);
  }
  return {
    status: down.length > 0 ? 'down' : degraded.length > 0 ? 'degraded' : 'ok',
    reasons: [...down, ...degraded],
    probe: {
      ok: probeState.ok,
      secAgo: probeState.at === null ? null : Math.round((Date.now() - probeState.at) / 1000),
      ms: probeState.ms,
      error: probeState.error,
      consecutiveFailures: probeState.consecutiveFailures,
    },
  };
}

// The photo probe: only for a site with no /scrape traffic for an hour (see photo-health.ts), one at a time, through the
// same path as a real request. A Zillow or Realtor probe is one Bright Data request (billed when it succeeds), so with
// no traffic at all it's at most 24 a day per site plus a confirming one after a failure (and one each after a deploy):
// about 1,440 a month for the two, $2.16 at Bright Data's pay-as-you-go $1.50 per 1,000. A Redfin probe goes through a
// lane and costs nothing extra.
const PHOTO_PROBE_TICK_MS = 60 * 1000;
let photoProbeRunning = false;

async function runPhotoProbe(): Promise<void> {
  if (photoProbeRunning) return;
  if (await runPhotoCanary()) return;
  const due = photoHealth.dueProbe();
  if (!due) return;
  photoProbeRunning = true;
  const trace = new RequestTrace('/probe', due.url, due.site);
  let status = 200;
  try {
    const result = await scrapePhotosWithTimeout(due.url, trace);
    trace.photos = result.photos.length;
    photoHealth.recordProbe(due.site, due.url, true, result.photos.length, null);
  } catch (err) {
    status = err instanceof TargetBlockedError || err instanceof CircuitOpenError ? err.status : 500;
    trace.reason = 'probe_failed';
    trace.error = errorDetail(err);
    photoHealth.recordProbe(due.site, due.url, false, 0, trace.error);
  } finally {
    photoProbeRunning = false;
    notePhotoHealthChanges();
    trace.log(status);
  }
}

async function runPhotoCanary(): Promise<boolean> {
  const due = photoHealth.dueCanary();
  if (!due) return false;
  photoProbeRunning = true;
  const trace = new RequestTrace('/probe', due.url, due.site);
  let status = 200;
  try {
    const result = await scrapePhotosWithTimeout(due.url, trace);
    trace.photos = result.photos.length;
    recordCanaryResult(photoHealth, due.site, due.url, result);
  } catch (err) {
    status = err instanceof TargetBlockedError || err instanceof CircuitOpenError ? err.status : 500;
    trace.reason = 'canary_failed';
    trace.error = errorDetail(err);
    photoHealth.recordCanary(due.site, due.url, false, 0, trace.error);
  } finally {
    photoProbeRunning = false;
    notePhotoHealthChanges();
    trace.log(status);
  }
  return true;
}

function recordPhotoOutcome(site: PhotoSite, url: string, result: ScrapeResult): void {
  recordScrapeSuccess(photoHealth, site, url, result);
}

function recordPhotoFailure(site: PhotoSite, url: string, error: unknown, detail: string | null): void {
  recordScrapeFailure(photoHealth, site, url, detail, error instanceof EmptyPageError);
}

function notePhotoHealthChanges(): void {
  for (const change of photoHealth.takeStatusChanges()) emitHealthChange(change);
}

function sendHealth(res: Response, status: 'ok' | 'down' | 'degraded', body: unknown): void {
  res.status(status === 'ok' ? 200 : 503).json(body);
}

// Overall listing-photo health: 503 only when every primary source (Redfin and Zillow) is down. Realtor is a fallback
// and never fails this page.
app.get('/health/photos', (_req: Request, res: Response) => {
  const photos = photoHealth.verdict();
  sendHealth(res, photos.status, photos);
});

function siteHealth(site: PhotoSite, res: Response): void {
  const verdict = photoHealth.siteVerdict(site);
  sendHealth(res, verdict.status, verdict);
}

app.get('/health/photos/redfin', (_req: Request, res: Response) => siteHealth('redfin', res));
app.get('/health/photos/zillow', (_req: Request, res: Response) => siteHealth('zillow', res));
app.get('/health/photos/realtor', (_req: Request, res: Response) => siteHealth('realtor', res));

// Redfin only: search/actives plus Redfin listing photos. Zillow and Realtor no longer affect this page. The uptime
// monitor watches /health/primary, which adds Zillow photos to this.
function redfinResolverVerdict() {
  const actives = redfinVerdict();
  const photos = photoHealth.siteVerdict('redfin');
  const status = redfinPageStatus(actives.status as 'ok' | 'down' | 'degraded', photos.status);
  return {
    status,
    meaning: 'Redfin only: search/actives and Redfin listing photos. Zillow and Realtor are reported on /health/photos.',
    reasons: [...actives.reasons.map((r) => `actives: ${r}`), ...photos.reasons.map((r) => `photos: ${r}`)],
    actives,
    photos,
  };
}

// What the uptime monitor checks, and emails about when it isn't 200: 200 when Redfin searches and Redfin listing
// photos work and nothing needs a person, 503 with the reasons otherwise. ?test=down always answers 503, to check that
// the email arrives.
app.get('/health/redfin', (req: Request, res: Response) => {
  if (req.query.test === 'down') {
    return res.status(503).json({ status: 'down', reasons: ['a test: /health/redfin?test=down always answers 503'] });
  }
  const verdict = redfinResolverVerdict();
  res.status(verdict.status === 'ok' ? 200 : 503).json(verdict);
});

// What the one uptime monitor checks, and emails about when it isn't 200: the Redfin page above plus Zillow listing
// photos, with `failing` naming which one broke. ?test=down always answers 503, to check that the email arrives.
app.get('/health/primary', (req: Request, res: Response) => {
  if (req.query.test === 'down') {
    return res.status(503).json({ status: 'down', failing: [], reasons: ['a test: /health/primary?test=down always answers 503'] });
  }
  const redfin = redfinResolverVerdict();
  const zillow = photoHealth.siteVerdict('zillow');
  const status = primaryPageStatus(redfin.status, zillow.status);
  const failing = [
    ...(redfin.status === 'ok' ? [] : [redfin.status === 'down' ? 'redfin' : 'redfin (degraded)']),
    ...(zillow.status === 'down' ? ['zillow photos'] : []),
  ];
  res.status(status === 'ok' ? 200 : 503).json({
    status,
    failing,
    meaning: 'Redfin searches and Redfin listing photos (as /health/redfin), plus Zillow listing photos. Realtor never fails it.',
    reasons: [...redfin.reasons.map((r) => `redfin ${r}`), ...zillow.reasons.map((r) => `zillow photos: ${r}`)],
    redfin,
    zillowPhotos: zillow,
  });
});

// The lanes come first (from Webshare's API, at most LANE_STARTUP_API_MS), so no request finds the pool empty
void lanePool
  .start()
  .catch((err) => console.error('[Redfin] Lane pool failed to start:', err))
  .finally(() => {
    app.listen(Number(PORT), '0.0.0.0', () => {
      console.log(`Stealth Scraper Server running on port ${PORT}`);
    });
    setTimeout(() => {
      void runProbe();
      setInterval(() => void runProbe(), PROBE_INTERVAL_MS).unref();
    }, Math.min(PROBE_INTERVAL_MS, 60 * 1000)).unref();
    setInterval(() => void runPhotoProbe(), PHOTO_PROBE_TICK_MS).unref();
  });

if (sentryEnabled) {
  Sentry.setupExpressErrorHandler(app);
}
