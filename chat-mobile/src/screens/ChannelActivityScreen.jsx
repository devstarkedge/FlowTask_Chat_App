import React, { useMemo, useCallback, useEffect, useRef } from 'react';
import {
  View,
  Text,
  FlatList,
  ActivityIndicator,
  Platform,
  AppState,
  useWindowDimensions,
} from 'react-native';
import { Hash, Lock } from 'lucide-react-native';
import { useThemeStore } from '../stores/themeStore';
import { useAuthStore } from '../stores/authStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useNotificationStore } from '../stores/notificationStore';
import { useChatStore } from '../stores/chatStore';
import { useChatStore as useReceiptsStore } from '../chat/store';
import { useMessages } from '../hooks/queries/useMessages';
import { useChannels } from '../hooks/queries/useChannels';
import { useChannelMembers } from '../hooks/queries/useChannelMembers';
import { messagesFromPages } from '../utils/messageTimeline';
import { getHuddleTimeline } from '../features/huddle/utils/huddleTimeline';
import { messageTimeline, supportsProjectActivity, hasReadReceipt } from '../utils/projectActivity';
import { getSocket } from '../services/socket';
import { AppScreen, HeaderBackButton } from '../components/common';
import ChatMessageItem from '../components/ChatMessageItem';
import { createStyles as createChatStyles } from './Chat/chatStyles';
import { scale, verticalScale, moderateScale } from '../utils/responsive';

const EMPTY_ARRAY = [];
const NOOP = () => {};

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
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (isSameDay(date, now)) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (isSameDay(date, yesterday)) return 'Yesterday';
  return date.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
};

const ChannelActivityScreen = ({ route, navigation }) => {
  const { channelId, channelName } = route.params || {};
  const colors = useThemeStore((s) => s.colors);
  const user = useAuthStore((s) => s.user);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const addReaction = useChatStore((s) => s.addReaction);
  const removeReaction = useChatStore((s) => s.removeReaction);
  const addReadReceipt = useReceiptsStore((s) => s.addReadReceipt);

  const { width } = useWindowDimensions();
  const maxBubbleWidth = width > 600 ? 580 : '85%';
  const chatStyles = useMemo(() => createChatStyles(colors), [colors]);

  const { data: channels = EMPTY_ARRAY } = useChannels(activeWorkspaceId);
  const channel = useMemo(
    () => channels.find((ch) => String(ch._id) === String(channelId)),
    [channels, channelId]
  );

  const { data: channelMembers = EMPTY_ARRAY } = useChannelMembers(channelId, {
    enabled: Boolean(channelId && activeWorkspaceId),
  });

  const {
    data: messagesData,
    isLoading,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
    refetch,
  } = useMessages(channelId);

  const allMessages = useMemo(
    () => getHuddleTimeline(messagesFromPages(messagesData?.pages)).messages,
    [messagesData?.pages]
  );

  const showProjectActivity = useMemo(
    () => supportsProjectActivity(channel, activeWorkspaceId),
    [channel, activeWorkspaceId]
  );

  const activityMessages = useMemo(() => {
    if (!showProjectActivity) return EMPTY_ARRAY;
    return allMessages.filter(
      (m) => !m.threadId && messageTimeline(channel, m, activeWorkspaceId) === 'activity'
    );
  }, [allMessages, channel, activeWorkspaceId, showProjectActivity]);

  const displayedMessages = useMemo(
    () => [...activityMessages].reverse(),
    [activityMessages]
  );

  const markedRef = useRef({ channelId: null, ids: new Set() });

  useEffect(() => {
    if (markedRef.current.channelId !== channelId) {
      markedRef.current = { channelId, ids: new Set() };
    }
    if (!channelId || !user?._id || AppState.currentState !== 'active') return;

    const socket = getSocket();
    const currentReceipts = useReceiptsStore.getState().readReceipts;
    const markedIds = markedRef.current.ids;

    for (const msg of activityMessages) {
      const messageId = msg?._id;
      const authorId = typeof msg?.authorId === 'object' ? msg.authorId?._id : msg?.authorId;
      if (!messageId || !authorId || String(authorId) === String(user._id) || markedIds.has(String(messageId))) {
        continue;
      }
      if (hasReadReceipt(msg, currentReceipts, user._id)) {
        markedIds.add(String(messageId));
        continue;
      }
      if (socket?.connected) {
        socket.emit('message:read', { messageId, channelId });
      }
      markedIds.add(String(messageId));
      useNotificationStore.getState().syncReadState({ messageId });
      addReadReceipt(messageId, { userId: user._id, readAt: new Date().toISOString() });
    }
  }, [channelId, activityMessages, user?._id, addReadReceipt]);

  const renderDateSeparator = useCallback(
    (dateStr) => (
      <View style={chatStyles.dateSeparatorContainer} key={`date-${dateStr}`}>
        <View style={[chatStyles.dateSeparatorLine, { backgroundColor: colors.border }]} />
        <Text style={[chatStyles.dateSeparatorText, { color: colors.textSecondary }]}>
          {formatDateSeparator(dateStr)}
        </Text>
        <View style={[chatStyles.dateSeparatorLine, { backgroundColor: colors.border }]} />
      </View>
    ),
    [chatStyles, colors.border, colors.textSecondary]
  );

  const displayedRef = useRef(displayedMessages);
  displayedRef.current = displayedMessages;

  const renderItem = useCallback(
    ({ item, index }) => {
      const list = displayedRef.current;
      return (
        <ChatMessageItem
          item={item}
          prevItem={list[index + 1]}
          nextItem={list[index - 1]}
          replyParent={null}
          user={user}
          colors={colors}
          styles={chatStyles}
          searchQuery=""
          searchResults={EMPTY_ARRAY}
          currentMatch={0}
          index={index}
          highlightedMessageId={null}
          channelMembers={channelMembers}
          channelId={channelId}
          channelName={channel?.name || channelName}
          maxBubbleWidth={maxBubbleWidth}
          showMessageActions={NOOP}
          addReaction={addReaction || NOOP}
          removeReaction={removeReaction || NOOP}
          setEmojiPickerTarget={NOOP}
          onReplyPreviewPress={NOOP}
          navigation={navigation}
          renderDateSeparator={renderDateSeparator}
        />
      );
    },
    [user, colors, chatStyles, channelMembers, channelId, channel?.name, channelName, maxBubbleWidth, addReaction, removeReaction, navigation, renderDateSeparator]
  );

  const keyExtractor = useCallback((item, index) => String(item?._id || item?.tempId || index), []);

  const isPrivate = channel?.visibility === 'private' || channel?.type === 'private';
  const titleText = channel?.name || channelName || 'Channel';

  return (
    <AppScreen
      edges={['top', 'left', 'right', 'bottom']}
      style={[chatStyles.container, { backgroundColor: colors.background }]}
    >
      <View style={[chatStyles.header, { borderBottomColor: colors.border, borderBottomWidth: 1 }]}>
        <HeaderBackButton onPress={() => navigation.goBack()} />
        <View style={[chatStyles.headerCenter, { backgroundColor: colors.card }]}>
          <View style={chatStyles.headerPillContent}>
            {isPrivate ? (
              <Lock size={18} color={colors.textSecondary} />
            ) : (
              <Hash size={18} color={colors.textSecondary} />
            )}
            <Text
              style={[chatStyles.headerTitle, { color: colors.textPrimary, flex: 1 }]}
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              {titleText}
            </Text>
          </View>
          <View style={chatStyles.headerSubtitle}>
            <Text style={[chatStyles.memberCount, { color: colors.textSecondary }]}>
              Activity
            </Text>
          </View>
        </View>
        <View style={{ width: scale(40) }} />
      </View>

      <FlatList
        testID="channel-activity-list"
        style={{ flex: 1 }}
        data={displayedMessages}
        renderItem={renderItem}
        keyExtractor={keyExtractor}
        inverted
        initialNumToRender={15}
        maxToRenderPerBatch={10}
        windowSize={11}
        removeClippedSubviews={Platform.OS === 'android'}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: scale(8),
          paddingVertical: verticalScale(12),
          flexGrow: 1,
        }}
        onEndReached={() => {
          if (hasNextPage && !isLoading && !isFetchingNextPage) fetchNextPage();
        }}
        onEndReachedThreshold={0.4}
        refreshing={false}
        onRefresh={refetch}
        ListFooterComponent={
          isFetchingNextPage ? (
            <ActivityIndicator style={{ margin: moderateScale(10) }} color={colors.primary} />
          ) : null
        }
        ListEmptyComponent={
          isLoading ? (
            <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', paddingVertical: verticalScale(40) }}>
              <ActivityIndicator size="large" color={colors.primary} />
            </View>
          ) : (
            <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', paddingVertical: verticalScale(40), transform: [{ scaleY: -1 }] }}>
              <Text style={{ fontSize: moderateScale(15), color: colors.textSecondary }}>
                No project activity yet
              </Text>
            </View>
          )
        }
      />
    </AppScreen>
  );
};

export default ChannelActivityScreen;
