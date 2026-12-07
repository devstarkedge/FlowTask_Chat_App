import { isVisibleReport } from '../services/reportingAccess';
import { queryClient } from './queryClient';
import { queryKeys } from './queryKeys';
import { orderMessageRecords } from '../utils/messageTimeline';

function normalizeChannelId(channelId) {
  if (!channelId) return '';
  return String(channelId?._id || channelId);
}

const STATUS_RANK = {
  pending: 0,
  sent: 1,
  delivered: 2,
  seen: 3,
  read: 3,
};

const pendingStatusUpdates = new Map();
const PENDING_STATUS_TTL_MS = 60 * 1000;

export function normalizeMessageStatus(status) {
  if (status === 'read') return 'seen';
  return status || 'sent';
}

function getStatusRank(msg) {
  if (!msg) return -1;
  if (msg.pending) return STATUS_RANK.pending;
  if (msg.seenAt || msg.status === 'seen' || msg.status === 'read') return STATUS_RANK.seen;
  if (msg.deliveredAt || msg.status === 'delivered') return STATUS_RANK.delivered;
  if (msg.status && STATUS_RANK[msg.status] !== undefined) return STATUS_RANK[msg.status];
  return STATUS_RANK.sent;
}

export function mergeMessageStatus(existingMsg, incomingMsg) {
  if (!existingMsg) return incomingMsg;
  if (!incomingMsg) return existingMsg;

  const existingRank = getStatusRank(existingMsg);
  const incomingRank = getStatusRank(incomingMsg);

  const deliveredAt = incomingMsg.deliveredAt || existingMsg.deliveredAt || undefined;
  const seenAt = incomingMsg.seenAt || existingMsg.seenAt || undefined;

  if (existingRank > incomingRank) {
    return {
      ...incomingMsg,
      status: normalizeMessageStatus(existingMsg.status || (existingRank >= STATUS_RANK.seen ? 'seen' : 'delivered')),
      ...(deliveredAt ? { deliveredAt } : {}),
      ...(seenAt ? { seenAt } : {}),
    };
  }

  return {
    ...incomingMsg,
    status: normalizeMessageStatus(incomingMsg.status || (incomingRank >= STATUS_RANK.seen ? 'seen' : incomingRank >= STATUS_RANK.delivered ? 'delivered' : 'sent')),
    ...(deliveredAt ? { deliveredAt } : {}),
    ...(seenAt ? { seenAt } : {}),
  };
}

function recordPendingStatus(messageId, status, timestamps = {}) {
  if (!messageId) return;
  const key = String(messageId);
  const prev = pendingStatusUpdates.get(key);
  const nextRank = STATUS_RANK[normalizeMessageStatus(status)] ?? 1;
  const prevRank = prev ? (STATUS_RANK[normalizeMessageStatus(prev.status)] ?? 1) : -1;

  pendingStatusUpdates.set(key, {
    status: nextRank >= prevRank ? normalizeMessageStatus(status) : prev.status,
    deliveredAt: timestamps.deliveredAt || prev?.deliveredAt,
    seenAt: timestamps.seenAt || prev?.seenAt,
    ts: Date.now(),
  });

  if (pendingStatusUpdates.size > 200) {
    const now = Date.now();
    for (const [k, v] of pendingStatusUpdates.entries()) {
      if (now - v.ts > PENDING_STATUS_TTL_MS) pendingStatusUpdates.delete(k);
    }
  }
}

export function consumePendingStatus(messageId) {
  if (!messageId) return null;
  const key = String(messageId);
  const entry = pendingStatusUpdates.get(key);
  if (!entry) return null;
  pendingStatusUpdates.delete(key);
  if (Date.now() - entry.ts > PENDING_STATUS_TTL_MS) return null;
  return entry;
}

export const updateMessageStatusInCache = (channelId, messageId, messageIds, status, timestamps = {}) => {
  const normalizedStatus = normalizeMessageStatus(status);
  const targetIds = new Set(
    (Array.isArray(messageIds) && messageIds.length > 0 ? messageIds : messageId ? [messageId] : [])
      .filter(Boolean)
      .map(String)
  );
  if (targetIds.size === 0) return;

  const applyToPages = (queryKey, oldData) => {
    if (!oldData?.pages) return false;
    let matchedAny = false;
    const newPages = oldData.pages.map((page) => {
      let pageChanged = false;
      const newItems = page.items.map((m) => {
        if (!targetIds.has(String(m._id))) return m;
        matchedAny = true;
        const merged = mergeMessageStatus(m, {
          ...m,
          pending: false,
          status: normalizedStatus,
          ...(timestamps.deliveredAt ? { deliveredAt: timestamps.deliveredAt } : {}),
          ...(timestamps.seenAt ? { seenAt: timestamps.seenAt } : {}),
        });
        if (
          merged.status === m.status &&
          merged.deliveredAt === m.deliveredAt &&
          merged.seenAt === m.seenAt &&
          merged.pending === m.pending
        ) {
          return m;
        }
        pageChanged = true;
        return merged;
      });
      return pageChanged ? { ...page, items: newItems } : page;
    });

    if (newPages.some((p, idx) => p !== oldData.pages[idx])) {
      queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
    }
    return matchedAny;
  };

  let found = false;
  if (channelId) {
    const queryKey = queryKeys.messages(String(channelId));
    found = applyToPages(queryKey, queryClient.getQueryData(queryKey));
  } else {
    const queries = queryClient.getQueriesData({ queryKey: ['messages'] });
    for (const [qk, data] of queries) {
      if (applyToPages(qk, data)) found = true;
    }
  }

  if (!found) {
    for (const id of targetIds) {
      recordPendingStatus(id, normalizedStatus, timestamps);
    }
  }
};

export const updateThreadReplyInCache = (replyId, updates) => {
  const queries = queryClient.getQueriesData({ queryKey: ['threadReplies'] });
  queries.forEach(([queryKey, oldData]) => {
    if (!oldData || !oldData.pages) return;
    const newPages = oldData.pages.map(page => ({
      ...page,
      items: page.items.map(r => r._id === replyId ? { ...r, ...updates } : r)
    }));
    queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
  });
};

export const removeThreadReplyFromCache = (replyId) => {
  const queries = queryClient.getQueriesData({ queryKey: ['threadReplies'] });
  queries.forEach(([queryKey, oldData]) => {
    if (!oldData || !oldData.pages) return;
    const newPages = oldData.pages.map(page => ({
      ...page,
      items: page.items.map(r => String(r._id) === String(replyId) ? {
        ...r,
        isDeleted: true,
        content: '',
        htmlContent: '',
        fileReferences: [],
        attachments: [],
        files: [],
        deletedAt: r.deletedAt || new Date().toISOString(),
      } : r)
    }));
    queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
  });
};

export const addThreadReplyToCache = (rootMessageId, reply) => {
  const queryKey = queryKeys.threadReplies(rootMessageId);
  const oldData = queryClient.getQueryData(queryKey);
  if (!oldData || !oldData.pages) return;
  
  const newPages = [...oldData.pages];
  if (newPages.length > 0) {
    const firstPage = newPages[0];
    // Dedup
    if (firstPage.items.some(r => r._id === reply._id || (reply.tempId && r._id === reply.tempId))) return;
    
    newPages[0] = {
      ...firstPage,
      items: [reply, ...firstPage.items].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
    };
    queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
  }
};

/**
 * Reconcile a pending optimistic thread reply with the confirmed server reply.
 * Replaces the tempId entry in threadReplies cache and removes any duplicates.
 */
export const reconcileThreadReplyInCache = (rootMessageId, tempId, serverReply) => {
  const queryKey = queryKeys.threadReplies(rootMessageId);
  const oldData = queryClient.getQueryData(queryKey);
  if (!oldData || !oldData.pages) return;

  const serverIdStr = String(serverReply._id);
  let reconciled = false;

  const newPages = oldData.pages.map(page => {
    const newItems = page.items
      .map(r => {
        if (r._id === tempId) {
          reconciled = true;
          return { ...serverReply, pending: false, tempId };
        }
        return r;
      })
      // Remove any duplicate that arrived via socket before ACK
      .filter(r => !(String(r._id) === serverIdStr && r._id !== tempId && r.tempId !== tempId));
    return { ...page, items: newItems };
  });

  // Safety net: if optimistic entry was already evicted, append the server reply
  if (!reconciled) {
    const firstPage = newPages[0];
    if (firstPage && !firstPage.items.some(r => String(r._id) === serverIdStr)) {
      newPages[0] = {
        ...firstPage,
        items: [...firstPage.items, { ...serverReply, pending: false, tempId }]
          .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)),
      };
    }
  }

  queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
};

export const addReactionToThreadReplyCache = (replyId, emoji, user) => {
  const queries = queryClient.getQueriesData({ queryKey: ['threadReplies'] });
  queries.forEach(([queryKey, oldData]) => {
    if (!oldData || !oldData.pages) return;
    const newPages = oldData.pages.map(page => ({
      ...page,
      items: page.items.map(r => {
        if (r._id !== replyId) return r;
        const reactions = [...(r.reactions || [])];
        const existing = reactions.find(rx => rx.emoji === emoji);
        if (existing) {
          if (existing.userIds?.includes(user._id)) return r;
          existing.users = [...(existing.users || []), user];
          existing.userIds = [...(existing.userIds || []), user._id];
          existing.count = (existing.count || 0) + 1;
        } else {
          reactions.push({ emoji, users: [user], userIds: [user._id], count: 1 });
        }
        return { ...r, reactions };
      })
    }));
    queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
  });
};

export const removeReactionFromThreadReplyCache = (replyId, emoji, userId) => {
  const queries = queryClient.getQueriesData({ queryKey: ['threadReplies'] });
  queries.forEach(([queryKey, oldData]) => {
    if (!oldData || !oldData.pages) return;
    const newPages = oldData.pages.map(page => ({
      ...page,
      items: page.items.map(r => {
        if (r._id !== replyId) return r;
        const reactions = (r.reactions || []).map(rx => {
          if (rx.emoji !== emoji) return rx;
          const users = (rx.users || []).filter(u => u._id !== userId);
          const userIds = (rx.userIds || []).filter(id => id !== userId);
          return { ...rx, users, userIds, count: users.length };
        }).filter(rx => rx.count > 0);
        return { ...r, reactions };
      })
    }));
    queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
  });
};

export const reconcileMessageInCache = (channelId, tempId, serverMessage) => {
  const cid = normalizeChannelId(channelId);
  if (!cid) return;
  const queryKey = queryKeys.messages(cid);
  const oldData = queryClient.getQueryData(queryKey);
  if (!oldData || !oldData.pages) return;

  // Replace the optimistic entry (matched by tempId or by real server _id)
  // and remove any duplicate that may have already arrived via the socket.
  const serverIdStr = String(serverMessage._id);
  const bufferedStatus = consumePendingStatus(serverIdStr);
  const enrichedServerMessage = bufferedStatus
    ? mergeMessageStatus(serverMessage, { ...serverMessage, ...bufferedStatus })
    : serverMessage;
  let reconciled = false;

  const newPages = oldData.pages.map(page => {
    // First pass: find the optimistic item and replace it
    const newItems = page.items
      .map(m => {
        if (m._id === tempId || String(m._id) === serverIdStr) {
          reconciled = true;
          const merged = mergeMessageStatus(m, enrichedServerMessage);
          return { 
            ...merged, 
            pending: false, 
            tempId,
            optimisticAttachments: m.optimisticAttachments || enrichedServerMessage.optimisticAttachments 
          };
        }
        return m;
      })
      // Second pass: remove any duplicate of the real server _id that arrived via socket
      .filter((m, idx, arr) => {
        if (String(m._id) !== serverIdStr) return true;
        // Keep only the first occurrence (the reconciled one)
        return arr.findIndex(x => String(x._id) === serverIdStr) === idx;
      });
    return { ...page, items: orderMessageRecords(newItems) };
  });

  // If tempId wasn't found (already evicted), ensure server message is present
  if (!reconciled) {
    const firstPage = newPages[0];
    if (firstPage) {
      const alreadyPresent = firstPage.items.some(m => String(m._id) === serverIdStr);
      if (!alreadyPresent) {
        newPages[0] = {
          ...firstPage,
          items: orderMessageRecords([...firstPage.items, { ...enrichedServerMessage, pending: false, tempId }]),
        };
      }
    }
  }

  queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
};

export const updateMessageStatusLocalInCache = (channelId, tempId, status) => {
  const queryKey = queryKeys.messages(channelId);
  const oldData = queryClient.getQueryData(queryKey);
  if (!oldData || !oldData.pages) return;

  const newPages = oldData.pages.map(page => ({
    ...page,
    items: page.items.map(m => m._id === tempId ? { ...m, deliveryStatus: status, pending: status === 'pending' } : m)
  }));
  queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
};

export const markMessageFailedInCache = (channelId, tempId, error) => {
  const queryKey = queryKeys.messages(channelId);
  const oldData = queryClient.getQueryData(queryKey);
  if (!oldData || !oldData.pages) return;

  const newPages = oldData.pages.map(page => ({
    ...page,
    items: page.items.map(m => m._id === tempId ? { ...m, pending: false, failed: true, error } : m)
  }));
  queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
};

export const addMessageToCache = (channelId, message) => {
  if (!isVisibleReport(message)) return;
  const cid = normalizeChannelId(channelId);
  if (!cid) return;
  const queryKey = queryKeys.messages(cid);
  const oldData = queryClient.getQueryData(queryKey);
  if (!oldData?.pages?.length) {
    queryClient.setQueryData(queryKey, {
      pages: [{ items: [message], hasMore: false, nextCursor: null }], pageParams: [null],
      _historyIncomplete: true,
    });
    // Seed the live record without pretending it is a complete history page.
    queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
    return;
  }

  const cachedItems = oldData.pages.flatMap(page => page.items || []);
  const alias = message.tempId || message.clientMessageId;
  if (alias && cachedItems.some(item => String(item._id) === String(alias))) {
    reconcileMessageInCache(channelId, String(alias), message);
    return;
  }
  if (cachedItems.some(item => String(item._id) === String(message._id))) {
    if (message?.huddleMeta) updateMessageInCache(cid, message);
    return;
  }

  const newPages = [...oldData.pages];
  if (newPages.length > 0) {
    const firstPage = newPages[0];
    // Dedup: skip if the message (or its pending twin) is already in the page
    if (firstPage.items.some(m =>
      String(m._id) === String(message._id) ||
      (message.tempId && m._id === message.tempId)
    )) return;

    newPages[0] = {
      ...firstPage,
      // Socket arrival can be out of order; use the same ordering as history.
      items: orderMessageRecords([...firstPage.items, message]),
    };
    queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
    if (oldData._historyIncomplete) queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
  }
};

export const updateMessageInCache = (channelId, message) => {
  if (!isVisibleReport(message)) return;
  const cid = normalizeChannelId(channelId);
  if (!cid) return;
  const queryKey = queryKeys.messages(cid);
  const oldData = queryClient.getQueryData(queryKey);
  if (!oldData || !oldData.pages) {
    if (message?.huddleMeta) addMessageToCache(cid, message);
    return;
  }

  let found = false;
  const targetId = String(message._id);
  const newPages = oldData.pages.map(page => ({
    ...page,
    items: page.items.map(m => {
      if (String(m._id) !== targetId) return m;
      found = true;
      return { ...m, ...message };
    })
  }));
  if (!found && message?.huddleMeta) {
    addMessageToCache(cid, message);
    return;
  }
  queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
};

export const removeMessageFromCache = (channelId, messageId, hardDelete = false) => {
  const cid = normalizeChannelId(channelId);
  if (!cid) return;
  const queryKey = queryKeys.messages(cid);
  const oldData = queryClient.getQueryData(queryKey);
  if (!oldData || !oldData.pages) return;

  const newPages = oldData.pages.map(page => ({
    ...page,
    items: page.items.filter(m => !hardDelete || String(m._id) !== String(messageId)).map(m => String(m._id) === String(messageId) ? {
      ...m,
      isDeleted: true,
      content: '',
      htmlContent: '',
      fileReferences: [],
      attachments: [],
      files: [],
      deletedAt: m.deletedAt || new Date().toISOString(),
    } : m)
  }));
  queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
};

export const addReactionToMessageCache = (channelId, messageId, emoji, user) => {
  const queryKey = queryKeys.messages(channelId);
  const oldData = queryClient.getQueryData(queryKey);
  if (!oldData || !oldData.pages) return;

  const newPages = oldData.pages.map(page => ({
    ...page,
    items: page.items.map(m => {
      if (m._id !== messageId) return m;
      const reactions = [...(m.reactions || [])];
      const existing = reactions.find(rx => rx.emoji === emoji);
      if (existing) {
        if (existing.userIds?.includes(user._id)) return m;
        existing.users = [...(existing.users || []), user];
        existing.userIds = [...(existing.userIds || []), user._id];
        existing.count = (existing.count || 0) + 1;
      } else {
        reactions.push({ emoji, users: [user], userIds: [user._id], count: 1 });
      }
      return { ...m, reactions };
    })
  }));
  queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
};

export const removeReactionFromMessageCache = (channelId, messageId, emoji, userId) => {
  const queryKey = queryKeys.messages(channelId);
  const oldData = queryClient.getQueryData(queryKey);
  if (!oldData || !oldData.pages) return;

  const newPages = oldData.pages.map(page => ({
    ...page,
    items: page.items.map(m => {
      if (m._id !== messageId) return m;
      const reactions = (m.reactions || []).map(rx => {
        if (rx.emoji !== emoji) return rx;
        const users = (rx.users || []).filter(u => u._id !== userId);
        const userIds = (rx.userIds || []).filter(id => id !== userId);
        return { ...rx, users, userIds, count: users.length };
            }).filter(rx => rx.count > 0);
      return { ...m, reactions };
    })
  }));
  queryClient.setQueryData(queryKey, { ...oldData, pages: newPages });
};

/**
 * Invalidate the cached reaction-details query so an open details popup — or
 * the next open — reflects live changes from reaction:add / reaction:remove
 * socket events.
 */
export const invalidateReactionDetails = (messageId, emoji) => {
  if (!messageId || !emoji) return;
  queryClient.invalidateQueries({
    queryKey: ['reactionDetails', String(messageId), emoji],
  });
};
