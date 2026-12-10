import { useReportingHistoryStore } from '../stores/reportingHistoryStore';
import { Platform } from 'react-native';
import axios from 'axios';
import storage from './storage';
import { secureGet, secureSet, secureMultiRemove } from '../utils/secureStorage';
import ENV from '../config/environment';
import logger from '../utils/logger';
import { isAuthRevokedOrInvalid } from '../utils/networkErrors';

// Use ENV (which already resolves app.json extra + .env + production fallback)
const BASE_URL = ENV.API_BASE_URL;

logger.info('[API] Active BASE_URL:', BASE_URL);

const api = axios.create({
  baseURL: BASE_URL,
  timeout: 45000,
  headers: {
    'Content-Type': 'application/json',
  },
});

// In-memory token cache to avoid async AsyncStorage reads on every request
let cachedToken = null;
let cachedWorkspaceId = null;
let workspaceContextVersion = 0;
let cachedFlowtaskToken = null;

/**
 * Pre-load tokens into memory cache. Called once during auth init.
 */
export const primeApiCache = async (prefetched = null) => {
  try {
    if (prefetched) {
      cachedToken = prefetched.accessToken ?? cachedToken;
      cachedWorkspaceId = prefetched.workspaceId ?? cachedWorkspaceId;
      cachedFlowtaskToken = prefetched.flowtaskToken ?? cachedFlowtaskToken;
      return;
    }
    const [token, workspaceId, flowtaskToken] = await Promise.all([
      secureGet('chat_access_token'),
      storage.getItem('active_workspace_id'),
      secureGet('flowtask_token'),
    ]);
    cachedToken = token;
    cachedWorkspaceId = workspaceId;
    cachedFlowtaskToken = flowtaskToken;
  } catch {
    // Silently fail — interceptor will fall back to AsyncStorage
  }
};

/**
 * Update cached token after login/refresh.
 */
export const setCachedToken = (token) => {
  cachedToken = token;
};

/**
 * Update cached workspace ID after workspace switch.
 */
export const setCachedWorkspaceId = (workspaceId) => {
  const nextWorkspaceId = workspaceId || null;
  if (cachedWorkspaceId !== null && nextWorkspaceId !== cachedWorkspaceId) {
    workspaceContextVersion += 1;
    try { require('./reportingAccess').resetReportingAccess(); } catch {}
  }
  cachedWorkspaceId = nextWorkspaceId;
};

// IDs alone cannot identify a stale response after switching A -> B -> A.
export const getWorkspaceContextVersion = () => workspaceContextVersion;

/**
 * Resolve workspace ID for API headers.
 * Prefer in-memory cache; fall back to workspace store so requests still work
 * when persist rehydrated activeWorkspaceId but cache was never primed.
 */
export const resolveWorkspaceId = () => {
  if (cachedWorkspaceId) return cachedWorkspaceId;
  try {
    const { useWorkspaceStore } = require('../stores/workspaceStore');
    const workspaceId = useWorkspaceStore.getState().activeWorkspaceId;
    if (workspaceId) {
      cachedWorkspaceId = workspaceId;
      return workspaceId;
    }
  } catch {
    // Store may not be ready yet during very early boot
  }
  return null;
};

/**
 * Clear all cached values on logout.
 */
export const clearApiCache = () => {
  workspaceContextVersion += 1;
  try { require('./reportingAccess').resetReportingAccess(); } catch {}
  cachedToken = null;
  cachedWorkspaceId = null;
  cachedFlowtaskToken = null;
};

// Synchronous request interceptor — uses cached values
api.interceptors.request.use((config) => {
  try {
    config._reportingRevision = useReportingHistoryStore?.getState?.()?.revision ?? 0;
  } catch {
    config._reportingRevision = 0;
  }
  config._workspaceVersion = workspaceContextVersion;
  if (cachedToken) {
    config.headers.Authorization = `Bearer ${cachedToken}`;
  }
  const workspaceId = config.headers['X-Workspace-Id'] || resolveWorkspaceId();
  if (workspaceId) {
    config.headers['X-Workspace-Id'] = workspaceId;
  }
  if (cachedFlowtaskToken) {
    config.headers['X-FlowTask-Token'] = cachedFlowtaskToken;
  }

  // ── FormData detection ───────────────────────────────────────────────────
  // React Native’s native XHR auto‑generates the multipart boundary.
  // In React Native (Hermes / Android), config.data is a polyfilled FormData
  // where (config.data instanceof FormData) may evaluate to false. We check _parts
  // to ensure Content-Type is always deleted so RN's XHR module sets boundary.
  const isFormData =
    config.data &&
    (config.data instanceof FormData ||
      Object.prototype.toString.call(config.data) === '[object FormData]' ||
      typeof config.data._parts !== 'undefined');

  if (isFormData) {
    if (config.headers) {
      if (typeof config.headers.delete === 'function') {
        config.headers.delete('Content-Type');
        config.headers.delete('content-type');
      } else {
        delete config.headers['Content-Type'];
        delete config.headers['content-type'];
      }
      if (config.headers.common) {
        if (typeof config.headers.common.delete === 'function') {
          config.headers.common.delete('Content-Type');
          config.headers.common.delete('content-type');
        } else {
          delete config.headers.common['Content-Type'];
          delete config.headers.common['content-type'];
        }
      }
      if (config.headers.post) {
        if (typeof config.headers.post.delete === 'function') {
          config.headers.post.delete('Content-Type');
          config.headers.post.delete('content-type');
        } else {
          delete config.headers.post['Content-Type'];
          delete config.headers.post['content-type'];
        }
      }
    }
  }
  return config;
});

// Refresh lock — prevent concurrent refresh requests (server rotates tokens)
let refreshPromise = null;

export const performRefresh = async () => {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    const refreshToken = await secureGet('chat_refresh_token');
    if (!refreshToken) {
      logger.warn('[AuthDiag] performRefresh aborted: no refresh token in SecureStore');
      throw new Error('No refresh token');
    }

    logger.info('[AuthDiag] performRefresh calling /auth/refresh');
    const { data } = await axios.post(`${BASE_URL}/auth/refresh`, { refreshToken }, { timeout: 30000 });
    const newAccessToken = data.data?.accessToken;
    const newRefreshToken = data.data?.refreshToken;

    if (!newAccessToken) {
      logger.warn('[AuthDiag] performRefresh missing accessToken in response');
      throw new Error('No access token in refresh response');
    }
    logger.info('[AuthDiag] performRefresh succeeded', { rotatedRefreshToken: Boolean(newRefreshToken) });

    // Update memory cache immediately
    cachedToken = newAccessToken;

    // Update Zustand AuthStore (synchronizes memory, sets tokens, and writes to SecureStore)
    try {
      const { useAuthStore } = require('../stores/authStore');
      await useAuthStore.getState().setTokens(newAccessToken, newRefreshToken);
    } catch (_) {
      await secureSet('chat_access_token', newAccessToken);
      if (newRefreshToken) {
        await secureSet('chat_refresh_token', newRefreshToken);
      }
    }

    // Update live socket authentication token
    try {
      const { updateSocketToken } = require('./socket');
      updateSocketToken(newAccessToken);
    } catch (_) {}

    // Schedule next proactive refresh
    try {
      const { scheduleNextRefresh } = require('./tokenRefreshScheduler');
      scheduleNextRefresh(newAccessToken);
    } catch (_) {}

    return newAccessToken;
  })().finally(() => {
    refreshPromise = null;
  });

  return refreshPromise;
};

// Response interceptor — handle 401 and token refresh, and auto-sync presence
api.interceptors.response.use(
  (response) => {
    try {
      const url = response.config?.url || '';
      const isWorkspaceIndependent = /^\/?(push\/fcm-token|push\/activity|auth\/)/.test(url);
      if (!isWorkspaceIndependent && response.config?._workspaceVersion !== undefined && response.config._workspaceVersion !== workspaceContextVersion) {
        return Promise.reject(new axios.CanceledError('Workspace context changed'));
      }
      const currentRev = useReportingHistoryStore?.getState?.()?.revision ?? 0;
      if (/messages/.test(url) && !/unread-count/.test(url) &&
        response.config?._reportingRevision !== undefined && response.config._reportingRevision !== currentRev) {
        return Promise.reject(new axios.CanceledError('Reporting access changed'));
      }
    } catch {}
    // Auto-sync any presence data found in the response payload to the global store
    setTimeout(() => {
      try {
        const { useWorkspaceStore } = require('../stores/workspaceStore');
        const updates = {};
        let updated = false;

        const SKIP_PRESENCE_SCAN_KEYS = new Set([
          'items', 'messages', 'attachments', 'fileReferences', 'reactions',
          'replyTo', 'htmlContent', 'content', 'files', 'optimisticAttachments',
        ]);

        const scan = (obj, depth = 0) => {
          if (depth > 4) return; // Keep presence scan shallow to avoid scanning large message payloads
          if (!obj || typeof obj !== 'object') return;
          if (Array.isArray(obj)) {
            for (let i = 0; i < obj.length; i++) {
              scan(obj[i], depth + 1);
            }
          } else {
            const getIdStr = (id) => typeof id === 'object' ? id?._id?.toString?.() || id?.id?.toString?.() : id?.toString?.();
            const oId = getIdStr(obj._id);
            if (oId && obj.onlineStatus) {
              updates[oId] = obj.onlineStatus;
              updated = true;
            }
            if (obj.userId && typeof obj.userId === 'object' && obj.userId.onlineStatus) {
              const uId = getIdStr(obj.userId);
              if (uId) {
                updates[uId] = obj.userId.onlineStatus;
                updated = true;
              }
            }
            if (obj.dmRecipientId && obj.onlineStatus) {
              const dmId = getIdStr(obj.dmRecipientId);
              if (dmId) {
                updates[dmId] = obj.onlineStatus;
                updated = true;
              }
            }
            for (const key of Object.keys(obj)) {
              if (!SKIP_PRESENCE_SCAN_KEYS.has(key)) {
                scan(obj[key], depth + 1);
              }
            }
          }
        };

        scan(response.data);

        if (updated) {
          useWorkspaceStore.getState().updatePresenceBatch(updates);
        }
      } catch (e) {
        // Silently ignore scanner errors to prevent breaking app flow
      }
    }, 0);

    return response;
  },
  async (error) => {
    const originalRequest = error.config;
    if (!originalRequest) return Promise.reject(error);

    const isLoginRoute = originalRequest.url?.includes('/auth/login') || originalRequest.url?.includes('/auth/refresh');

    // If 401 and we haven't already retried, attempt token refresh (skip for login & refresh routes)
    if (error.response?.status === 401 && !originalRequest._retry && !isLoginRoute) {
      originalRequest._retry = true;

      // Check if token was ALREADY refreshed while this request was in-flight
      const requestAuthHeader = originalRequest.headers?.Authorization || originalRequest.headers?.authorization;
      const requestToken = typeof requestAuthHeader === 'string' ? requestAuthHeader.replace(/^Bearer\s+/, '') : null;
      if (cachedToken && requestToken && cachedToken !== requestToken) {
        // Token was already refreshed by another concurrent request! Simply retry with the newest token
        originalRequest.headers.Authorization = `Bearer ${cachedToken}`;
        return api(originalRequest);
      }

      try {
        const newToken = await performRefresh();
        originalRequest.headers.Authorization = `Bearer ${newToken}`;
        return api(originalRequest);
      } catch (refreshError) {
        logger.warn('[AuthDiag] 401 refresh handler error', {
          url: originalRequest?.url,
          status: refreshError?.response?.status ?? null,
          code: refreshError?.code ?? null,
          isRevoked: isAuthRevokedOrInvalid(refreshError),
        });
        // Only invalidate session if the refresh token was explicitly revoked/rejected by the backend
        if (isAuthRevokedOrInvalid(refreshError)) {
          try {
            const { useAuthStore } = require('../stores/authStore');
            await useAuthStore.getState().invalidateSession('refresh_token_revoked');
          } catch (storeError) {
            logger.error('[API] Failed to trigger session invalidation:', storeError);
          }
        } else {
          logger.warn('[API] Token refresh failed temporarily (network or server unavailable); preserving session:', refreshError);
        }
        return Promise.reject(refreshError);
      }
    }

    // Handle Workspace Not Found or Membership Revoked
    if (
      (error.response?.status === 404 && error.response?.data?.message?.includes('Workspace not found')) ||
      (error.response?.status === 403 && error.response?.data?.message?.includes('Workspace membership required'))
    ) {
      if (!originalRequest._workspaceRetry) {
        originalRequest._workspaceRetry = true;
        const invalidWorkspaceId = originalRequest.headers['X-Workspace-Id'];
        if (invalidWorkspaceId) {
          try {
            const { useWorkspaceStore } = require('../stores/workspaceStore');
            logger.warn(`[API] Invalid workspace detected (${invalidWorkspaceId}), attempting recovery...`);
            // Trigger cleanup which will switch to another workspace or clear state
            useWorkspaceStore.getState().afterWorkspaceRemoved(invalidWorkspaceId);
          } catch (storeError) {
            logger.error('[API] Failed to trigger workspace recovery:', storeError);
          }
        }
      }
    }

    return Promise.reject(error);
  }
);

// Auth API endpoints
export const authAPI = {
  register: (data) => api.post('/auth/register', data),
  login: (data) => api.post('/auth/login', data),
  loginFlowTask: (token) => api.post('/auth/login/flowtask', { token }),
  me: () => api.get('/auth/me'),
  logout: (payload) => {
    const body = typeof payload === 'string' ? { refreshToken: payload } : (payload || {});
    return api.post('/auth/logout', body, { timeout: 5000 });
  },
  refresh: (refreshToken) => api.post('/auth/refresh', { refreshToken }),
  forgotPassword: (email) => api.post('/auth/forgot-password', { email }),
  deleteAccount: (password) => api.delete('/auth/account', { data: { password } }),
};

// Workspace API
export const workspaceAPI = {
  mine: () => api.get('/workspaces/mine'),
  create: (data) => api.post('/workspaces', data),
  get: (id, config = {}) => api.get(`/workspaces/${id}`, config),
  update: (id, data) => api.patch(`/workspaces/${id}`, data),
  delete: (id) => api.delete(`/workspaces/${id}`),
  joinByInviteCode: (inviteCode) => api.post('/workspaces/join', { inviteCode }),
  inviteByEmail: (workspaceId, payload) =>
    api.post(`/workspaces/${workspaceId}/invite-email`, payload, { timeout: 45000 }),
  leave: (workspaceId) => api.post(`/workspaces/${workspaceId}/leave`),
  getMembers: (id, params, config = {}) => api.get(`/workspaces/${id}/members`, { ...config, params }),
  updateMemberRole: (workspaceId, memberId, role) =>
    api.patch(`/workspaces/${workspaceId}/members/${memberId}`, { role }),
  removeMember: (workspaceId, memberId) =>
    api.delete(`/workspaces/${workspaceId}/members/${memberId}`),

  // ── Invite management ──
  getAllInvites: (workspaceId, params = {}, config = {}) =>
    api.get(`/workspaces/${workspaceId}/invites`, { ...config, params }),
  getPendingInvites: (workspaceId) =>
    api.get(`/workspaces/${workspaceId}/invites/pending`),
  resendInvite: (workspaceId, inviteId) =>
    api.post(`/workspaces/${workspaceId}/invites/${inviteId}/resend`),
  revokeInvite: (workspaceId, inviteId) =>
    api.delete(`/workspaces/${workspaceId}/invites/${inviteId}`),
  acceptEmailInvite: (token) =>
    api.post('/workspaces/accept-invite', { token }),
  getInviteInfo: (token) =>
    api.get(`/workspaces/invite-info/${token}`),
  regenerateInviteCode: (workspaceId) =>
    api.post(`/workspaces/${workspaceId}/invite-code/regenerate`, {}),

  // ── Settings ──
  updateDomainRestrictions: (workspaceId, payload) =>
    api.patch(`/workspaces/${workspaceId}/settings/domain-restrictions`, payload),
  updateGuestSettings: (workspaceId, payload) =>
    api.patch(`/workspaces/${workspaceId}/settings/guest-settings`, payload),
  getSecuritySettings: (workspaceId, config = {}) =>
    api.get(`/workspaces/${workspaceId}/settings/security`, config),
  updateSecuritySettings: (workspaceId, payload) =>
    api.patch(`/workspaces/${workspaceId}/settings/security`, payload),
  getNotificationSettings: (workspaceId, config = {}) =>
    api.get(`/workspaces/${workspaceId}/settings/notifications`, config),
  updateNotificationSettings: (workspaceId, payload) =>
    api.patch(`/workspaces/${workspaceId}/settings/notifications`, payload),
  getIntegrationSettings: (workspaceId, config = {}) =>
    api.get(`/workspaces/${workspaceId}/settings/integrations`, config),
  updateIntegrationSettings: (workspaceId, payload) =>
    api.patch(`/workspaces/${workspaceId}/settings/integrations`, payload),
  getBilling: (workspaceId, config = {}) =>
    api.get(`/workspaces/${workspaceId}/billing`, config),
  upgradePlan: (workspaceId, plan) =>
    api.post(`/workspaces/${workspaceId}/upgrade-plan`, { plan }),
  getActiveSessions: (workspaceId) =>
    api.get(`/workspaces/${workspaceId}/sessions`),
  logoutAllSessions: (workspaceId) =>
    api.post(`/workspaces/${workspaceId}/sessions/logout-all`),
};

// Channel API
export const channelAPI = {
  list: (config = {}) => api.get('/channels', config),
  create: (data) => api.post('/channels', data),
  createDM: (userId) => api.post('/channels/dm', { targetUserId: userId }),
  archive: (id) => api.post(`/channels/${id}/archive`),
  leave: (id) => api.post(`/channels/${id}/leave`),
  pin: (id) => api.put(`/channels/${id}/pin`),
  star: (id) => api.put(`/channels/${id}/star`),
  addMember: (id, userId) => api.post(`/channels/${id}/members`, { userId }),
  removeMember: (id, userId) => api.delete(`/channels/${id}/members/${userId}`),
  search: (q) => api.get('/channels/search', { params: { q } }),
  get: (id) => api.get(`/channels/${id}`),
  update: (id, data) => api.put(`/channels/${id}`, data),
  delete: (id) => api.delete(`/channels/${id}`),
};

// Thread API
export const threadAPI = {
  getMyThreads: (params) => api.get('/threads/my', { params }),
  getThread: (id) => api.get(`/threads/${id}`),
  getReplies: (id, params) => api.get(`/threads/${id}/replies`, { params }),
  resolve: (id) => api.post(`/threads/${id}/resolve`),
  unresolve: (id) => api.post(`/threads/${id}/unresolve`),
  mute: (id) => api.post(`/threads/${id}/mute`),
  unmute: (id) => api.post(`/threads/${id}/unmute`),
};

// Later (Saved Messages) API — endpoints match server routes: /messages/:id/save/*
export const laterAPI = {
  list: (status) => api.get('/messages/saved', { params: { status } }),
  toggle: (messageId, data) => api.post(`/messages/${messageId}/save`, data),
  updateStatus: (messageId, status) => api.patch(`/messages/${messageId}/save/status`, { status }),
  updateReminder: (messageId, data) => api.patch(`/messages/${messageId}/save/reminder`, data),
  snoozeReminder: (messageId, minutes) => api.patch(`/messages/${messageId}/save/reminder/snooze`, { minutes }),
  createStandaloneReminder: (data, headers) => api.post('/messages/reminders/standalone', data, headers),
  deleteReminder: (id) => api.delete(`/messages/reminders/${id}`),
};

// Scheduled Messages API
export const scheduledAPI = {
  list: () => api.get('/messages/scheduled'),
  create: (channelId, data) => api.post(`/channels/${channelId}/scheduled-messages`, data),
  cancel: (id) => api.delete(`/messages/scheduled/${id}`),
  reschedule: (id, scheduledAt) => api.patch(`/messages/reschedule/${id}`, { scheduledAt }),
  update: (id, data) => api.patch(`/messages/scheduled/${id}`, data),
  sendNow: (id) => api.post(`/messages/send-now/${id}`),
};

// Messages API (partial) — add helper for proxying file assets
export const messageAPI = {
  reportingActivity: (id, params) => api.get(`/messages/${id}/reporting-activity`, { params }),
  get: (messageId) => api.get(`/messages/${messageId}`),
  getInfo: (messageId, channelId) => api.get(`/messages/${messageId}/info`, { params: { channelId } }),
  getFileProxyUrl: (assetId) => `${api.defaults.baseURL}/messages/files/${encodeURIComponent(assetId)}/proxy`,
  forward: (messageId, data) => api.post(`/messages/${messageId}/forward`, data),
  forwardToNewGroup: (messageId, data) => api.post(`/messages/${messageId}/forward-group`, data),
  markUnread: (channelId, messageId) => api.post(`/channels/${channelId}/messages/${messageId}/mark-unread`),
  search: (params) => api.get('/messages/search', { params }),
};

// Reactions API
export const reactionAPI = {
  add: (messageId, emoji) => api.post(`/messages/${messageId}/reactions`, { emoji }),
  remove: (messageId, emoji) => api.delete(`/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`),
  get: (messageId, emoji) => api.get(`/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`),
};

// Files API — reuse backend endpoints used by web client
export const fileAPI = {
  listWorkspace: (params) => api.get('/messages/files', { params }),
  listByChannel: (channelId, params) => api.get(`/channels/${channelId}/files`, { params }),
  deleteFromChannel: (channelId, fileId) => api.delete(`/channels/${channelId}/files/${fileId}`),
  uploadFiles: async (channelId, formData, onProgress, isSync = false) => {
    const isGlobalUpload = !channelId || channelId === 'messages' || channelId === '000000000000000000000000';
    const uploadUrl = isGlobalUpload 
      ? `${BASE_URL}/messages/upload${isSync ? '?sync=true' : ''}`
      : `${BASE_URL}/channels/${channelId}/upload${isSync ? '?sync=true' : ''}`;
    
    // On native platforms (especially Android), use Expo FileSystem.uploadAsync for OkHttp native multipart upload
    if (Platform.OS === 'android' || Platform.OS === 'ios') {
      try {
        const FileSystem = require('expo-file-system/legacy');
        const parts = formData?._parts || [];
        const fileParts = parts.filter(([_, val]) => val && typeof val === 'object' && val.uri);
        
        if (fileParts.length > 0) {
          const workspaceId = resolveWorkspaceId();
          const uploadHeaders = {
            ...(cachedToken ? { Authorization: `Bearer ${cachedToken}` } : {}),
            ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
          };

          const uploadedFiles = [];
          for (const [fieldName, fileObj] of fileParts) {
            let fileUri = fileObj.uri;
            if (Platform.OS === 'android' && !fileUri.startsWith('file://') && !fileUri.startsWith('content://')) {
              fileUri = `file://${fileUri}`;
            }

            const uploadOptions = {
              fieldName: fieldName || 'files',
              httpMethod: 'POST',
              uploadType: FileSystem.FileSystemUploadType.MULTIPART,
              headers: uploadHeaders,
              mimeType: fileObj.type || 'image/jpeg',
            };

            let response;
            if (onProgress) {
              const uploadTask = FileSystem.createUploadTask(
                uploadUrl,
                fileUri,
                uploadOptions,
                (data) => {
                  if (data.totalBytesExpectedToSend > 0) {
                    // Normalize to Axios-like progress event
                    onProgress({
                      loaded: data.totalBytesSent,
                      total: data.totalBytesExpectedToSend,
                      progress: data.totalBytesSent / data.totalBytesExpectedToSend,
                    });
                  }
                }
              );
              response = await uploadTask.uploadAsync();
            } else {
              response = await FileSystem.uploadAsync(uploadUrl, fileUri, uploadOptions);
            }

            if (response.status >= 200 && response.status < 300) {
              const resJson = JSON.parse(response.body);
              const files = resJson.data?.files || resJson.files || resJson.data || [];
              if (Array.isArray(files)) {
                uploadedFiles.push(...files);
              } else if (files && typeof files === 'object') {
                uploadedFiles.push(files);
              }
            } else {
              logger.warn('[fileAPI] uploadAsync non-200 status:', response.status, response.body);
            }
          }

          if (uploadedFiles.length > 0) {
            return { data: { success: true, data: { files: uploadedFiles } } };
          }
        }
      } catch (nativeUploadErr) {
        logger.warn('[fileAPI] Native uploadAsync fallback to axios:', nativeUploadErr?.message);
      }
    }

    // Standard Axios fallback
    return api.post(uploadUrl, formData, {
      timeout: 120000,
      headers: {
        'Content-Type': undefined,
      },
      onUploadProgress: onProgress,
    });
  },
};

// Users API — presence and custom status
export const usersAPI = {
  getUser: (id) => api.get(`/users/${id}`),
  setPresence: (status) => api.put('/users/presence', { status }),
  setCustomStatus: (data) => api.put('/users/status', data),
  updateUser: (id, data) => api.patch(`/users/${id}`, data),
  uploadAvatar: async (fileObj) => {
    const uploadUrl = `${BASE_URL}/users/avatar`;
    if (Platform.OS === 'android' || Platform.OS === 'ios') {
      try {
        const FileSystem = require('expo-file-system/legacy');
        let fileUri = fileObj.uri;
        if (Platform.OS === 'android' && !fileUri.startsWith('file://') && !fileUri.startsWith('content://')) {
          fileUri = `file://${fileUri}`;
        }
        const workspaceId = resolveWorkspaceId();
        const response = await FileSystem.uploadAsync(uploadUrl, fileUri, {
          fieldName: 'avatar',
          httpMethod: 'POST',
          uploadType: FileSystem.FileSystemUploadType.MULTIPART,
          headers: {
            ...(cachedToken ? { Authorization: `Bearer ${cachedToken}` } : {}),
            ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
          },
          mimeType: fileObj.type || 'image/jpeg',
        });
        if (response.status >= 200 && response.status < 300) {
          return { data: JSON.parse(response.body) };
        }
        let errBody = {};
        try { errBody = JSON.parse(response.body); } catch (_) {}
        const err = new Error(errBody?.error || errBody?.message || 'Failed to upload profile photo');
        err.response = { status: response.status, data: errBody };
        throw err;
      } catch (nativeErr) {
        if (nativeErr?.response) throw nativeErr;
        logger.warn('[usersAPI] Native avatar upload fallback to axios:', nativeErr?.message);
      }
    }
    const formData = new FormData();
    formData.append('avatar', fileObj);
    return api.post('/users/avatar', formData, {
      headers: { 'Content-Type': undefined },
    });
  },
  removeAvatar: () => api.delete('/users/avatar'),
  getChannelMembers: (channelId, config = {}) => api.get(`/channels/${channelId}/members`, config),
  getDMContacts: (search) => api.get('/users/dm-contacts', { params: { search } }),
  pauseNotifications: (data) => api.post('/users/dnd/pause', data),
  resumeNotifications: () => api.post('/users/dnd/resume'),
};

// Read Receipts API
export const readReceiptAPI = {
  getUnread: () => api.get("/unread"),
  markRead: (channelId, lastReadMessageId = null) =>
    api.post(`/channels/${channelId}/read`, { lastReadMessageId }),
};

// Favorites (Starred) API
export const favoritesAPI = {
  list: () => api.get("/favorites"),
  add: (targetType, targetId) => api.post("/favorites", { targetType, targetId }),
  remove: (id) => api.delete(`/favorites/${id}`),
  toggle: (targetType, targetId) => api.post("/favorites/toggle", { targetType, targetId }),
  check: (targetType, targetId) => api.get("/favorites/check", { params: { targetType, targetId } }),
};

// Pinned messages API
export const pinsAPI = {
  list: (channelId) => api.get(`/channels/${channelId}/pins`),
  pin: (messageId) => api.post(`/messages/${messageId}/pin`),
  unpin: (messageId) => api.delete(`/messages/${messageId}/pin`),
};

// Push Notification API — register/remove device push tokens & report activity
export const pushAPI = {
  registerToken: (token, deviceId, platform = 'mobile') =>
    api.post('/push/fcm-token', { token, deviceId, platform }),
  removeToken: (token, deviceId = null) =>
    api.delete('/push/fcm-token', { data: { token, deviceId } }),
  reportActivity: (payload) =>
    api.post('/push/activity', payload),
};

// Search API (global workspace search)
export const searchAPI = {
  search: ({ q = '', scope = null, limit = null, cursor = null, workspaceId = null, signal = undefined } = {}) => {
    const headers = {};
    if (workspaceId) {
      headers['X-Workspace-Id'] = workspaceId;
    }
    const params = { q };
    if (scope) params.scope = scope;
    if (limit != null) params.limit = limit;
    if (cursor) params.cursor = cursor;
    if (workspaceId) params.workspaceId = workspaceId;
    return api.get('/search', { params, headers, signal });
  },
  global: (q, options = {}) => searchAPI.search({ q, ...options }),
};

// Directories API — browse workspace people, channels, groups
export const directoriesAPI = {
  getUsers: (params) => api.get('/directories/users', { params }),
  getChannels: (params) => api.get('/directories/channels', { params }),
  getGroups: () => api.get('/directories/groups'),
  getExternal: (params) => api.get('/directories/external', { params }),
  getInvitations: () => api.get('/directories/invitations'),
  removeExternalUser: (workspaceId, userId) =>
    api.delete(`/workspaces/${workspaceId}/members/${userId}`),
};

// Notification Preferences API
export const notificationPrefAPI = {
  get: () => api.get('/notifications/preferences'),
  update: (data) => api.put('/notifications/preferences', data),
  pause: (data) => api.put('/notifications/preferences/pause', data),
  resume: () => api.post('/notifications/preferences/resume'),
  updateKeywords: (keywords) => api.put('/notifications/preferences/keywords', { keywords }),
  updateVIP: (userIds) => api.put('/notifications/preferences/vip', { userIds }),
  updateChannel: (channelId, data) => api.put(`/notifications/preferences/channel/${channelId}`, data),
  removeChannel: (channelId) => api.delete(`/notifications/preferences/channel/${channelId}`),
};

// ─── Canvas API ───────────────────────────────────────────────────────────────
export const canvasAPI = {
  getTemplates: () => api.get(`/canvas/templates`),
  getById: (canvasId) => api.get(`/canvas/by-id/${canvasId}`),
  getPublic: (token) => api.get(`/canvas/public/${token}`),
  getAllForChannel: (channelId) => api.get(`/canvas/channel/all/${channelId}`),
  getMy: () => api.get(`/canvas/my/all`),
  create: (channelId, data) => api.post(`/canvas/${channelId}`, data),
  update: (canvasId, data) => api.put(`/canvas/update/${canvasId}`, data),
  delete: (canvasId) => api.delete(`/canvas/${canvasId}`),
  duplicate: (canvasId) => api.post(`/canvas/duplicate/${canvasId}`),
  getHistory: (canvasId) => api.get(`/canvas/history/${canvasId}`),
  restoreVersion: (canvasId, historyId) =>
    api.post(`/canvas/history/restore/${canvasId}/${historyId}`),
  toggleSaveForLater: (canvasId) => api.post(`/canvas/save-later/${canvasId}`),
  updateSavedStatus: (canvasId, status) =>
    api.patch(`/canvas/save-later/${canvasId}/status`, { status }),
  getSavedCanvases: (channelId, status) =>
    api.get(channelId ? `/canvas/saved/${channelId}` : '/canvas/saved', { params: { status } }),
};

// ─── Canvas Comment API ────────────────────────────────────────────────────────
export const canvasCommentAPI = {
  getForCanvas: (canvasId) => api.get(`/canvas-comments/${canvasId}`),
  create: (canvasId, data) => api.post(`/canvas-comments/${canvasId}`, data),
  reply: (commentId, content) =>
    api.post(`/canvas-comments/${commentId}/reply`, { content }),
  resolve: (commentId) => api.patch(`/canvas-comments/${commentId}/resolve`),
};

// ─── GIFs API ─────────────────────────────────────────────────────────────────
export const gifsAPI = {
  search: (q, offset = 0, limit = 20) => api.get('/gifs/search', { params: { q, offset, limit } }),
  getTrending: (offset = 0, limit = 20) => api.get('/gifs/trending', { params: { offset, limit } }),
  getCategories: () => api.get('/gifs/categories'),
};

// ─── Categories API ──────────────────────────────────────────────────────
export const categoryAPI = {
  list: () => api.get('/categories'),
  create: (data) => api.post('/categories', data),
  update: (id, data) => api.put(`/categories/${id}`, data),
  delete: (id) => api.delete(`/categories/${id}`),
  reorder: (categoryOrders) => api.put('/categories/reorder', { categoryOrders }),
  suggestChannels: (name) => api.post('/categories/suggest-channels', { name }),
  syncDepartments: () => api.post('/categories/sync-departments'),
  getDepartments: () => api.get('/categories/departments'),
  addBulkChannels: (id, channelIds) => api.post(`/categories/${id}/bulk-channels`, { channelIds }),
  removeChannel: (id, channelId) => api.delete(`/categories/${id}/channels/${channelId}`),
  clearAll: () => api.delete('/categories'),
};



export default api;
