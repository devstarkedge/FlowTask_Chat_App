import {getHuddleTimeline} from '../../features/huddle/utils/huddleTimeline';
import HuddlePanel from '../../components/HuddlePanel';
import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { scale, verticalScale, moderateScale } from '../../utils/responsive';
import useResponsive from '../../hooks/useResponsive';
import { useWindowDimensions } from 'react-native';
import { useChannels } from '../../hooks/queries/useChannels';
import { useChannelMembers } from '../../hooks/queries/useChannelMembers';
import { queryClient } from '../../queries/queryClient';
import { queryKeys } from '../../queries/queryKeys';
import { useWorkspaceMembers } from '../../hooks/queries/useWorkspaceMembers';
import { useMessages, useSendMessage, useEditMessage, useDeleteMessage } from '../../hooks/queries/useMessages';
import { resolveMessageSender } from '../../utils/senderUtils';

import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  Keyboard,
  Platform,
  ActivityIndicator,
  Dimensions,
  Alert,
  Image,
  Linking,
  ScrollView,
  Modal,
  AppState,
  FlatList,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import { useShallow } from 'zustand/react/shallow';
import ChatMessageItem from "../../components/ChatMessageItem";
import { messagesFromPages } from '../../utils/messageTimeline';
import { useChatStore } from "../../stores/chatStore";
import { useChatStore as useReceiptsStore } from "../../chat/store";
import { useNotificationStore } from "../../stores/notificationStore";
import { useAuthStore } from "../../stores/authStore";
import { useChannelStore } from "../../stores/channelStore";
import { useThemeStore } from "../../stores/themeStore";
import { useLaterStore } from "../../stores/laterStore";
import { laterAPI, pinsAPI, messageAPI, threadAPI, channelAPI } from "../../services/api";
import { emitTyping, getSocket } from "../../services/socket";
import { messageTimeline, supportsProjectActivity, hasReadReceipt } from "../../utils/projectActivity";
import { AppAvatar, AppScreen, HeaderBackButton, MobileFileCard } from "../../components/common";
import KeyboardAwareContainer from "../../components/common/KeyboardAwareContainer";
import RichText from "../../components/RichText";
import ReactionBar from "../../components/ReactionBar";
import MediaPickerSheet from "../../components/MediaPickerSheet";
import GifPickerModal from "../../components/GifPickerModal";
import MessageActionSheet from "../../components/MessageActionSheet";
import ForwardMessageModal from "../../components/ForwardMessageModal";
import EmojiPickerModal from "../../components/EmojiPickerModal";
import ReminderModal from "../../components/ReminderModal";
import AudioMessagePlayer from "../../components/AudioMessagePlayer";
import VideoMessagePlayer from "../../components/VideoMessagePlayer";
import { Hash, MoreVertical, Users, Search, Pin, Lock, Volume2, ClipboardList, FileText, Folder, Settings, Trash2, LogOut, Activity, Headphones } from "lucide-react-native";
import { useHuddleStore } from "../../stores/huddleStore";
import { useHuddleUiStore } from "../../stores/huddleUiStore";
import EditChannelModal from "../../components/EditChannelModal";
import { getChannelPermissions } from "../../utils/channelOrigin";
import { getErrorStatus, isCanceledError, isChannelAccessDeniedError } from "../../utils/channelAccess";
import SearchBar from "../../components/SearchBar";
import MessageComposer from "../../components/MessageComposer";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { usePreferencesStore } from '../../stores/preferencesStore';
import { formatMessageTime } from '../../utils/dateUtils';
import logger from '../../utils/logger';
import ENV from '../../config/environment';
import { normalizeMediaUrl, getMessageAttachments } from '../../utils/mediaUtils';
import { resolveReplyToSenderName, resolveMessageSenderName, resolveReplyToContent, resolveReplyToAttachment, hasValidReplyTo } from '../../utils/replyUtils';
import MessageStatusTicks from '../../components/MessageStatusTicks';
import MessageInfoModal from '../../components/MessageInfoModal';
import GifRenderer from '../../components/GifRenderer';
import Toast from 'react-native-toast-message';
import { useScheduledStore } from '../../stores/scheduledStore';
// ─── Helpers ─────────────────────────────────────────────────────────────────



const isSameDay = (d1, d2) => {
  const a = new Date(d1);
  const b = new Date(d2);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
};

const formatDateSeparator = (dateStr) => {
  const date = new Date(dateStr);
  const now = new Date();
  if (isSameDay(date, now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (isSameDay(date, yesterday)) return "Yesterday";
  return date.toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
};







const EMPTY_ARRAY = [];

// ─── ChatScreen ──────────────────────────────────────────────────────────────

const ChatScreen = ({ route, navigation }) => {
  const { channelId, channelName, initialTab, activityOnly = false, canvasId: deepLinkCanvasId, messageId: targetMessageId } = route.params || {};
  const { isTablet, isDesktop, width } = useResponsive();
  const maxBubbleWidth = isTablet || isDesktop || width > 600 ? 580 : '85%';

  const [headerHeight, setHeaderHeight] = useState(56);

  // KeyboardAwareContainer owns the bottom inset on both platforms.
  // AppScreen must NOT consume 'bottom' edge — that would double-apply the inset.
  // bottomSafeContext=false → KAC always pads by insets.bottom when keyboard is closed,
  // and by keyboardHeight when keyboard is open (correct for all 3 Android nav modes).
  const keyboardProps = {
    disablePadding: false,
    bottomSafeContext: false,
  };
  const appScreenEdges = ['top', 'left', 'right'];

  // Granular store subscriptions — prevent unnecessary re-renders
  const {
    data: messagesData,
    isLoading: isLoadingMessages,
    isFetchingNextPage,
    hasNextPage: channelHasMore,
    fetchNextPage,       // load older messages (pagination)
    refetch: refetchMessages, // force a fresh first-page load
  } = useMessages(channelId);
  // pages[0] = latest messages (oldest-to-newest within page).
  // pages[N] are older pages. Reversing the pages array before flattening
  // yields a consistent oldest-to-newest chronological order across all pages.
  const activeHuddleState = useHuddleStore((s) => s.byChannel[channelId]);
  const messages = useMemo(
    () => getHuddleTimeline(messagesFromPages(messagesData?.pages), undefined, activeHuddleState).messages,
    [messagesData?.pages, activeHuddleState]
  );
  const { mutateAsync: sendMessage } = useSendMessage();
  const { mutateAsync: editMessage } = useEditMessage();
  const { mutateAsync: deleteMessage } = useDeleteMessage();
  const savedMessageIds = useLaterStore((s) => s.savedMessageIds);
  const {
    addReaction,
    removeReaction,
  } = useChatStore(
    useShallow((s) => ({
      addReaction: s.addReaction,
      removeReaction: s.removeReaction,
    }))
  );
  const user = useAuthStore(useShallow((s) => s.user));
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const activeWorkspace = useWorkspaceStore((s) => s.activeWorkspace);
  const deleteChannel = useChannelStore((s) => s.deleteChannel);
  const { data: channels = EMPTY_ARRAY } = useChannels(activeWorkspaceId);
  const knownChannelInWorkspace = useMemo(
    () => channels.some((ch) => String(ch._id) === String(channelId)),
    [channels, channelId]
  );
  const [channelAccessState, setChannelAccessState] = useState('checking');
  useEffect(() => {
    setChannelAccessState(messagesData?.pages?.length > 0 ? 'granted' : 'checking');
  }, [channelId, activeWorkspaceId]);
  useEffect(() => {
    if (messagesData?.pages?.length > 0 && channelAccessState === 'checking') {
      setChannelAccessState('granted');
    }
  }, [messagesData?.pages?.length, channelAccessState]);
  const { data: channelMembers = EMPTY_ARRAY, error: channelMembersError } = useChannelMembers(channelId, {
    enabled: Boolean(channelId && activeWorkspaceId) && (knownChannelInWorkspace || channelAccessState === 'granted'),
  });
  const markAsRead = useChannelStore((s) => s.markAsRead);
  const { colors } = useThemeStore(useShallow((s) => ({ colors: s.colors })));
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { data: workspaceMembers = EMPTY_ARRAY } = useWorkspaceMembers(activeWorkspaceId);
  const toggleSaveMessage = useLaterStore((s) => s.toggleSaveMessage);
  const isMessageSaved = useLaterStore((s) => s.isMessageSaved);

  useEffect(() => {
    if (channelMembersError) {
      if (isChannelAccessDeniedError(channelMembersError) || isCanceledError(channelMembersError)) return;
      logger.error('Failed to load channel members:', channelMembersError);
      Toast.show({ type: 'error', text1: 'Unable to load channel members', text2: channelMembersError.userMessage || channelMembersError.message });
    }
  }, [channelMembersError]);

  const [text, setText] = useState("");
  const [showOptions, setShowOptions] = useState(false);
  const [showEditChannelModal, setShowEditChannelModal] = useState(false);
  const [showSearch, setShowSearch] = useState(!!route.params?.searchQuery);
  const [searchQuery, setSearchQuery] = useState(route.params?.searchQuery || "");
  const [searchResults, setSearchResults] = useState([]);
  const [currentMatch, setCurrentMatch] = useState(0);
  const [emojiPickerTarget, setEmojiPickerTarget] = useState(null); // messageId or null
  const [replyingTo, setReplyingTo] = useState(null); // message object or null
  const [editingMessage, setEditingMessage] = useState(null); // message object or null
  const [reminderTarget, setReminderTarget] = useState(null); // messageId or null
  const [actionMenuTarget, setActionMenuTarget] = useState(null); // message object or null
  const [actionAttachmentTarget, setActionAttachmentTarget] = useState(null); // attachment object or null
  const [forwardTarget, setForwardTarget] = useState(null);
  const [scrolledToMessageId, setScrolledToMessageId] = useState(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState(null);
  const [jumpToMessageId, setJumpToMessageId] = useState(null);
  const [messageInfoTarget, setMessageInfoTarget] = useState(null);

  // Auto-scroll refs
  const isAtBottomRef = useRef(true);
  const pendingAutoScroll = useRef(false);
  const isAutoScrolling = useRef(false);
  const autoScrollTimeout = useRef(null);
  const lastMessageIdRef = useRef(null);

  // Smart automatic scrolling on new messages
  useEffect(() => {
    if (messages.length === 0) {
      lastMessageIdRef.current = null;
      return;
    }

    const latestMessage = messages[messages.length - 1];
    const latestMessageId = latestMessage?.tempId || latestMessage?.clientMessageId || latestMessage?._id;

    if (latestMessageId && lastMessageIdRef.current !== latestMessageId) {
      const oldLastId = lastMessageIdRef.current;
      lastMessageIdRef.current = latestMessageId;

      // Don't auto-scroll on initial load
      if (oldLastId !== null) {
        const isMe = latestMessage.authorId?._id === user?._id || latestMessage.authorId === user?._id || pendingAutoScroll.current;

        if (isMe || isAtBottomRef.current) {
          pendingAutoScroll.current = false;
          isAutoScrolling.current = true;
          requestAnimationFrame(() => {
            flatListRef.current?.scrollToOffset({ offset: 0, animated: true });
            if (autoScrollTimeout.current) clearTimeout(autoScrollTimeout.current);
            autoScrollTimeout.current = setTimeout(() => {
              isAutoScrolling.current = false;
            }, 400);
          });
        }
      }
    }
  }, [messages, user?._id]);

  // Synchronize channel preview with the actual latest message currently loaded in the chat screen
  useEffect(() => {
    if (channelId && messages.length > 0 && activeWorkspaceId) {
      // Find the chronologically latest message by checking timestamps/createdAt
      let latestMsg = messages[0];
      for (let i = 1; i < messages.length; i++) {
        if (new Date(messages[i].createdAt) > new Date(latestMsg.createdAt)) {
          latestMsg = messages[i];
        }
      }

      if (latestMsg) {
        let preview = "";
        if (latestMsg.isDeleted) {
          preview = "This message was deleted";
        } else {
          const rawText = (latestMsg.content || '').replace(/<[^>]*>/g, '').trim();
          preview = rawText.length > 80 ? rawText.substring(0, 80) + '\u2026' : rawText;
        }
        const timestamp = latestMsg.createdAt;

        const channelStore = useChannelStore.getState();
        const cachedChannels = queryClient.getQueryData(queryKeys.channels(activeWorkspaceId));
        if (Array.isArray(cachedChannels)) {
          const channel = cachedChannels.find(c => (c._id?.toString ? c._id.toString() : c._id) === channelId);
          if (channel) {
            const currentLastMessageAt = channel.lastMessageAt;
            // Only update if the timestamp is different or preview is different
            if (channel.lastMessagePreview !== preview || currentLastMessageAt !== timestamp) {
              channelStore.updateChannel(channelId, {
                lastMessageAt: timestamp,
                lastMessagePreview: preview
              });
            }
          }
        }
      }
    }
  }, [messages, channelId, activeWorkspaceId, queryClient]);

  // ─── Message Info handler ─────────────────────────────────────────────
  const handleMessageInfo = useCallback((message) => {
    setMessageInfoTarget(message);
  }, []);

   

    
   
  
  // Thread deep-link from Activity/Notifications: auto-navigate to ThreadDetail
  // once messages are loaded. Extract threadId + highlightedMessageId from route.
  const threadId = route.params?.threadId;
  const highlightedMessageIdFromParam = route.params?.highlightedMessageId;
  const hasAutoNavigatedThread = useRef(false);

  // Redirection: if initialTab param is 'canvas', navigate directly to CanvasList screen
  useEffect(() => {
    if (initialTab === 'canvas') {
      navigation.navigate("CanvasList", { channelId, channelName });
    }
  }, [initialTab, channelId, channelName]);

  // Reset hasAutoNavigatedThread when threadId changes
  useEffect(() => {
    hasAutoNavigatedThread.current = false;
  }, [threadId]);

  // Thread deep-link auto-navigation: wait for messages to load, then navigate to ThreadDetail
  useEffect(() => {
    if (!threadId) return;
    if (hasAutoNavigatedThread.current) return;
    if (isLoadingMessages) return;

    const loadThreadAndNavigate = async () => {
      hasAutoNavigatedThread.current = true;
      let rootMessage = messages.find(m => m._id === threadId);

      if (!rootMessage) {
        try {
          const { data } = await messageAPI.get(threadId);
          rootMessage = data?.data?.message || data?.data;
        } catch (err) {
          // Fallback: If 404, it might be a Thread document ID from a notification payload.
          try {
            const { data: threadRes } = await threadAPI.getThread(threadId);
            const resolvedRootId = threadRes?.data?.thread?.rootMessageId;
            // threadAPI might also return rootMessage data directly in some cases
            if (resolvedRootId && typeof resolvedRootId === 'string') {
              const { data: rootMsgRes } = await messageAPI.get(resolvedRootId);
              rootMessage = rootMsgRes?.data?.message || rootMsgRes?.data;
            } else if (resolvedRootId && typeof resolvedRootId === 'object') {
              rootMessage = resolvedRootId;
            }
          } catch (err2) {
            console.error('Failed to fetch thread root message fallback:', err2);
          }
        }
      }

      if (!rootMessage) {
        navigation.navigate('ThreadDetail', {
          rootMessageId: threadId,
          channelId,
          channelName: channelName || route.params?.channelName || '',
          rootContent: '',
          rootHtmlContent: '',
          replyCount: 0,
          rootAuthor: null,
          highlightedMessageId: highlightedMessageIdFromParam || null,
        });
        return;
      }

      navigation.navigate('ThreadDetail', {
        rootMessageId: threadId,
        channelId,
        channelName: channelName || route.params?.channelName || '',
        rootContent: rootMessage.content || '',
        rootHtmlContent: rootMessage.htmlContent || '',
        rootAttachments: rootMessage.attachments || rootMessage.files || undefined,
        rootContentType: rootMessage.contentType || rootMessage.type,
        rootGifMeta: rootMessage.gifMeta || undefined,
        rootAudioMeta: rootMessage.audioMeta || undefined,
        rootVideoMeta: rootMessage.videoMeta || undefined,
        replyCount: rootMessage.replyCount || 0,
        rootAuthor: resolveMessageSender(rootMessage),
        rootCreatedAt: rootMessage.createdAt,
        highlightedMessageId: highlightedMessageIdFromParam || null,
      });
    };

    loadThreadAndNavigate();
  }, [threadId, isLoadingMessages, messages, channelId, channelName, navigation, highlightedMessageIdFromParam, route.params]);

  const channel = useMemo(
    () => channels.find((ch) => String(ch._id) === String(channelId)),
    [channels, channelId]
  );

  const readReceipts = useReceiptsStore((s) => s.readReceipts);
  const addReadReceipt = useReceiptsStore((s) => s.addReadReceipt);
  const isHuddleActive = Boolean(activeHuddleState?.huddle);
  const connectionStatus = useChatStore((s) => s.connectionStatus);
  useEffect(() => {
    if (channelId && connectionStatus === 'connected') {
      useHuddleStore.getState().load(channelId);
    }
  }, [channelId, connectionStatus]);
  const [activeTab, setActiveTab] = useState(activityOnly || initialTab === 'activity' ? 'activity' : 'messages');

  useEffect(() => {
    setActiveTab(activityOnly || initialTab === 'activity' ? 'activity' : 'messages');
  }, [channelId, initialTab, activityOnly]);

  const showProjectActivity = useMemo(
    () => supportsProjectActivity(channel, activeWorkspaceId),
    [channel, activeWorkspaceId]
  );

  const rootMessages = useMemo(
    // Thread replies (messages with threadId set) belong exclusively in the
    // Thread Details screen. Filter them out here as a client-side safety net
    // in case any slip through the socket or API layer filtering.
    () => messages.filter((m) => !m.threadId),
    [messages]
  );

  const { activityMessages, conversationMessages } = useMemo(() => {
    if (!showProjectActivity) {
      return { activityMessages: [], conversationMessages: rootMessages };
    }
    const tabs = { activity: [], messages: [] };
    for (const msg of rootMessages) {
      tabs[messageTimeline(channel, msg, activeWorkspaceId)].push(msg);
    }
    return { activityMessages: tabs.activity, conversationMessages: tabs.messages };
  }, [channel, rootMessages, showProjectActivity, activeWorkspaceId]);

  const unreadActivityCount = useMemo(() => {
    if (!showProjectActivity || !user?._id) return 0;
    return activityMessages.reduce(
      (count, msg) => count + (hasReadReceipt(msg, readReceipts, user._id) ? 0 : 1),
      0
    );
  }, [activityMessages, user?._id, readReceipts, showProjectActivity]);

  const targetTimeline = useMemo(() => {
    const targetId = jumpToMessageId || targetMessageId;
    if (!targetId || !showProjectActivity) return null;
    if (activityMessages.some((m) => String(m._id) === String(targetId))) return 'activity';
    if (conversationMessages.some((m) => String(m._id) === String(targetId))) return 'messages';
    return null;
  }, [jumpToMessageId, targetMessageId, showProjectActivity, activityMessages, conversationMessages]);

  useEffect(() => {
    if (targetTimeline) setActiveTab(targetTimeline);
  }, [targetTimeline]);

  const visibleTab = targetTimeline || (activeTab === 'activity' && !showProjectActivity ? 'messages' : activeTab);

  const displayedMessages = useMemo(
    () => [...(visibleTab === 'activity' ? activityMessages : conversationMessages)].reverse(),
    [visibleTab, activityMessages, conversationMessages]
  );

  // Scrolling and highlighting target message from Later Panel / reply taps
  useEffect(() => {
    const targetId = jumpToMessageId || targetMessageId;
    if (!targetId || displayedMessages.length === 0) return;
    if (scrolledToMessageId && String(scrolledToMessageId) === String(targetId) && !jumpToMessageId) {
      return;
    }

    const index = displayedMessages.findIndex(
      (m) => String(m._id) === String(targetId)
    );
    if (index === -1) return;

    setScrolledToMessageId(targetId);
    setHighlightedMessageId(String(targetId));

    const scroll = () => {
      try {
        flatListRef.current?.scrollToIndex({
          index,
          animated: true,
          viewPosition: 0.4,
        });
      } catch (_) {
        // ignore; onScrollToIndexFailed will retry
      }
    };

    requestAnimationFrame(scroll);
    setTimeout(scroll, 150);
    setTimeout(scroll, 400);

    setTimeout(() => {
      setHighlightedMessageId((current) =>
        String(current) === String(targetId) ? null : current
      );
      setJumpToMessageId((current) =>
        current && String(current) === String(targetId) ? null : current
      );
    }, 2800);
  }, [targetMessageId, jumpToMessageId, displayedMessages, scrolledToMessageId]);

  // Memoize derived values to prevent re-render loops
  const typingUsers = useChatStore(useShallow((s) => {
    const cid = channelId != null ? String(channelId) : null;
    const selfId = user?._id != null ? String(user._id) : null;
    const typingData = (cid && s.typingByChannel[cid]) || {};
    return Object.entries(typingData)
      .filter(([id]) => id !== selfId)
      .map(([, name]) => name);
  }));

  // Full user objects from useChannelMembers — has avatar, name, onlineStatus
  const channelMembersArr = Array.isArray(channelMembers) ? channelMembers : [];

  const memberCount = useMemo(
    () => channelMembersArr.length || channel?.members?.length || 0,
    [channelMembersArr.length, channel?.members?.length]
  );
  const onlineCount = useMemo(
    () => channelMembers.filter((m) => m.onlineStatus === "online").length,
    [channelMembers]
  );

  const isDM = channel?.type === "dm";
  const isSystem = channel?.type === "system";
  const isPrivate =
    channel?.visibility === "private" || channel?.type === "private";

  const { isCustom: isCustomChannel, canEditChannel, canDeleteChannel, canLeaveChannel } = useMemo(
    () => getChannelPermissions({ channel, members: channelMembersArr, user, activeWorkspace }),
    [channel, channelMembersArr, user, activeWorkspace]
  );

  const handleLeaveCurrentChannel = useCallback(() => {
    const label = channel?.name || channelName || "this channel";
    Alert.alert(
      "Leave Channel",
      `Are you sure you want to leave #${label}? You will not receive any further messages unless you are re-invited.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Leave",
          style: "destructive",
          onPress: async () => {
            try {
              await channelAPI.leave(channelId);
              useChannelStore.getState().removeChannel(channelId);
              Toast.show({ type: "success", text1: `Left #${label}` });
              navigation.navigate("Main");
            } catch (err) {
              const msg = err.response?.data?.error?.message || err.response?.data?.message || "Failed to leave channel.";
              Alert.alert("Error", msg);
            }
          },
        },
      ]
    );
  }, [channel?.name, channelName, channelId, navigation]);

  const handleDeleteCurrentChannel = useCallback(() => {
    const label = channel?.name || channelName || "this channel";
    Alert.alert(
      "Delete channel",
      `Are you sure you want to delete #${label}? The channel and all its membership associations will be permanently removed. This action cannot be undone.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete Channel",
          style: "destructive",
          onPress: async () => {
            try {
              await deleteChannel(channelId);
              navigation.navigate("Main");
            } catch (err) {
              logger.error("Failed to delete channel:", err);
            }
          },
        },
      ]
    );
  }, [channel?.name, channelName, deleteChannel, channelId, navigation]);

  useEffect(() => {
    const socket = getSocket();
    if (!socket || !channelId) return;
    const onRemoved = ({ channelId: removedId } = {}) => {
      if (removedId && String(removedId) === String(channelId)) {
        navigation.navigate("Main");
      }
    };
    socket.on("channel:deleted", onRemoved);
    socket.on("channel:removed", onRemoved);
    return () => {
      socket.off("channel:deleted", onRemoved);
      socket.off("channel:removed", onRemoved);
    };
  }, [channelId, navigation]);

  // Build dmUser from membersByChannel (full user objects with avatar/name/onlineStatus)
  // Fallback to channel-level decorated fields (server sets name & avatar on DM channels)
  const dmUser = useMemo(() => {
    if (!isDM) return null;
    // Try membersByChannel first — has full user data including avatar
    const other = channelMembers.find((m) => m._id !== user?._id);
    const base = other ?? {
      _id: channel?.dmRecipientId,
      name: channel?.name || channelName,
      avatar: channel?.avatar || null,
      onlineStatus: channel?.onlineStatus || 'offline',
    };
    // Merge live onlineStatus from workspaceStore so presence socket events
    // are reflected in the header avatar immediately without a full member refetch.
    const recipientId = base._id;
    const liveMember = recipientId
      ? workspaceMembers.find(
          (m) => m._id === recipientId || m.userId?._id === recipientId
        )
      : null;
    const liveStatus =
      liveMember?.onlineStatus ?? liveMember?.userId?.onlineStatus;
    return liveStatus ? { ...base, onlineStatus: liveStatus } : base;
  }, [isDM, channelMembers, channel, user, channelName, workspaceMembers]);

  const [isStarred, setIsStarred] = useState(false);



  const channelNameToShow = useMemo(() => {
    if (isDM && dmUser) return dmUser.name;
    return channel?.name || channelName || 'Channel';
  }, [channel, channelName, isDM, dmUser]);

  const flatListRef = useRef(null);
  const { height } = useWindowDimensions();

  useEffect(() => {
    let cancelled = false;
    const initData = async () => {
      if (!channelId) return;

      // Ensure we are in the channel socket room for typing + live messages.
      // fetchChannels joins all rooms, but that can race with opening a chat.
      const socket = getSocket();
      if (socket?.connected) {
        socket.emit('channel:join', String(channelId));
      }

      // refetchMessages() invalidates the cache and fetches the LATEST page fresh.
      // DO NOT call fetchNextPage(channelId) here — fetchNextPage ignores its argument
      // and loads the *next older* page using the stored cursor, meaning the latest
      // messages are never re-fetched and the chat stays stale.
      try {
        if (!activeWorkspaceId) return;
        const queryState = queryClient.getQueryState(queryKeys.messages(channelId));
        const hasCachedPages = (queryState?.data?.pages?.length || 0) > 0 && !queryState?.data?._historyIncomplete;
        const isStale = !queryState || queryState.isInvalidated || (Date.now() - (queryState.dataUpdatedAt || 0) > 30 * 1000);
        if (hasCachedPages && !isStale) {
          setChannelAccessState('granted');
          return;
        }
        const result = await refetchMessages();
        const fetchErr = result?.error;
        if (cancelled) return;
        if (!fetchErr) {
          setChannelAccessState('granted');
          return;
        }
        if (isCanceledError(fetchErr)) return;
        const status = getErrorStatus(fetchErr);
        if (status === 403 || status === 404) {
          const currentUser = useAuthStore.getState().user;
          if (status === 403 && currentUser?._id) {
            try {
              await channelAPI.addMember(channelId, currentUser._id);
              if (cancelled) return;
              setChannelAccessState('granted');
              Toast.show({ type: 'success', text1: `Joined ${channelName || 'channel'}` });
              await refetchMessages();
              queryClient.invalidateQueries({ queryKey: queryKeys.channels(activeWorkspaceId) });
              queryClient.invalidateQueries({ queryKey: queryKeys.channelMembers(channelId) });
              return;
            } catch (joinErr) {
              if (cancelled) return;
              if (!isChannelAccessDeniedError(joinErr)) {
                logger.error('Failed to auto-join channel:', joinErr);
              }
            }
          }
          setChannelAccessState('denied');
          if (status === 404 || fetchErr?.response?.data?.error?.message === 'Channel not found') {
            useChannelStore.getState().removeChannel(channelId);
          }
          Toast.show({ type: 'info', text1: 'Channel unavailable', text2: 'You no longer have access to this channel.' });
          if (navigation.canGoBack()) navigation.goBack(); else navigation.navigate('Main');
          return;
        }
        logger.error('Failed to load channel messages:', fetchErr);
      } catch (err) {
        if (!cancelled && !isCanceledError(err)) {
          logger.error('Failed to load channel messages:', err);
        }
      }
    };
    initData().catch((err) => {
      if (!cancelled) logger.error('Failed to initialize channel:', err);
    });
    return () => { cancelled = true; };
  }, [channelId, channelName, activeWorkspaceId, refetchMessages, markAsRead, navigation]);

  // Track active conversation for unread/push/receipts parity with web
  useEffect(() => {
    if (!channelId) return;

    // Reset any in-progress edit or reply when switching conversations.
    // Do NOT clear `text` here — MessageComposer restores the per-conversation draft
    // (or clears the composer if none exists) in its own channelId effect.
    setEditingMessage(null);
    setReplyingTo(null);

    const { conversationPresence } = require('../../services/conversationPresence');
    const setActiveChannel = useChannelStore.getState().setActiveChannel;
    const currentChannels = queryClient.getQueryData(queryKeys.channels(useWorkspaceStore.getState().activeWorkspaceId)) || [];
    const channel = currentChannels.find(
      (ch) => String(ch._id) === String(channelId)
    );
    const type = channel?.type === 'dm' ? 'dm' : 'channel';

    const activatePresence = () => {
      setActiveChannel(channelId, { skipMarkRead: true });
      conversationPresence.setActive(channelId, type);
    };
    const deactivatePresence = () => {
      conversationPresence.clearActive();
      // Only clear store activeChannel if it still points at this screen's channel
      const current = useChannelStore.getState().activeChannelId;
      if (current != null && String(current) === String(channelId)) {
        useChannelStore.setState({ activeChannelId: null });
      }
    };

    activatePresence();
    const unsubFocus = navigation?.addListener?.('focus', activatePresence);
    const unsubBlur = navigation?.addListener?.('blur', deactivatePresence);

    return () => {
      unsubFocus?.();
      unsubBlur?.();
      deactivatePresence();
    };
  }, [channelId, navigation]);

  const readReceiptTrackerRef = useRef({ channelId: null, messageIds: new Set() });
  useEffect(() => {
    if (readReceiptTrackerRef.current.channelId !== channelId) {
      readReceiptTrackerRef.current = { channelId, messageIds: new Set() };
    }
    if (!channelId || channelAccessState !== 'granted' || !user?._id) return;
    if (AppState.currentState !== 'active') return;

    if (visibleTab === 'messages') {
      markAsRead(channelId);
    }

    const socket = getSocket();
    if (!socket || !socket.connected) return;

    const markedIds = readReceiptTrackerRef.current.messageIds;
    const rawVisibleMessages = visibleTab === 'activity' ? activityMessages : conversationMessages;
    for (const msg of rawVisibleMessages) {
      const messageId = msg?._id;
      const authorId = typeof msg?.authorId === 'object' ? msg.authorId?._id : msg?.authorId;
      if (!messageId || !authorId || String(authorId) === String(user._id) || markedIds.has(String(messageId))) {
        continue;
      }
      if (visibleTab === 'activity' && hasReadReceipt(msg, readReceipts, user._id)) {
        markedIds.add(String(messageId));
        continue;
      }
      socket.emit('message:read', { messageId, channelId });
      markedIds.add(String(messageId));
      useNotificationStore.getState().syncReadState({ messageId });
      if (visibleTab === 'activity') {
        addReadReceipt(messageId, { userId: user._id, readAt: new Date().toISOString() });
      }
    }
  }, [channelId, channelAccessState, visibleTab, activityMessages, conversationMessages, user?._id, readReceipts, addReadReceipt, markAsRead]);

  // Debounced search — avoid re-running on every displayedMessages change
  const searchTimeoutRef = useRef(null);
  useEffect(() => {
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    if (!searchQuery) {
      setSearchResults([]);
      setCurrentMatch(0);
      return;
    }
    searchTimeoutRef.current = setTimeout(() => {
      const q = searchQuery.trim().toLowerCase();
      if (!q) { setSearchResults([]); setCurrentMatch(0); return; }
      const matches = [];
      displayedMessages.forEach((m, idx) => {
        const textToSearch = m?.content || m?.htmlContent || '';
        if (typeof textToSearch === 'string' && textToSearch.toLowerCase().includes(q)) {
          matches.push(idx);
        }
      });
      setSearchResults(matches);
      setCurrentMatch(0);
      if (matches.length > 0) {
        setTimeout(() => scrollToIndex(matches[0]), 80);
      }
    }, 200); // 200ms debounce
    return () => { if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current); };
  }, [searchQuery]); // eslint-disable-line react-hooks/exhaustive-deps

  const createScheduledMessage = useScheduledStore(state => state.createScheduledMessage);

  const handleSchedule = useCallback(async (channelId, payload) => {
    try {
      await createScheduledMessage(channelId, payload);
      Toast.show({ type: 'success', text1: 'Message scheduled successfully.' });
    } catch (err) {
      Toast.show({ type: 'error', text1: 'Failed to schedule message.' });
    }
  }, [createScheduledMessage]);



  const scrollToIndex = (index) => {
    if (!flatListRef.current || index == null) return;
    try {
      flatListRef.current.scrollToIndex({
        index,
        animated: true,
        viewPosition: 0.5,
      });
    } catch (err) {
      const approxItemHeight = 80;
      flatListRef.current.scrollToOffset({
        offset: index * approxItemHeight,
        animated: true,
      });
    }
  };

  const goToNextMatch = () => {
    if (!searchResults.length) return;
    const next = (currentMatch + 1) % searchResults.length;
    setCurrentMatch(next);
    scrollToIndex(searchResults[next]);
  };

  const goToPrevMatch = () => {
    if (!searchResults.length) return;
    const prev =
      (currentMatch - 1 + searchResults.length) % searchResults.length;
    setCurrentMatch(prev);
    scrollToIndex(searchResults[prev]);
  };

  // ─── Long-Press Context Menu ──────────────────────────────────────────────
  const showMessageActions = useCallback(
    (item, attachment = null) => {
      setActionMenuTarget(item);
      setActionAttachmentTarget(attachment);
    },
    []
  );

  // ─── Render: Date Separator ───────────────────────────────────────────────
  const renderDateSeparator = useCallback((dateStr) => (
    <View style={styles.dateSeparatorContainer} key={`date-${dateStr}`}>
      <View style={[styles.dateSeparatorLine, { backgroundColor: colors.border }]} />
      <Text style={[styles.dateSeparatorText, { color: colors.textSecondary }]}>
        {formatDateSeparator(dateStr)}
      </Text>
      <View style={[styles.dateSeparatorLine, { backgroundColor: colors.border }]} />
    </View>
  ), [styles, colors.border, colors.textSecondary]);

  const displayedMessagesRef = useRef(displayedMessages);
  displayedMessagesRef.current = displayedMessages;

  const messageById = useMemo(() => {
    const map = new Map();
    for (const m of displayedMessages) {
      if (m?._id != null) map.set(String(m._id), m);
    }
    return map;
  }, [displayedMessages]);
  const messageByIdRef = useRef(messageById);
  messageByIdRef.current = messageById;

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const channelHasMoreRef = useRef(channelHasMore);
  channelHasMoreRef.current = channelHasMore;
  const fetchNextPageRef = useRef(fetchNextPage);
  fetchNextPageRef.current = fetchNextPage;

  const searchStateRef = useRef({ highlightedMessageId, searchQuery, searchResults, currentMatch });
  searchStateRef.current = { highlightedMessageId, searchQuery, searchResults, currentMatch };

  const handleReplyPreviewPress = useCallback(async (parentId) => {
    if (!parentId) return;
    const targetId = String(parentId);

    // Always highlight intent immediately
    setHighlightedMessageId(targetId);
    setScrolledToMessageId(null); // allow re-jump to same message
    setJumpToMessageId(targetId);

    // Check whether the target is already in the TanStack Query cache
    const findIndex = () => {
      const list = [...messagesRef.current].reverse(); // displayedMessages order
      return list.findIndex((m) => String(m._id) === targetId);
    };

    let index = findIndex();
    if (index !== -1) return; // effect will scroll

    // Page older history until we find it (or give up)
    let attempts = 0;
    while (attempts < 12) {
      if (!channelHasMoreRef.current || messagesRef.current.length === 0) break;
      try {
        await fetchNextPageRef.current(); // loads the next older page (no args needed)
      } catch (_) {
        break;
      }
      attempts += 1;
      index = findIndex();
      if (index !== -1) break;
    }
    // jumpToMessageId + displayedMessages update will trigger scroll effect
  }, [channelId]);

  const renderMessage = useCallback(({ item, index, extraData }) => {
    const currentMessages = displayedMessagesRef.current;
    const prevItem = currentMessages[index + 1];
    const nextItem = currentMessages[index - 1];
    const activeSearch = extraData || searchStateRef.current;

    const parentId = hasValidReplyTo(item.replyTo, item.parentMessageId)
      ? (item.replyTo?.messageId || item.parentMessageId)
      : null;
    const replyParent = parentId != null ? messageByIdRef.current.get(String(parentId)) || null : null;

    return (
      <ChatMessageItem
        item={item}
        prevItem={prevItem}
        nextItem={nextItem}
        replyParent={replyParent}
        user={user}
        colors={colors}
        styles={styles}
        searchQuery={activeSearch.searchQuery}
        searchResults={activeSearch.searchResults}
        currentMatch={activeSearch.currentMatch}
        index={index}
        highlightedMessageId={activeSearch.highlightedMessageId}
        channelMembers={channelMembers}
        channelId={channelId}
        channelName={channelName}
        maxBubbleWidth={maxBubbleWidth}
        showMessageActions={showMessageActions}
        addReaction={addReaction}
        removeReaction={removeReaction}
        setEmojiPickerTarget={setEmojiPickerTarget}
        navigation={navigation}
        renderDateSeparator={renderDateSeparator}
        onReplyPreviewPress={handleReplyPreviewPress}
      />
    );
  }, [
    user, colors, styles, channelMembers, channelId, channelName,
    maxBubbleWidth, showMessageActions, addReaction, removeReaction,
    setEmojiPickerTarget, navigation, renderDateSeparator, handleReplyPreviewPress,
  ]);

  const handleListScroll = useCallback((e) => {
    // Inverted list: offset 0 is the bottom
    const offsetY = e.nativeEvent.contentOffset.y;
    // Increased threshold to tolerate layout shifts
    if (!isAutoScrolling.current) {
      isAtBottomRef.current = offsetY <= 300;
    }
  }, []);

  const handleListContentSizeChange = useCallback(() => {
    // Don't fight reply-jump navigation by snapping back to bottom
    if (jumpToMessageId) return;
    if (pendingAutoScroll.current) {
      isAutoScrolling.current = true;
      flatListRef.current?.scrollToOffset({ offset: 0, animated: true });
      pendingAutoScroll.current = false;

      if (autoScrollTimeout.current) clearTimeout(autoScrollTimeout.current);
      autoScrollTimeout.current = setTimeout(() => {
        isAutoScrolling.current = false;
      }, 400);
    }
  }, [jumpToMessageId]);

  const handleListEndReached = useCallback(() => {
    // fetchNextPage() uses the stored nextCursor (oldest message _id of the last
    // fetched page) to load the next batch of older messages. No args needed.
    if (channelHasMore && !isLoadingMessages && !isFetchingNextPage) {
      fetchNextPage();
    }
  }, [channelHasMore, isLoadingMessages, isFetchingNextPage, fetchNextPage]);

  const handleScrollToIndexFailed = useCallback((info) => {
    const approx = Math.max(0, (info.averageItemLength || 72) * info.index);
    flatListRef.current?.scrollToOffset({ offset: approx, animated: true });
    setTimeout(() => {
      try {
        flatListRef.current?.scrollToIndex({
          index: info.index,
          animated: true,
          viewPosition: 0.4,
        });
      } catch (e) {
        // Ignore if it still fails
      }
    }, 250);
  }, []);

  const flatListContentStyle = useMemo(
    () => [styles.messageList, { flexGrow: 1 }],
    [styles.messageList]
  );

  const listFooterComponent = useMemo(
    () =>
      (isLoadingMessages || isFetchingNextPage) ? (
        <ActivityIndicator
          style={{ margin: moderateScale(10) }}
          color={colors.primary}
        />
      ) : null,
    [isLoadingMessages, isFetchingNextPage, colors.primary]
  );

  const flatListExtraData = useMemo(
    () => ({ highlightedMessageId, searchQuery, searchResults, currentMatch, colors }),
    [highlightedMessageId, searchQuery, searchResults, currentMatch, colors]
  );
  const messageKeyExtractor = useCallback(
    (item, index) => String(item._id || item.tempId || item.clientMessageId || `missing-message-${index}`),
    []
  );

  return (
    <AppScreen 
      style={[styles.container, { backgroundColor: colors.background }]} 
      edges={appScreenEdges}
    > 
      <View style={{ flex: 1 }}>


      {/* Custom Header */}
      <View
        style={[styles.header, { borderBottomColor: 'transparent' }]}
        onLayout={(e) => setHeaderHeight(e.nativeEvent.layout.height)}
      >
        <HeaderBackButton onPress={() => navigation.goBack()} />

        <TouchableOpacity 
          style={[styles.headerCenter, { backgroundColor: colors.card }]}
          disabled={activityOnly}
          onPress={() => navigation.navigate("ChannelDetails", { channelId, channelName, memberCount })}
        >
          <View style={styles.headerPillContent}>
            {isDM ? (
              <AppAvatar
                user={dmUser || { name: channelName }}
                size={36}
                showStatus={true}
              />
            ) : channel?.flowTaskRef?.entityType === "attendance_department" ? (
              <ClipboardList size={20} color={colors.textSecondary} />
            ) : isSystem ? (
              <Volume2 size={20} color={colors.textSecondary} />
            ) : isPrivate ? (
              <Lock size={20} color={colors.textSecondary} />
            ) : (
              <Hash size={20} color={colors.textSecondary} />
            )}
             <Text
              style={[styles.headerTitle, { color: colors.textPrimary, flex: 1 }]}
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              {channelNameToShow}
            </Text>
          </View>
          {!isDM && (
            <View style={styles.headerSubtitle}>
              {activityOnly ? (
                <Text style={[styles.memberCount, { color: colors.textSecondary }]}>
                  Activity
                </Text>
              ) : (
                <>
                  <Text style={[styles.memberCount, { color: colors.textSecondary }]}>
                    {memberCount} Members
                  </Text>
                  <>
                    <Text style={[styles.memberCount, { color: colors.textSecondary }]}> • </Text>
                    <Text style={[styles.memberCount, { color: colors.textSecondary }]}>
                      {1 + (channel?.canvasTabs?.length || 0)} Tab
                    </Text>
                  </>
                </>
              )}
            </View>
          )}

        </TouchableOpacity>

        <View style={styles.headerActions}>
          {/* Phone and Video icons commented out per user request */}
          {/* {isDM && (
            <>
              <TouchableOpacity style={[styles.headerActionButton, { backgroundColor: colors.card }]}>
                <Phone size={20} color={colors.textSecondary} />
              </TouchableOpacity>
              <TouchableOpacity style={[styles.headerActionButton, { backgroundColor: colors.card }]}>
                <Video size={20} color={colors.textSecondary} />
              </TouchableOpacity>
            </>
          )} */}
          {!activityOnly && (
            <TouchableOpacity
              style={[styles.headerActionButton, { backgroundColor: colors.card }]}
              onPress={() => setShowOptions(!showOptions)}
            >
              <MoreVertical size={20} color={colors.textPrimary} />
            </TouchableOpacity>
          )}
        </View>
      </View>

      {/* Options Menu */}
      {showOptions && (
        <>
          <TouchableOpacity
            activeOpacity={1}
            style={[StyleSheet.absoluteFill, { zIndex: 999, backgroundColor: 'rgba(0, 0, 0, 0.2)'}]}
            onPress={() => setShowOptions(false)}
          />
          <View
            style={[
              styles.optionsMenuCard,
              {
                backgroundColor: colors.background,
                shadowColor: '#000',
                shadowOffset: { width: 0, height: 8 },
                shadowOpacity: 0.12,
                shadowRadius: 24,
                elevation: 10,
                top: headerHeight + verticalScale(8),
              },
            ]}
          >
           
            {/* Options List */}
            <View style={styles.cardOptionsList}>
              <TouchableOpacity
                style={[styles.cardOptionItem, { backgroundColor: colors.backgroundSecondary }]}
                onPress={() => {
                setShowOptions(false);
                navigation.navigate("ChannelDetails", {
                  channelId,
                  channelName,
                  memberCount,
                });
              }}
              >
                <View style={styles.cardOptionLeft}>
                   <Users size={18} color={colors.textSecondary} />
                  <Text style={[styles.cardOptionText, { color: colors.textPrimary, fontWeight: '600' }]}>
                   {isDM ? "Conversation Details" : "Channel Info"}
                  </Text>
                </View>
              </TouchableOpacity>

              <TouchableOpacity
                testID="chat-options-huddles"
                style={styles.cardOptionItem}
                onPress={() => {
                  setShowOptions(false);
                  useHuddleUiStore.getState().openPanel({ channelId, label: 'Huddle' });
                }}
              >
                <View style={styles.cardOptionLeft}>
                  <Headphones size={20} color={isHuddleActive ? '#00856b' : colors.textPrimary} />
                  <Text style={[styles.cardOptionText, { color: isHuddleActive ? '#00856b' : colors.textPrimary }]}>
                    {isHuddleActive ? "Huddle active" : "Huddles"}
                  </Text>
                </View>
                {isHuddleActive && (
                  <View
                    style={{
                      width: scale(8),
                      height: scale(8),
                      borderRadius: scale(4),
                      backgroundColor: '#10b981',
                    }}
                  />
                )}
              </TouchableOpacity>

              {!isDM && showProjectActivity && (
                <TouchableOpacity
                  testID="chat-options-activity"
                  style={styles.cardOptionItem}
                  onPress={() => {
                    setShowOptions(false);
                    navigation.navigate("ChannelActivity", {
                      channelId,
                      channelName: channelNameToShow,
                    });
                  }}
                >
                  <View style={styles.cardOptionLeft}>
                    <Activity size={20} color={colors.textPrimary} />
                    <Text style={[styles.cardOptionText, { color: colors.textPrimary }]}>
                      Activity
                    </Text>
                  </View>
                  {unreadActivityCount > 0 && (
                    <View style={[styles.tabBadge, { backgroundColor: colors.primary }]}>
                      <Text style={[styles.tabBadgeText, { color: colors.textOnPrimary || '#FFFFFF' }]}>
                        {unreadActivityCount > 99 ? '99+' : unreadActivityCount}
                      </Text>
                    </View>
                  )}
                </TouchableOpacity>
              )}

              <TouchableOpacity
                style={styles.cardOptionItem}
                onPress={() => {
                  setShowOptions(false);
                  navigation.navigate("Files", { channelId, channelName });
                }}
              >
                <View style={styles.cardOptionLeft}>
                  <Folder  size={20} color={colors.textPrimary} />
                  <Text style={[styles.cardOptionText, { color: colors.textPrimary }]}>
                    Files 
                  </Text>
                </View>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.cardOptionItem}
                onPress={() => {
                  setShowOptions(false);
                  navigation.navigate("CanvasList", { channelId, channelName });
                }}
              >
                <View style={styles.cardOptionLeft}>
                  <FileText size={20} color={colors.textPrimary} />
                  <Text style={[styles.cardOptionText, { color: colors.textPrimary }]}>
                    Canvas
                  </Text>
                </View>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.cardOptionItem}
                onPress={() => {
                setShowOptions(false);
                navigation.navigate('ChannelSearch', { 
                  channelId, 
                  channelName: channelNameToShow, 
                  isPrivate 
                });
              }}
              >
                <View style={styles.cardOptionLeft}>
                  <Search size={20} color={colors.textPrimary} />
                  <Text style={[styles.cardOptionText, { color: colors.textPrimary }]}>
                    Search
                  </Text>
                </View>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.cardOptionItem}
                onPress={() => {
                  setShowOptions(false);
                  navigation.navigate('PinnedMessages', { channelId, channelName });
                }}
              >
                <View style={styles.cardOptionLeft}>
                  <Pin size={20} color={colors.textPrimary} />
                  <Text style={[styles.cardOptionText, { color: colors.textPrimary }]}>
                    Pinned Messages
                  </Text>
                </View>
              </TouchableOpacity>

              {canEditChannel && (
                <TouchableOpacity
                  style={styles.cardOptionItem}
                  onPress={() => {
                    setShowOptions(false);
                    setShowEditChannelModal(true);
                  }}
                >
                  <View style={styles.cardOptionLeft}>
                    <Settings size={20} color={colors.textPrimary} />
                    <Text style={[styles.cardOptionText, { color: colors.textPrimary }]}>
                      Edit Channel
                    </Text>
                  </View>
                </TouchableOpacity>
              )}

              {canDeleteChannel && (
                <TouchableOpacity
                  style={styles.cardOptionItem}
                  onPress={() => {
                    setShowOptions(false);
                    handleDeleteCurrentChannel();
                  }}
                >
                  <View style={styles.cardOptionLeft}>
                    <Trash2 size={20} color="#E53E3E" />
                    <Text style={[styles.cardOptionText, { color: "#E53E3E", fontWeight: "600" }]}>
                      Delete Channel
                    </Text>
                  </View>
                </TouchableOpacity>
              )}

              {isCustomChannel && canLeaveChannel && (
                <TouchableOpacity
                  style={styles.cardOptionItem}
                  onPress={() => {
                    setShowOptions(false);
                    handleLeaveCurrentChannel();
                  }}
                >
                  <View style={styles.cardOptionLeft}>
                    <LogOut size={20} color="#E53E3E" />
                    <Text style={[styles.cardOptionText, { color: "#E53E3E", fontWeight: "600" }]}>
                      Leave Channel
                    </Text>
                  </View>
                </TouchableOpacity>
              )}
            </View>
          </View>
        </>
      )}

        <KeyboardAwareContainer
          style={{ flex: 1 }}
          {...keyboardProps}
        >
          <FlatList
            ref={flatListRef}
            style={{ flex: 1 }}
            data={displayedMessages}
            extraData={flatListExtraData}
            renderItem={renderMessage}
            keyExtractor={messageKeyExtractor}
            inverted
            initialNumToRender={15}
            maxToRenderPerBatch={10}
            windowSize={11}
            removeClippedSubviews={Platform.OS === 'android'}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            contentContainerStyle={flatListContentStyle}
            onScroll={handleListScroll}
            scrollEventThrottle={16}
            onContentSizeChange={handleListContentSizeChange}
            maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
            onEndReached={handleListEndReached}
            onEndReachedThreshold={0.3}
            onScrollToIndexFailed={handleScrollToIndexFailed}
            ListFooterComponent={listFooterComponent}
            ListEmptyComponent={null}
          />

        {!isLoadingMessages && displayedMessages.length === 0 && (
          <View style={styles.emptyContainer}>
            {channelHasMore ? (
              isFetchingNextPage ? (
                <ActivityIndicator color={colors.primary} />
              ) : (
                <TouchableOpacity
                  onPress={() => fetchNextPage()}
                  style={{ paddingHorizontal: scale(16), paddingVertical: verticalScale(10), borderRadius: 8, backgroundColor: colors.card }}
                >
                  <Text style={[styles.emptyText, { color: colors.primary }]}>
                    Load older messages
                  </Text>
                </TouchableOpacity>
              )
            ) : (
              <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
                {visibleTab === 'activity' ? 'No project activity yet' : 'No messages yet'}
              </Text>
            )}
          </View>
        )}

        {/* Typing Indicator */}
        {visibleTab !== 'activity' && typingUsers.length > 0 && (
          <View style={styles.typingIndicator}>
            <Text style={[styles.typingText, { color: colors.textSecondary }]}>
              {typingUsers.join(", ")} {typingUsers.length === 1 ? "is" : "are"}{" "}
              typing...
            </Text>
          </View>
        )}

        {/* Search Bar (above input) */}
        {showSearch && (
          <SearchBar
            query={searchQuery}
            onChangeQuery={(q) => setSearchQuery(q)}
            onClose={() => {
              setShowSearch(false);
              setSearchQuery("");
              setSearchResults([]);
            }}
            onNext={goToNextMatch}
            onPrev={goToPrevMatch}
            currentIndex={currentMatch}
            total={searchResults.length}
          />
        )}
        {/* Message Composer */}
        {visibleTab !== 'activity' && (
          <View>
            <MessageComposer
              channelId={channelId}
              channelName={channelName}
              workspaceId={activeWorkspaceId}
              colors={colors}
              text={text}
              onChangeText={setText}
              channelMembers={channelMembers}
              members={channelMembers}
              onSend={async (content, options) => {
                if (editingMessage) {
                  await editMessage({
                    messageId: editingMessage._id,
                    channelId,
                    content,
                    htmlContent: options?.htmlContent,
                    fileReferences: options?.fileReferences,
                    mentions: options?.mentions,
                  });
                  setEditingMessage(null);
                } else {
                  pendingAutoScroll.current = true;
                  await sendMessage({ channelId, content, options, tempId: options?._clientMessageId || `temp-${Date.now()}-${Math.random().toString(36).substr(2, 5)}` });
                }
              }}
              onSchedule={handleSchedule}
              onStageMedia={async (files, options) => {
                pendingAutoScroll.current = true;
                await Promise.all(files.map(file => sendMessage({ channelId, content: '', tempId: file._clientMessageId,
                  options: { ...options, _stageOnly: true, optimisticAttachments: [{ ...file, url: file.localPreviewUri || file._tempUri || file.uri || file.url }] },
                })));
              }}
              onMediaFailed={file => queryClient.setQueryData(queryKeys.messages(channelId), old => old?.pages ? {
                ...old, pages: old.pages.map(page => ({ ...page, items: page.items.filter(message => message._id !== file._clientMessageId) })),
              } : old)}
              replyingTo={replyingTo}
              editingMessage={editingMessage}
              onCancelReply={() => { setReplyingTo(null); }}
              onCancelEdit={() => { setEditingMessage(null); setText(""); }}
            />
          </View>
        )}
      </KeyboardAwareContainer>

      {/* Reminder Modal */}
      <ReminderModal
        visible={!!reminderTarget}
        onClose={() => setReminderTarget(null)}
        onSetReminder={async (reminderAt) => {
          if (reminderTarget) {
            try {
              await laterAPI.updateReminder(reminderTarget, { reminderAt });
            } catch (err) {
              logger.error('Failed to set reminder:', err);
            }
          }
        }}
        colors={colors}
      />

      {/* Emoji Picker for Reactions (opened from long-press menu) */}
      <EmojiPickerModal
        visible={!!emojiPickerTarget}
        onClose={() => setEmojiPickerTarget(null)}
        onSelect={(emoji) => {
          if (emojiPickerTarget) {
            addReaction(emojiPickerTarget, emoji);
          }
          setEmojiPickerTarget(null);
        }}
        colors={colors}
      />

      {/* Custom Message Actions Modal (replaces inline modal) */}
      <MessageActionSheet
        visible={!!actionMenuTarget}
        onClose={() => {
          setActionMenuTarget(null);
          setActionAttachmentTarget(null);
        }}
        message={actionMenuTarget}
        attachment={actionAttachmentTarget}
        colors={colors}
        user={user}
        isDM={isDM}
        isSaved={isMessageSaved?.(actionMenuTarget?._id, actionAttachmentTarget)}
        onReact={(emoji) => {
          if (actionMenuTarget) addReaction(actionMenuTarget._id, emoji);
        }}
        onOpenEmojiPicker={() => setEmojiPickerTarget(actionMenuTarget?._id)}
        onForward={() => {
          if (actionAttachmentTarget) {
            setForwardTarget({ ...actionMenuTarget, forwardAttachment: actionAttachmentTarget });
          } else {
            setForwardTarget(actionMenuTarget);
          }
        }}
        onPin={async (msg) => {
          try {
            if (msg.isPinned) {
              await pinsAPI.unpin(msg._id);
              Toast.show({ type: 'success', text1: 'Message unpinned' });
            } else {
              await pinsAPI.pin(msg._id);
              Toast.show({ type: 'success', text1: 'Message pinned' });
            }
          } catch (error) {
            Toast.show({ type: 'error', text1: msg.isPinned ? 'Failed to unpin message' : 'Failed to pin message' });
          }
          setActionMenuTarget(null);
          setActionAttachmentTarget(null);
        }}
        onSave={() => toggleSaveMessage?.(actionMenuTarget?._id, channelId, actionAttachmentTarget)}
        onRemind={() => setReminderTarget(actionMenuTarget?._id)}
        onReplyInThread={() => {
          const msg = actionMenuTarget;
          navigation.navigate('ThreadDetail', {
            rootMessageId: msg._id,
            channelId,
            channelName: channelName || route.params?.channelName || '',
            rootContent: msg.content || '',
            rootHtmlContent: msg.htmlContent || '',
            rootAttachments: msg.attachments || msg.files || undefined,
            rootContentType: msg.contentType || msg.type,
            rootGifMeta: msg.gifMeta || undefined,
            rootAudioMeta: msg.audioMeta || undefined,
            replyCount: msg.replyCount || 0,
            rootAuthor: msg.authorId,
          });
          setActionMenuTarget(null);
        }}
        onReply={() => {
          const msg = actionMenuTarget;
          const members = channelMembers;
          const resolvedName = resolveMessageSenderName(msg, members) || "Someone";
          setReplyingTo({
            ...msg,
            senderSnapshot: {
              ...(msg?.senderSnapshot || {}),
              name: resolvedName,
              avatar: msg?.authorId && typeof msg.authorId === 'object' && Object.prototype.hasOwnProperty.call(msg.authorId, 'avatar')
                ? msg.authorId.avatar
                : (msg?.senderSnapshot?.avatar || null),
            },
            snapshotType: msg.contentType || msg.type,
            attachmentContext: actionAttachmentTarget,
          });
          if (textInputRef.current) {
            textInputRef.current.focus();
          }
          setActionMenuTarget(null);
          setActionAttachmentTarget(null);
        }}
        onEdit={() => {
          setEditingMessage(actionMenuTarget);
          setReplyingTo(null);
          setText(actionMenuTarget.htmlContent || actionMenuTarget.content || "");
        }}
        onDelete={() => {
          const msg = actionMenuTarget;
          const msgId = msg._id;
          const isAttachment = !!actionAttachmentTarget;
          setTimeout(() => {
            Alert.alert(
              isAttachment ? "Delete Image" : "Delete Message",
              isAttachment ? "Are you sure you want to delete this image?" : "Are you sure you want to delete this message?",
              [
                { text: "Cancel", style: "cancel" },
                {
                  text: "Delete",
                  style: "destructive",
                  onPress: async () => {
                    if (isAttachment) {
                      try {
                        const remainingRefs = (msg.fileReferences || [])
                          .filter(r => {
                            const rId = String(r.fileId?._id || r.fileId || r._id || '');
                            const targetId = String(actionAttachmentTarget._id || '');
                            return rId && targetId && rId !== targetId;
                          })
                          .map(r => String(r.fileId?._id || r.fileId || r._id || ''))
                          .filter((id) => /^[0-9a-fA-F]{24}$/.test(id));
                        const hasText = !!(msg.content && String(msg.content).trim());
                        if (remainingRefs.length === 0 && !hasText) {
                          await deleteMessage({ messageId: msgId, channelId });
                        } else {
                          await editMessage({ messageId: msgId, channelId, content: msg.content, htmlContent: msg.htmlContent, fileReferences: remainingRefs });
                        }
                        Toast.show({ type: 'success', text1: 'Image deleted' });
                      } catch (err) {
                        Toast.show({ type: 'error', text1: 'Failed to delete image' });
                      }
                    } else {
                      deleteMessage({ messageId: msgId, channelId });
                    }
                  },
                },
              ]
            );
          }, 200);
        }}
        onCopyLink={async () => {
          const url = `flowtask://chat/${channelId}/${actionMenuTarget?._id}`;
          await Clipboard.setStringAsync(url);
          Toast.show({ type: 'success', text1: 'Link copied to clipboard' });
        }}
        onMarkUnread={async () => {
          try {
            await messageAPI.markUnread(channelId, actionMenuTarget._id);
            Toast.show({ type: 'success', text1: 'Marked as unread' });
            navigation.navigate("Main", { screen: "ChannelsTab" });
          } catch (error) {
            Toast.show({ type: 'error', text1: 'Failed to mark unread' });
          }
        }}
        onToggleNotifications={async () => {
          try {
            const threadId = actionMenuTarget.threadId || actionMenuTarget._id;
            await threadAPI.mute(threadId);
            Toast.show({ type: 'success', text1: 'Notifications muted for this thread' });
          } catch (error) {
            Toast.show({ type: 'error', text1: 'Failed to mute notifications' });
          }
        }}
        onMessageInfo={isDM ? null : handleMessageInfo}
      />

      {/* Forward Message Modal */}
      <ForwardMessageModal
        visible={!!forwardTarget}
        onClose={() => setForwardTarget(null)}
        message={forwardTarget}
        colors={colors}
      />

      {/* Message Info Modal */}
      <MessageInfoModal
        visible={!!messageInfoTarget}
        onClose={() => setMessageInfoTarget(null)}
        message={messageInfoTarget}
        colors={colors}
      />

      {/* Edit Channel Modal */}
      <EditChannelModal
        visible={showEditChannelModal}
        channel={channel}
        members={channelMembersArr}
        onClose={() => setShowEditChannelModal(false)}
        onDeleted={() => navigation.navigate("Main")}
      />
      </View>
    </AppScreen>
  );
};

export const createStyles = (colors) =>
  StyleSheet.create({
    container: {
      flex: 1,
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: moderateScale(12),
      paddingVertical: moderateScale(12),
      borderBottomWidth: 1,
      gap: 8,
      borderRadius: 40,
      borderColor: colors.border,

    },
    backButton: {
      padding: moderateScale(4),
    },
    headerCenter: {
      flex: 1,
      borderRadius: scale(24),
      paddingLeft: scale(6),
      paddingRight: scale(16),
      paddingVertical: scale(6),
      borderWidth: 1.5,
      borderColor: colors.border,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.08,
      shadowRadius: 4,
      elevation: 2,
    },
    headerPillContent: {
      flexDirection: "row",
      alignItems: "center",
      gap: scale(10),
      width: '100%',
    },
    channelIconContainer: {
      width: scale(36),
      height: scale(36),
      borderRadius: scale(18),
      justifyContent: 'center',
      alignItems: 'center',
    },
    headerTextContainer: {
      flex: 1,
      justifyContent: 'center',
    },
    headerTitle: {
      fontSize: moderateScale(15),
      fontWeight: "700",
      lineHeight: moderateScale(20),
      paddingVertical: verticalScale(2),
    },
    headerSubtitleText: {
      fontSize: moderateScale(11),
      marginTop: verticalScale(1),
    },
    headerSubtitle: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      marginTop: moderateScale(2),
      marginLeft: moderateScale(28),
    },
    memberCount: {
      fontSize: moderateScale(12),
    },
    onlineDot: {
      width: moderateScale(6),
      height: moderateScale(6),
      borderRadius: moderateScale(3),
    },
    onlineCount: {
      fontSize: moderateScale(12),
    },
    dmStatusText: {
      fontSize: moderateScale(12),
      marginTop: moderateScale(2),
      marginLeft: moderateScale(40),
    },
    headerActions: {
      flexDirection: "row",
      gap: scale(6),
      alignItems: 'center',
    },
    headerActionButton: {
      width: scale(44),
      height: scale(44),
      borderRadius: scale(22),
      justifyContent: 'center',
      alignItems: 'center',
      borderWidth: 1.5,
      borderColor: colors.border,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.08,
      shadowRadius: 4,
      elevation: 2,
    },
    optionsMenuCard: {
      position: 'absolute',
      left: scale(12),
      right: scale(12),
      zIndex: 1000,
      borderRadius: scale(28),
      padding: scale(18),
    },
    cardHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: verticalScale(16),
    },
    cardHeaderIconBtn: {
      width: scale(36),
      height: scale(36),
      borderRadius: scale(18),
      justifyContent: 'center',
      alignItems: 'center',
      backgroundColor: 'rgba(0,0,0,0.03)',
    },
    cardHeaderCenter: {
      flex: 1,
      alignItems: 'center',
      paddingHorizontal: scale(10),
    },
    cardHeaderTitle: {
      fontSize: moderateScale(16),
      fontWeight: '700',
      textAlign: 'center',
    },
    cardHeaderSubtitle: {
      fontSize: moderateScale(12),
      marginTop: verticalScale(2),
      textAlign: 'center',
    },
    cardActionsRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: scale(8),
      marginBottom: verticalScale(16),
    },
    cardActionButton: {
      flex: 1,
      height: verticalScale(48),
      borderRadius: scale(14),
      borderWidth: 1,
      borderColor: 'rgba(0,0,0,0.06)',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: scale(6),
    },
    cardActionButtonText: {
      fontSize: moderateScale(13),
      fontWeight: '600',
    },
    cardOptionsList: {
      gap: scale(6),
    },
    cardOptionItem: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      height: verticalScale(50),
      borderRadius: scale(14),
      paddingHorizontal: scale(14),
    },
    cardOptionLeft: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: scale(12),
    },
    cardOptionText: {
      fontSize: moderateScale(15),
      fontWeight: '500',
    },
    proBadge: {
      backgroundColor: '#7c3aed',
      borderRadius: scale(6),
      paddingHorizontal: scale(6),
      paddingVertical: scale(2),
    },
    proBadgeText: {
      color: '#ffffff',
      fontSize: moderateScale(10),
      fontWeight: '800',
    },
    messageList: {
      paddingHorizontal: moderateScale(12),
      paddingVertical: moderateScale(12),
    },
    messageContainer: {
      flexDirection: "row",
      marginBottom: moderateScale(4),
      gap: 8,
      // Full-width row — alignment is controlled by justifyContent on myMessage/theirMessage
      // Never use alignSelf/maxWidth here as it causes flex-shrink collapse of bubble content
    },
    messageCompact: {
      marginBottom: moderateScale(1),
    },
    myMessage: {
      justifyContent: "flex-end",
    },
    theirMessage: {
      justifyContent: "flex-start",
    },
    // Content column (sender name + bubble + reactions + thread)
    messageContent: {
      flexShrink: 1,
      maxWidth: '100%',
    },
    messageContentMe: {
      alignItems: "flex-end",
    },
    messageContentThem: {
      alignItems: "flex-start",
    },
    bubble: {
      paddingHorizontal: moderateScale(12),
      paddingVertical: moderateScale(8),
      borderRadius: moderateScale(18),
      flexShrink: 1,
      maxWidth: '100%',
    },
    senderRow: {
      flexDirection: "row",
      alignItems: "baseline",
      gap: 8,
      marginBottom: moderateScale(2),
      marginLeft: moderateScale(4),
      flexShrink: 1,
      maxWidth: '100%',
    },
    senderName: {
      fontSize: moderateScale(12),
      fontWeight: "700",
      flexShrink: 1,
    },
    messageText: {
      fontSize: moderateScale(15),
      lineHeight: 22,
      flexShrink: 1,
    },
    timestamp: {
      fontSize: moderateScale(10),
    },
    timestampRow: {
      flexDirection: "row",
      alignItems: "center",
      marginTop: moderateScale(4),
      alignSelf: "flex-end",
    },
    editedLabel: {
      fontSize: moderateScale(10),
      fontStyle: "italic",
    },
    replyPreview: {
      flexDirection: "row",
      alignItems: "center",
      borderLeftWidth: 3,
      paddingLeft: moderateScale(8),
      marginBottom: moderateScale(4),
      marginLeft: moderateScale(4),
      gap: 4,
    },
    replyPreviewText: {
      fontSize: moderateScale(12),
      flex: 1,
    },
    attachmentRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 6,
      marginTop: moderateScale(6),
    },
    imageAttachment: {
      width: '100%',
      maxWidth: scale(280),
      aspectRatio: 1.33,
      height: 'auto',
      borderRadius: moderateScale(8),
    },
    fileAttachment: {
      flexDirection: "row",
      alignItems: "center",
      padding: moderateScale(8),
      borderRadius: moderateScale(8),
      marginTop: moderateScale(4),
      gap: 8,
    },
    threadIndicator: {
      flexDirection: "row",
      alignItems: "center",
      marginTop: moderateScale(4),
      paddingHorizontal: moderateScale(8),
      paddingVertical: moderateScale(6),
      borderRadius: moderateScale(8),
      borderWidth: 1,
      gap: 6,
    },
    threadAvatars: {
      flexDirection: "row",
      alignItems: "center",
    },
    threadText: {
      fontSize: moderateScale(12),
      fontWeight: "600",
    },
    threadTime: {
      fontSize: moderateScale(11),
      marginLeft: "auto",
    },
    dateSeparatorContainer: {
      flexDirection: "row",
      alignItems: "center",
      marginVertical: moderateScale(12),
      paddingHorizontal: moderateScale(8),
    },
    dateSeparatorLine: {
      flex: 1,
      height: StyleSheet.hairlineWidth,
    },
    dateSeparatorText: {
      fontSize: moderateScale(12),
      fontWeight: "600",
      paddingHorizontal: moderateScale(12),
    },
    systemMessageContainer: {
      flexDirection: "row",
      alignItems: "center",
      marginVertical: moderateScale(12),
      paddingHorizontal: moderateScale(16),
      gap: 12,
    },
    systemMessageLine: {
      flex: 1,
      height: StyleSheet.hairlineWidth,
    },
    systemMessageText: {
      fontSize: moderateScale(12),
      fontStyle: "italic",
      textAlign: "center",
    },
    forwardedRow: {
      flexDirection: "row",
      alignItems: "center",
      borderBottomWidth: StyleSheet.hairlineWidth,
      paddingBottom: moderateScale(4),
      marginBottom: moderateScale(6),
      gap: 4,
    },
    forwardedText: {
      fontSize: moderateScale(12),
      fontStyle: "italic",
    },
    composerBanner: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: moderateScale(16),
      paddingVertical: moderateScale(8),
      borderLeftWidth: 3,
      gap: 8,
    },
    composerBannerLabel: {
      fontSize: moderateScale(12),
      fontWeight: "600",
    },
    composerBannerText: {
      fontSize: moderateScale(13),
      marginTop: moderateScale(1),
    },
    typingIndicator: {
      paddingHorizontal: moderateScale(20),
      paddingVertical: moderateScale(4),
    },
    typingText: {
      fontSize: moderateScale(12),
      fontStyle: "italic",
    },
    tabBar: {
      flexDirection: 'row',
      borderBottomWidth: StyleSheet.hairlineWidth,
    },
    tabItem: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: moderateScale(10),
      gap: 6,
      position: 'relative',
    },
    tabItemActive: {},
    tabLabel: {
      fontSize: moderateScale(13),
      fontWeight: '500',
    },
    tabLabelActive: {
      fontWeight: '700',
    },
    tabUnderline: {
      position: 'absolute',
      bottom: moderateScale(0),
      left: moderateScale(12),
      right: moderateScale(12),
      height: moderateScale(2),
      borderRadius: moderateScale(1),
    },
    tabBadge: {
      minWidth: scale(18),
      height: verticalScale(18),
      borderRadius: moderateScale(9),
      paddingHorizontal: scale(5),
      justifyContent: 'center',
      alignItems: 'center',
    },
    tabBadgeText: {
      fontSize: moderateScale(10),
      fontWeight: '700',
    },
    canvasTabContent: {
      flexGrow: 1,
      padding: moderateScale(24),
      alignItems: 'center',
      justifyContent: 'center',
    },
    canvasPlaceholder: {
      width: '100%',
      borderRadius: moderateScale(16),
      borderWidth: 1,
      borderStyle: 'dashed',
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: moderateScale(48),
      paddingHorizontal: moderateScale(24),
      gap: 12,
    },
    canvasPlaceholderTitle: {
      fontSize: moderateScale(18),
      fontWeight: '700',
    },
    canvasPlaceholderText: {
      fontSize: moderateScale(14),
      textAlign: 'center',
      lineHeight: 20,
    },
    inputBar: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: moderateScale(12),
      paddingVertical: moderateScale(8),
      borderTopWidth: 1,
      gap: 8,
    },
    attachButton: {
      padding: moderateScale(8),
    },
    inputContainer: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      borderRadius: moderateScale(20),
      paddingHorizontal: moderateScale(12),
      paddingVertical: moderateScale(4),
    },
    input: {
      flex: 1,
      fontSize: moderateScale(15),
      maxHeight: moderateScale(100),
      paddingVertical: moderateScale(8),
      ...(Platform.OS === "web" && {
        outlineWidth: 0,
        outlineStyle: "none",
      }),
    },
    sendButton: {
      width: moderateScale(40),
      height: moderateScale(40),
      borderRadius: moderateScale(20),
      justifyContent: "center",
      alignItems: "center",
    },
    actionsOverlay: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.5)',
      justifyContent: 'center',
      alignItems: 'center',
      padding: moderateScale(24),
    },
    actionsSheet: {
      borderRadius: moderateScale(16),
      width: '100%',
      maxWidth: moderateScale(300),
      paddingVertical: moderateScale(12),
      borderWidth: 1,
      maxHeight: '80%',
      shadowColor: '#000000',
      shadowOffset: { width: moderateScale(0), height: moderateScale(4) },
      shadowOpacity: 0.15,
      shadowRadius: 10,
      elevation: 5,
    },
    actionsHeader: {
      paddingHorizontal: moderateScale(20),
      paddingBottom: moderateScale(12),
      borderBottomWidth: StyleSheet.hairlineWidth,
      gap: 4,
    },
    actionsTitle: {
      fontSize: moderateScale(16),
      fontWeight: '700',
    },
    actionsSnippet: {
      fontSize: moderateScale(13),
    },
    actionsList: {
      paddingHorizontal: scale(8),
    },
    actionItem: {
      paddingVertical: verticalScale(14),
      paddingHorizontal: scale(16),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: 'rgba(0,0,0,0.05)',
    },
    actionItemText: {
      fontSize: moderateScale(15),
      fontWeight: '500',
    },
    emptyContainer: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      justifyContent: "center",
      alignItems: "center",
    },
    emptyText: {
      fontSize: moderateScale(15),
      textAlign: "center",
    },
  });

export default ChatScreen;


