# Listing page fixtures

Trimmed from real pages fetched on 2026-11-18. Zillow pages came from a plain GET; the Realtor page came from a
rendered fetch, because Realtor answers a plain GET with 429. Each fixture keeps the shape the extraction depends on
and drops everything else:

- the `__NEXT_DATA__` paths that `src/listing-photos.ts` reads;
- the paths that carry other houses' photos;
- every tag outside the page data that carries a photo URL.

| fixture | page | own photos | everything else with a photo URL |
|---|---|---|---|
| `zillow-for-rent.html` | 1519 Silver Creek Dr, DeSoto TX, for rent (26981141_zpid) | 3 | 26: nearbyHomes, nearbyBuildings, collections (similar homes) |
| `zillow-for-sale.html` | 629 Bent Creek Dr, DeSoto TX, for sale (26981012_zpid) | 39 (= photoCount) | 1 agent headshot (contactFormRenderData) |
| `zillow-for-sale-street-view-only.html` | 1023 E Broadway St, Gainesville TX, for sale (87244941_zpid) | 0 (its one photo is Street View) | 2 agent headshots |
| `zillow-for-sale-street-view-only.rendered-images.json` | the same page rendered in a browser: every `<img>` on `photos.zillowstatic.com/fp/` | 0 | 13 other houses, 2 agent headshots |
| `realtor-for-sale.html` | 1625 Deer Creek Dr, DeSoto TX, for sale | 34 (one key) | 64 other listings' keys in the similar-homes and rentals cards; 60 of them are in the URL shape the app keeps |

## What was replaced

- **Agents.** Every agent's name, brokerage and phone is now a placeholder. Every agent headshot id is
  now `0000…a9eN`, so a test still sees an `/fp/` URL in the agent's place.
- **Card alt text.** It named other houses' addresses, and nothing reads it, so it is now empty.
- **Google Maps key.** The Street View URL's Maps key and signature are now `MAPS_KEY_REMOVED` and `REMOVED`.

## Not kept

- `responsivePhotos` and `responsivePhotosOriginalRatio`. They hold the same photos as `originalPhotos`, and the
  extraction does not read them.
- Every other field of the property and of each card.
