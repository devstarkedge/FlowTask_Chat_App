import AttendanceReportMessage from './chat/AttendanceReportMessage';
import React, { memo } from 'react';
import HuddleMessage from '../features/huddle/components/HuddleMessage';
import { View as RNView, Text as RNText, TouchableOpacity as RNTouchableOpacity, Pressable, Platform, Linking, StyleSheet } from 'react-native';
import { Reply, Pin, Bookmark } from 'lucide-react-native';
import AppAvatar from './common/AppAvatar';
import { formatTime, isSameDay } from '../utils/dateUtils';
import { moderateScale, scale, verticalScale } from '../utils/responsive';
import AudioMessagePlayer from './AudioMessagePlayer';
import VideoMessagePlayer from './VideoMessagePlayer';
import GifRenderer from './GifRenderer';
import RichText from './RichText';
import CanvasDocumentCard from './chat/CanvasDocumentCard';
import HuddleLinkCard from './chat/HuddleLinkCard';
import { extractCanvasInfo, extractHuddleLinks } from '../utils/chatLinkCards';
import { stripFileMarkers, hasFileMarkers } from '../utils/composerAttachments';
import MobileFileCard from './common/MobileFileCard';
import MessageStatusTicks from './MessageStatusTicks';
import ReactionBar from './ReactionBar';
import ReplyQuotePreview from './ReplyQuotePreview';
import { useLaterStore } from '../stores/laterStore';
import logger from '../utils/logger';
import { getFileKind, getMessageAttachments } from '../utils/mediaUtils';
import { resolveReplyToSenderName, isGenericName, hasValidReplyTo, resolveReplyToContent, resolveReplyToAttachment } from '../utils/replyUtils';
import { resolveMessageSender } from '../utils/senderUtils';

// Helpers
const getAuthorId = (item) => item?.authorId?._id || item?.authorId;

const ChatMessageItem = memo(({
  item,
  prevItem,
  nextItem,
  user,
  colors,
  styles,
  searchQuery,
  searchResults,
  currentMatch,
  index,
  highlightedMessageId,
  channelId,
  channelName,
  channelMembers,
  maxBubbleWidth,
  showMessageActions,
  addReaction,
  removeReaction,
  setEmojiPickerTarget,
  navigation,
  renderDateSeparator,
  onReplyPreviewPress,
  replyParent,
}) => {
  const isMe = item.authorId?._id === user?._id || item.authorId === user?._id;
  const isSystem = item.contentType === "system" && !item.activityMeta;
  const messageSender = resolveMessageSender(item);
  const senderName = messageSender?.name || messageSender?.displayName || '';
  const senderAvatar = messageSender?.avatar || '';
  const isFlowTaskBot = Boolean(
    messageSender?.isBot || messageSender?.role === 'bot' ||
    messageSender?.flowTaskUserId === 'SYSTEM_BOT' ||
    /^flowtask(?:\s+bot)?$/i.test(senderName) ||
    /(?:^|\/)bot_6819665\.png(?:[?#].*)?$/i.test(senderAvatar) ||
    item.authorId === 'SYSTEM_BOT' || item.authorId?._id === 'SYSTEM_BOT'
  );

  if (item.huddleMeta) {
    const showDateSep = !prevItem || !isSameDay(item.createdAt, prevItem.createdAt);
    return (
      <RNView>
        {showDateSep && renderDateSeparator?.(item.createdAt)}
        <HuddleMessage
          message={item}
          colors={colors}
          channelId={channelId || item.channelId?._id || item.channelId}
          channelName={channelName}
        />
      </RNView>
    );
  }

  if (item.reportingMeta) {
    const itemTime = item.reportingMeta?.occurredAt || item.createdAt;
    const prevTime = prevItem?.reportingMeta?.occurredAt || prevItem?.createdAt;
    const showDateSep = !prevItem || !isSameDay(itemTime, prevTime);
    return (
      <RNView>
        {showDateSep && renderDateSeparator(itemTime)}
        <AttendanceReportMessage message={item} colors={colors}/>
      </RNView>
    );
  }

  if (isSystem) {
    if (isFlowTaskBot) {
      return (
        <RNView style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: scale(16), paddingVertical: verticalScale(6) }}>
          <AppAvatar user={messageSender} size={28} showStatus={false} style={{ marginRight: scale(8) }} />
          <RNText style={[styles.systemMessageText, { color: colors.textSecondary, flexShrink: 1 }]}>
            {item.content}
          </RNText>
        </RNView>
      );
    }
    return (
      <RNView style={styles.systemMessageContainer} key={item._id}>
        <RNView style={[styles.systemMessageLine, { backgroundColor: colors.border }]} />
        <RNText style={[styles.systemMessageText, { color: colors.textSecondary }]}>
          {item.content}
        </RNText>
        <RNView style={[styles.systemMessageLine, { backgroundColor: colors.border }]} />
      </RNView>
    );
  }

  const isDeleted = item.isDeleted === true;
  const isActivityCard = item.activityMeta || item.contentType === 'system' || item.contentType === 'activity' || item.contentType === 'bot';
  const deletedText = isActivityCard
    ? "This card is deleted"
    : isMe
      ? "You deleted this message"
      : "This message was deleted";

  const textToSearch = item?.content || item?.htmlContent || '';
  const isMatch =
    searchQuery &&
    typeof textToSearch === 'string' &&
    textToSearch.toLowerCase().includes(searchQuery.toLowerCase());
  const isHighlighted =
    isMatch && searchResults.length && searchResults[currentMatch] === index;
  const isReplyTarget =
    highlightedMessageId != null &&
    String(highlightedMessageId) === String(item._id);

  const isCompact =
    prevItem &&
    getAuthorId(item) === getAuthorId(prevItem) &&
    !item.isActivity &&
    !prevItem.isActivity &&
    Math.abs(new Date(item.createdAt) - new Date(prevItem.createdAt)) < 5 * 60 * 1000;

  const sameAsNext =
    nextItem &&
    getAuthorId(item) === getAuthorId(nextItem) &&
    !item.isActivity &&
    !nextItem.isActivity &&
    Math.abs(new Date(nextItem.createdAt) - new Date(item.createdAt)) < 5 * 60 * 1000;
  
  const isLastInGroup = !sameAsNext;

  const groupPos =
    !isCompact && isLastInGroup
      ? "solo"
      : !isCompact
        ? "first"
        : isLastInGroup
          ? "last"
          : "middle";

  let bubbleRadiusStyle = {};
  if (isMe) {
    if (groupPos === 'first') {
      bubbleRadiusStyle = { borderTopLeftRadius: 18, borderTopRightRadius: 18, borderBottomRightRadius: 4, borderBottomLeftRadius: 18 };
    } else if (groupPos === 'middle') {
      bubbleRadiusStyle = { borderTopLeftRadius: 18, borderTopRightRadius: 4, borderBottomRightRadius: 4, borderBottomLeftRadius: 18 };
    } else if (groupPos === 'last') {
      bubbleRadiusStyle = { borderTopLeftRadius: 18, borderTopRightRadius: 4, borderBottomRightRadius: 18, borderBottomLeftRadius: 18 };
    } else { // solo
      bubbleRadiusStyle = { borderTopLeftRadius: 18, borderTopRightRadius: 18, borderBottomRightRadius: 18, borderBottomLeftRadius: 18 };
    }
  } else {
    if (groupPos === 'first') {
      bubbleRadiusStyle = { borderTopLeftRadius: 18, borderTopRightRadius: 18, borderBottomRightRadius: 18, borderBottomLeftRadius: 4 };
    } else if (groupPos === 'middle') {
      bubbleRadiusStyle = { borderTopLeftRadius: 4, borderTopRightRadius: 18, borderBottomRightRadius: 18, borderBottomLeftRadius: 4 };
    } else if (groupPos === 'last') {
      bubbleRadiusStyle = { borderTopLeftRadius: 4, borderTopRightRadius: 18, borderBottomRightRadius: 18, borderBottomLeftRadius: 18 };
    } else { // solo
      bubbleRadiusStyle = { borderTopLeftRadius: 18, borderTopRightRadius: 18, borderBottomRightRadius: 18, borderBottomLeftRadius: 18 };
    }
  }

  const showDateSep = !prevItem || !isSameDay(item.createdAt, prevItem.createdAt);
  const hasThread = (item.replyCount || 0) > 0;
  
  const itemIdStr = item._id ? String(item._id) : item.tempId;
  const isSaved = useLaterStore((s) => s.savedMessageIds?.some(id => String(id) === itemIdStr));
  const attachments = getMessageAttachments(item);
  const visibleHtml = stripFileMarkers(item.htmlContent);
  const visibleText = stripFileMarkers(item.content);
  // Legacy accidentally persisted transport markers are not user messages.
  if (!attachments.length && hasFileMarkers(item.content) && !visibleText.trim() && !visibleHtml.replace(/<[^>]*>/g, '').trim()) return null;

  const contentColor = isMe ? colors.messageTextSent : colors.messageTextReceived;

  const showReplyQuote = hasValidReplyTo(item.replyTo, item.parentMessageId);
  const resolvedReplyTo = React.useMemo(() => {
    if (!showReplyQuote) return null;
    const parentId = item.replyTo?.messageId || item.parentMessageId;
    const resolvedName = resolveReplyToSenderName(item.replyTo, replyParent, channelMembers);
    const resolvedContent = resolveReplyToContent(item.replyTo, replyParent);
    const resolvedAttachment = resolveReplyToAttachment(item.replyTo, replyParent);
    return {
      ...(item.replyTo || {}),
      messageId: parentId,
      authorId:
        item.replyTo?.authorId ||
        replyParent?.authorId?._id ||
        replyParent?.authorId ||
        null,
      senderName: resolvedName,
      content: resolvedContent,
      ...(resolvedAttachment ? { attachment: resolvedAttachment } : {}),
    };
  }, [showReplyQuote, item.replyTo, item.parentMessageId, replyParent, channelMembers]);

  const replySenderOverride = React.useMemo(() => {
    if (!resolvedReplyTo) return null;
    const existing = (resolvedReplyTo.senderName || "").trim();
    if (existing && !isGenericName(existing)) return existing;
    return resolveReplyToSenderName(resolvedReplyTo, replyParent, channelMembers || []);
  }, [resolvedReplyTo, replyParent, channelMembers]);

  const richTextColors = React.useMemo(() => ({
    ...colors,
    textPrimary: contentColor,
    codeBackground: isMe ? colors.surfaceOverlayLight : colors.codeBackground,
    codeBlockBackground: isMe ? colors.shadowMd : colors.codeBlockBackground,
    codeBlockText: isMe ? colors.textOnPrimary : colors.codeBlockText,
  }), [colors, contentColor, isMe]);

  const canvasData = React.useMemo(() => extractCanvasInfo(item), [item]);
  const huddleLinks = React.useMemo(() => extractHuddleLinks(item, channelId), [item, channelId]);

  const isOnlyCardLink =
    (canvasData && canvasData.isOnlyLink) ||
    (huddleLinks.length > 0 && huddleLinks.every((l) => l.isOnlyLink));

  const resolvedText = isOnlyCardLink
    ? ''
    : canvasData?.cleanText ?? (huddleLinks[0]?.cleanText ?? visibleText);

  const shouldShowText =
    !isOnlyCardLink &&
    (!!resolvedText.trim() || !!visibleHtml.replace(/<[^>]*>/g, '').trim());

  const separateAttachmentCards = !isDeleted && attachments.length > 1
    && !['audio', 'gif'].includes(item.contentType) && item.type !== 'audio';
  const hasBody = !!visibleText.trim() || !!visibleHtml.replace(/<[^>]*>/g, '').trim()
    || showReplyQuote || item.forwardMeta?.isForwarded || Boolean(canvasData) || huddleLinks.length > 0;
  const isCardOnly =
    isOnlyCardLink &&
    !showReplyQuote &&
    !item.forwardMeta?.isForwarded &&
    attachments.length === 0;

  const bubblePresentation = [
    styles.bubble,
    bubbleRadiusStyle,
    isCardOnly
      ? {
          backgroundColor: 'transparent',
          borderWidth: 0,
          paddingHorizontal: 0,
          paddingVertical: 0,
          alignSelf: isMe ? 'flex-end' : 'flex-start',
        }
      : {
          backgroundColor: isMe
            ? colors.messageBubbleSent
            : colors.messageBubbleReceived,
          alignSelf: isMe ? 'flex-end' : 'flex-start',
          borderWidth: isMe ? 0 : StyleSheet.hairlineWidth,
          borderColor: isMe ? 'transparent' : colors.border,
        },
    isReplyTarget && {
      borderWidth: 2,
      borderColor: colors.primary,
    },
    isHighlighted && !isReplyTarget && {
      borderWidth: 2,
      borderColor: colors.primary,
    },
  ];
  const attachmentPresentation = [styles.bubble, {
    backgroundColor: isMe ? colors.messageBubbleSent : colors.messageBubbleReceived,
    alignSelf: isMe ? 'flex-end' : 'flex-start',
    borderWidth: isMe ? 0 : StyleSheet.hairlineWidth,
    borderColor: colors.border,
    ...(isReplyTarget || isHighlighted ? { borderWidth: 2, borderColor: colors.primary } : {}),
  }];


  return (
    <RNView 
      style={isReplyTarget
        ? {
            backgroundColor: (colors.primary || "#6366F1") + "28",
            marginHorizontal: -12,
            paddingHorizontal: scale(12),
            paddingVertical: verticalScale(6),
            borderRadius: moderateScale(8),
          }
        : null}
    >
      {showDateSep && renderDateSeparator(item.createdAt)}

      <RNView
        style={[
          styles.messageContainer,
          isMe ? styles.myMessage : styles.theirMessage,
          isCompact && styles.messageCompact,
        ]}
      >
        {!isMe && !isCompact && (
          <RNTouchableOpacity 
            onPress={() => {
              const senderId = messageSender?._id || messageSender?.id || (typeof messageSender === 'string' ? messageSender : null) || getAuthorId(item);
              const userObj = (channelMembers || []).find((m) => m._id === senderId) || messageSender;
              navigation.navigate("UserProfile", { user: userObj, channelId, messageId: item._id });
            }}
            activeOpacity={0.7}
          >
            <AppAvatar
              user={messageSender}
              size={32}
              showStatus={false}
              style={{ marginTop: verticalScale(2) }}
            />
          </RNTouchableOpacity>
        )}
        {!isMe && isCompact && <RNView style={{ width: scale(32) }} />}

        <RNView
          style={[
            styles.messageContent,
            isMe ? styles.messageContentMe : styles.messageContentThem,
            { maxWidth: maxBubbleWidth, flexShrink: 1 }
          ]}
        >
          {!isMe && !isCompact && (
            <RNView style={styles.senderRow}>
              <RNText style={[styles.senderName, { color: colors.textSecondary }]} numberOfLines={1}>
                {messageSender?.name || "Unknown"}
              </RNText>
              <RNText style={[styles.timestamp, { color: colors.textTertiary }]}>
                {formatTime(item.createdAt)}
              </RNText>
            </RNView>
          )}

          <RNView
            style={separateAttachmentCards ? { alignSelf: isMe ? 'flex-end' : 'flex-start', maxWidth: '100%' } : bubblePresentation}
          >
            <RNView style={separateAttachmentCards && hasBody ? bubblePresentation : null}>
            {showReplyQuote ? (
              <ReplyQuotePreview
                replyTo={resolvedReplyTo}
                colors={colors}
                isMe={isMe}
                variant="bubble"
                senderNameOverride={replySenderOverride}
                onPress={
                  onReplyPreviewPress
                    ? () =>
                        onReplyPreviewPress(
                          resolvedReplyTo?.messageId || item.parentMessageId
                        )
                    : undefined
                }
              />
            ) : null}
            <Pressable
              onLongPress={() => !isDeleted && showMessageActions(item)}
              delayLongPress={350}
            >
            {item.forwardMeta?.isForwarded && (
              <RNView style={[styles.forwardedRow, { borderBottomColor: colors.border }]}>
                <Reply size={12} color={contentColor} style={{ marginRight: scale(4), transform: [{ scaleX: -1 }] }} />
                <RNText style={[styles.forwardedText, { color: contentColor, opacity: 0.8 }]}>
                  Forwarded from{" "}
                  <RNText style={{ fontWeight: "700" }}>
                    {item.forwardMeta.originalChannelName
                      ? (item.forwardMeta.originalChannelType === "dm"
                          ? item.forwardMeta.originalChannelName
                          : `#${item.forwardMeta.originalChannelName}`)
                      : item.forwardMeta.originalSenderName || "Unknown"}
                  </RNText>
                </RNText>
              </RNView>
            )}

            {isDeleted ? (
              <RNView>
                <RNText style={[styles.messageText, { color: colors.textTertiary, fontStyle: "italic", marginBottom: (isActivityCard && item.content && item.content !== '[Message deleted]') ? 4 : 0 }]}>
                  {deletedText}
                </RNText>
                {isActivityCard && (item.htmlContent || item.content) && item.content !== '[Message deleted]' && (
                  <RichText
                    html={visibleHtml}
                    text={visibleText}
                    mentions={item.mentions}
                    searchQuery={searchQuery}
                    navigation={navigation}
                    channelId={channelId}
                    onMentionPress={(userId) => {
                      const userObj = (channelMembers || []).find((m) => m._id === userId) || { _id: userId };
                      navigation.navigate("UserProfile", { user: userObj, channelId, messageId: item._id });
                    }}
                    colors={richTextColors}
                    baseStyle={{ color: contentColor, fontSize: moderateScale(15), lineHeight: 22 }}
                  />
                )}
              </RNView>
            ) : item.contentType === 'audio' || item.type === 'audio' ? (
              <AudioMessagePlayer
                audioUrl={item.audioUrl || item.audioMeta?.audioUrl || attachments[0]?.url || attachments[0]?.secureUrl}
                duration={item.duration || item.audioMeta?.duration}
                fileSize={item.audioMeta?.fileSize || attachments[0]?.fileSize}
                colors={colors}
                isMe={isMe}
                onLongPress={() => !isDeleted && showMessageActions(item, attachments[0] || { url: item.audioUrl || item.audioMeta?.audioUrl })}
              />
            ) : !separateAttachmentCards && (item.contentType === 'video' || item.type === 'video') ? (
              <VideoMessagePlayer
                videoUrl={item.videoUrl || item.videoMeta?.videoUrl || attachments[0]?.url || attachments[0]?.secureUrl}
                thumbnailUrl={item.thumbnailUrl || item.videoMeta?.thumbnailUrl || attachments[0]?.thumbnailUrl}
                width={item.width || item.videoMeta?.width}
                height={item.height || item.videoMeta?.height}
                colors={colors}
                onLongPress={() => !isDeleted && showMessageActions(item, attachments[0] || { url: item.videoUrl || item.videoMeta?.videoUrl, mimeType: 'video/mp4', thumbnailUrl: item.thumbnailUrl || item.videoMeta?.thumbnailUrl })}
              />
            ) : item.contentType === 'gif' && item.gifMeta ? (
              <GifRenderer item={item} contentColor={contentColor} styles={styles} />
            ) : (shouldShowText || canvasData || huddleLinks.length > 0) ? (
              <RNView>
                {shouldShowText && (
                  <RichText
                    html={visibleHtml}
                    text={resolvedText}
                    mentions={item.mentions}
                    searchQuery={searchQuery}
                    navigation={navigation}
                    channelId={channelId}
                    onMentionPress={(userId) => {
                      const userObj = (channelMembers || []).find((m) => m._id === userId) || { _id: userId };
                      navigation.navigate("UserProfile", { user: userObj, channelId, messageId: item._id });
                    }}
                    colors={richTextColors}
                    baseStyle={{ color: contentColor, fontSize: moderateScale(15), lineHeight: 22 }}
                  />
                )}
                {canvasData && (
                  <CanvasDocumentCard
                    canvasData={canvasData}
                    channelId={channelId}
                    navigation={navigation}
                    colors={colors}
                  />
                )}
                {huddleLinks.length > 0 &&
                  huddleLinks.map((link, idx) => (
                    <HuddleLinkCard
                      key={`${link.workspaceId || 'ws'}:${link.channelId || idx}`}
                      link={link}
                      channelId={channelId}
                      channelName={channelName}
                      colors={colors}
                    />
                  ))}
              </RNView>
            ) : null}

            </Pressable>
            </RNView>
            {!isDeleted && attachments.length > 0 && (separateAttachmentCards || (!['audio', 'video'].includes(item.contentType) && !['audio', 'video'].includes(item.type))) && (
              <RNView style={{ marginTop: verticalScale(4), width: '100%', gap: 4 }}>
                {attachments.map((file, i) => {
                  const kind = getFileKind(file.mimeType, file.name || file.fileName, file.url || file.secureUrl);
                  const card = kind === 'video' ? (
                    <VideoMessagePlayer
                      videoUrl={file.url || file.secureUrl}
                      thumbnailUrl={file.thumbnailUrl}
                      width={file.width || 16}
                      height={file.height || 9}
                      colors={colors}
                      onLongPress={() => !isDeleted && showMessageActions(item, file)}
                    />
                  ) : (
                    <MobileFileCard file={file} colors={colors} isUploading={item.pending || item.status === 'pending' || file.isOptimisticPreview} onLongPress={() => !isDeleted && showMessageActions(item, file)} />
                  );
                  return <RNView key={file._id || file.id || file.url || i} style={separateAttachmentCards ? attachmentPresentation : null}>{card}</RNView>;
                })}
              </RNView>
            )}

            <Pressable onLongPress={() => !isDeleted && showMessageActions(item)} delayLongPress={350}>
            <RNView style={[styles.timestampRow, isCardOnly && { justifyContent: isMe ? 'flex-end' : 'flex-start', marginTop: 2, paddingHorizontal: 4 }]}>
              <RNText
                style={[
                  styles.timestamp,
                  { color: isCardOnly ? colors.textTertiary : (isMe && !separateAttachmentCards ? colors.messageTextSent : colors.textTertiary), opacity: 0.7 },
                ]}
              >
                {formatTime(item.createdAt)}
              </RNText>
              {item.isEdited && !isDeleted && (
                <RNText style={[styles.editedLabel, { color: isMe && !separateAttachmentCards ? colors.messageTextSent : colors.textTertiary }]}>
                  {" "}(edited)
                </RNText>
              )}
              {item.isPinned && (
                <Pin size={10} color={isMe && !separateAttachmentCards ? colors.messageTextSent : colors.textTertiary} style={{ marginLeft: scale(4), opacity: 0.7 }} />
              )}
              <MessageStatusTicks message={item} colors={colors} isMe={isMe} size={12} />
            </RNView>
            </Pressable>

            {isSaved && !isDeleted && (
              <RNView style={{ position: 'absolute', top: verticalScale(-14), right: scale(-10), backgroundColor: colors.card, borderRadius: moderateScale(10), padding: moderateScale(2), elevation: 2, zIndex: 99, shadowColor: '#000', shadowOpacity: 0.1, shadowRadius: 2, shadowOffset: { width: scale(0), height: verticalScale(1) } }}>
                <Bookmark size={12} color={colors.primary} fill={colors.primary} />
              </RNView>
            )}
          </RNView>

          {!isDeleted && (
            <ReactionBar
              reactions={item.reactions}
              messageId={item._id}
              currentUserId={user?._id}
              channelMembers={channelMembers}
              onAddReaction={(emoji) => addReaction(item._id, emoji)}
              onRemoveReaction={(emoji) => removeReaction(item._id, emoji)}
              onOpenPicker={() => setEmojiPickerTarget(item._id)}
              colors={colors}
            />
          )}

          {hasThread && (
            <RNTouchableOpacity
              style={[styles.threadIndicator, { borderColor: colors.border }]}
              onPress={() => {
                navigation.navigate("ThreadDetail", {
                  rootMessageId: item._id,
                  channelId,
                  channelName,
                  rootContent: item.content,
                  rootHtmlContent: item.htmlContent,
                  replyCount: item.replyCount || 0,
                  rootAuthor: resolveMessageSender(item),
                });
              }}
              activeOpacity={0.7}
            >
              <RNView style={styles.threadAvatars}>
                {(item.threadParticipants || []).slice(0, 3).map((p, i) => (
                  <AppAvatar
                    key={p._id || i}
                    user={p}
                    size={18}
                    showStatus={false}
                    style={{ marginLeft: i > 0 ? -6 : 0 }}
                  />
                ))}
              </RNView>
              <RNText style={[styles.threadText, { color: colors.primary }]}>
                {item.replyCount} {item.replyCount === 1 ? "reply" : "replies"}
              </RNText>
              {item.lastReplyAt && (
                <RNText style={[styles.threadTime, { color: colors.textTertiary }]}>
                  Last reply {formatTime(item.lastReplyAt)}
                </RNText>
              )}
            </RNTouchableOpacity>
          )}
        </RNView>
      </RNView>
    </RNView>
  );
}, (prevProps, nextProps) => {
  // Custom memo comparison for extreme performance
  const prevIdStr = prevProps.item._id ? String(prevProps.item._id) : prevProps.item.tempId;
  const nextIdStr = nextProps.item._id ? String(nextProps.item._id) : nextProps.item.tempId;

  const prevIsReplyTarget =
    prevProps.highlightedMessageId != null &&
    String(prevProps.highlightedMessageId) === prevIdStr;
  const nextIsReplyTarget =
    nextProps.highlightedMessageId != null &&
    String(nextProps.highlightedMessageId) === nextIdStr;

  const prevIsSearchHighlight =
    prevProps.searchQuery &&
    prevProps.searchResults.length > 0 &&
    prevProps.searchResults[prevProps.currentMatch] === prevProps.index;
  const nextIsSearchHighlight =
    nextProps.searchQuery &&
    nextProps.searchResults.length > 0 &&
    nextProps.searchResults[nextProps.currentMatch] === nextProps.index;

  return (
    prevProps.item === nextProps.item &&
    prevProps.item?.isDeleted === nextProps.item?.isDeleted &&
    prevProps.prevItem === nextProps.prevItem &&
    prevProps.nextItem === nextProps.nextItem &&
    prevProps.replyParent === nextProps.replyParent &&
    prevProps.channelMembers === nextProps.channelMembers &&
    prevProps.maxBubbleWidth === nextProps.maxBubbleWidth &&
    prevProps.user?._id === nextProps.user?._id &&
    prevIsReplyTarget === nextIsReplyTarget &&
    prevIsSearchHighlight === nextIsSearchHighlight &&
    prevProps.searchQuery === nextProps.searchQuery &&
    prevProps.onReplyPreviewPress === nextProps.onReplyPreviewPress &&
    prevProps.colors.background === nextProps.colors.background
  );
});

export default ChatMessageItem;

