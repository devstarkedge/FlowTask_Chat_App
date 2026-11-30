/**
 * Chat Scroll Management Constants & Utilities
 * Enterprise-grade scroll intent and anchor preservation system.
 */

export const SCROLL_STATE = Object.freeze({
  FOLLOWING_LATEST: 'FOLLOWING_LATEST',
  READING_HISTORY: 'READING_HISTORY',
  LOADING_OLDER: 'LOADING_OLDER',
  RESTORING_POSITION: 'RESTORING_POSITION',
});

export const AT_BOTTOM_THRESHOLD = 60;
export const TOP_PAGINATION_THRESHOLD = 150;

/**
 * Calculate distance from bottom of scroll container in pixels.
 * Subpixel rounding and negative values are normalized to >= 0.
 */
export function getBottomDistance(element) {
  if (!element) return 0;
  return Math.max(0, element.scrollHeight - element.clientHeight - element.scrollTop);
}

/**
 * Determine if user is at (or very near) the bottom of the container.
 */
export function checkIfAtBottom(element, threshold = AT_BOTTOM_THRESHOLD) {
  if (!element) return true;
  return getBottomDistance(element) <= threshold;
}

/**
 * Safely escape a CSS selector string.
 */
function escapeCss(str) {
  if (typeof CSS !== 'undefined' && CSS.escape) {
    return CSS.escape(str);
  }
  return str.replace(/["\\]/g, '\\$&');
}

/**
 * Find the primary visible message anchor in the scroll container.
 * Returns the topmost message visible at or crossing the top of the viewport.
 * Prefers actual messages over date/unread separators for stability.
 */
export function findVisibleAnchor(container) {
  if (!container) return null;
  const containerRect = container.getBoundingClientRect();
  const elements = container.querySelectorAll('[data-message-id]');
  if (!elements || elements.length === 0) return null;

  let fallbackAnchor = null;
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    const rect = el.getBoundingClientRect();
    // Element is visible in or crosses the top of the viewport
    if (rect.bottom > containerRect.top + 5) {
      const messageId = el.getAttribute('data-message-id');
      if (!messageId) continue;
      const isSeparator = el.getAttribute('data-separator') === 'true';
      const anchorData = {
        messageId,
        viewportOffset: rect.top - containerRect.top,
        isSeparator,
      };
      if (!isSeparator) {
        return anchorData;
      }
      if (!fallbackAnchor) {
        fallbackAnchor = anchorData;
      }
    }
  }
  return fallbackAnchor;
}

/**
 * Restore the scroll position so that the anchored message remains
 * at its exact previous viewport offset.
 * Returns true if an adjustment was made.
 */
export function restoreAnchorPosition(container, anchor) {
  if (!container || !anchor || !anchor.messageId) return false;
  const safeId = escapeCss(anchor.messageId);
  const el =
    container.querySelector(`[data-message-id="${safeId}"]`) ||
    container.querySelector(`#msg-${safeId}`);
  if (!el) return false;

  const containerRect = container.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  const currentOffset = elRect.top - containerRect.top;
  const delta = currentOffset - anchor.viewportOffset;

  if (Math.abs(delta) >= 1) {
    container.scrollTop += delta;
    return true;
  }
  return false;
}

/**
 * Calculate the new scrollTop after older messages are prepended.
 * (Preserved for backwards compatibility with tests and callers)
 */
export function calculatePreservedScrollTop({
  newScrollHeight,
  clientHeight,
  previousDistanceToBottom,
  wasAtBottom,
}) {
  if (wasAtBottom) {
    return Math.max(0, newScrollHeight - clientHeight);
  }
  return Math.max(0, newScrollHeight - previousDistanceToBottom);
}

/**
 * Determine whether older messages pagination should trigger.
 * Prevents unintentional auto-pagination when user is at the bottom or viewing latest messages.
 */
export function shouldLoadOlderMessages({
  hasMore,
  isLoading,
  scrollTop,
  isAtBottom,
  scrollState,
  scrollHeight,
  clientHeight,
  topThreshold = TOP_PAGINATION_THRESHOLD,
}) {
  if (!hasMore || isLoading) return false;
  // If user is at the bottom or following latest, NEVER auto-load older messages!
  if (isAtBottom || scrollState === SCROLL_STATE.FOLLOWING_LATEST) return false;
  // If container dimensions are provided, ensure container is actually scrollable
  if (scrollHeight != null && clientHeight != null && scrollHeight <= clientHeight + topThreshold) {
    return false;
  }
  // Only trigger if user scrolled near the top
  return scrollTop <= topThreshold;
}

const SCROLL_STORAGE_KEY = 'flowtask_chat_scroll_positions_v1';
const MAX_SAVED_CHANNELS = 100;
const scrollPositionsCache = new Map();
let cacheHydrated = false;
let persistTimer = null;

function hydrateScrollPositionsCache() {
  if (cacheHydrated) return;
  cacheHydrated = true;
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const raw = window.localStorage.getItem(SCROLL_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    for (const [key, entry] of Object.entries(parsed)) {
      if (entry && typeof entry === 'object' && entry.state) {
        scrollPositionsCache.set(key, entry);
      }
    }
  } catch {
    // Ignore storage read/parse errors
  }
}

export function flushSavedScrollPositions() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    // Keep most recently updated entries bounded
    if (scrollPositionsCache.size > MAX_SAVED_CHANNELS) {
      const sorted = [...scrollPositionsCache.entries()].sort(
        (a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0),
      );
      scrollPositionsCache.clear();
      for (const [k, v] of sorted.slice(0, MAX_SAVED_CHANNELS)) {
        scrollPositionsCache.set(k, v);
      }
    }
    const obj = Object.fromEntries(scrollPositionsCache.entries());
    window.localStorage.setItem(SCROLL_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Ignore quota/storage errors
  }
}

function schedulePersistScrollPositions() {
  if (typeof window === 'undefined' || !window.localStorage) return;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushSavedScrollPositions();
  }, 150);
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('beforeunload', flushSavedScrollPositions);
}

/**
 * Retrieve the saved scroll position for a conversation key.
 * @param {string} channelKey
 * @returns {{ state: string, anchor: { messageId: string, viewportOffset: number } | null, updatedAt: number } | null}
 */
export function getSavedScrollPosition(channelKey) {
  if (!channelKey) return null;
  hydrateScrollPositionsCache();
  return scrollPositionsCache.get(String(channelKey)) || null;
}

/**
 * Save the scroll position for a conversation key (in-memory + debounced localStorage).
 */
export function saveScrollPosition(channelKey, { state, anchor = null }, immediate = false) {
  if (!channelKey) return;
  hydrateScrollPositionsCache();
  scrollPositionsCache.set(String(channelKey), {
    state,
    anchor: anchor && anchor.messageId ? {
      messageId: String(anchor.messageId),
      viewportOffset: Number(anchor.viewportOffset) || 0,
    } : null,
    updatedAt: Date.now(),
  });
  if (immediate) {
    flushSavedScrollPositions();
  } else {
    schedulePersistScrollPositions();
  }
}

/**
 * Returns true if the conversation is currently following latest (or has no saved history state).
 */
export function isChannelFollowingLatest(channelKey) {
  const saved = getSavedScrollPosition(channelKey);
  if (!saved) return true;
  return saved.state === SCROLL_STATE.FOLLOWING_LATEST;
}

/**
 * Clear saved scroll positions (useful for tests or logout cleanup).
 */
export function clearSavedScrollPositions() {
  scrollPositionsCache.clear();
  cacheHydrated = true;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(SCROLL_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
}

/**
 * Format the unread divider label.
 * Shows exact count up to 9, and "9+ Unread Messages" when > 9.
 */
export function formatUnreadDividerLabel(unreadCount) {
  const count = Number(unreadCount) || 0;
  if (count <= 0) return 'Unread Messages';
  if (count > 9) return '9+ Unread Messages';
  return count === 1 ? '1 Unread Message' : `${count} Unread Messages`;
}
