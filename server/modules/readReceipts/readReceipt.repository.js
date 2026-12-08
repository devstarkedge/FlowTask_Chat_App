import ReadReceipt from './readReceipt.model.js';
import Message from '../messages/Message.model.js';
import { injectWorkspaceFilter } from '../../middleware/workspaceContext.js';
import { isChatUnreadMessage } from '../../../shared/projectActivity.js';
import Channel from '../channels/Channel.model.js';

/**
 * ReadReceipt Repository — data access layer for read receipt documents.
 * Centralizes all database queries following the Model → Repository → Service pattern.
 * All query methods accept an optional workspaceId for multi-tenant scoping.
 */

class ReadReceiptRepository {
  /**
   * Get unread counts for all channels where a user has unread messages.
   * @param {string} userId
   * @param {string} [workspaceId]
   * @returns {Promise<Array<{ channelId, unreadCount, unreadMentionCount }>>}
   */
  async getUnreadCounts(userId, workspaceId) {
    const filter = injectWorkspaceFilter(
      { userId, unreadCount: { $gt: 0 }, messageId: null },
      workspaceId,
    );
    return ReadReceipt.find(
      filter,
      { channelId: 1, unreadCount: 1, unreadMentionCount: 1, lastReadMessageId: 1, _id: 0 },
    ).lean();
  }

  /**
   * Mark a channel as fully read for a user.
   * @param {string} userId
   * @param {string} channelId
   * @param {string|null} lastMessageId
   * @param {string} [workspaceId]
   * @returns {Promise<ReadReceipt>}
   */
  async markChannelAsRead(userId, channelId, lastMessageId, workspaceId) {
    const filter = injectWorkspaceFilter({ userId, channelId, messageId: null }, workspaceId);
    let resolvedLastMessageId = lastMessageId;
    if (!resolvedLastMessageId) {
      const channel = await Channel.findOne(
        injectWorkspaceFilter({ _id: channelId }, workspaceId),
      ).lean().catch(() => null);
      const latestCandidates = await Message.find(
        injectWorkspaceFilter({ channelId, isDeleted: false, threadId: null }, workspaceId),
        { _id: 1, channelId: 1, workspaceId: 1, authorId: 1, contentType: 1, flowTaskRef: 1, activityMeta: 1, reportingMeta: 1, reportingEventId: 1, forwardMeta: 1, huddleMeta: 1, threadId: 1, isDeleted: 1 },
      )
        .populate('authorId', 'flowTaskUserId')
        .sort({ createdAt: -1, _id: -1 })
        .limit(30)
        .lean();
      const latestChatMsg = latestCandidates.find((m) => isChatUnreadMessage(channel, m, workspaceId)) || latestCandidates[0];
      resolvedLastMessageId = latestChatMsg?._id || null;
    }
    const updateFields = {
      lastReadAt: new Date(),
      unreadCount: 0,
      unreadMentionCount: 0,
      workspaceId,
    };
    if (resolvedLastMessageId) {
      updateFields.lastReadMessageId = resolvedLastMessageId;
    }
    return ReadReceipt.findOneAndUpdate(
      filter,
      updateFields,
      { upsert: true, returnDocument: 'after' },
    );
  }

  /**
   * Set explicit unread boundary and count (e.g. mark-as-unread).
   */
  async setUnreadBoundary(userId, channelId, lastReadMessageId, unreadCount, workspaceId) {
    const filter = injectWorkspaceFilter({ userId, channelId, messageId: null }, workspaceId);
    return ReadReceipt.findOneAndUpdate(
      filter,
      { $set: { lastReadMessageId, unreadCount, workspaceId } },
      { upsert: true, returnDocument: 'after' },
    );
  }

  /**
   * Increment unread count for all users in a channel except the author.
   * @param {string} channelId
   * @param {string} excludeUserId
   * @param {boolean} hasMention
   * @param {string} [workspaceId]
   * @returns {Promise}
   */
  async incrementUnread(channelId, excludeUserId, hasMention = false, workspaceId) {
    const update = { $inc: { unreadCount: 1 } };
    if (hasMention) {
      update.$inc.unreadMentionCount = 1;
    }
    const filter = injectWorkspaceFilter({
      channelId,
      userId: { $ne: excludeUserId },
      messageId: null,
    }, workspaceId);
    return ReadReceipt.updateMany(filter, update);
  }

  /**
   * Get the read receipt for a specific user and channel.
   * @param {string} userId
   * @param {string} channelId
   * @param {string} [workspaceId]
   * @returns {Promise<ReadReceipt|null>}
   */
  async findByUserAndChannel(userId, channelId, workspaceId) {
    const filter = injectWorkspaceFilter({ userId, channelId, messageId: null }, workspaceId);
    return ReadReceipt.findOne(filter).lean();
  }

  /**
   * Create or ensure a read receipt exists for a user joining a channel.
   * @param {string} userId
   * @param {string} channelId
   * @param {string} [workspaceId]
   * @returns {Promise<ReadReceipt>}
   */
  async ensureExists(userId, channelId, workspaceId) {
    const filter = injectWorkspaceFilter({ userId, channelId, messageId: null }, workspaceId);
    return ReadReceipt.findOneAndUpdate(
      filter,
      { $setOnInsert: { unreadCount: 0, unreadMentionCount: 0, workspaceId } },
      { upsert: true, returnDocument: 'after' },
    );
  }

  /**
   * Remove all read receipts for a user leaving a channel.
   * @param {string} userId
   * @param {string} channelId
   * @param {string} [workspaceId]
   * @returns {Promise}
   */
  async removeByUserAndChannel(userId, channelId, workspaceId) {
    const filter = injectWorkspaceFilter({ userId, channelId, messageId: null }, workspaceId);
    return ReadReceipt.deleteOne(filter);
  }

  /**
   * Get all readers of a channel (for read receipt indicators).
   * @param {string} channelId
   * @param {string} [workspaceId]
   * @returns {Promise<Array<ReadReceipt>>}
   */
  async getChannelReaders(channelId, workspaceId) {
    const filter = injectWorkspaceFilter({ channelId }, workspaceId);
    return ReadReceipt.find(filter).lean();
  }
}

export default new ReadReceiptRepository();
