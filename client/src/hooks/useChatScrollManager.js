import { useRef, useCallback, useState, useEffect } from "react";
import {
  SCROLL_STATE,
  AT_BOTTOM_THRESHOLD,
  TOP_PAGINATION_THRESHOLD,
  checkIfAtBottom,
  findVisibleAnchor,
  restoreAnchorPosition,
  shouldLoadOlderMessages,
  getSavedScrollPosition,
  saveScrollPosition,
  flushSavedScrollPositions,
} from "../utils/chatScrollUtils";

/**
 * Enterprise Intent-Aware Scroll Manager Hook for Chat.
 * Central authority governing chat scroll states, intent detection,
 * anchor preservation, per-conversation scroll restoration, and pagination coordination.
 */
export function useChatScrollManager({
  channelId,
  scrollKey: customScrollKey,
  virtuosoRef,
  hasMore,
  isLoadingMessages,
  onLoadEarlier,
  flattenedItems = [],
  hasUnreadSeparator = false,
  hasUnreadMessages = false,
  onAtBottomChange,
}) {
  const scrollKey = customScrollKey || channelId;
  const scrollerRef = useRef(null);

  const scrollStateRef = useRef(SCROLL_STATE.FOLLOWING_LATEST);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const pendingAnchorRef = useRef(null);
  const pendingRestoreRef = useRef(null);
  const isInitialMountRef = useRef(true);
  const hasUserInteractedRef = useRef(false);
  const isUserInteractingRef = useRef(false);
  const isProgrammaticScrollRef = useRef(false);
  const unreadNavigationLockedRef = useRef(false);
  const programmaticTimerRef = useRef(null);
  const interactionTimeoutRef = useRef(null);
  const prevScrollKeyRef = useRef(scrollKey);
  const onAtBottomChangeRef = useRef(onAtBottomChange);
  onAtBottomChangeRef.current = onAtBottomChange;

  const isFollowingLatest = useCallback(() => {
    return scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST && !unreadNavigationLockedRef.current;
  }, []);

  const markUserInteracting = useCallback(() => {
    isUserInteractingRef.current = true;
    if (interactionTimeoutRef.current) {
      clearTimeout(interactionTimeoutRef.current);
    }
    interactionTimeoutRef.current = setTimeout(() => {
      isUserInteractingRef.current = false;
    }, 250);
  }, []);

  // Scroll to bottom (pin to latest message)
  // NOTE: Reaching the latest message is purely a navigation action and must NEVER mark unreads as read.
  const scrollToLatest = useCallback((behavior = "auto") => {
    if (programmaticTimerRef.current) {
      clearTimeout(programmaticTimerRef.current);
      programmaticTimerRef.current = null;
    }
    unreadNavigationLockedRef.current = false;
    isProgrammaticScrollRef.current = true;
    scrollStateRef.current = SCROLL_STATE.FOLLOWING_LATEST;
    pendingAnchorRef.current = null;
    pendingRestoreRef.current = null;
    setShowScrollBtn(false);
    saveScrollPosition(scrollKey, { state: SCROLL_STATE.FOLLOWING_LATEST, anchor: null }, true);

    virtuosoRef.current?.scrollToIndex({
      index: "LAST",
      align: "end",
      behavior,
    });

    const scroller = scrollerRef.current;
    if (scroller) {
      scroller.scrollTop = scroller.scrollHeight;
    }
    onAtBottomChangeRef.current?.(true, { fromUserScroll: false, reason: "scrollToLatest" });
    requestAnimationFrame(() => {
      isProgrammaticScrollRef.current = false;
    });
  }, [virtuosoRef, scrollKey]);

  // Scroll to the unread messages divider without jumping to the bottom
  const scrollToUnreadDivider = useCallback((index, targetMessageId = null) => {
    if (index == null || index < 0 || !virtuosoRef.current) return;
    if (programmaticTimerRef.current) {
      clearTimeout(programmaticTimerRef.current);
      programmaticTimerRef.current = null;
    }
    isInitialMountRef.current = false;
    // Reset user-scroll flag until the user actually scrolls after jumping to unread.
    // This prevents delayed Virtuoso scroll/resize events from flipping back to FOLLOWING_LATEST.
    hasUserInteractedRef.current = false;
    isProgrammaticScrollRef.current = true;
    unreadNavigationLockedRef.current = true;
    pendingRestoreRef.current = null;
    scrollStateRef.current = SCROLL_STATE.READING_HISTORY;
    setShowScrollBtn(true);

    const stableAnchor = targetMessageId
      ? { messageId: String(targetMessageId), viewportOffset: 48 }
      : { messageId: "unread-separator", viewportOffset: 48 };
    pendingAnchorRef.current = stableAnchor;
    saveScrollPosition(scrollKey, { state: SCROLL_STATE.READING_HISTORY, anchor: stableAnchor });

    virtuosoRef.current.scrollToIndex({
      index,
      align: "start",
      offset: -48,
      behavior: "auto",
    });

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const scroller = scrollerRef.current;
        if (scroller && targetMessageId) {
          const targetEl = scroller.querySelector(`[data-message-id="${targetMessageId}"]`);
          const sepEl = scroller.querySelector('[data-message-id="unread-separator"]');
          const anchorEl = sepEl || targetEl;
          if (anchorEl) {
            const scrollerRect = scroller.getBoundingClientRect();
            const elRect = anchorEl.getBoundingClientRect();
            if (elRect.top < scrollerRect.top + 36 || elRect.bottom > scrollerRect.bottom) {
              scroller.scrollTop += elRect.top - scrollerRect.top - 48;
            }
          }
          const visibleAnchor = findVisibleAnchor(scroller);
          if (visibleAnchor) {
            pendingAnchorRef.current = visibleAnchor;
            saveScrollPosition(scrollKey, { state: SCROLL_STATE.READING_HISTORY, anchor: visibleAnchor });
          }
        }
        onAtBottomChangeRef.current?.(false, { fromUserScroll: false, reason: "scrollToUnreadDivider" });
        programmaticTimerRef.current = setTimeout(() => {
          isProgrammaticScrollRef.current = false;
          programmaticTimerRef.current = null;
        }, 300);
      });
    });
  }, [virtuosoRef, scrollKey]);

  // Handle user input intent (wheel, touch, keys)
  const handleUserIntent = useCallback((e) => {
    hasUserInteractedRef.current = true;
    markUserInteracting();

    if (e.type === "wheel" && e.deltaY < 0) {
      // User wheeled upward -> reading history
      isInitialMountRef.current = false;
      if (scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST) {
        scrollStateRef.current = SCROLL_STATE.READING_HISTORY;
        setShowScrollBtn(true);
        if (scrollerRef.current) {
          const anchor = findVisibleAnchor(scrollerRef.current);
          if (anchor) pendingAnchorRef.current = anchor;
        }
      }
    } else if (e.type === "keydown") {
      const upwardKeys = ["ArrowUp", "PageUp", "Home"];
      if (upwardKeys.includes(e.key)) {
        isInitialMountRef.current = false;
        if (scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST) {
          scrollStateRef.current = SCROLL_STATE.READING_HISTORY;
          setShowScrollBtn(true);
        }
      }
    }
  }, [markUserInteracting]);

  // Request older messages with anchor capture
  const triggerLoadOlder = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || isLoadingMessages || !hasMore) return;
    if (scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST) return;

    // Capture the anchor message before requesting older messages
    const anchor = findVisibleAnchor(scroller);
    if (anchor) {
      pendingAnchorRef.current = anchor;
    }
    scrollStateRef.current = SCROLL_STATE.LOADING_OLDER;
    onLoadEarlier();
  }, [isLoadingMessages, hasMore, onLoadEarlier]);

  // Central scroll handler attached to the scroller DOM node
  const handleScroll = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;

    // Do not update states while actively restoring anchor position
    if (scrollStateRef.current === SCROLL_STATE.RESTORING_POSITION) {
      return;
    }

    const atBottom = checkIfAtBottom(scroller, AT_BOTTOM_THRESHOLD);

    if (atBottom) {
      if (isProgrammaticScrollRef.current) return;
      if (unreadNavigationLockedRef.current && !hasUserInteractedRef.current) return;
      const wasReadingHistory = scrollStateRef.current !== SCROLL_STATE.FOLLOWING_LATEST;
      const fromUserScroll =
        !isInitialMountRef.current &&
        !isProgrammaticScrollRef.current &&
        hasUserInteractedRef.current &&
        wasReadingHistory;
      if (wasReadingHistory) {
        unreadNavigationLockedRef.current = false;
        scrollStateRef.current = SCROLL_STATE.FOLLOWING_LATEST;
        pendingAnchorRef.current = null;
        setShowScrollBtn(false);
      }
      saveScrollPosition(scrollKey, { state: SCROLL_STATE.FOLLOWING_LATEST, anchor: null });
      onAtBottomChangeRef.current?.(true, { fromUserScroll, reason: "handleScroll" });
    } else {
      isInitialMountRef.current = false;
      if (scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST) {
        scrollStateRef.current = SCROLL_STATE.READING_HISTORY;
        setShowScrollBtn(true);
      }

      // Keep visible anchor fresh while user is reading history
      if (scrollStateRef.current === SCROLL_STATE.READING_HISTORY) {
        const anchor = findVisibleAnchor(scroller);
        if (anchor) {
          pendingAnchorRef.current = anchor;
          saveScrollPosition(scrollKey, { state: SCROLL_STATE.READING_HISTORY, anchor });
        } else {
          saveScrollPosition(scrollKey, { state: SCROLL_STATE.READING_HISTORY, anchor: pendingAnchorRef.current });
        }
      }
      onAtBottomChangeRef.current?.(false, { fromUserScroll: false, reason: "handleScroll" });

      // Check pagination threshold
      if (
        !isInitialMountRef.current &&
        shouldLoadOlderMessages({
          hasMore,
          isLoading: isLoadingMessages,
          scrollTop: scroller.scrollTop,
          isAtBottom: false,
          scrollState: scrollStateRef.current,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          topThreshold: TOP_PAGINATION_THRESHOLD,
        })
      ) {
        triggerLoadOlder();
      }
    }
  }, [hasMore, isLoadingMessages, triggerLoadOlder, scrollKey]);

  // Scroller ref callback to bind events
  const setScroller = useCallback((element) => {
    if (scrollerRef.current && scrollerRef.current !== element) {
      scrollerRef.current.removeEventListener("scroll", handleScroll);
      scrollerRef.current.removeEventListener("wheel", handleUserIntent);
      scrollerRef.current.removeEventListener("touchmove", handleUserIntent);
      scrollerRef.current.removeEventListener("pointerdown", handleUserIntent);
    }
    scrollerRef.current = element;
    if (element) {
      element.addEventListener("scroll", handleScroll, { passive: true });
      element.addEventListener("wheel", handleUserIntent, { passive: true });
      element.addEventListener("touchmove", handleUserIntent, { passive: true });
      element.addEventListener("pointerdown", handleUserIntent, { passive: true });
    }
  }, [handleScroll, handleUserIntent]);

  // Integration with Virtuoso's atBottomStateChange callback
  const handleAtBottomStateChange = useCallback((atBottom) => {
    if (isInitialMountRef.current || isProgrammaticScrollRef.current || scrollStateRef.current === SCROLL_STATE.RESTORING_POSITION) return;
    if (atBottom) {
      if (unreadNavigationLockedRef.current && !hasUserInteractedRef.current) return;
      const wasReadingHistory = scrollStateRef.current !== SCROLL_STATE.FOLLOWING_LATEST;
      const fromUserScroll =
        !isProgrammaticScrollRef.current &&
        hasUserInteractedRef.current &&
        wasReadingHistory;
      unreadNavigationLockedRef.current = false;
      scrollStateRef.current = SCROLL_STATE.FOLLOWING_LATEST;
      setShowScrollBtn(false);
      pendingAnchorRef.current = null;
      saveScrollPosition(scrollKey, { state: SCROLL_STATE.FOLLOWING_LATEST, anchor: null });
      onAtBottomChangeRef.current?.(true, { fromUserScroll, reason: "atBottomStateChange" });
    } else {
      const scroller = scrollerRef.current;
      if (scroller && !checkIfAtBottom(scroller, AT_BOTTOM_THRESHOLD)) {
        scrollStateRef.current = SCROLL_STATE.READING_HISTORY;
        setShowScrollBtn(true);
        const anchor = findVisibleAnchor(scroller);
        if (anchor) pendingAnchorRef.current = anchor;
        saveScrollPosition(scrollKey, { state: SCROLL_STATE.READING_HISTORY, anchor: pendingAnchorRef.current });
        onAtBottomChangeRef.current?.(false, { fromUserScroll: false, reason: "atBottomStateChange" });
      }
    }
  }, [scrollKey]);

  // Virtuoso followOutput prop callback
  const followOutput = useCallback((isAtBottom) => {
    // Only auto-scroll when user is actively following latest and not in unread navigation mode
    if (scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST && !unreadNavigationLockedRef.current) {
      return "auto";
    }
    return false;
  }, []);

  // Start reached callback from Virtuoso
  const handleStartReached = useCallback(() => {
    if (isInitialMountRef.current) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;

    if (
      shouldLoadOlderMessages({
        hasMore,
        isLoading: isLoadingMessages,
        scrollTop: scroller.scrollTop,
        isAtBottom: checkIfAtBottom(scroller, AT_BOTTOM_THRESHOLD),
        scrollState: scrollStateRef.current,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
        topThreshold: TOP_PAGINATION_THRESHOLD,
      })
    ) {
      triggerLoadOlder();
    }
  }, [hasMore, isLoadingMessages, triggerLoadOlder]);

  // Handle post-render layout updates (called in useLayoutEffect)
  const handleLayoutUpdate = useCallback(({ isPrepended }) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;

    if (isPrepended) {
      scrollStateRef.current = SCROLL_STATE.RESTORING_POSITION;
      if (pendingAnchorRef.current) {
        restoreAnchorPosition(scroller, pendingAnchorRef.current);
      }
      scrollStateRef.current = SCROLL_STATE.READING_HISTORY;

      // Verify anchor position on next frame for any deferred image/font layout shifts
      requestAnimationFrame(() => {
        if (
          scrollerRef.current &&
          pendingAnchorRef.current &&
          scrollStateRef.current === SCROLL_STATE.READING_HISTORY &&
          !isProgrammaticScrollRef.current
        ) {
          restoreAnchorPosition(scrollerRef.current, pendingAnchorRef.current);
        }
      });
    } else if (
      scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST &&
      !unreadNavigationLockedRef.current &&
      !isInitialMountRef.current
    ) {
      // Pinned to bottom when content expands or new message arrives while following latest
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, []);

  // Reset scroll manager when active channel changes
  // Always open at the latest message by default without clearing unread state.
  const resetForChannel = useCallback(() => {
    flushSavedScrollPositions();
    if (programmaticTimerRef.current) {
      clearTimeout(programmaticTimerRef.current);
      programmaticTimerRef.current = null;
    }
    isInitialMountRef.current = true;
    hasUserInteractedRef.current = false;
    isProgrammaticScrollRef.current = false;
    unreadNavigationLockedRef.current = false;

    scrollStateRef.current = SCROLL_STATE.FOLLOWING_LATEST;
    pendingAnchorRef.current = null;
    pendingRestoreRef.current = null;
    setShowScrollBtn(false);

    const rafId = requestAnimationFrame(() => {
      if (
        scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST &&
        !unreadNavigationLockedRef.current &&
        !pendingRestoreRef.current
      ) {
        scrollToLatest("auto");
      }
    });

    const initTimer = setTimeout(() => {
      isInitialMountRef.current = false;
    }, 400);

    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(initTimer);
      if (programmaticTimerRef.current) {
        clearTimeout(programmaticTimerRef.current);
        programmaticTimerRef.current = null;
      }
      if (interactionTimeoutRef.current) {
        clearTimeout(interactionTimeoutRef.current);
      }
    };
  }, [scrollKey, scrollToLatest]);

  useEffect(() => {
    if (prevScrollKeyRef.current !== scrollKey) {
      prevScrollKeyRef.current = scrollKey;
      return resetForChannel();
    }
  }, [scrollKey, resetForChannel]);

  // Initial mount timer cleanup (when hook mounts for the first channel)
  useEffect(() => {
    const initTimer = setTimeout(() => {
      isInitialMountRef.current = false;
    }, 400);
    return () => {
      clearTimeout(initTimer);
      flushSavedScrollPositions();
    };
  }, []);

  // Restore saved scroll position (or unread separator) once flattenedItems has the target
  useEffect(() => {
    const pending = pendingRestoreRef.current;
    if (!pending || pending.scrollKey !== scrollKey) return;
    if (!flattenedItems || flattenedItems.length === 0) return;

    const targetId = pending.anchor?.messageId;
    if (!targetId) {
      pendingRestoreRef.current = null;
      scrollStateRef.current = SCROLL_STATE.READING_HISTORY;
      return;
    }

    const index = flattenedItems.findIndex((item) => item._id === targetId);
    if (index !== -1) {
      if (!virtuosoRef.current) return;
      virtuosoRef.current.scrollToIndex({
        index,
        align: "start",
        ...(pending.isUnreadFallback ? { offset: -48 } : {}),
        behavior: "auto",
      });

      let raf1 = null;
      let raf2 = null;
      raf1 = requestAnimationFrame(() => {
        if (scrollerRef.current && !pending.isUnreadFallback) {
          restoreAnchorPosition(scrollerRef.current, pending.anchor);
        }
        raf2 = requestAnimationFrame(() => {
          if (scrollerRef.current && !pending.isUnreadFallback) {
            restoreAnchorPosition(scrollerRef.current, pending.anchor);
          }
          if (pendingRestoreRef.current === pending) {
            pendingRestoreRef.current = null;
          }
          if (pending.isUnreadFallback && scrollerRef.current && checkIfAtBottom(scrollerRef.current, AT_BOTTOM_THRESHOLD)) {
            scrollStateRef.current = SCROLL_STATE.FOLLOWING_LATEST;
            pendingAnchorRef.current = null;
            setShowScrollBtn(false);
            saveScrollPosition(scrollKey, { state: SCROLL_STATE.FOLLOWING_LATEST, anchor: null });
            onAtBottomChangeRef.current?.(true);
          } else {
            scrollStateRef.current = SCROLL_STATE.READING_HISTORY;
            setShowScrollBtn(true);
            onAtBottomChangeRef.current?.(false);
          }
        });
      });

      return () => {
        if (raf1 != null) cancelAnimationFrame(raf1);
        if (raf2 != null) cancelAnimationFrame(raf2);
      };
    }

    // Target not in currently loaded items — paginate older messages if available
    if (!isLoadingMessages && hasMore && pending.attempts < 5) {
      pending.attempts += 1;
      onLoadEarlier?.();
    } else if (!isLoadingMessages && (!hasMore || pending.attempts >= 5)) {
      pendingRestoreRef.current = null;
      scrollStateRef.current = hasUnreadSeparator
        ? SCROLL_STATE.READING_HISTORY
        : SCROLL_STATE.FOLLOWING_LATEST;
    }
  }, [scrollKey, flattenedItems, isLoadingMessages, hasMore, onLoadEarlier, virtuosoRef, hasUnreadSeparator]);

  return {
    scrollerRef,
    setScroller,
    scrollStateRef,
    isFollowingLatest,
    showScrollBtn,
    setShowScrollBtn,
    scrollToLatest,
    scrollToUnreadDivider,
    handleUserIntent,
    handleAtBottomStateChange,
    followOutput,
    handleStartReached,
    triggerLoadOlder,
    handleLayoutUpdate,
    resetForChannel,
  };
}
