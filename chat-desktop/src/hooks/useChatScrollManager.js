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
  onAtBottomChange,
}) {
  const scrollKey = customScrollKey || channelId;
  const scrollerRef = useRef(null);
  const initialSaved = getSavedScrollPosition(scrollKey);
  const initialHasHistory = Boolean(
    initialSaved?.state === SCROLL_STATE.READING_HISTORY && initialSaved?.anchor?.messageId,
  );
  const initialShouldRestoreUnread = !initialHasHistory && hasUnreadSeparator;

  const scrollStateRef = useRef(
    initialHasHistory || initialShouldRestoreUnread
      ? SCROLL_STATE.RESTORING_POSITION
      : SCROLL_STATE.FOLLOWING_LATEST,
  );
  const [showScrollBtn, setShowScrollBtn] = useState(
    initialHasHistory || initialShouldRestoreUnread,
  );
  const pendingAnchorRef = useRef(initialHasHistory ? initialSaved.anchor : null);
  const pendingRestoreRef = useRef(
    initialHasHistory
      ? { scrollKey, anchor: initialSaved.anchor, attempts: 0 }
      : initialShouldRestoreUnread
        ? { scrollKey, anchor: { messageId: "unread-separator", viewportOffset: 12 }, attempts: 0, isUnreadFallback: true }
        : null,
  ); 
  const isInitialMountRef = useRef(true);
  const isUserInteractingRef = useRef(false);
  const interactionTimeoutRef = useRef(null);
  const prevScrollKeyRef = useRef(scrollKey);
  const onAtBottomChangeRef = useRef(onAtBottomChange);
  onAtBottomChangeRef.current = onAtBottomChange;

  const isFollowingLatest = useCallback(() => {
    return scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST;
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
  const scrollToLatest = useCallback((behavior = "auto") => {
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
    onAtBottomChangeRef.current?.(true);
  }, [virtuosoRef, scrollKey]);

  // Scroll to the unread messages divider without jumping to the bottom
  const scrollToUnreadDivider = useCallback((index) => {
    if (index == null || index < 0 || !virtuosoRef.current) return;
    isInitialMountRef.current = false;
    pendingRestoreRef.current = null;
    scrollStateRef.current = SCROLL_STATE.READING_HISTORY;
    setShowScrollBtn(true);

    virtuosoRef.current.scrollToIndex({
      index,
      align: "start",
      behavior: "auto",
    });

    requestAnimationFrame(() => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const atBottom = checkIfAtBottom(scroller, AT_BOTTOM_THRESHOLD);
      if (atBottom) {
        scrollStateRef.current = SCROLL_STATE.FOLLOWING_LATEST;
        pendingAnchorRef.current = null;
        setShowScrollBtn(false);
        saveScrollPosition(scrollKey, { state: SCROLL_STATE.FOLLOWING_LATEST, anchor: null });
        onAtBottomChangeRef.current?.(true);
      } else {
        const anchor = findVisibleAnchor(scroller);
        if (anchor) {
          pendingAnchorRef.current = anchor;
          saveScrollPosition(scrollKey, { state: SCROLL_STATE.READING_HISTORY, anchor });
        }
        onAtBottomChangeRef.current?.(false);
      }
    });
  }, [virtuosoRef, scrollKey]);

  // Handle user input intent (wheel, touch, keys)
  const handleUserIntent = useCallback((e) => {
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
      if (scrollStateRef.current !== SCROLL_STATE.FOLLOWING_LATEST) {
        scrollStateRef.current = SCROLL_STATE.FOLLOWING_LATEST;
        pendingAnchorRef.current = null;
        setShowScrollBtn(false);
      }
      saveScrollPosition(scrollKey, { state: SCROLL_STATE.FOLLOWING_LATEST, anchor: null });
      onAtBottomChangeRef.current?.(true);
    } else {
      isInitialMountRef.current = false;
      if (scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST) {
        scrollStateRef.current = SCROLL_STATE.READING_HISTORY;
        setShowScrollBtn(true);
      }
      onAtBottomChangeRef.current?.(false);

      // Keep visible anchor fresh while user is reading history
      if (scrollStateRef.current === SCROLL_STATE.READING_HISTORY) {
        const anchor = findVisibleAnchor(scroller);
        if (anchor) {
          pendingAnchorRef.current = anchor;
          saveScrollPosition(scrollKey, { state: SCROLL_STATE.READING_HISTORY, anchor });
        }
      }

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
    }
    scrollerRef.current = element;
    if (element) {
      element.addEventListener("scroll", handleScroll, { passive: true });
      element.addEventListener("wheel", handleUserIntent, { passive: true });
      element.addEventListener("touchmove", handleUserIntent, { passive: true });
    }
  }, [handleScroll, handleUserIntent]);

  // Integration with Virtuoso's atBottomStateChange callback
  const handleAtBottomStateChange = useCallback((atBottom) => {
    if (isInitialMountRef.current || scrollStateRef.current === SCROLL_STATE.RESTORING_POSITION) return;
    if (atBottom) {
      scrollStateRef.current = SCROLL_STATE.FOLLOWING_LATEST;
      setShowScrollBtn(false);
      pendingAnchorRef.current = null;
      saveScrollPosition(scrollKey, { state: SCROLL_STATE.FOLLOWING_LATEST, anchor: null });
      onAtBottomChangeRef.current?.(true);
    } else {
      const scroller = scrollerRef.current;
      if (scroller && !checkIfAtBottom(scroller, AT_BOTTOM_THRESHOLD)) {
        scrollStateRef.current = SCROLL_STATE.READING_HISTORY;
        setShowScrollBtn(true);
        onAtBottomChangeRef.current?.(false);
      }
    }
  }, [scrollKey]);

  // Virtuoso followOutput prop callback
  const followOutput = useCallback((isAtBottom) => {
    // Only auto-scroll when user is actively following latest
    if (scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST) {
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
          scrollStateRef.current === SCROLL_STATE.READING_HISTORY
        ) {
          restoreAnchorPosition(scrollerRef.current, pendingAnchorRef.current);
        }
      });
    } else if (
      scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST &&
      !isInitialMountRef.current
    ) {
      // Pinned to bottom when content expands or new message arrives while following latest
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, []);

  // Reset scroll manager when active channel changes
  const resetForChannel = useCallback(() => {
    flushSavedScrollPositions();
    isInitialMountRef.current = true;

    const saved = getSavedScrollPosition(scrollKey);
    const hasSavedHistory = Boolean(
      saved?.state === SCROLL_STATE.READING_HISTORY && saved?.anchor?.messageId,
    );

    let rafId = null;
    if (hasSavedHistory) {
      scrollStateRef.current = SCROLL_STATE.RESTORING_POSITION;
      pendingAnchorRef.current = saved.anchor;
      pendingRestoreRef.current = { scrollKey, anchor: saved.anchor, attempts: 0 };
      setShowScrollBtn(true);
      onAtBottomChangeRef.current?.(false);
    } else if (hasUnreadSeparator) {
      scrollStateRef.current = SCROLL_STATE.RESTORING_POSITION;
      pendingAnchorRef.current = { messageId: "unread-separator", viewportOffset: 12 };
      pendingRestoreRef.current = {
        scrollKey,
        anchor: { messageId: "unread-separator", viewportOffset: 12 },
        attempts: 0,
        isUnreadFallback: true,
      };
      setShowScrollBtn(true);
      onAtBottomChangeRef.current?.(false);
    } else {
      scrollStateRef.current = SCROLL_STATE.FOLLOWING_LATEST;
      pendingAnchorRef.current = null;
      pendingRestoreRef.current = null;
      setShowScrollBtn(false);
      rafId = requestAnimationFrame(() => {
        if (scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST && !pendingRestoreRef.current) {
          scrollToLatest("auto");
        }
      });
    }

    const initTimer = setTimeout(() => {
      isInitialMountRef.current = false;
    }, 400);

    return () => {
      if (rafId != null) cancelAnimationFrame(rafId);
      clearTimeout(initTimer);
      if (interactionTimeoutRef.current) {
        clearTimeout(interactionTimeoutRef.current);
      }
    };
  }, [scrollKey, hasUnreadSeparator, scrollToLatest]);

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

  // If unread separator appears asynchronously during initial mount (e.g. fetchUnreads resolves)
  // and user had no saved history position, avoid force-scrolling to bottom and jump to unread divider.
  useEffect(() => {
    if (
      hasUnreadSeparator &&
      !pendingRestoreRef.current &&
      isInitialMountRef.current &&
      scrollStateRef.current === SCROLL_STATE.FOLLOWING_LATEST
    ) {
      const saved = getSavedScrollPosition(scrollKey);
      if (!saved || saved.state !== SCROLL_STATE.READING_HISTORY) {
        scrollStateRef.current = SCROLL_STATE.RESTORING_POSITION;
        pendingRestoreRef.current = {
          scrollKey,
          anchor: { messageId: "unread-separator", viewportOffset: 12 },
          attempts: 0,
          isUnreadFallback: true,
        };
        setShowScrollBtn(true);
        onAtBottomChangeRef.current?.(false);
      }
    }
  }, [hasUnreadSeparator, scrollKey]);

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
