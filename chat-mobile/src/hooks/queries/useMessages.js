import { reportingSnapshot, isReportingSnapshotCurrent, isVisibleReport } from '../../services/reportingAccess';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api, { messageAPI } from '../../services/api';
import { queryKeys } from '../../queries/queryKeys';
import { useAuthStore } from '../../stores/authStore';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { shouldRetryChannelQuery } from '../../utils/channelAccess';
import { enqueueMessage } from '../../services/offlineQueue';
import { useChatStore } from '../../stores/chatStore';
import { fileAPI } from '../../services/api';
import { orderMessageRecords } from '../../utils/messageTimeline';
import { mergeMessageStatus, consumePendingStatus } from '../../queries/cacheUtils';

const mobileSendSeqByChannel = new Map();
const mobileClientSessionId = `mob-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

function nextMobileSendOrder(channelId) {
  const key = String(channelId);
  const nextSeq = (mobileSendSeqByChannel.get(key) || 0) + 1;
  mobileSendSeqByChannel.set(key, nextSeq);
  return { clientSessionId: mobileClientSessionId, clientSeq: nextSeq };
}

/**
 * useMessages — fetches channel messages using cursor-based pagination.
 *
 * Server contract:
 *   - GET /channels/:id/messages?limit=50           → returns up to 50 messages in
 *     oldest-to-newest (chronological) order.  No cursor = latest page.
 *   - GET /channels/:id/messages?limit=50&cursor=ID → returns up to 50 messages
 *     whose _id < cursor (i.e. older than cursor), also oldest-to-newest.
 *
 * So:
 *   - pages[0].items  = the LATEST 50 messages  (oldest item first in the array)
 *   - pages[1].items  = 50 messages older than pages[0].items[0]
 *   - The correct "load more" cursor is pages[N].items[0]._id  (the OLDEST item)
 *
 * Callers reverse the page array before flattening and apply canonical _id
 * ordering/deduplication before reversing records for an inverted list.
 */
export const useMessages = (channelId, options = {}) => {
  const queryClient = useQueryClient();
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);

  return useInfiniteQuery({
    queryKey: queryKeys.messages(channelId),
    queryFn: async ({ pageParam = null, signal }) => {
      const snapshot = reportingSnapshot();
      if (!isReportingSnapshotCurrent(snapshot, channelId)) return { items: [], hasMore: false, nextCursor: null };
      if (!channelId || !activeWorkspaceId) return { items: [], hasMore: false, nextCursor: null };

      const params = { limit: 50 };
      if (pageParam) params.cursor = pageParam;

      const { data } = await api.get(`/channels/${channelId}/messages`, { params, signal, headers: { 'X-Workspace-Id': activeWorkspaceId } });
      if (!isReportingSnapshotCurrent(snapshot, channelId)) throw new Error("Reporting access changed; refresh messages.");
      let apiMessages = data?.data?.items || [];
      const hasMore = data?.data?.hasMore || false;
      const serverNextCursor = data?.data?.nextCursor || null;

      // Prefer the server's primary page-boundary nextCursor so injected out-of-window
      // quoted parents don't pull the cursor backward and skip intermediate history.
      // Fall back to the oldest item in the page if the server didn't provide nextCursor.
      const oldestItem = apiMessages[0];
      let nextCursor = hasMore ? (serverNextCursor || (oldestItem ? oldestItem._id : null)) : null;

      // ─── Merge with existing cache to preserve optimistic / socket messages ──
      // When TanStack Query refetches (after staleTime), we keep local-only items
      // (pending optimistic entries, or socket-received messages not yet in the
      // API page) so they don't vanish on refresh.
      const existingData = queryClient.getQueryData(queryKeys.messages(channelId));
      if (existingData?.pages) {
        const pageIndex = !pageParam
          ? 0
          : (existingData.pageParams?.findIndex(param => String(param) === String(pageParam)) ?? -1);

        if (pageIndex !== -1 && existingData.pages[pageIndex]?.items) {
          const existingPage = existingData.pages[pageIndex];
          const existingItems = existingPage.items;
          // If this page already anchored a nextCursor to an older boundary before
          // new messages arrived at the top, keep the older boundary so subsequent
          // cached pages don't shift and drop their oldest messages on refetch.
          if (hasMore && existingPage.nextCursor && nextCursor && String(existingPage.nextCursor) < String(nextCursor)) {
            nextCursor = existingPage.nextCursor;
          }
          const existingById = new Map(existingItems.filter(m => m._id).map(m => [String(m._id), m]));
          const apiIds = new Set(apiMessages.map(m => String(m._id)));

          // Preserve higher monotonic delivery/read status from live socket events if API is slightly stale
          apiMessages = apiMessages.map(m => mergeMessageStatus(existingById.get(String(m._id)), m));

          // Keep items that:
          // 1. Are still pending (optimistic, not yet confirmed by server)
          // 2. Are NOT in the API response (arrived via socket or already reconciled
          //    with a real _id but the API page window doesn't include them yet)
          // NOTE: We deliberately do NOT filter by createdAt — a reconciled message
          // with a real _id can be older than the newest API message yet still absent
          // from this page; dropping it causes the "message disappears after send" bug.
          const localOnly = existingItems.filter(m => {
            if (m.reportingMeta) return false; // Server is authoritative for reporting visibility/retractions.
            if (m.pending) return true;          // always keep optimistic
            if (apiIds.has(String(m._id))) return false; // server returned it — use API version
            return true;                          // keep socket / reconciled items missing from page
          });

          if (localOnly.length > 0) {
            const combined = orderMessageRecords([...localOnly, ...apiMessages]);
            // Deduplicate: prefer API version (already filtered above, but safety net)
            const seen = new Set();
            apiMessages = combined.filter(m => {
              const key = String(m._id || m.tempId);
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });
          }
        }
      }

      // Filter out thread replies so they don't clutter the main chat screen.
      // A thread reply has threadId (and usually parentMessageId).
      // We still want to show regular inline quotes which might only have parentMessageId or replyTo without threadId.
      apiMessages = orderMessageRecords(apiMessages.filter(m => !m.threadId && isVisibleReport(m)));

      return { items: apiMessages, hasMore, nextCursor };
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: Boolean(channelId && activeWorkspaceId) && (options.enabled !== false),
    retry: (failureCount, error) => shouldRetryChannelQuery(failureCount, error, 2),
    // Keep data fresh — 30 s is enough so socket events don't get wiped too quickly.
    staleTime: 30 * 1000,
    ...options,
  });
};

export const useSendMessage = () => {
  const queryClient = useQueryClient();
  // Capture user at mutation time so it's always fresh (avoids stale closure)
  const getUser = () => useAuthStore.getState().user;

  return useMutation({
    mutationFn: async ({ channelId, content, options = {}, tempId }) => {
      // Reuse onMutate for local media rows before upload; no backend request.
      if (options._stageOnly) return { isStaged: true };
      const {
        htmlContent, threadId, parentMessageId, replyTo,
        fileReferences, attachments, mentions, contentType,
        gifMeta, audioMeta, videoMeta,
      } = options;

      const payload = { content };
      if (htmlContent) payload.htmlContent = htmlContent;
      if (threadId) payload.threadId = threadId;
      if (parentMessageId) payload.parentMessageId = parentMessageId;
      if (fileReferences?.length) payload.fileReferences = fileReferences;
      if (attachments?.length) payload.attachments = attachments;
      if (mentions?.length) payload.mentions = mentions;
      if (contentType) payload.contentType = contentType;
      if (gifMeta) payload.gifMeta = gifMeta;
      if (audioMeta) payload.audioMeta = audioMeta;
      if (videoMeta) payload.videoMeta = videoMeta;
      if (replyTo) payload.replyTo = replyTo;
      if (tempId) payload.tempId = tempId;
      const { clientSessionId, clientSeq } = nextMobileSendOrder(channelId);
      payload.clientSessionId = clientSessionId;
      payload.clientSeq = clientSeq;

      if (options._isPendingUpload && options.optimisticAttachments && options.optimisticAttachments.length > 0) {
        const fileToUpload = options.optimisticAttachments[0];
        if (fileToUpload && fileToUpload._tempUri) {
          try {
            let fileUri = fileToUpload._tempUri;
            let fileName = fileToUpload.originalName || fileToUpload.fileName;
            
            // Handle iOS assets-library / ph URIs
            if (fileUri.startsWith('ph://') || fileUri.startsWith('assets-library://')) {
              try {
                const FileSystem = require('expo-file-system/legacy');
                const fileExt = fileName.includes('.') ? fileName.split('.').pop() : 'jpg';
                const destPath = `${FileSystem.cacheDirectory}upload_${Date.now()}.${fileExt}`;
                await FileSystem.copyAsync({ from: fileUri, to: destPath });
                fileUri = destPath;
              } catch (e) {
                console.warn('[useMessages] Copy asset URI to cache failed:', e);
              }
            }

            // Handle Android file prefix
            const { Platform } = require('react-native');
            if (Platform.OS === 'android' && fileUri && !fileUri.startsWith('file://') && !fileUri.startsWith('content://')) {
              fileUri = `file://${fileUri}`;
            }

            const formData = new FormData();
            formData.append("files", {
              uri: fileUri,
              name: fileName,
              type: fileToUpload.mimeType || 'application/octet-stream'
            });
            
            // Upload without blocking the UI
            const { data: uploadData } = await fileAPI.uploadFiles(channelId, formData, (progressEvent) => {
              if (progressEvent.total > 0) {
                const progress = Math.round((progressEvent.loaded * 100) / progressEvent.total);
                // Optionally update progress in optimistic message if needed
              }
            }, true);
            
            const uploadedFile = (uploadData.data?.files || [])[0];
            if (uploadedFile) {
              payload.fileReferences = [String(uploadedFile._id || uploadedFile.id)];
              payload.attachments = undefined; // Do not send local attachment objects
            }
          } catch (uploadError) {
            console.error("Upload failed in sendMessage:", uploadError);
            throw uploadError; // Let onError handle it by rolling back
          }
        }
      }

      const connectionStatus = useChatStore.getState().connectionStatus;

      if (connectionStatus !== 'connected') {
        // Enqueue for when we come back online
        await enqueueMessage({ _id: tempId, createdAt: new Date().toISOString() }, channelId, payload);
        useChatStore.getState().setOfflineQueueStatus(tempId, 'pending');
        // Resolve (not reject) so the optimistic message stays visible
        return { channelId, isOffline: true, tempId };
      }

      const { data } = await api.post(`/channels/${channelId}/messages`, payload);
      return { channelId, reply: data?.data?.message || data?.data, tempId };
    },

    onMutate: async ({ channelId, content, options = {}, tempId }) => {
      // Thread replies must NOT be injected into the main channel message cache.
      // They are managed exclusively by useThreadReplies / threadReplies cache key.
      if (options?.threadId) return {};

      // Cancel any in-flight refetch without awaiting to prevent race conditions during rapid concurrent optimistic updates
      queryClient.cancelQueries({ queryKey: queryKeys.messages(channelId) });
      const previousData = queryClient.getQueryData(queryKeys.messages(channelId));
      const stagedMessage = previousData?.pages?.flatMap(page => page.items || []).find(message => message._id === tempId);

      const user = getUser();
      const optimisticMessage = {
        _id: tempId,
        tempId,
        content,
        htmlContent: options?.htmlContent,
        channelId,
        authorId: user,
        senderSnapshot: { name: user?.name, avatar: user?.avatar },
        createdAt: stagedMessage?.createdAt || new Date().toISOString(),
        pending: true,
        fileReferences: options?.fileReferences || [],
        attachments: options?.attachments || [],
        mentions: options?.mentions || [],
        threadId: options?.threadId,
        parentMessageId: options?.parentMessageId,
        replyTo: options?.replyTo,
        contentType: options?.contentType || 'text',
        gifMeta: options?.gifMeta,
        audioMeta: options?.audioMeta,
        videoMeta: options?.videoMeta,
        optimisticAttachments: options?.optimisticAttachments || [],
      };

      queryClient.setQueryData(queryKeys.messages(channelId), (old) => {
        if (!old?.pages) {
          // No cache yet — create a minimal structure so the message appears immediately
          return {
            pages: [{ items: [optimisticMessage], hasMore: false, nextCursor: null }],
            pageParams: [null],
            _historyIncomplete: true,
          };
        }
        const newPages = [...old.pages];
        const firstPage = newPages[0] || { items: [], hasMore: false, nextCursor: null };
        newPages[0] = {
          ...firstPage,
          // Append at the end (oldest-first order) so it shows as the latest message
          items: orderMessageRecords([...firstPage.items.filter(m => m._id !== tempId), optimisticMessage]),
        };
        return { ...old, pages: newPages };
      });

      return { previousData };
    },

    onError: (err, { channelId, tempId }, context) => {
      // Rollback only the specific message that failed, preserving other concurrent optimistic updates
      const current = queryClient.getQueryData(queryKeys.messages(channelId));
      const wasReconciled = current?.pages?.some(p =>
        p.items?.some(m => m.tempId === tempId && !m.pending)
      );
      if (!wasReconciled) {
        queryClient.setQueryData(queryKeys.messages(channelId), (old) => {
          if (!old?.pages) return old;
          return {
            ...old,
            pages: old.pages.map((page, index) => {
              if (index === 0) {
                return {
                  ...page,
                  items: page.items.filter(m => m._id !== tempId)
                };
              }
              return page;
            })
          };
        });
      }
    },

    onSuccess: (data, { channelId, tempId, options = {} }) => {
      if (data.isStaged) return;
      if (data.isOffline) return; // Keep the pending optimistic message visible

      // Thread replies are managed exclusively by the threadReplies cache — don't
      // touch the main channel messages cache here.
      if (options?.threadId || data.reply?.threadId) return;

      const serverMessage = data.reply;
      if (!serverMessage) {
        // No server message body — invalidate so the next background fetch picks it up
        queryClient.invalidateQueries({ queryKey: queryKeys.messages(channelId) });
        return;
      }

      // Replace the optimistic (tempId) entry with the confirmed server message.
      // We match on either tempId (normal case) or the real _id (if the socket ACK
      // already reconciled it before onSuccess fired).
      const bufferedStatus = serverMessage._id ? consumePendingStatus(serverMessage._id) : null;
      const enrichedServerMessage = bufferedStatus
        ? mergeMessageStatus(serverMessage, { ...serverMessage, ...bufferedStatus })
        : serverMessage;

      queryClient.setQueryData(queryKeys.messages(channelId), (old) => {
        if (!old?.pages) return old;

        let replaced = false;
        const newPages = old.pages.map(page => {
          const newItems = page.items.map(m => {
            if (m._id === tempId || (enrichedServerMessage._id && String(m._id) === String(enrichedServerMessage._id))) {
              replaced = true;
              const merged = mergeMessageStatus(m, enrichedServerMessage);
              return { 
                ...merged, 
                pending: false, 
                tempId,
                optimisticAttachments: m.optimisticAttachments || enrichedServerMessage.optimisticAttachments 
              };
            }
            return m;
          });
          return { ...page, items: orderMessageRecords(newItems) };
        });

        // Safety net: if the optimistic item was already evicted (e.g. mid-flight
        // cache invalidation), append the server message so it never vanishes.
        if (!replaced) {
          const firstPage = newPages[0];
          if (firstPage) {
            const alreadyPresent = firstPage.items.some(
              m => String(m._id) === String(enrichedServerMessage._id)
            );
            if (!alreadyPresent) {
              newPages[0] = {
                ...firstPage,
                items: orderMessageRecords([...firstPage.items, { ...enrichedServerMessage, pending: false, tempId }]),
              };
            }
          }
        }

        return { ...old, pages: newPages };
      });
    },
  });
};

export const useEditMessage = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ messageId, channelId, content, htmlContent, fileReferences, attachments, clearAttachments, mentions }) => {
      const payload = { content };
      if (htmlContent !== undefined) payload.htmlContent = htmlContent;
      if (fileReferences !== undefined) payload.fileReferences = fileReferences;
      if (attachments !== undefined) payload.attachments = attachments;
      if (clearAttachments) payload.clearAttachments = true;
      if (mentions !== undefined) payload.mentions = mentions;

      const { data } = await api.put(`/messages/${messageId}`, payload);
      return { channelId, messageId, updated: data?.data?.message || data?.data };
    },
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.messages(data.channelId), (old) => {
        if (!old?.pages) return old;
        const newPages = old.pages.map(page => ({
          ...page,
          items: page.items.map(m =>
            m._id === data.messageId ? { ...m, ...data.updated, isEdited: true } : m
          ),
        }));
        return { ...old, pages: newPages };
      });
    },
  });
};

export const useDeleteMessage = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ messageId, channelId }) => {
      await api.delete(`/messages/${messageId}`);
      return { channelId, messageId };
    },
    onMutate: async ({ channelId, messageId }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.messages(channelId) });
      const previousData = queryClient.getQueryData(queryKeys.messages(channelId));

      queryClient.setQueryData(queryKeys.messages(channelId), (old) => {
        if (!old?.pages) return old;
        const newPages = old.pages.map(page => ({
          ...page,
          items: page.items.map(m =>
            String(m._id) === String(messageId)
              ? {
                  ...m,
                  isDeleted: true,
                  content: '',
                  htmlContent: '',
                  fileReferences: [],
                  attachments: [],
                  files: [],
                  deletedAt: new Date().toISOString(),
                }
              : m
          ),
        }));
        return { ...old, pages: newPages };
      });
      return { previousData };
    },
    onError: (err, { channelId }, context) => {
      if (context?.previousData) {
        queryClient.setQueryData(queryKeys.messages(channelId), context.previousData);
      }
    },
  });
};
