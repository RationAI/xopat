/**
 * When an open slide may be closed.
 *
 * The source cache keeps parsed slides around because rebuilding one means
 * re-reading the header and re-fetching every block — returning to a slide would
 * otherwise cost what opening it did. Keeping them is not free (a wasm block
 * cache per worker that touched the file), so the map is bounded and the oldest
 * *idle* source is closed.
 *
 * The policy lives here rather than beside the cache because it is the part that
 * was wrong and the part worth testing: "idle" is not "no viewer is showing it".
 * A source is in no viewer's world for the whole time its header is in flight,
 * and again between the header landing and the tiled image being mounted. Read
 * as idle, it was closed mid-open — and the awaited ready-deferred then never
 * settled, so the viewport showed "Loading…" for ever with no error anywhere.
 *
 * Ordinary sessions reach that: the map counts overlays as well as backgrounds,
 * so anything naming more entries than `maxOpenSlides` trimmed while still
 * opening. `multi-view-goals` (5 entries) and `all-shaders` (8) hung;
 * `basic-overlay` (4) did not.
 *
 * @module webtiff/source-cache
 */

/**
 * How long a ready source nobody has shown must sit untouched before it is idle.
 *
 * The gap it covers is the one between the header landing and the tiled image
 * being mounted, plus a preview card still pulling its tiles. Both touch the
 * source (`sourceFor`, every tile request), so this is a quiet period, not an
 * age: anything still being worked on keeps resetting it.
 */
export const IDLE_GRACE_MS = 30_000;

/**
 * Is this source safe to close?
 *
 * Three states, and only the first is ever protected unconditionally:
 *  - **opening** (header in flight, `_ready` unset): never. Closing it is the
 *    "Loading…" hang this module exists to avoid.
 *  - **shown, no longer shown**: idle at once.
 *  - **ready, never shown**: idle once nothing has touched it for
 *    {@link IDLE_GRACE_MS}. A slide-list card is exactly this — it renders on a
 *    detached tiled image, never enters a world, and pinning it pinned every
 *    slide the user scrolled past for the rest of the session.
 *
 * A failed open is evictable whatever its history — pinning a failure would
 * leak it for the session, and `sourceFor` replaces one on the next request.
 *
 * Deliberate consequence: when every source is in use the map exceeds its bound.
 * The bound governs *idle retention*, not how many slides a session may show at
 * once — a session needing five open files needs five open files.
 *
 * @param {{__xopatWasShown?: boolean, __xopatOpenFailure?: string, _ready?: boolean, _lastActivity?: number}} source
 * @param {boolean} inWorld whether a viewer is rendering it right now
 * @param {number} [now] `Date.now()`, injectable for tests
 * @return {boolean}
 */
export function isEvictableSource(source, inWorld, now = Date.now()) {
    if (source?.__xopatOpenFailure) return true;
    if (inWorld) return false;
    if (source?.__xopatWasShown) return true;
    if (!source?._ready) return false;
    return now - (Number(source._lastActivity) || 0) >= IDLE_GRACE_MS;
}
