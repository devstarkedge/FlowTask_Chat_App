/* eslint-disable react/prop-types */
import {
  useEffect,
  useRef,
  useMemo,
  useCallback,
  useState,
  useLayoutEffect,
} from "react";
import { useChatStore } from "../../stores/chatStore";
import { useChannelStore } from "../../stores/channelStore";
import { isChatUnreadMessage } from "../../../../shared/projectActivity.js";
import { useAuthStore } from "../../stores/authStore";
import { conversationPresence } from "../../services/conversationPresence";
import MessageItem from "./MessageItem";
import AutoActivityMessage from "./AutoActivityMessage";
import { getHuddleTimeline } from "../huddles/huddleTimeline";
import { useHuddleStore } from "../../stores/huddleStore";
import ForwardMessageModal from "./ForwardMessageModal";
import { MessageCircle, ChevronDown, Forward, ArrowUp, ArrowDown, X } from "lucide-react";
import { Virtuoso } from "react-virtuoso";
import { useLocation, useNavigate } from "react-router-dom";
import { getChannelPath, getDMPath } from "../../utils/chatRoutes";
import {
  advanceMessageItemIndex,
  getVirtuosoMessageKey,
  measureMessageItem,
} from "../../utils/virtuosoMessageIndex";
import {
  AT_BOTTOM_THRESHOLD,
  SCROLL_STATE,
  formatUnreadDividerLabel,
  getSavedScrollPosition,
} from "../../utils/chatScrollUtils";
import { useChatScrollManager } from "../../hooks/useChatScrollManager";

// Stable component types keep Virtuoso's measured spacers mounted on rerenders.
function MessageListHeader({ context }) {
  return (
    <div style={{ height: 36, padding: "8px 20px", textAlign: "center" }}>
      {context.isLoadingMessages && (
        <div className="skeleton" style={{ width: 120, height: 20, margin: "0 auto", borderRadius: 10 }} />
      )}
    </div>
  );
}

function MessageListFooter() {
  return <div style={{ height: 12 }} />;
}

const LIST_COMPONENTS = { Header: MessageListHeader, Footer: MessageListFooter };

export default function MessageList({
  messages,
  channelId,
  isActivityTimeline = false,
  onOpenThread,
  onOpenProfile,
  onOpenFilePreview,
  isDMChannel,
  onSaveMessage,
}) {
  // Use individual subscriptions to avoid returning new object snapshots
  // from a single selector (this can trigger React's getSnapshot warning).
  const isLoadingMessages = useChatStore((s) =>
    s.loadingMessagesByChannel?.[channelId] != null
      ? !!s.loadingMessagesByChannel[channelId]
      : !!s.isLoadingMessages
  );
  const hasMore = useChatStore((s) => s.hasMore?.[channelId]);
  const fetchMessages = useChatStore((s) => s.fetchMessages);
  const highlightMessageId = useChatStore((s) => s.highlightMessageId);
  const setHighlightMessageId = useChatStore((s) => s.setHighlightMessageId);
  const scrollToMessageId = useChatStore((s) => s.scrollToMessageId);
  const setScrollToMessageId = useChatStore((s) => s.setScrollToMessageId);
  const editingMessageId = useChatStore((s) => s.editingMessageId);
  const scrollToLatestRequest = useChatStore(
    (s) => s.scrollToLatestRequestByChannel?.[channelId] || 0,
  );
  const scrollToUnreadRequest = useChatStore(
    (s) => s.scrollToUnreadRequestByChannel?.[channelId] || 0,
  );

  const lastReadMessageId = useChannelStore(
    (s) => s.lastReadByChannel?.[channelId]
  );
  const channelUnreadCount = useChannelStore(
    (s) => s.unreads?.[channelId] || 0
  );
  const hasFetchedUnreads = useChannelStore((s) => s.hasFetchedUnreads);
  const markChannelAsRead = useChannelStore((s) => s.markChannelAsRead);
  const activeChannelId = useChannelStore((s) => s.activeChannelId);
  const channel = useChannelStore((s) => s.channels.find((c) => String(c._id) === String(channelId)));
  const currentUserId = useAuthStore((s) => s.user?._id);

  // Keep the unread boundary fixed for this visit while unread messages remain.
  // Once unreads are cleared (e.g. scrolled to bottom or marked as read), clear it.
  const unreadBoundaryRef = useRef(null);
  const hasMarkedReadThisVisitRef = useRef(false);
  if (!unreadBoundaryRef.current || unreadBoundaryRef.current.channelId !== channelId) {
    unreadBoundaryRef.current = {
      channelId,
      messageId: lastReadMessageId,
      initialUnreadCount: channelUnreadCount,
    };
    hasMarkedReadThisVisitRef.current = false;
  } else if (channelUnreadCount === 0 && (hasFetchedUnreads || hasMarkedReadThisVisitRef.current)) {
    unreadBoundaryRef.current = {
      channelId,
      messageId: lastReadMessageId,
      initialUnreadCount: 0,
    };
  } else if (
    !hasMarkedReadThisVisitRef.current &&
    !unreadBoundaryRef.current.messageId &&
    lastReadMessageId
  ) {
    unreadBoundaryRef.current = {
      channelId,
      messageId: lastReadMessageId,
      initialUnreadCount: Math.max(
        unreadBoundaryRef.current.initialUnreadCount || 0,
        channelUnreadCount,
      ),
    };
  } else if (
    !hasMarkedReadThisVisitRef.current &&
    channelUnreadCount > (unreadBoundaryRef.current.initialUnreadCount || 0)
  ) {
    unreadBoundaryRef.current = {
      ...unreadBoundaryRef.current,
      initialUnreadCount: channelUnreadCount,
    };
  }
  const unreadBoundary = unreadBoundaryRef.current.messageId;
  const initialUnreadCount = unreadBoundaryRef.current.initialUnreadCount || 0;
  const scrollKey = isActivityTimeline ? `${channelId}:activity` : channelId;
  const virtuosoRef = useRef(null);
  const lastScrolledHighlightId = useRef(null);
  const lastScrolledEditingId = useRef(null);
  const consumedScrollToLatestRequestRef = useRef(scrollToLatestRequest);
  const consumedScrollToUnreadRequestRef = useRef(scrollToUnreadRequest);
  const pendingJumpToUnreadRef = useRef(false);
  const hasNavigatedToUnreadRef = useRef(false);
  const activeChannelRef = useRef(channelId);
  activeChannelRef.current = channelId;
  const firstItemIndexTrackerRef = useRef(null);

  // ─── Intent-Aware Scroll Manager ──────────────────────────────────────
  const loadMore = useCallback(() => {
    if (!hasMore || isLoadingMessages) return;
    const oldest = useChatStore.getState().selectMessagesForChannel(channelId)[0];
    if (oldest) fetchMessages(channelId, { cursor: oldest._id, limit: 80 });
  }, [channelId, hasMore, isLoadingMessages, fetchMessages]);

  const handleAtBottomChange = useCallback((atBottom, meta = {}) => {
    if (isActivityTimeline || !channelId) return;
    if (String(activeChannelId) !== String(channelId)) return;
    conversationPresence.emitSocketFocus(channelId);
    if (!atBottom) return;

    const store = useChannelStore.getState();
    const currentUnread = store.unreads?.[channelId] || 0;
    // Opening a conversation at latest or clicking jump-to-latest must NEVER mark unreads as read.
    // Only mark as read on reaching bottom when the user actually scrolled through unread messages
    // (or when there are no unread messages and we are syncing lastReadMessageId).
    if (currentUnread > 0 && (!meta?.fromUserScroll || !hasNavigatedToUnreadRef.current)) {
      return;
    }

    const latestMsg = messages[messages.length - 1];
    const latestMsgId = latestMsg && !latestMsg.pending ? latestMsg._id : null;
    if (!latestMsgId) return;
    if (!store.hasFetchedUnreads && !store.unreads?.[channelId]) return;
    if (
      currentUnread > 0 ||
      store.lastReadByChannel?.[channelId] !== latestMsgId
    ) {
      hasMarkedReadThisVisitRef.current = true;
      markChannelAsRead(channelId, latestMsgId);
    }
  }, [isActivityTimeline, channelId, activeChannelId, messages, markChannelAsRead]);

  // Forward message modal state
  const [forwardTarget, setForwardTarget] = useState(null);
  // Multi-message selection state (shift-select / bulk forward)
  const [selectedMessageIds, setSelectedMessageIds] = useState(new Set());
  const [isSelecting, setIsSelecting] = useState(false);
  const lastSelectedIdRef = useRef(null);

  // Deep-link navigation from DownloadsModal folder icon
  const location = useLocation();
  const navigate = useNavigate();
  const [pendingMessageScroll, setPendingMessageScroll] = useState(null);

  // Extract workspaceId from URL path (e.g., /workspace/:wsId/channel/...)
  const workspaceId = useMemo(() => {
    const parts = location.pathname.split('/');
    const wsIdx = parts.indexOf('workspace');
    return wsIdx !== -1 && wsIdx + 1 < parts.length ? parts[wsIdx + 1] : null;
  }, [location.pathname]);

  // Extract messageId from URL path (e.g., /workspace/:wsId/channel/:channelId/message/:messageId)
  useEffect(() => {
    const pathParts = location.pathname.split('/');
    const messageIndex = pathParts.indexOf('message');
    if (messageIndex !== -1 && messageIndex + 1 < pathParts.length) {
      const messageIdFromUrl = pathParts[messageIndex + 1];
      if (messageIdFromUrl) {
        setPendingMessageScroll(messageIdFromUrl);
      }
    }
  }, [location.pathname]);

  // ─── Multi-message selection helpers ───────────────────────────────────
  const toggleSelectMessage = useCallback((msgId, shiftKey = false) => {
    setSelectedMessageIds((prev) => {
      const next = new Set(prev);
      if (shiftKey && lastSelectedIdRef.current) {
        // Range select: find indices in the messages array
        const allIds = messages.map(m => m._id);
        const lastIdx = allIds.indexOf(lastSelectedIdRef.current);
        const currentIdx = allIds.indexOf(msgId);
        if (lastIdx !== -1 && currentIdx !== -1) {
          const start = Math.min(lastIdx, currentIdx);
          const end = Math.max(lastIdx, currentIdx);
          for (let i = start; i <= end; i++) {
            next.add(allIds[i]);
          }
        } else {
          if (next.has(msgId)) next.delete(msgId);
          else next.add(msgId);
        }
      } else {
        if (next.has(msgId)) next.delete(msgId);
        else next.add(msgId);
      }
      lastSelectedIdRef.current = msgId;
      return next;
    });
    setIsSelecting(true);
  }, [messages]);

  const clearSelection = useCallback(() => {
    setSelectedMessageIds(new Set());
    setIsSelecting(false);
    lastSelectedIdRef.current = null;
  }, []);

  const handleForwardSelected = useCallback((singleMessage, options = {}) => {
    if (singleMessage) {
      setForwardTarget({ message: singleMessage, attachmentFileIds: options.attachmentFileIds });
    } else if (selectedMessageIds.size > 1) {
      const selectedMessages = messages
        .filter(m => selectedMessageIds.has(m._id))
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      setForwardTarget({ messages: selectedMessages });
    } else {
      const selectedMessages = messages.filter(m => selectedMessageIds.has(m._id));
      if (selectedMessages.length === 1) {
        setForwardTarget({ message: selectedMessages[0] });
      }
    }
  }, [selectedMessageIds, messages]);

  // Reset selection and channel-specific refs when channel changes
  useLayoutEffect(() => {
    firstItemIndexTrackerRef.current = null;
    lastScrolledHighlightId.current = null;
    lastScrolledEditingId.current = null;
    pendingJumpToUnreadRef.current = false;
    hasNavigatedToUnreadRef.current = false;
    consumedScrollToUnreadRequestRef.current =
      useChatStore.getState().scrollToUnreadRequestByChannel?.[channelId] || 0;
    visibleRangeRef.current = { startIndex: -1, endIndex: -1 };
    setUnreadDirection("above");
    clearSelection();
  }, [channelId, clearSelection]);

  // ─── Flatten: date separators + unread marker ─────────────────────────
  const isActivityMessage = (msg) =>
    (!msg.isDeleted || !!msg.activityMeta || msg.contentType === "system" || msg.contentType === "activity" || msg.contentType === "bot") && (
      msg.contentType === "activity" ||
      msg.contentType === "system" ||
      msg.contentType === "bot" ||
      !!msg.activityMeta
    );

  const activeHuddleState = useHuddleStore((s) => (channelId ? s.byChannel[channelId] : undefined));
  const connectionStatus = useChatStore((s) => s.connectionStatus);
  useEffect(() => {
    if (!isActivityTimeline && channelId && connectionStatus === "connected") {
      useHuddleStore.getState().load(channelId);
    }
  }, [isActivityTimeline, channelId, connectionStatus]);

  const huddleTimeline = useMemo(
    () => getHuddleTimeline(messages, unreadBoundary, isActivityTimeline ? undefined : activeHuddleState),
    [messages, unreadBoundary, isActivityTimeline, activeHuddleState]
  );
  const flattenedItems = useMemo(() => {
    const { messages: huddleMessages, unreadBoundary: markerBoundary } = huddleTimeline;
    const flattened = [];
    let currentDate = null;
    let insertedUnreadMarker = false;

    const isOwnMessage = (m) =>
      Boolean(currentUserId && String(m?.authorId?._id || m?.authorId) === String(currentUserId));
    const isUnreadCandidate = (m) =>
      !isOwnMessage(m) && isChatUnreadMessage(channel, m, workspaceId || channel?.workspaceId);

    const lastReadIndex = markerBoundary
      ? huddleMessages.findIndex((m) => String(m._id) === String(markerBoundary))
      : -1;

    // Fallback boundary index when server had unreadCount > 0 without lastReadMessageId
    const fallbackSplitIndex =
      !markerBoundary && initialUnreadCount > 0 && huddleMessages.length > 0
        ? Math.max(0, huddleMessages.length - initialUnreadCount)
        : -1;

    const firstUnreadMsgIndex = (() => {
      if (initialUnreadCount <= 0) return -1;
      if (markerBoundary) {
        if (lastReadIndex !== -1) {
          for (let idx = lastReadIndex + 1; idx < huddleMessages.length; idx++) {
            if (isUnreadCandidate(huddleMessages[idx])) return idx;
          }
          return -1;
        }
        // Boundary message is not in currently loaded messages; if older history exists,
        // wait until pagination loads it instead of placing a fake divider at index 0.
        if (hasMore) return -1;
        return huddleMessages.findIndex((m) => isUnreadCandidate(m));
      }
      if (fallbackSplitIndex !== -1) {
        const othersCount = huddleMessages.filter((m) => isUnreadCandidate(m)).length;
        if (hasMore && othersCount < initialUnreadCount) {
          return -1;
        }
        for (let idx = fallbackSplitIndex; idx < huddleMessages.length; idx++) {
          if (isUnreadCandidate(huddleMessages[idx])) return idx;
        }
        return -1;
      }
      return -1;
    })();

    const computedUnreadCount = (() => {
      if (firstUnreadMsgIndex === -1 || initialUnreadCount <= 0) return 0;
      const unreadFromOthers = huddleMessages
        .slice(firstUnreadMsgIndex)
        .filter((m) => isUnreadCandidate(m)).length;
      if (unreadFromOthers === 0) return 0;
      return Math.max(unreadFromOthers, initialUnreadCount);
    })();

    if (computedUnreadCount > 0 && firstUnreadMsgIndex === 0) {
      flattened.push({
        isUnreadSeparator: true,
        _id: "unread-separator",
        unreadCount: computedUnreadCount,
      });
      insertedUnreadMarker = true;
    }

    for (let i = 0; i < huddleMessages.length; i++) {
      const msg = huddleMessages[i];
      const d = new Date(msg.createdAt);
      const label = formatDateLabel(d);

      let separatorJustInserted = false;

      if (label !== currentDate) {
        currentDate = label;
        flattened.push({
          isDateSeparator: true,
          date: label,
          _id: `date-${label}`,
        });
        separatorJustInserted = true;
      }

      const shouldInsertBeforeMsg =
        !insertedUnreadMarker &&
        computedUnreadCount > 0 &&
        firstUnreadMsgIndex > 0 &&
        i === firstUnreadMsgIndex;

      if (shouldInsertBeforeMsg) {
        flattened.push({
          isUnreadSeparator: true,
          _id: "unread-separator",
          unreadCount: computedUnreadCount,
        });
        insertedUnreadMarker = true;
        separatorJustInserted = true;
      }

      const prevMsg = i > 0 && !separatorJustInserted ? huddleMessages[i - 1] : null;
      const nextMsgRaw = i < huddleMessages.length - 1 ? huddleMessages[i + 1] : null;
      const nextWillHaveSeparator =
        nextMsgRaw &&
        (formatDateLabel(new Date(nextMsgRaw.createdAt)) !== label ||
          (!insertedUnreadMarker &&
            computedUnreadCount > 0 &&
            i + 1 === firstUnreadMsgIndex));
      const nextMsg = nextWillHaveSeparator ? null : nextMsgRaw;

      const prevAuthorId = prevMsg?.authorId?._id || prevMsg?.authorId;
      const currentAuthorId = msg.authorId?._id || msg.authorId;
      const nextAuthorId = nextMsg?.authorId?._id || nextMsg?.authorId;

      const sameAsPrev = !!(
        prevMsg &&
        prevAuthorId &&
        currentAuthorId &&
        prevAuthorId.toString() === currentAuthorId.toString() &&
        !isActivityMessage(msg) &&
        !isActivityMessage(prevMsg) &&
        new Date(msg.createdAt) - new Date(prevMsg.createdAt) < 300000
      );

      const sameAsNext = !!(
        nextMsg &&
        nextAuthorId &&
        currentAuthorId &&
        nextAuthorId.toString() === currentAuthorId.toString() &&
        !isActivityMessage(msg) &&
        !isActivityMessage(nextMsg) &&
        new Date(nextMsg.createdAt) - new Date(msg.createdAt) < 300000
      );

      flattened.push({
        ...msg,
        isCompact: sameAsPrev,
        isLastInGroup: !sameAsNext,
      });
    }

    return flattened;
  }, [huddleTimeline, initialUnreadCount, currentUserId, hasMore, channel, workspaceId]);

  const unreadSeparatorIndex = useMemo(
    () => flattenedItems.findIndex((item) => item.isUnreadSeparator),
    [flattenedItems],
  );
  const hasUnreadSeparator = unreadSeparatorIndex !== -1;

  const localScrollerRef = useRef(null);
  const [scrollerNode, setScrollerNode] = useState(null);
  const [isUnreadDividerVisible, setIsUnreadDividerVisible] = useState(false);
  const [hasCheckedDividerVisibility, setHasCheckedDividerVisibility] = useState(false);
  const [unreadDirection, setUnreadDirection] = useState("above");
  const visibleRangeRef = useRef({ startIndex: -1, endIndex: -1 });
  const unreadIndexTrackingRef = useRef({ unreadSeparatorIndex: -1, virtuosoFirstItemIndex: 0 });

  const checkUnreadDividerVisibility = useCallback(() => {
    const scroller = localScrollerRef.current;
    if (!scroller || !hasUnreadSeparator || channelUnreadCount <= 0) {
      setIsUnreadDividerVisible(false);
      setUnreadDirection("above");
      setHasCheckedDividerVisibility(true);
      return;
    }
    const sepEl = scroller.querySelector('[data-message-id="unread-separator"]');
    if (!sepEl) {
      setIsUnreadDividerVisible(false);
      const { unreadSeparatorIndex: sepIdx, virtuosoFirstItemIndex: firstIdx } =
        unreadIndexTrackingRef.current;
      const { startIndex, endIndex } = visibleRangeRef.current;
      if (sepIdx >= 0 && startIndex >= 0 && endIndex >= 0) {
        const targetVirtuosoIdx = firstIdx + sepIdx;
        if (endIndex < targetVirtuosoIdx) {
          setUnreadDirection("below");
        } else if (startIndex > targetVirtuosoIdx) {
          setUnreadDirection("above");
        }
      }
      return;
    }
    const scrollerRect = scroller.getBoundingClientRect();
    const sepRect = sepEl.getBoundingClientRect();
    if (scrollerRect.height <= 0 || sepRect.height <= 0) {
      setIsUnreadDividerVisible(false);
      setHasCheckedDividerVisibility(true);
      return;
    }
    const visible = sepRect.top >= scrollerRect.top - 8 && sepRect.bottom <= scrollerRect.bottom + 8;
    setIsUnreadDividerVisible(visible);
    if (!visible) {
      if (sepRect.bottom > scrollerRect.bottom + 8) {
        setUnreadDirection("below");
      } else if (sepRect.top < scrollerRect.top - 8) {
        setUnreadDirection("above");
      }
    }
    setHasCheckedDividerVisibility(true);
  }, [hasUnreadSeparator, channelUnreadCount]);

  const handleRangeChanged = useCallback(
    (range) => {
      visibleRangeRef.current = range;
      checkUnreadDividerVisibility();
    },
    [checkUnreadDividerVisibility],
  );

  useLayoutEffect(() => {
    setHasCheckedDividerVisibility(false);
    const scroller = scrollerNode || localScrollerRef.current;
    if (!scroller || !hasUnreadSeparator || channelUnreadCount <= 0) {
      setIsUnreadDividerVisible(false);
      setHasCheckedDividerVisibility(true);
      return;
    }

    let intersectionObserver = null;
    let observedSepEl = null;

    const attachIntersection = () => {
      const sepEl = scroller.querySelector('[data-message-id="unread-separator"]');
      if (sepEl && sepEl !== observedSepEl) {
        intersectionObserver?.disconnect();
        observedSepEl = sepEl;
        if (typeof IntersectionObserver !== "undefined") {
          intersectionObserver = new IntersectionObserver(
            (entries) => {
              const entry = entries[0];
              if (!entry) return;
              const scrollerRect = scroller.getBoundingClientRect();
              const sepRect = entry.boundingClientRect;
              if (scrollerRect.height > 0 && sepRect.height > 0) {
                const isVisible =
                  entry.isIntersecting &&
                  sepRect.top >= scrollerRect.top - 8 &&
                  sepRect.bottom <= scrollerRect.bottom + 8;
                setIsUnreadDividerVisible(isVisible);
                if (!isVisible) {
                  if (sepRect.bottom > scrollerRect.bottom + 8) {
                    setUnreadDirection("below");
                  } else if (sepRect.top < scrollerRect.top - 8) {
                    setUnreadDirection("above");
                  }
                }
                setHasCheckedDividerVisibility(true);
              }
            },
            { root: scroller, threshold: 0.01 }
          );
          intersectionObserver.observe(sepEl);
        }
      } else if (!sepEl && observedSepEl) {
        intersectionObserver?.disconnect();
        observedSepEl = null;
        setIsUnreadDividerVisible(false);
        setHasCheckedDividerVisibility(true);
      }
      checkUnreadDividerVisibility();
    };

    // Run synchronously before paint if already mounted, and again after Virtuoso's initial frame
    attachIntersection();
    const rafId = requestAnimationFrame(() => {
      attachIntersection();
      setHasCheckedDividerVisibility(true);
    });
    const resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => checkUnreadDividerVisibility())
      : null;
    resizeObserver?.observe(scroller);

    const mutationObserver = typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => attachIntersection())
      : null;
    mutationObserver?.observe(scroller, { childList: true, subtree: true });

    return () => {
      cancelAnimationFrame(rafId);
      intersectionObserver?.disconnect();
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [checkUnreadDividerVisibility, flattenedItems, channelId, hasUnreadSeparator, channelUnreadCount, scrollerNode]);

  const {
    setScroller,
    showScrollBtn,
    scrollToLatest,
    scrollToUnreadDivider,
    isFollowingLatest,
    handleUserIntent,
    handleAtBottomStateChange,
    followOutput,
    handleStartReached,
    handleLayoutUpdate,
  } = useChatScrollManager({
    channelId,
    scrollKey,
    virtuosoRef,
    hasMore,
    isLoadingMessages,
    onLoadEarlier: loadMore,
    flattenedItems,
    hasUnreadSeparator,
    hasUnreadMessages: !isActivityTimeline && channelUnreadCount > 0,
    onAtBottomChange: handleAtBottomChange,
  });

  const handleScrollerRef = useCallback((element) => {
    if (localScrollerRef.current && localScrollerRef.current !== element) {
      localScrollerRef.current.removeEventListener("scroll", checkUnreadDividerVisibility);
    }
    localScrollerRef.current = element;
    setScrollerNode(element || null);
    if (element) {
      element.addEventListener("scroll", checkUnreadDividerVisibility, { passive: true });
    }
    setScroller(element);
  }, [setScroller, checkUnreadDividerVisibility]);

  const getFirstUnreadMessageId = useCallback((items, unreadIdx) => {
    if (unreadIdx == null || unreadIdx < 0) return null;
    for (let i = unreadIdx + 1; i < items.length; i++) {
      const candidate = items[i];
      if (candidate && !candidate.isDateSeparator && !candidate.isUnreadSeparator && candidate._id) {
        return candidate._id;
      }
    }
    return null;
  }, []);

  const triggerJumpToUnread = useCallback(async () => {
    if (isActivityTimeline || !channelId) return;
    hasNavigatedToUnreadRef.current = true;
    const unreadIndex = flattenedItems.findIndex((item) => item.isUnreadSeparator);
    if (unreadIndex !== -1) {
      pendingJumpToUnreadRef.current = false;
      const firstUnreadId = getFirstUnreadMessageId(flattenedItems, unreadIndex);
      scrollToUnreadDivider(unreadIndex, firstUnreadId);
      return;
    }
    if (!hasMore) return;
    pendingJumpToUnreadRef.current = true;
    const targetChannelId = channelId;
    const boundaryId = unreadBoundaryRef.current?.messageId;
    const targetUnreadCount = unreadBoundaryRef.current?.initialUnreadCount || channelUnreadCount || 0;
    for (let attempt = 0; attempt < 20; attempt++) {
      if (!pendingJumpToUnreadRef.current || activeChannelRef.current !== targetChannelId) return;
      const chatState = useChatStore.getState();
      const currentMessages = chatState.selectMessagesForChannel
        ? chatState.selectMessagesForChannel(targetChannelId)
        : (chatState.messagesByChannel?.[targetChannelId] || []);
      if (boundaryId && currentMessages.some((m) => String(m._id) === String(boundaryId))) {
        return;
      }
      if (!boundaryId && targetUnreadCount > 0) {
        const othersCount = currentMessages.filter(
          (m) => !(currentUserId && String(m?.authorId?._id || m?.authorId) === String(currentUserId)),
        ).length;
        if (othersCount >= targetUnreadCount) return;
      }
      const oldestId = currentMessages[0]?._id;
      if (!oldestId || !chatState.hasMore?.[targetChannelId]) {
        pendingJumpToUnreadRef.current = false;
        return;
      }
      await fetchMessages(targetChannelId, { cursor: oldestId, limit: 80 });
      const updatedChatState = useChatStore.getState();
      const updatedMessages = updatedChatState.selectMessagesForChannel
        ? updatedChatState.selectMessagesForChannel(targetChannelId)
        : (updatedChatState.messagesByChannel?.[targetChannelId] || []);
      if (updatedMessages[0]?._id === oldestId) {
        pendingJumpToUnreadRef.current = false;
        return;
      }
    }
    pendingJumpToUnreadRef.current = false;
  }, [isActivityTimeline, channelId, flattenedItems, getFirstUnreadMessageId, scrollToUnreadDivider, hasMore, channelUnreadCount, currentUserId, fetchMessages]);

  // Complete pending jump-to-unread once pagination loads the unread separator
  useEffect(() => {
    if (!pendingJumpToUnreadRef.current || isActivityTimeline) return;
    const unreadIndex = flattenedItems.findIndex((item) => item.isUnreadSeparator);
    if (unreadIndex !== -1) {
      pendingJumpToUnreadRef.current = false;
      const firstUnreadId = getFirstUnreadMessageId(flattenedItems, unreadIndex);
      scrollToUnreadDivider(unreadIndex, firstUnreadId);
    }
  }, [flattenedItems, isActivityTimeline, channelId, getFirstUnreadMessageId, scrollToUnreadDivider]);

  // Respond to explicit request to scroll to unread divider (from ChatHeader indicator)
  useEffect(() => {
    if (isActivityTimeline) return;
    if (scrollToUnreadRequest <= consumedScrollToUnreadRequestRef.current) return;
    consumedScrollToUnreadRequestRef.current = scrollToUnreadRequest;
    void triggerJumpToUnread();
  }, [isActivityTimeline, scrollToUnreadRequest, triggerJumpToUnread]);

  // Respond to explicit request to scroll to latest (e.g. newly sent message)
  useEffect(() => {
    if (scrollToLatestRequest <= consumedScrollToLatestRequestRef.current) return;
    consumedScrollToLatestRequestRef.current = scrollToLatestRequest;
    scrollToLatest("auto");
  }, [scrollToLatestRequest, scrollToLatest]);

  // ─── Maintain scroll position across prepends and content updates ────
  const currentFirstMessageId = messages[0]?._id;
  const currentMessageCount = messages.length;
  const prevMetricsRef = useRef({
    firstMessageId: currentFirstMessageId,
    messageCount: currentMessageCount,
  });

  useLayoutEffect(() => {
    const prev = prevMetricsRef.current;
    const isPrepended = Boolean(
      prev.firstMessageId &&
      currentFirstMessageId &&
      prev.firstMessageId !== currentFirstMessageId &&
      currentMessageCount > prev.messageCount
    );

    handleLayoutUpdate({ isPrepended });

    prevMetricsRef.current = {
      firstMessageId: currentFirstMessageId,
      messageCount: currentMessageCount,
    };
  }, [messages, currentFirstMessageId, currentMessageCount, handleLayoutUpdate]);

  // Mark channel as read on initial load/switch ONLY when actually following latest at bottom
  // OR when ALL unread messages (from divider down to latest) are simultaneously visible in the viewport.
  useEffect(() => {
    if (isActivityTimeline || !channelId || !hasFetchedUnreads) return;
    if (String(activeChannelId) !== String(channelId)) return;
    if (!isFollowingLatest()) return;
    const allUnreadsVisibleInViewport = hasUnreadSeparator && hasCheckedDividerVisibility && isUnreadDividerVisible;
    if ((channelUnreadCount > 0 || hasUnreadSeparator) && !allUnreadsVisibleInViewport) return;
    const latestMsg = messages[messages.length - 1];
    const latestMsgId = latestMsg && !latestMsg.pending ? latestMsg._id : null;
    if (!latestMsgId) return;
    const store = useChannelStore.getState();
    if ((store.unreads?.[channelId] || 0) > 0 || store.lastReadByChannel?.[channelId] !== latestMsgId) {
      hasMarkedReadThisVisitRef.current = true;
      markChannelAsRead(channelId, latestMsgId);
    }
  }, [
    isActivityTimeline,
    channelId,
    activeChannelId,
    hasFetchedUnreads,
    channelUnreadCount,
    hasUnreadSeparator,
    hasCheckedDividerVisibility,
    isUnreadDividerVisible,
    isFollowingLatest,
    messages,
    markChannelAsRead,
  ]);

  const initialTopMostItemIndex = useMemo(() => {
    if (flattenedItems.length === 0) return undefined;
    // Always open conversations at the latest message by default.
    // Unread navigation is a separate explicit user action via the header/floating indicator.
    return { index: flattenedItems.length - 1, align: "end" };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollKey, flattenedItems.length === 0]);

  const firstMessageId = messages[0]?._id ?? null;
  const virtuosoFirstItemIndex = useMemo(() => {
    const nextTracker = advanceMessageItemIndex(
      firstItemIndexTrackerRef.current,
      channelId,
      flattenedItems,
      firstMessageId,
    );
    firstItemIndexTrackerRef.current = nextTracker;
    return nextTracker.firstItemIndex;
  }, [channelId, firstMessageId, flattenedItems]);
  unreadIndexTrackingRef.current = { unreadSeparatorIndex, virtuosoFirstItemIndex };

  // ─── Auto-scroll to message when editing begins ─────────────────────────────
  useEffect(() => {
    if (!editingMessageId) {
      lastScrolledEditingId.current = null;
      return;
    }
    if (lastScrolledEditingId.current === editingMessageId || !virtuosoRef.current) return;
    const index = flattenedItems.findIndex((item) => item._id === editingMessageId);
    if (index === -1) return;
    lastScrolledEditingId.current = editingMessageId;

    virtuosoRef.current?.scrollToIndex({
      index,
      align: "center",
      behavior: "smooth",
    });
  }, [editingMessageId, flattenedItems]);

  // ─── Auto-scroll to message from deep-link (DownloadsModal folder navigation) ──
  useEffect(() => {
    const targetId = pendingMessageScroll || scrollToMessageId || highlightMessageId;
    if (!targetId) {
      lastScrolledHighlightId.current = null;
      return;
    }
    const index = flattenedItems.findIndex((item) => item._id === targetId);
    if (index === -1 || !virtuosoRef.current) return;

    if (lastScrolledHighlightId.current !== targetId || scrollToMessageId || pendingMessageScroll) {
      lastScrolledHighlightId.current = targetId;
      virtuosoRef.current.scrollToIndex({ index, align: "center", behavior: "smooth" });
    }
    if (scrollToMessageId) setScrollToMessageId(null);
    if (pendingMessageScroll || scrollToMessageId) setHighlightMessageId(targetId);
    if (pendingMessageScroll) {
      const pathWithoutMessage = location.pathname.split('/message/')[0];
      navigate(pathWithoutMessage, { replace: true });
      setPendingMessageScroll(null);
    }
  }, [pendingMessageScroll, scrollToMessageId, highlightMessageId, flattenedItems,
    setScrollToMessageId, setHighlightMessageId, location.pathname, navigate]);

  useEffect(() => {
    const targetId = scrollToMessageId || pendingMessageScroll;
    if (!targetId || flattenedItems.some((item) => item._id === targetId)) return;
    let cancelled = false;
    const loadTarget = async () => {
      for (let attempt = 0; attempt < 5 && !cancelled; attempt++) {
        const currentMessages = useChatStore.getState().messagesByChannel[channelId] || [];
        if (currentMessages.some((message) => message._id === targetId)) return;
        const oldestId = currentMessages[0]?._id;
        if (!oldestId || !useChatStore.getState().hasMore[channelId]) return;
        await fetchMessages(channelId, { cursor: oldestId, limit: 80 });
        if (useChatStore.getState().messagesByChannel[channelId]?.[0]?._id === oldestId) return;
      }
    };
    loadTarget();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollToMessageId, pendingMessageScroll, channelId, fetchMessages]);

  useEffect(() => {
    if (!highlightMessageId) return;
    const timeout = setTimeout(() => setHighlightMessageId(null), 4000);
    return () => clearTimeout(timeout);
  }, [highlightMessageId, setHighlightMessageId]);

  const isInitialLoad = isLoadingMessages && messages.length === 0;

  if (isInitialLoad) {
    return (
      <div className="flex-1 overflow-hidden" style={{ padding: "16px 20px" }}>
        {Array.from({ length: 6 }).map((_, i) => (
          <MessageSkeleton key={i} />
        ))}
      </div>
    );
  }

  if (!isLoadingMessages && messages.length === 0) {
    return (
      <div className="flex-1 overflow-hidden">
        <EmptyState isActivityTimeline={isActivityTimeline} onLoadEarlier={hasMore ? loadMore : undefined} />
      </div>
    );
  }

  // ─── Main render ───────────────────────────────────────────────────────
  return (
    <>
      <div
        className="flex-1 overflow-hidden relative"
        role="log"
        aria-label="Message list"
        aria-live="polite"
        style={{ minHeight: 0 }}
        onWheelCapture={handleUserIntent}
        onTouchMoveCapture={handleUserIntent}
        onKeyDownCapture={handleUserIntent}
      >
        <Virtuoso
          key={channelId}
          ref={virtuosoRef}
          scrollerRef={handleScrollerRef}
          data={flattenedItems}
          computeItemKey={getVirtuosoMessageKey}
          itemSize={measureMessageItem}
          skipAnimationFrameInResizeObserver
          className="w-full h-full"
          style={{ overflowAnchor: "auto", scrollBehavior: "auto" }}
          firstItemIndex={virtuosoFirstItemIndex}
          initialTopMostItemIndex={initialTopMostItemIndex}
          startReached={handleStartReached}
          rangeChanged={handleRangeChanged}
          alignToBottom={true}
          increaseViewportBy={{ top: 300, bottom: 150 }}
          followOutput={followOutput}
          atBottomThreshold={AT_BOTTOM_THRESHOLD}
          atBottomStateChange={handleAtBottomStateChange}
          context={{ isLoadingMessages }}
          components={LIST_COMPONENTS}
          itemContent={(index, item) => {
            if (item.isDateSeparator) {
              return (
                <div
                  data-message-id={item._id}
                  data-separator="true"
                  className="animate-fade-in chat-layout-grid"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    paddingTop: 12,
                    paddingBottom: 4,
                    gap: 12,
                  }}
                >
                  <div
                    style={{
                      flex: 1,
                      height: 1,
                      background: "var(--border-secondary)",
                    }}
                  />
                  <span
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color: "var(--text-muted)",
                      padding: "2px 10px",
                      background: "var(--bg-secondary)",
                      borderRadius: "var(--radius-full)",
                      border: "1px solid var(--border-secondary)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {item.date}
                  </span>
                  <div
                    style={{
                      flex: 1,
                      height: 1,
                      background: "var(--border-secondary)",
                    }}
                  />
                </div>
              );
            }

            if (isActivityMessage(item)) {
              return (
                <div
                  data-message-id={item._id}
                  className="chat-layout-grid"
                  style={{ paddingTop: 2, paddingBottom: 2 }}
                >
                  <AutoActivityMessage message={item} />
                </div>
              );
            }

            if (item.isUnreadSeparator) {
              return (
                <div
                  data-message-id={item._id}
                  data-separator="true"
                  className="animate-fade-in chat-layout-grid"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    paddingTop: 8,
                    paddingBottom: 4,
                    gap: 12,
                  }}
                >
                  <div
                    style={{
                      flex: 1,
                      height: 1,
                      background: "var(--status-error)",
                    }}
                  />
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      color: "var(--status-error)",
                      whiteSpace: "nowrap",
                      letterSpacing: "0.3px",
                    }}
                  >
                    New messages
                  </span>
                  <div
                    style={{
                      flex: 1,
                      height: 1,
                      background: "var(--status-error)",
                    }}
                  />
                </div>
              );
            }

            return (
              <div data-message-id={item._id}>
                <MessageItem
                  message={item}
                  isHighlighted={item._id === highlightMessageId}
                  compact={item.isCompact}
                  isLastInGroup={item.isLastInGroup}
                  onOpenThread={onOpenThread}
                  onOpenProfile={onOpenProfile}
                  onOpenFilePreview={onOpenFilePreview}
                  isDMChannel={isDMChannel}
                  onSaveMessage={onSaveMessage}
                  onForwardMessage={(msg, opts) => handleForwardSelected(msg, opts)}
                  isSelecting={isSelecting}
                  isSelected={selectedMessageIds.has(item._id)}
                  onSelectMessage={toggleSelectMessage}
                />
              </div>
            );
          }}
        />

        {/* Multi-selection toolbar */}
        {isSelecting && selectedMessageIds.size > 0 && (
          <div
            style={{
              position: "absolute", bottom: 56, left: "50%", transform: "translateX(-50%)",
              display: "flex", alignItems: "center", gap: 10,
              padding: "8px 16px", borderRadius: 12,
              background: "var(--bg-secondary, #1e1f24)",
              border: "1px solid rgba(255,255,255,0.1)",
              boxShadow: "0 8px 32px rgba(0,0,0,0.4)",
              zIndex: 20, whiteSpace: "nowrap",
            }}
          >
            <span style={{ fontSize: 13, fontWeight: 600, color: "var(--text-white)" }}>
              {selectedMessageIds.size} selected
            </span>
            <button
              onClick={() => handleForwardSelected(null)}
              style={{
                display: "flex", alignItems: "center", gap: 5,
                padding: "5px 12px", borderRadius: 8, border: "none",
                background: "var(--accent-primary, #5865f2)", color: "#fff",
                fontSize: 12, fontWeight: 600, cursor: "pointer",
              }}
            >
              <Forward size={13} /> Forward
            </button>
            <button
              onClick={clearSelection}
              style={{
                padding: "5px 12px", borderRadius: 8, border: "none",
                background: "rgba(255,255,255,0.08)", color: "var(--text-primary)",
                fontSize: 12, fontWeight: 500, cursor: "pointer",
              }}
            >
              Cancel
            </button>
          </div>
        )}

        {/* ── Slack-style floating unread pill ─────────────────────────── */}
        {!isActivityTimeline &&
          channelUnreadCount > 0 &&
          (!hasUnreadSeparator || (hasCheckedDividerVisibility && !isUnreadDividerVisible)) && (
          <div
            style={{
              position: "absolute",
              top: 10,
              left: "50%",
              transform: "translateX(-50%)",
              zIndex: 15,
              display: "inline-flex",
              alignItems: "center",
              borderRadius: "var(--radius-full, 9999px)",
              background: "#1264a3",
              color: "#ffffff",
              boxShadow: "0 4px 12px rgba(0, 0, 0, 0.24)",
              fontSize: 12.5,
              fontWeight: 600,
              lineHeight: 1.3,
              whiteSpace: "nowrap",
              overflow: "hidden",
            }}
          >
            <button
              type="button"
              onClick={() => {
                void triggerJumpToUnread();
              }}
              title="Jump to first unread message"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "5px 8px 5px 12px",
                border: "none",
                background: "transparent",
                color: "inherit",
                font: "inherit",
                cursor: "pointer",
              }}
            >
              {unreadDirection === "below" ? (
                <ArrowDown size={13} strokeWidth={2.5} data-testid="unread-pill-arrow-down" />
              ) : (
                <ArrowUp size={13} strokeWidth={2.5} data-testid="unread-pill-arrow-up" />
              )}
              <span>
                {channelUnreadCount === 1
                  ? "1 new message"
                  : `${channelUnreadCount} new messages`}
              </span>
            </button>
            <button
              type="button"
              aria-label="Mark as read"
              title="Mark as read"
              onClick={(e) => {
                e.stopPropagation();
                const latestMsg = messages[messages.length - 1];
                const latestMsgId = latestMsg && !latestMsg.pending ? latestMsg._id : null;
                hasMarkedReadThisVisitRef.current = true;
                markChannelAsRead(channelId, latestMsgId);
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "5px 10px 5px 4px",
                border: "none",
                background: "transparent",
                color: "rgba(255, 255, 255, 0.85)",
                cursor: "pointer",
              }}
            >
              <X size={13} strokeWidth={2.5} />
            </button>
          </div>
        )}

        {/* ── Scroll-to-bottom FAB ─────────────────────────────────────── */}
        {showScrollBtn && !editingMessageId && (
          <button
            aria-label="Scroll to latest message"
            title="Jump to latest"
            onClick={() => scrollToLatest("smooth")}
            style={{
              position: "absolute",
              bottom: 16,
              right: 20,
              width: 34,
              height: 34,
              borderRadius: "50%",
              background: "var(--bg-elevated, var(--bg-secondary))",
              border: "1px solid var(--border-primary)",
              boxShadow: "0 2px 8px rgba(0,0,0,0.25)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              color: "var(--text-secondary)",
              zIndex: 10,
            }}
          >
            <ChevronDown size={18} />
          </button>
        )}
      </div>

      {/* Forward Message Modal */}
      {forwardTarget && (
        <ForwardMessageModal
          message={forwardTarget.message || null}
          messages={forwardTarget.messages || null}
          attachmentFileIds={forwardTarget.attachmentFileIds || null}
          onClose={() => { setForwardTarget(null); clearSelection(); }}
          onForwardComplete={(destinationId) => {
            const channels = useChannelStore.getState().channels;
            const destChannel = channels.find(c => c._id === destinationId);
            const path = destChannel?.type === 'dm'
              ? getDMPath(workspaceId, destinationId)
              : getChannelPath(workspaceId, destinationId);
            useChannelStore.getState().setActiveChannel(destinationId);
            navigate(path);
            setForwardTarget(null);
            clearSelection();
          }}
        />
      )}
    </>
  );
}

// ─── Skeleton ─────────────────────────────────────────────────────────────────

function MessageSkeleton() {
  return (
    <div
      style={{ display: "flex", gap: 10, paddingTop: 6, paddingBottom: 6 }}
      className="animate-fade-in chat-layout-grid"
    >
      <div
        className="skeleton"
        style={{
          width: 36,
          height: 36,
          borderRadius: "var(--radius-lg)",
          flexShrink: 0,
        }}
      />
      <div style={{ flex: 1 }}>
        <div style={{ display: "flex", gap: 8, marginBottom: 6 }}>
          <div className="skeleton" style={{ width: 100, height: 14 }} />
          <div className="skeleton" style={{ width: 48, height: 14 }} />
        </div>
        <div
          className="skeleton"
          style={{ width: "70%", height: 14, marginBottom: 4 }}
        />
        <div className="skeleton" style={{ width: "45%", height: 14 }} />
      </div>
    </div>
  );
}

// ─── Empty state ──────────────────────────────────────────────────────────────

function EmptyState({ isActivityTimeline, onLoadEarlier }) {
  return (
    <div
      className="flex items-center justify-center h-full animate-fade-in"
      style={{ color: "var(--text-muted)" }}
    >
      <div className="text-center">
        <div
          style={{
            width: 56,
            height: 56,
            borderRadius: "var(--radius-xl)",
            background: "var(--bg-secondary)",
            border: "1px solid var(--border-secondary)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            margin: "0 auto 12px",
          }}
        >
          <MessageCircle size={24} style={{ color: "var(--text-muted)" }} />
        </div>
        <p
          style={{
            fontWeight: 600,
            color: "var(--text-secondary)",
            marginBottom: 4,
          }}
        >
          {isActivityTimeline ? "No project activity yet" : "No messages yet"}
        </p>
        {onLoadEarlier ? (
          <button type="button" className="btn btn-ghost mt-2" onClick={onLoadEarlier}>
            Load earlier {isActivityTimeline ? "activity" : "messages"}
          </button>
        ) : !isActivityTimeline && (
          <p style={{ fontSize: 13 }}>Start the conversation by sending a message below.</p>
        )}
      </div>
    </div>
  );
}

// ─── Date label helper ────────────────────────────────────────────────────────

function formatDateLabel(date) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const messageDay = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate()
  );
  const diff = today.getTime() - messageDay.getTime();
  const dayMs = 86400000;

  if (diff === 0) return "Today";
  if (diff === dayMs) return "Yesterday";
  
  const weekday = date.toLocaleDateString(undefined, { weekday: "long" });
  const month = date.toLocaleDateString(undefined, { month: "long" });
  
  const day = date.getDate();
  const s = ["th", "st", "nd", "rd"];
  const v = day % 100;
  const ordinal = day + (s[(v - 20) % 10] || s[v] || s[0]);
  
  const year = date.getFullYear() !== now.getFullYear() ? `, ${date.getFullYear()}` : "";

  return `${weekday}, ${month} ${ordinal}${year}`;
}
