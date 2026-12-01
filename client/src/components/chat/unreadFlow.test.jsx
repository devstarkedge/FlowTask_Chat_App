/* eslint-disable react/prop-types */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";

const { scrollToIndexMock, markReadApiMock, getUnreadApiMock } = vi.hoisted(() => ({
  scrollToIndexMock: vi.fn(),
  markReadApiMock: vi.fn(() => Promise.resolve({ data: { success: true } })),
  getUnreadApiMock: vi.fn(() => Promise.resolve({ data: { data: { unreads: [] } } })),
}));

vi.mock("react-router-dom", () => ({
  useLocation: () => ({ pathname: "/workspace/ws-1/channel/ch-a", state: null }),
  useNavigate: () => vi.fn(),
}));

vi.mock("react-virtuoso", async () => {
  const React = await import("react");
  return {
    Virtuoso: React.forwardRef(function MockVirtuoso(
      { data = [], itemContent, initialTopMostItemIndex, scrollerRef },
      ref,
    ) {
      const containerRef = React.useRef(null);
      React.useImperativeHandle(ref, () => ({
        scrollToIndex: scrollToIndexMock,
      }));
      React.useEffect(() => {
        if (scrollerRef && containerRef.current) {
          const el = containerRef.current;
          Object.defineProperty(el, "scrollHeight", { value: 2000, configurable: true });
          Object.defineProperty(el, "clientHeight", { value: 400, configurable: true });
          Object.defineProperty(el, "scrollTop", { value: 0, writable: true, configurable: true });
          scrollerRef(el);
          return () => scrollerRef(null);
        }
      }, [scrollerRef]);

      return (
        <div
          ref={containerRef}
          data-testid="mock-virtuoso"
          data-initial-index={initialTopMostItemIndex ? JSON.stringify(initialTopMostItemIndex) : ""}
        >
          {data.map((item, idx) => (
            <div key={item._id || idx} data-index={idx} data-item-id={item._id}>
              {itemContent(idx, item)}
            </div>
          ))}
        </div>
      );
    }),
  };
});

vi.mock("../../services/api", () => ({
  readReceiptAPI: {
    markRead: markReadApiMock,
    getUnread: getUnreadApiMock,
  },
  channelAPI: { list: vi.fn(), getMembers: vi.fn() },
  categoryAPI: { list: vi.fn(), getDepartments: vi.fn() },
  messageAPI: { list: vi.fn(() => Promise.resolve({ data: { data: { items: [], hasMore: false } } })) },
  dmAPI: { list: vi.fn() },
}));

vi.mock("../../services/socket", () => ({
  getSocket: () => ({ connected: true, emit: vi.fn() }),
  joinChannel: vi.fn(),
}));

vi.mock("./MessageItem", () => ({
  default: ({ message }) => <div data-testid={`msg-${message._id}`}>{message.content}</div>,
}));

vi.mock("./AutoActivityMessage", () => ({
  default: ({ message }) => <div data-testid={`activity-${message._id}`}>{message.content}</div>,
}));

vi.mock("./ForwardMessageModal", () => ({
  default: () => null,
}));

import MessageList from "./MessageList";
import { useChannelStore } from "../../stores/channelStore";
import { useChatStore } from "../../stores/chatStore";
import { useAuthStore } from "../../stores/authStore";
import { unreadManager } from "../../services/unreadManager";
import { conversationPresence } from "../../services/conversationPresence";
import { clearSavedScrollPositions } from "../../utils/chatScrollUtils";

function makeMessages(start, end, channelId = "ch-a", authorId = "user-2") {
  const baseTime = new Date("2026-11-30T10:00:00Z").getTime();
  const list = [];
  for (let i = start; i <= end; i++) {
    list.push({
      _id: `m${i}`,
      channelId,
      authorId: { _id: authorId, name: "Other User" },
      content: `Message ${i}`,
      createdAt: new Date(baseTime + i * 1000).toISOString(),
    });
  }
  return list;
}

describe("Slack-style Unread Messages Flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSavedScrollPositions();
    unreadManager._seenMessageIds.clear();
    unreadManager._serverCountedMessageIds.clear();
    conversationPresence.activeConversationId = "ch-a";
    conversationPresence.appFocused = true;
    conversationPresence.tabVisible = true;

    useAuthStore.setState({ user: { _id: "user-1", name: "Current User" } });
    useChannelStore.setState({
      channels: [
        { _id: "ch-a", name: "general", type: "channel" },
        { _id: "ch-b", name: "random", type: "channel" },
      ],
      activeChannelId: "ch-a",
      unreads: {},
      lastReadByChannel: {},
      _unreadSocketUpdatedAt: {},
      hasFetchedUnreads: true,
    });
    useChatStore.setState({
      messagesByChannel: {},
      hasMore: {},
      loadingMessagesByChannel: {},
      isLoadingMessages: false,
      scrollToLatestRequestByChannel: {},
      scrollToUnreadRequestByChannel: {},
    });
  });

  it("Scenario A & B: header unread pill and divider share exact first unread boundary (m11 after m10) and jump lands on it", () => {
    const msgs = makeMessages(1, 20, "ch-a");
    useChatStore.setState({
      messagesByChannel: { "ch-a": msgs },
      hasMore: { "ch-a": false },
    });
    useChannelStore.setState({
      activeChannelId: "ch-a",
      unreads: { "ch-a": 10 },
      lastReadByChannel: { "ch-a": "m10" },
      hasFetchedUnreads: true,
    });

    render(<MessageList messages={msgs} channelId="ch-a" />);

    // Floating unread pill shows 10 new messages
    const pillBtn = screen.getByTitle("Jump to first unread message");
    expect(pillBtn.textContent).toContain("10 new messages");

    // Unread separator is placed immediately before m11 (index 0 is date-Today, 1..10 are m1..m10, 11 is unread-separator, 12 is m11)
    const virtuoso = screen.getByTestId("mock-virtuoso");
    const items = Array.from(virtuoso.children);
    const sepIdx = items.findIndex((el) => el.getAttribute("data-item-id") === "unread-separator");
    expect(sepIdx).toBeGreaterThan(0);
    expect(items[sepIdx - 1].getAttribute("data-item-id")).toBe("m10");
    expect(items[sepIdx + 1].getAttribute("data-item-id")).toBe("m11");

    // Initial Virtuoso index ALWAYS opens at the latest message by default
    const initialIdx = JSON.parse(virtuoso.getAttribute("data-initial-index"));
    expect(initialIdx).toEqual({ index: items.length - 1, align: "end" });
    // Opening at latest must NOT automatically mark unreads as read
    expect(markReadApiMock).not.toHaveBeenCalled();
    expect(useChannelStore.getState().unreads["ch-a"]).toBe(10);

    // Clicking the header/floating unread indicator navigates to that exact unread separator
    scrollToIndexMock.mockClear();
    fireEvent.click(pillBtn);
    expect(scrollToIndexMock).toHaveBeenCalledWith({
      index: sepIdx,
      align: "start",
      offset: -48,
      behavior: "auto",
    });
    // Clicking the indicator alone must NOT clear unread state
    expect(markReadApiMock).not.toHaveBeenCalled();
    expect(useChannelStore.getState().unreads["ch-a"]).toBe(10);
  });

  it("Scenario B (not in DOM): paginates older messages until lastReadMessageId is loaded, then jumps to exact first unread message", async () => {
    const recentMsgs = makeMessages(41, 60, "ch-a");
    const olderMsgs = makeMessages(1, 40, "ch-a");

    const fetchMessagesMock = vi.fn(async (cid, opts) => {
      if (cid === "ch-a" && opts?.cursor === "m41") {
        useChatStore.setState((state) => ({
          messagesByChannel: {
            ...state.messagesByChannel,
            "ch-a": [...olderMsgs, ...recentMsgs],
          },
          hasMore: { ...state.hasMore, "ch-a": false },
        }));
      }
    });

    useChatStore.setState({
      messagesByChannel: { "ch-a": recentMsgs },
      hasMore: { "ch-a": true },
      fetchMessages: fetchMessagesMock,
    });
    useChannelStore.setState({
      activeChannelId: "ch-a",
      unreads: { "ch-a": 50 },
      lastReadByChannel: { "ch-a": "m10" },
      hasFetchedUnreads: true,
    });

    const Wrapper = () => {
      const msgs = useChatStore((s) => s.messagesByChannel["ch-a"] || []);
      return <MessageList messages={msgs} channelId="ch-a" />;
    };

    render(<Wrapper />);

    // Before pagination: m10 is not loaded, so no fake divider should appear before m41
    expect(screen.queryByText("New messages")).toBeNull();
    // Floating pill is still visible
    const pillBtn = screen.getByTitle("Jump to first unread message");
    expect(pillBtn.textContent).toContain("50 new messages");

    // Click jump to unread -> triggers pagination and then scrolls to exact unread separator before m11
    scrollToIndexMock.mockClear();
    fireEvent.click(pillBtn);

    await waitFor(() => {
      expect(fetchMessagesMock).toHaveBeenCalledWith("ch-a", { cursor: "m41", limit: 80 });
      expect(screen.getByText("New messages")).toBeTruthy();
    });

    const virtuoso = screen.getByTestId("mock-virtuoso");
    const items = Array.from(virtuoso.children);
    const sepIdx = items.findIndex((el) => el.getAttribute("data-item-id") === "unread-separator");
    expect(items[sepIdx - 1].getAttribute("data-item-id")).toBe("m10");
    expect(items[sepIdx + 1].getAttribute("data-item-id")).toBe("m11");

    await waitFor(() => {
      expect(scrollToIndexMock).toHaveBeenCalledWith({
        index: sepIdx,
        align: "start",
        offset: -48,
        behavior: "auto",
      });
    });
  });

  it("Scenario C & D: marking as read clears pill and divider; jump-to-latest stays separate", () => {
    const msgs = makeMessages(1, 20, "ch-a");
    useChatStore.setState({
      messagesByChannel: { "ch-a": msgs },
      hasMore: { "ch-a": false },
    });
    useChannelStore.setState({
      activeChannelId: "ch-a",
      unreads: { "ch-a": 5 },
      lastReadByChannel: { "ch-a": "m15" },
      hasFetchedUnreads: true,
    });

    const Wrapper = () => {
      const list = useChatStore((s) => s.messagesByChannel["ch-a"] || []);
      return <MessageList messages={list} channelId="ch-a" />;
    };
    render(<Wrapper />);

    expect(screen.getByText("New messages")).toBeTruthy();
    const markReadBtn = screen.getByTitle("Mark as read");
    fireEvent.click(markReadBtn);

    expect(useChannelStore.getState().unreads["ch-a"]).toBe(0);
    expect(useChannelStore.getState().lastReadByChannel["ch-a"]).toBe("m20");
    expect(screen.queryByText("New messages")).toBeNull();
    expect(screen.queryByTitle("Jump to first unread message")).toBeNull();
  });

  it("Scenario E: UNREAD_UPDATED before message:create does not double-count, and stale fetchUnreads does not overwrite local read", async () => {
    conversationPresence.setActive("ch-b", "channel");
    useChannelStore.setState({ activeChannelId: "ch-b" });

    // Server emits UNREAD_UPDATED before message:create for m21
    unreadManager.handleUnreadUpdate({
      channelId: "ch-a",
      unreadCount: 1,
      lastReadMessageId: "m20",
      messageId: "m21",
    });
    expect(useChannelStore.getState().unreads["ch-a"]).toBe(1);

    // Delayed message:create for m21 arrives
    unreadManager.handleMessageReceived({
      _id: "m21",
      channelId: "ch-a",
      authorId: "user-2",
      content: "Hello",
    });
    expect(useChannelStore.getState().unreads["ch-a"]).toBe(1);

    // Stale fetchUnreads started before autoMarkAsRead must not overwrite unreadCount=0
    let resolveFetch;
    getUnreadApiMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFetch = resolve; }),
    );
    const fetchPromise = useChannelStore.getState().fetchUnreads();

    await act(async () => {
      await unreadManager.autoMarkAsRead("ch-a", "m21");
    });
    expect(useChannelStore.getState().unreads["ch-a"]).toBe(0);

    resolveFetch({
      data: {
        data: {
          unreads: [{ channelId: "ch-a", unreadCount: 5, lastReadMessageId: "m16" }],
        },
      },
    });
    await fetchPromise;

    expect(useChannelStore.getState().unreads["ch-a"]).toBe(0);
    expect(useChannelStore.getState().lastReadByChannel["ch-a"]).toBe("m21");
  });

  it("Scenario F: Mandatory two-account flow (10 + 5 = 15 unreads) opens at latest, preserves unreads, and jumps to first unread on click", () => {
    const msgs = makeMessages(1, 20, "ch-a");
    useChatStore.setState({
      messagesByChannel: { "ch-a": msgs },
      hasMore: { "ch-a": false },
    });
    // Account B read up to m5, then Account A sent 10 + 5 = 15 messages (m6..m20)
    useChannelStore.setState({
      activeChannelId: "ch-a",
      unreads: { "ch-a": 15 },
      lastReadByChannel: { "ch-a": "m5" },
      hasFetchedUnreads: true,
    });

    render(<MessageList messages={msgs} channelId="ch-a" />);

    const virtuoso = screen.getByTestId("mock-virtuoso");
    const items = Array.from(virtuoso.children);

    // 1. Opens at latest message (m20)
    const initialIdx = JSON.parse(virtuoso.getAttribute("data-initial-index"));
    expect(initialIdx).toEqual({ index: items.length - 1, align: "end" });

    // 2. Unread pill shows 15 new messages and remains visible
    const pillBtn = screen.getByTitle("Jump to first unread message");
    expect(pillBtn.textContent).toContain("15 new messages");
    expect(markReadApiMock).not.toHaveBeenCalled();
    expect(useChannelStore.getState().unreads["ch-a"]).toBe(15);

    // 3. New message m21 arrives while positioned at latest -> increments to 16, does NOT wipe unreads
    act(() => {
      unreadManager.handleMessageReceived({
        _id: "m21",
        channelId: "ch-a",
        authorId: "user-2",
        content: "Message 21",
      });
    });
    expect(useChannelStore.getState().unreads["ch-a"]).toBe(16);
    expect(markReadApiMock).not.toHaveBeenCalled();

    // 4. Server UNREAD_UPDATED arrives while positioned at latest with existing unreads -> preserved
    act(() => {
      unreadManager.handleUnreadUpdate({
        channelId: "ch-a",
        unreadCount: 16,
        lastReadMessageId: "m5",
        messageId: "m21",
      });
    });
    expect(useChannelStore.getState().unreads["ch-a"]).toBe(16);

    // 5. Clicking unread pill jumps to unread separator before m6 without clearing unreads
    const sepIdx = items.findIndex((el) => el.getAttribute("data-item-id") === "unread-separator");
    expect(items[sepIdx - 1].getAttribute("data-item-id")).toBe("m5");
    expect(items[sepIdx + 1].getAttribute("data-item-id")).toBe("m6");

    scrollToIndexMock.mockClear();
    fireEvent.click(pillBtn);
    expect(scrollToIndexMock).toHaveBeenCalledWith({
      index: sepIdx,
      align: "start",
      offset: -48,
      behavior: "auto",
    });
    expect(markReadApiMock).not.toHaveBeenCalled();
    expect(useChannelStore.getState().unreads["ch-a"]).toBe(16);
  });

  it("Scenario G: stays at unread position when new messages arrive and only jumps to latest on explicit click", () => {
    const msgs = makeMessages(1, 20, "ch-a");
    useChatStore.setState({
      messagesByChannel: { "ch-a": msgs },
      hasMore: { "ch-a": false },
    });
    useChannelStore.setState({
      activeChannelId: "ch-a",
      unreads: { "ch-a": 15 },
      lastReadByChannel: { "ch-a": "m5" },
      hasFetchedUnreads: true,
    });

    const Wrapper = () => {
      const list = useChatStore((s) => s.messagesByChannel["ch-a"] || []);
      return <MessageList messages={list} channelId="ch-a" />;
    };
    render(<Wrapper />);

    const pillBtn = screen.getByTitle("Jump to first unread message");
    scrollToIndexMock.mockClear();
    fireEvent.click(pillBtn);

    expect(scrollToIndexMock).toHaveBeenCalledTimes(1);
    expect(scrollToIndexMock).not.toHaveBeenCalledWith(expect.objectContaining({ index: "LAST" }));

    // Jump-to-latest button should now be visible
    const jumpLatestBtn = screen.getByTitle("Jump to latest");
    expect(jumpLatestBtn).toBeTruthy();

    // New message arrives while user is reading unread messages -> must NOT scroll to latest
    scrollToIndexMock.mockClear();
    act(() => {
      const nextMsgs = [...useChatStore.getState().messagesByChannel["ch-a"], ...makeMessages(21, 21, "ch-a")];
      useChatStore.setState({ messagesByChannel: { "ch-a": nextMsgs } });
    });
    expect(scrollToIndexMock).not.toHaveBeenCalledWith(expect.objectContaining({ index: "LAST" }));
    expect(screen.getByTitle("Jump to latest")).toBeTruthy();

    // Explicit click on Jump to Latest -> scrolls to LAST without clearing unread state
    fireEvent.click(screen.getByTitle("Jump to latest"));
    expect(scrollToIndexMock).toHaveBeenCalledWith({
      index: "LAST",
      align: "end",
      behavior: "smooth",
    });
    expect(useChannelStore.getState().unreads["ch-a"]).toBe(15);
  });

  it("Scenario H: hides pill & marks read when all unreads fit in panel, keeps pill & unreads when divider is above viewport, and ignores cards", async () => {
    // 1. Cards (activity/system/bot) must NOT increment unread count
    conversationPresence.setActive("ch-b", "channel");
    useChannelStore.setState({ activeChannelId: "ch-b", unreads: { "ch-a": 0 } });
    act(() => {
      unreadManager.handleMessageReceived({
        _id: "card-1",
        channelId: "ch-a",
        authorId: "user-2",
        contentType: "activity",
        activityMeta: { type: "task_created" },
        content: "Task created",
      });
    });
    expect(useChannelStore.getState().unreads["ch-a"]).toBe(0);

    // 2. When divider is above viewport (outside panel), pill shows and unread state is preserved
    const msgs = makeMessages(1, 5, "ch-a");
    useChatStore.setState({
      messagesByChannel: { "ch-a": msgs },
      hasMore: { "ch-a": false },
    });
    useChannelStore.setState({
      activeChannelId: "ch-a",
      unreads: { "ch-a": 2 },
      lastReadByChannel: { "ch-a": "m3" },
      hasFetchedUnreads: true,
    });

    const originalGetBCR = HTMLElement.prototype.getBoundingClientRect;
    let sepTop = -100;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.getAttribute("data-message-id") === "unread-separator") {
        return { top: sepTop, bottom: sepTop + 24, height: 24, left: 0, right: 300, width: 300 };
      }
      if (this.querySelector && this.querySelector('[data-message-id="unread-separator"]')) {
        return { top: 0, bottom: 400, height: 400, left: 0, right: 300, width: 300 };
      }
      return { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0 };
    };

    try {
      const { unmount } = render(<MessageList messages={msgs} channelId="ch-a" />);

      await waitFor(() => {
        expect(screen.getByTitle("Jump to first unread message")).toBeTruthy();
      });
      expect(markReadApiMock).not.toHaveBeenCalled();
      unmount();

      // 3. When divider + all unreads fit inside viewport (top=220 inside 0..400), pill hides & marks read
      sepTop = 220;
      render(<MessageList messages={msgs} channelId="ch-a" />);

      await waitFor(() => {
        expect(screen.queryByTitle("Jump to first unread message")).toBeNull();
        expect(markReadApiMock).toHaveBeenCalledWith("ch-a", "m5");
      });
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetBCR;
    }
  });
});
