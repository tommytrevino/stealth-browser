// Webshare's API, for the Redfin lanes: which plans are active, the static IPs on the ISP plan, the residential plan's
// username, replacing an IP Redfin has flagged, and bandwidth used. Every call is authenticated with WEBSHARE_API_KEY
// and has a time limit. Proxy credentials come back from some calls; nothing here logs them.
// Docs: https://apidocs.webshare.io (proxy list, proxy config, proxy replacement, stats).

const API = 'https://proxy.webshare.io/api';
const TIMEOUT_MS = 15000;
const REPLACE_POLL_MS = 10000;
const REPLACE_DEADLINE_MS = 5 * 60 * 1000;

export class WebshareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebshareError';
  }
}

export function hasWebshareKey(): boolean {
  return !!process.env.WEBSHARE_API_KEY;
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const key = process.env.WEBSHARE_API_KEY;
  if (!key) throw new WebshareError('WEBSHARE_API_KEY is not set');
  const method = body === undefined ? 'GET' : 'POST';
  const where = `${method} ${path.split('?')[0]}`;
  let res: Response;
  try {
    res = await fetch(API + path, {
      method,
      headers: { Authorization: `Token ${key}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new WebshareError(`Webshare API ${where} failed: ${(err as Error).message}`);
  }
  const text = await res.text();
  if (!res.ok) throw new WebshareError(`Webshare API ${where} answered HTTP ${res.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new WebshareError(`Webshare API ${where} answered with a body that isn't JSON`);
  }
}

export interface WebsharePlan {
  id: number;
  status: string;
  proxy_type: string; // 'dedicated', 'shared', 'free', ...
  proxy_subtype: string; // 'isp', 'residential', 'default', ...
  proxy_count: number;
  bandwidth_limit: number; // GB per billing period
  proxy_replacements_total: number;
  proxy_replacements_used: number;
  proxy_replacements_available: number;
  created_at: string;
}

// The active ISP (static residential) plan and the active rotating residential plan, either of which may be missing
export async function getPlans(): Promise<{ isp: WebsharePlan | null; residential: WebsharePlan | null }> {
  const j = await call<{ results: WebsharePlan[] }>('/v2/subscription/plan/?page_size=100');
  const active = j.results.filter((p) => p.status === 'active');
  return {
    isp: active.find((p) => p.proxy_subtype === 'isp') ?? null,
    residential: active.find((p) => p.proxy_subtype === 'residential') ?? null,
  };
}

export interface StaticProxy {
  ip: string;
  port: number;
  username: string;
  password: string;
  valid: boolean;
}

// Every IP on a static plan, each with its own address and port ("direct" mode), so a lane is bound to its exact IP
// whatever order Webshare lists them in. Webshare replaces IPs on its own too (auto_replace_invalid_proxies is on), so
// the list is re-read rather than kept.
export async function listStaticProxies(planId: number): Promise<StaticProxy[]> {
  const proxies: StaticProxy[] = [];
  for (let page = 1; page <= 20; page++) {
    const j = await call<{ next: string | null; results: any[] }>(`/v2/proxy/list/?mode=direct&plan_id=${planId}&page=${page}&page_size=100`);
    for (const p of j.results) {
      if (p.proxy_address) proxies.push({ ip: p.proxy_address, port: p.port, username: p.username, password: p.password, valid: p.valid });
    }
    if (!j.next) break;
  }
  return proxies;
}

// The residential plan's own username and password. "<username>-us-<number>" on p.webshare.io:80 keeps one US IP for the
// session; a new number gives a new IP (checked 2026-12-08)
export async function getProxyCredentials(planId: number): Promise<{ username: string; password: string }> {
  const j = await call<{ username: string; password: string }>(`/v2/proxy/config/?plan_id=${planId}`);
  return { username: j.username, password: j.password };
}

export interface Replacement {
  id: number;
  state: 'validating' | 'validated' | 'processing' | 'completed' | 'failed';
  proxies_removed: number | null;
  proxies_added: number | null;
  error: string | null;
  error_code: string | null;
}

// Swaps one IP on a static plan for another US IP, and waits for Webshare to finish (up to 5 minutes). A dry run
// spends no replacement: it ends at "validated" and leaves the list as it is.
export async function replaceIp(planId: number, ip: string, dryRun: boolean): Promise<Replacement> {
  let r = await call<Replacement>(`/v3/proxy/replace/?plan_id=${planId}`, {
    to_replace: { type: 'ip_address', ip_addresses: [ip] },
    replace_with: [{ type: 'country', country_code: 'US', count: 1 }],
    dry_run: dryRun,
  });
  const done = dryRun ? ['validated', 'failed'] : ['completed', 'failed'];
  const deadline = Date.now() + REPLACE_DEADLINE_MS;
  while (!done.includes(r.state) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, REPLACE_POLL_MS));
    r = await call<Replacement>(`/v3/proxy/replace/${r.id}/?plan_id=${planId}`);
  }
  return r;
}

// Real (not dry-run) replacements on a plan since a time, as Webshare counts them, so a daily cap survives restarts
export async function replacementsSince(planId: number, since: number): Promise<number> {
  const j = await call<{ results: { dry_run: boolean; created_at: string }[] }>(`/v3/proxy/replace/?plan_id=${planId}&dry_run=false&page_size=100`);
  return j.results.filter((r) => !r.dry_run && Date.parse(r.created_at) >= since).length;
}

// Bytes a plan has used in its current billing period
export async function bandwidthUsedBytes(planId: number): Promise<number> {
  const j = await call<{ bandwidth_total: number }>(`/v2/stats/aggregate/?plan_id=${planId}`);
  return j.bandwidth_total;
}
