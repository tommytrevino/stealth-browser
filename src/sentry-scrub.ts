// Strip secrets, proxy credentials, and tokens before anything leaves for Sentry.

const SECRET_ENV_NAMES = [
  'SENTRY_DSN',
  'BRIGHTDATA_API_KEY',
  'WEBSHARE_API_KEY',
  'PHOTO_RESOLVER_TOKEN',
  'CAMOFOX_ACCESS_KEY',
  'PROXY_URL',
];

const AUTH_HEADER = /^(authorization|cookie|set-cookie|x-api-key|proxy-authorization)$/i;
const SECRET_KEY = /(pass(word)?|secret|token|api[_-]?key|auth|credential|cookie|dsn)/i;

function addSecretForms(values: string[], value: string | undefined): void {
  if (!value) return;
  const forms = new Set<string>([value]);
  try {
    forms.add(decodeURIComponent(value));
  } catch {
    // value is not URI-encoded
  }
  try {
    forms.add(encodeURIComponent(value));
  } catch {
    // value cannot be URI-encoded
  }
  for (const form of forms) {
    if (form.length >= 4) values.push(form);
  }
}

export function secretValues(): string[] {
  const values: string[] = [];
  for (const name of SECRET_ENV_NAMES) addSecretForms(values, process.env[name]);
  const proxy = process.env.PROXY_URL;
  if (proxy) {
    try {
      const parsed = new URL(proxy);
      addSecretForms(values, parsed.username);
      addSecretForms(values, parsed.password);
      // Lane and session usernames are derived from it: "<stem>-rotate" becomes "<stem>-1", "<stem>-session-<id>".
      // A short stem ("user") would blank out ordinary words, so only a distinctive one is filtered.
      const stem = usernameStem(parsed.username);
      if (stem.length >= 6) addSecretForms(values, stem);
      // URL() decodes credentials; also keep the raw userinfo from the env value
      const raw = proxy.match(/\/\/([^:/?#]+):([^@/?#]+)@/);
      if (raw) {
        addSecretForms(values, raw[1]);
        addSecretForms(values, raw[2]);
      }
    } catch {
      // PROXY_URL is not a URL; the raw value is already in the list
    }
  }
  return values;
}

/** The account part of a proxy username, without the rotation or session suffix the server swaps. */
export function usernameStem(username: string): string {
  return username.replace(/(-session-|-sessionid-|-id-|-zone-).*$/i, '').replace(/-(rotate|\d+)$/i, '');
}

export function scrubText(input: string, extras: readonly string[] = secretValues()): string {
  let out = input;
  const secrets = [...extras].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    out = out.split(secret).join('[Filtered]');
  }
  out = out.replace(/\/\/([^:/?#\s]+):([^@/?#\s]+)@/g, '//[Filtered]:[Filtered]@');
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._\-+=/]+/gi, '$1[Filtered]');
  out = out.replace(/(Token\s+)[A-Za-z0-9._\-+=/]+/gi, '$1[Filtered]');
  return out;
}

export function scrubValue(value: unknown, extras: readonly string[] = secretValues()): unknown {
  if (typeof value === 'string') return scrubText(value, extras);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, extras));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (AUTH_HEADER.test(key) || SECRET_KEY.test(key)) {
        out[key] = '[Filtered]';
      } else {
        out[key] = scrubValue(nested, extras);
      }
    }
    return out;
  }
  return value;
}

/** Recursively scrub every string on a Sentry event, including exception values, frames, and breadcrumbs. */
export function scrubEvent<T>(event: T, extras: readonly string[] = secretValues()): T {
  return scrubValue(event, extras) as T;
}
