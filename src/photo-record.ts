// Map a /scrape result onto photo-health, and decide /health/redfin from Redfin only.
import type { PhotoHealth, PhotoSite } from './photo-health.js';

export function recordScrapeSuccess(
  health: PhotoHealth,
  site: PhotoSite,
  url: string,
  result: { photos: readonly string[]; settled: boolean }
): void {
  if (result.photos.length === 0 && result.settled) health.recordNoPhotos(site, url);
  else if (result.photos.length === 0) health.recordEmpty(site, url, 'the page loaded with no listing photos');
  else health.record(site, url, true, result.photos.length);
}

export function recordScrapeFailure(
  health: PhotoHealth,
  site: PhotoSite,
  url: string,
  detail: string | null,
  emptyPage: boolean
): void {
  if (emptyPage) health.recordEmpty(site, url, detail);
  else health.record(site, url, false, 0, detail);
}

/** /health/redfin is Redfin searches plus Redfin listing photos. Zillow and Realtor are ignored. */
export function redfinPageStatus(
  actives: 'ok' | 'down' | 'degraded',
  redfinPhotos: 'ok' | 'down'
): 'ok' | 'down' | 'degraded' {
  if (actives === 'down' || redfinPhotos === 'down') return 'down';
  return actives;
}
