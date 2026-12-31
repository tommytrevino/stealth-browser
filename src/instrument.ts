// Sentry is optional: with no SENTRY_DSN the SDK is never initialised and the rest of the app runs as before.
import * as Sentry from '@sentry/node';
import { scrubText, scrubValue, secretValues } from './sentry-scrub.js';

const dsn = process.env.SENTRY_DSN?.trim();

export const sentryEnabled = Boolean(dsn);

function environmentName(): string {
  return (
    process.env.SENTRY_ENVIRONMENT ||
    process.env.RAILWAY_ENVIRONMENT_NAME ||
    process.env.RAILWAY_ENVIRONMENT ||
    process.env.NODE_ENV ||
    'production'
  );
}

if (dsn && !Sentry.isInitialized()) {
  Sentry.init({
    dsn,
    environment: environmentName(),
    release: process.env.SENTRY_RELEASE,
    tracesSampleRate: 0,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: false, response: false },
      httpBodies: [],
      urlQueryParams: false,
    },
    integrations: [
      Sentry.consoleLoggingIntegration({ levels: ['warn', 'error'] }),
      Sentry.expressIntegration(),
    ],
    beforeSend(event) {
      const extras = secretValues();
      if (event.message) event.message = scrubText(event.message, extras);
      if (event.request) {
        if (event.request.headers) event.request.headers = scrubValue(event.request.headers, extras) as typeof event.request.headers;
        if (event.request.cookies) event.request.cookies = {};
        if (event.request.data) event.request.data = scrubValue(event.request.data, extras);
        if (event.request.query_string && typeof event.request.query_string === 'string') {
          event.request.query_string = scrubText(event.request.query_string, extras);
        }
      }
      if (event.extra) event.extra = scrubValue(event.extra, extras) as typeof event.extra;
      if (event.contexts) event.contexts = scrubValue(event.contexts, extras) as typeof event.contexts;
      return event;
    },
    beforeSendLog(log) {
      const extras = secretValues();
      if (typeof log.message === 'string') log.message = scrubText(log.message, extras);
      if (log.attributes) log.attributes = scrubValue(log.attributes, extras) as typeof log.attributes;
      // Successful scrape chatter stays on stdout; Sentry gets warnings, errors, and the events we emit ourselves
      const message = typeof log.message === 'string' ? log.message : '';
      if (message.includes('Using proxy session username')) return null;
      return log;
    },
  });
}

export function captureException(err: unknown): void {
  if (!sentryEnabled) return;
  Sentry.captureException(err);
}

export function emitLog(
  level: 'info' | 'warn' | 'error',
  message: string,
  attributes: Record<string, string | number | boolean | null> = {}
): void {
  if (!sentryEnabled) return;
  const extras = secretValues();
  const scrubbed: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value === null) continue;
    scrubbed[key] = typeof value === 'string' ? scrubText(value, extras) : value;
  }
  Sentry.logger[level](scrubText(message, extras), scrubbed);
}

export function emitHealthChange(change: {
  site: string;
  from: string;
  to: string;
  reason: string | null;
}): void {
  if (!sentryEnabled) return;
  const reason = change.reason ?? 'none';
  const message = `photo_health_status_changed site=${change.site} from=${change.from} to=${change.to} reason=${reason}`;
  emitLog(change.to === 'down' ? 'error' : 'info', 'photo_health_status_changed', {
    event: 'photo_health_status_changed',
    site: change.site,
    from: change.from,
    to: change.to,
    reason,
  });
  Sentry.captureMessage(scrubText(message), {
    level: change.to === 'down' ? 'error' : 'info',
    fingerprint: ['photo_health_status_changed', change.site, change.to],
    tags: {
      event: 'photo_health_status_changed',
      site: change.site,
      health_to: change.to,
    },
    extra: { from: change.from, to: change.to, reason },
  });
}

export { Sentry };
