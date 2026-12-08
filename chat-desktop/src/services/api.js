import axios from "axios";
import { useAuthStore } from "../stores/authStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import logger from "../utils/logger";
import { useUserProfileStore } from '../stores/userProfileStore';
import { projectUserProfiles } from '../utils/userProfiles';
import { isAuthRevokedOrInvalid, isOfflineOrServerUnavailable } from '../utils/networkErrors';

export function getApiOrigin() {
  const explicitApiBase = import.meta.env.VITE_API_BASE_URL;
  if (explicitApiBase && /^https?:\/\//i.test(explicitApiBase)) {
    try {
      return new URL(explicitApiBase).origin;
    } catch (e) {}
  }
  const explicitSocketUrl = import.meta.env.VITE_SOCKET_URL;
  if (explicitSocketUrl && /^https?:\/\//i.test(explicitSocketUrl)) {
    try {
      return new URL(explicitSocketUrl).origin;
    } catch (e) {}
  }
  const backendUrl = import.meta.env.VITE_BACKEND_URL;
  if (backendUrl && /^https?:\/\//i.test(backendUrl)) {
    try {
      return new URL(backendUrl).origin;
    } catch (e) {}
  }
  if (typeof window !== "undefined" && /^https?:\/\//i.test(window.location.origin)) {
    return window.location.origin;
  }
  return "http://localhost:3200";
}

export function getApiBaseUrl() {
  const rawBase = import.meta.env.VITE_API_BASE_URL || "/api/chat";
  if (/^https?:\/\//i.test(rawBase)) {
    return rawBase.replace(/\/+$/, "");
  }
  const origin = getApiOrigin();
  const path = rawBase.startsWith("/") ? rawBase : `/${rawBase}`;
  return `${origin}${path}`.replace(/\/+$/, "");
}

export function resolveFullUrl(url) {
  if (!url || typeof url !== "string") return url;
  if (/^https?:\/\//i.test(url) || url.startsWith("data:") || url.startsWith("blob:")) {
    return url;
  }
  const origin = getApiOrigin();
  if (url.startsWith("/api/chat")) {
    return `${origin}${url}`;
  }
  if (url.startsWith("/")) {
    return `${origin}/api/chat${url}`;
  }
  return `${origin}/api/chat/${url}`;
}

const baseURL = getApiBaseUrl();

// Detect misconfigured production deploy: relative baseURL won't reach the backend
// when frontend and backend are on different domains (e.g. Render static site).
if (
  typeof window !== "undefined" &&
  (import.meta.env.VITE_API_BASE_URL || "").startsWith("/") &&
  !["localhost", "127.0.0.1"].includes(window.location.hostname)
) {
  logger.error(
    '[API] VITE_API_BASE_URL is a relative path ("%s") but the app is running on %s. ' +
      "API calls will go to the frontend host instead of the backend. " +
      "Set VITE_API_BASE_URL to the full backend URL (e.g. https://TaskChat-app.onrender.com/api/chat) " +
      "in Render → Chat Frontend → Environment, then redeploy.",
    import.meta.env.VITE_API_BASE_URL,
    window.location.origin,
  );
}

const api = axios.create({
  baseURL,
  timeout: 25000,
  headers: { "Content-Type": "application/json" },
});

// Attach JWT + Workspace header + FlowTask token to every request
api.interceptors.request.use((config) => {
  const token = useAuthStore.getState().accessToken;
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  const workspaceId = useWorkspaceStore.getState().activeWorkspaceId;
  if (workspaceId && !config.headers["X-Workspace-Id"]) {
    config.headers["X-Workspace-Id"] = workspaceId;
  }
  // Forward FlowTask JWT for endpoints that need FlowTask API access (e.g., getDMContacts)
  const flowTaskToken = useAuthStore.getState().flowTaskToken || localStorage.getItem("flowtask_token");
  if (flowTaskToken) {
    config.headers["X-FlowTask-Token"] = flowTaskToken;
  }
  return config;
});

// Handle auth errors globally — try refresh before logging out
let isRefreshing = false;
let failedQueue = [];

const processQueue = (error, token = null) => {
  failedQueue.forEach((p) => {
    if (error) p.reject(error);
    else p.resolve(token);
  });
  failedQueue = [];
};

api.interceptors.response.use(
  (res) => {
    const workspaceId = res.config?.headers?.['X-Workspace-Id'];
    if (workspaceId) {
      useUserProfileStore.getState().ingestProfiles(workspaceId, res.data);
      res.data = projectUserProfiles(res.data, useUserProfileStore.getState().profilesByWorkspace[workspaceId] || {});
    }
    return res;
  },
  async (error) => {
    const originalRequest = error.config;

    const url = originalRequest?.url || '';
    const isAuthRoute =
      url.includes('/auth/login') ||
      url.includes('/auth/refresh') ||
      url.includes('/auth/logout');

    if (error.response?.status === 401 && !originalRequest?._retry && !isAuthRoute) {
      let refreshToken = useAuthStore.getState().refreshToken;
      if (!refreshToken && typeof useAuthStore.getState().restoreSession === 'function') {
        try {
          await useAuthStore.getState().restoreSession();
          refreshToken = useAuthStore.getState().refreshToken;
        } catch {}
      }

      if (!refreshToken) {
        if (!isOfflineOrServerUnavailable(error)) {
          useAuthStore.getState().logout();
        }
        return Promise.reject(error);
      }

      if (isRefreshing) {
        return new Promise((resolve, reject) => {
          failedQueue.push({ resolve, reject });
        })
          .then((token) => {
            originalRequest.headers.Authorization = `Bearer ${token}`;
            return api(originalRequest);
          })
          .catch((err) => Promise.reject(err));
      }

      originalRequest._retry = true;
      isRefreshing = true;

      try {
        const { data } = await axios.post(
          `${api.defaults.baseURL}/auth/refresh`,
          { refreshToken },
          { headers: { "Content-Type": "application/json" }, timeout: 15000 },
        );

        const { accessToken: newAccess, refreshToken: newRefresh } = data.data;
        await useAuthStore.getState().setTokens(newAccess, newRefresh);
        try {
          const { getSocket } = await import("./socket");
          const sock = getSocket();
          if (sock) {
            sock.auth = { ...sock.auth, token: newAccess };
            sock.emit("auth:refresh", { token: newAccess });
          }
        } catch {}

        originalRequest.headers.Authorization = `Bearer ${newAccess}`;
        processQueue(null, newAccess);
        return api(originalRequest);
      } catch (refreshError) {
        processQueue(refreshError, null);
        // A temporary network/server failure must NOT erase the locally saved session.
        // Only clear when the server explicitly rejects the refresh token (401 or 403).
        if (isAuthRevokedOrInvalid(refreshError)) {
          logger.warn("Token refresh rejected by server (401/403); logging out:", refreshError);
          useAuthStore.getState().logout();
        } else {
          logger.warn(
            "Token refresh failed temporarily (offline / server unreachable); preserving local session:",
            refreshError,
          );
        }
        return Promise.reject(refreshError);
      } finally {
        isRefreshing = false;
      }
    }

    return Promise.reject(error);
  },
);

// ─── Auth ────────────────────────────────────────────────────────────────
export const authAPI = {
  // Native auth
  register: (data) => api.post("/auth/register", data),
  login: (data) => api.post("/auth/login", data),

  // FlowTask SSO
  loginFlowTask: (token, attemptId) => api.post(
    "/auth/login/flowtask",
    { token },
    {
      headers: {
        "X-Auth-Attempt-Id": attemptId,
        "X-Request-Id": attemptId,
      },
    },
  ),
  sync: () => api.post("/auth/sync"),
  channelSyncStatus: () => api.get("/auth/channel-sync/status"),

  // Token management
  refresh: (refreshToken) => api.post("/auth/refresh", { refreshToken }),
  logout: (refreshToken) => api.post("/auth/logout", { refreshToken }),

  // Email verification
  resendVerification: (email) =>
    api.post("/auth/resend-verification", { email }),

  // Password reset
  forgotPassword: (email) => api.post("/auth/forgot-password", { email }),
  resetPassword: (data) => api.post("/auth/reset-password", data),

  // Profile
  me: () => api.get("/auth/me"),
  updatePreferences: (prefs) => api.put("/auth/preferences", prefs),
  searchUsers: (q) => api.get("/auth/users/search", { params: { q } }),
  deleteAccount: (password) => api.delete("/auth/account", { data: { password } }),
};

// ─── Channels ────────────────────────────────────────────────────────────
export const channelAPI = {
  list: (config) => api.get("/channels", config),
  get: (id) => api.get(`/channels/${id}`),
  getBySlug: (slug) => api.get(`/channels/slug/${slug}`),
  create: (data) => api.post("/channels", data),
  update: (id, data) => api.put(`/channels/${id}`, data),
  delete: (id) => api.delete(`/channels/${id}`),
  archive: (id) => api.post(`/channels/${id}/archive`),
  createDM: (targetUserId) => api.post("/channels/dm", { targetUserId }),
  addMember: (id, userId) => api.post(`/channels/${id}/members`, { userId }),
  removeMember: (id, userId) => api.delete(`/channels/${id}/members/${userId}`),
  leave: (id) => api.post(`/channels/${id}/leave`),
  search: (q, params = {}, config = {}) => {
    const queryParams = typeof params === "object" ? { ...params } : {};
    queryParams.q = q;
    const reqConfig = { ...config, params: queryParams };
    if (queryParams.workspaceId) {
      reqConfig.headers = {
        ...reqConfig.headers,
        "X-Workspace-Id": queryParams.workspaceId,
      };
    }
    return api.get("/channels/search", reqConfig);
  },
  getMembers: (id) => api.get(`/channels/${id}/members`),
  pin: (id) => api.put(`/channels/${id}/pin`),
  star: (id) => api.put(`/channels/${id}/star`),
};

// ─── Favorites ────────────────────────────────────────────────────────────
export const favoritesAPI = {
  list: () => api.get("/favorites"),
  add: (targetType, targetId) => api.post("/favorites", { targetType, targetId }),
  remove: (id) => api.delete(`/favorites/${id}`),
  toggle: (targetType, targetId) => api.post("/favorites/toggle", { targetType, targetId }),
  check: (targetType, targetId) => api.get("/favorites/check", { params: { targetType, targetId } }),
};

// ─── Messages ────────────────────────────────────────────────────────────
export const messageAPI = {
  reportingActivity: (id, params) => api.get(`/messages/${id}/reporting-activity`, { params }),
  list: (channelId, params) =>
    api.get(`/channels/${channelId}/messages`, { params }),
  around: (channelId, messageId, params) =>
    api.get(`/channels/${channelId}/messages/around/${messageId}`, { params }),
  send: (channelId, data) => api.post(`/channels/${channelId}/messages`, data),
  get: (id) => api.get(`/messages/${id}`),
  getInfo: (id, channelId) => api.get(`/messages/${id}/info`, { params: { channelId } }),
  edit: (id, content) => {
    // Preserve plain text, rich text, and attachment references together.
    if (typeof content === "string")
      return api.put(`/messages/${id}`, { content });
    if (content && typeof content === "object")
      return api.put(`/messages/${id}`, content);
    return api.put(`/messages/${id}`, {});
  },
  delete: (id) => api.delete(`/messages/${id}`),
  addReaction: (id, emoji) => api.post(`/messages/${id}/reactions`, { emoji }),
  removeReaction: (id, emoji) =>
    api.delete(`/messages/${id}/reactions/${emoji}`),
  getReaction: (id, emoji) =>
    api.get(`/messages/${id}/reactions/${encodeURIComponent(emoji)}`),
  pin: (id) => api.post(`/messages/${id}/pin`),
  unpin: (id) => api.delete(`/messages/${id}/pin`),
  forward: (id, destinationIds, attachmentFileIds, customMessage) =>
    api.post(`/messages/${id}/forward`, { destinationIds, attachmentFileIds, customMessage }),
  // Bulk forward multiple messages at once
  forwardBulk: (messageIds, destinationIds, customMessage) =>
    api.post(`/messages/${messageIds[0]}/forward`, { messageIds, destinationIds, customMessage }),
  // Forward to a newly created group (Instagram-style "Create a Group")
  forwardToNewGroup: (id, memberIds, groupName, messageIds, attachmentFileIds, customMessage) =>
    api.post(`/messages/${id}/forward-group`, { memberIds, groupName, messageIds, attachmentFileIds, customMessage }),
  getPinned: (channelId) => api.get(`/channels/${channelId}/pins`),
  search: (q, channelId) =>
    api.get("/messages/search", { params: { q, channelId } }),
  // Mark DM messages as seen (REST fallback when socket unavailable)
  markDMSeen: (channelId) => api.post(`/channels/${channelId}/seen`),
  uploadFiles: (channelId, formData, onUploadProgress) =>
    api.post(`/channels/${channelId}/upload`, formData, {
      headers: { "Content-Type": "multipart/form-data" },
      timeout: 600000,
      onUploadProgress,
    }),
  uploadFilesSync: (channelId, formData, onUploadProgress) =>
    api.post(`/channels/${channelId}/upload?sync=true`, formData, {
      headers: { "Content-Type": "multipart/form-data" },
      timeout: 600000,
      onUploadProgress,
    }),
  // Direct Cloudinary upload support
  getUploadSignature: (channelId) =>
    api.post(`/channels/${channelId}/upload/sign`),
  // Build a proxy URL that the client can use to fetch a file through the server.
  // The server fetches from Cloudinary server-side, avoiding CDN 401 errors.
  getFileProxyUrl: (assetId) =>
    `${getApiBaseUrl()}/messages/files/${encodeURIComponent(assetId)}/proxy`,
  // Get file details (metadata, counts) for the File Details modal
  getFileDetails: (assetId) =>
    api.get(`/messages/files/${encodeURIComponent(assetId)}/details`),
  // Increment download counter (fire-and-forget)
  incrementDownload: (assetId) =>
    api.post(`/messages/files/${encodeURIComponent(assetId)}/download`).catch(() => {}),
};

// ─── Files (channel/DM scoped) ─────────────────────────────────────────
export const fileAPI = {
  listWorkspace: (params) => api.get("/messages/files", { params }),
  listByChannel: (channelId, params) =>
    api.get(`/channels/${channelId}/files`, { params }),
  deleteFromChannel: (channelId, fileId) =>
    api.delete(`/channels/${channelId}/files/${fileId}`),
};

// ─── Threads ─────────────────────────────────────────────────────────────
export const threadAPI = {
  create: (data) => api.post("/threads", data),
  get: (id) => api.get(`/threads/${id}`),
  replies: (id, params) => api.get(`/threads/${id}/replies`, { params }),
  byTask: (taskId) => api.get(`/threads/task/${taskId}`),
  channelThreads: (channelId) => api.get(`/channels/${channelId}/threads`),
  myThreads: () => api.get("/threads/my"),
  lock: (id) => api.post(`/threads/${id}/lock`),
  resolve: (id) => api.post(`/threads/${id}/resolve`),
  updateTitle: (id, title) => api.put(`/threads/${id}/title`, { title }),
};

// ─── Read Receipts ───────────────────────────────────────────────────────
export const readReceiptAPI = {
  getUnread: () => api.get("/unread"),
  markRead: (channelId, lastReadMessageId) =>
    api.post(`/channels/${channelId}/read`, { lastReadMessageId }),
};

// ─── Bot ─────────────────────────────────────────────────────────────────
export const botAPI = {
  command: (command, channelId) =>
    api.post("/bot/command", { command, channelId }),
};

// ─── Users ───────────────────────────────────────────────────────────────
export const userAPI = {
  getProfile: (id) => api.get(`/users/${id}`),
  search: (q) => api.get("/users/search", { params: { q } }),
  getOnline: () => api.get("/users/online"),
  setCustomStatus: (status) => api.put("/users/status", status),
  clearCustomStatus: () => api.delete("/users/status"),
  setPresence: (status) => api.put("/users/presence", { status }),
  uploadAvatar: (formData) =>
    api.post("/users/avatar", formData, {
      headers: { "Content-Type": "multipart/form-data" },
    }),
  removeAvatar: () => api.delete("/users/avatar"), // DM contacts: merged FlowTask + ChatApp users with availability badges
  getDMContacts: (search, config = {}) =>
    api.get("/users/dm-contacts", {
      ...config,
      params: { ...(config?.params || {}), search },
    }),
};

// DND / Pause Notifications
export const dndAPI = {
  pause: (payload) => api.post("/users/dnd/pause", payload),
  resume: () => api.post("/users/dnd/resume"),
  status: () => api.get("/users/dnd/status"),
  saveSchedule: (payload) => api.post("/users/dnd/schedule", payload),
};

// ─── Notifications ───────────────────────────────────────────────────────
export const notificationAPI = {
  list: (params) => api.get("/notifications", { params }),
  markAsRead: (id) => api.post(`/notifications/${id}/read`),
  markAllAsRead: () => api.post("/notifications/read-all"),
  getUnreadCount: () => api.get("/notifications/unread-count"),
  // Filtered notification history
  getHistory: (params) => api.get("/notifications/history", { params }),
  // Notification preferences
  getPreferences: () => api.get("/notifications/preferences"),
  updatePreferences: (prefs) => api.put("/notifications/preferences", prefs),
  updateChannelPreference: (channelId, pref) =>
    api.put(`/notifications/preferences/channel/${channelId}`, pref),
  removeChannelPreference: (channelId, section) =>
    api.delete(`/notifications/preferences/channel/${channelId}`, {
      data: { section },
    }),
  pauseNotifications: (data) =>
    api.put("/notifications/preferences/pause", data),
  resumeNotifications: () => api.post("/notifications/preferences/resume"),
  updateKeywords: (keywords) =>
    api.put("/notifications/preferences/keywords", { keywords }),
  updateVIPUsers: (vipUsers) =>
    api.put("/notifications/preferences/vip", { vipUsers }),
  // Push management
  dismissPush: (notificationId) =>
    api.post("/push/dismiss", { notificationId }),
  registerFCMToken: (data) => api.post("/push/fcm-token", data),
  removeFCMToken: (token) => api.delete("/push/fcm-token", { data: { token } }),
};

export const pushAPI = {
  getPublicKey: () => api.get("/push/publicKey"),
  getStatus: (params) => api.get("/push/status", { params }),
  subscribe: (payload) => api.post("/push/subscribe", payload),
  unsubscribe: (payload) => api.post("/push/unsubscribe", payload),
};

// ─── Workspaces ──────────────────────────────────────────────────────────
function buildSearchParams({
  q = "",
  scope = null,
  limit = null,
  cursor = null,
  workspaceId = null,
} = {}) {
  const params = { q };

  if (scope) params.scope = scope;
  if (limit != null) params.limit = limit;
  if (cursor) params.cursor = cursor;
  if (workspaceId) params.workspaceId = workspaceId;

  return params;
}

export const searchAPI = {
  search: ({
    q = "",
    scope = null,
    limit = null,
    cursor = null,
    workspaceId = null,
    signal = undefined,
  } = {}) => {
    const headers = {};
    if (workspaceId) {
      headers["X-Workspace-Id"] = workspaceId;
    }
    return api.get("/search", {
      params: buildSearchParams({ q, scope, limit, cursor, workspaceId }),
      headers,
      signal,
    });
  },
  global: (q, options = {}) => searchAPI.search({ q, ...options }),
};

export const workspaceAPI = {
  mine: () => api.get("/workspaces/mine"),
  create: (data) => api.post("/workspaces", data),
  get: (id) => api.get(`/workspaces/${id}`),
  getBySlug: (slug) => api.get(`/workspaces/slug/${slug}`),
  update: (id, data) => api.patch(`/workspaces/${id}`, data),
  delete: (id) => api.delete(`/workspaces/${id}`),
  getMembers: (id) => api.get(`/workspaces/${id}/members`),
  inviteMember: (id, data) => api.post(`/workspaces/${id}/members`, data),
  removeMember: (id, userId) =>
    api.delete(`/workspaces/${id}/members/${userId}`),
  updateMemberRole: (id, userId, data) =>
    api.patch(`/workspaces/${id}/members/${userId}`, data),
  leaveWorkspace: (id) => api.post(`/workspaces/${id}/leave`),
  joinByInviteCode: (inviteCode) =>
    api.post("/workspaces/join", { inviteCode }),
  regenerateInviteCode: (id) => api.post(`/workspaces/${id}/invite-code`),
  // Email invites
  inviteByEmail: (id, { email, channels = [], inviteType = 'member', role = 'member' }) =>
    api.post(`/workspaces/${id}/invite-email`, { email, channels, inviteType, role }),
  getAllInvites: (id, params = {}) => api.get(`/workspaces/${id}/invites`, { params }),
  getPendingInvites: (id) => api.get(`/workspaces/${id}/invites/pending`),
  resendInvite: (id, inviteId) =>
    api.post(`/workspaces/${id}/invites/${inviteId}/resend`),
  revokeInvite: (id, inviteId) =>
    api.delete(`/workspaces/${id}/invites/${inviteId}`),
  acceptEmailInvite: (token) =>
    api.post("/workspaces/accept-invite", { token }),
  declineEmailInvite: (token) =>
    api.post("/workspaces/decline-invite", { token }),
  getInviteInfo: (token) =>
    api.get(`/workspaces/invite-info/${token}`),
  // Workspace settings
  updateDomainRestrictions: (id, data) =>
    api.patch(`/workspaces/${id}/settings/domain-restrictions`, data),
  updateGuestSettings: (id, data) =>
    api.patch(`/workspaces/${id}/settings/guest-settings`, data),
  // Billing & plan
  getBilling: (id) => api.get(`/workspaces/${id}/billing`),
  upgradePlan: (id, plan) =>
    api.post(`/workspaces/${id}/upgrade-plan`, { plan }),
  // Security settings
  getSecuritySettings: (id) => api.get(`/workspaces/${id}/settings/security`),
  updateSecuritySettings: (id, data) =>
    api.patch(`/workspaces/${id}/settings/security`, data),
  // Notification settings
  getNotificationSettings: (id) => api.get(`/workspaces/${id}/settings/notifications`),
  updateNotificationSettings: (id, data) =>
    api.patch(`/workspaces/${id}/settings/notifications`, data),
  // Integration settings
  getIntegrationSettings: (id) => api.get(`/workspaces/${id}/settings/integrations`),
  updateIntegrationSettings: (id, data) =>
    api.patch(`/workspaces/${id}/settings/integrations`, data),
  // Sessions
  getActiveSessions: (id) => api.get(`/workspaces/${id}/sessions`),
  logoutAllSessions: (id) => api.post(`/workspaces/${id}/sessions/logout-all`),
};

// ─── Saved Messages ──────────────────────────────────────────────────────
export const savedMessageAPI = {
  list: (status = null) =>
    api.get("/messages/saved", { params: status ? { status } : {} }),
  toggle: (messageId) => api.post(`/messages/${messageId}/save`),
  updateStatus: (messageId, status) =>
    api.patch(`/messages/${messageId}/save/status`, { status }),
  updateReminder: (messageId, data) =>
    api.patch(`/messages/${messageId}/save/reminder`, data),
  snooze: (messageId, data) => api.patch(`/messages/${messageId}/save/reminder/snooze`, data),
  createStandalone: (data) => api.post("/messages/reminders/standalone", data),
  deleteReminder: (reminderId) =>
    api.delete(`/messages/reminders/${reminderId}`),
  parseText: (text, referenceDate) => api.post('/messages/reminders/parse', { text, referenceDate }),
  suggestFromMessage: (messageId) => api.post(`/messages/${messageId}/reminder-suggestions`),
};

// ─── Scheduled Messages ──────────────────────────────────────────────────
export const scheduledMessageAPI = {
  list: () => api.get("/messages/scheduled"),
  create: (channelId, data) =>
    api.post(`/channels/${channelId}/scheduled-messages`, data),
  cancel: (id) => api.delete(`/messages/scheduled/${id}`),
  reschedule: (id, scheduledAt) =>
    api.patch(`/messages/reschedule/${id}`, { scheduledAt }),
  update: (id, data) => api.patch(`/messages/scheduled/${id}`, data),
  sendNow: (id) => api.post(`/messages/send-now/${id}`),
};

// ─── Drafts (Stored in Local Storage) ────────────────────────────────────
export const draftAPI = {
  save: async () => ({ data: { success: true, data: { draft: null } } }),
  get: async () => ({ data: { success: true, data: { draft: null } } }),
  getAll: async () => ({ data: { success: true, data: { drafts: [] } } }),
  getCount: async () => ({ data: { success: true, data: { count: 0 } } }),
  delete: async () => ({ data: { success: true } }),
  sendDraft: async () => ({ data: { success: true } }),
};


// ─── Admin ───────────────────────────────────────────────────────────────
export const adminAPI = {
  getAnalytics: () => api.get("/admin/analytics"),
  listUsers: (params) => api.get("/admin/users", { params }),
  changeUserRole: (userId, role) =>
    api.patch(`/admin/users/${userId}/role`, { role }),
  deactivateUser: (userId) => api.post(`/admin/users/${userId}/deactivate`),
  activateUser: (userId) => api.post(`/admin/users/${userId}/activate`),
  listChannels: (params) => api.get("/admin/channels", { params }),
  archiveChannel: (channelId) =>
    api.post(`/admin/channels/${channelId}/archive`),
  unarchiveChannel: (channelId) =>
    api.post(`/admin/channels/${channelId}/unarchive`),
  deleteChannel: (channelId) => api.delete(`/admin/channels/${channelId}`),
  getSettings: () => api.get("/admin/settings"),
  updateSettings: (settings) => api.patch("/admin/settings", settings),
};

export const canvasAPI = {
  get: (channelId) => api.get(`/canvas/${channelId}`),
  getById: (canvasId) => api.get(`/canvas/by-id/${canvasId}`),
  getAllForChannel: (channelId) => api.get(`/canvas/channel/all/${channelId}`),
  create: (channelId, data) => api.post(`/canvas/${channelId}`, data),
  update: (canvasId, data) => api.put(`/canvas/update/${canvasId}`, data),
  attachFiles: (canvasId, fileIds) => api.post(`/canvas/attachments/${canvasId}`, { fileIds }),
  delete: (canvasId) => api.delete(`/canvas/${canvasId}`),
  duplicate: (canvasId) => api.post(`/canvas/duplicate/${canvasId}`),
  getHistory: (canvasId) => api.get(`/canvas/history/${canvasId}`),
  restoreVersion: (canvasId, historyId) => api.post(`/canvas/history/restore/${canvasId}/${historyId}`),
  toggleSaveForLater: (canvasId) => api.post(`/canvas/save-later/${canvasId}`),
  updateSavedStatus: (canvasId, status) => api.patch(`/canvas/save-later/${canvasId}/status`, { status }),
  getSavedCanvases: (channelId, status) =>
    api.get(channelId ? `/canvas/saved/${channelId}` : "/canvas/saved", { params: { status } }),
  togglePublicShare: (canvasId, isPublic) => api.post(`/canvas/share/${canvasId}`, { isPublic }),
  getPublic: (token) => api.get(`/canvas/public/${token}`),
};

export const gifsAPI = {
  search: (q, offset = 0, limit = 20) => api.get('/gifs/search', { params: { q, offset, limit } }),
  getTrending: (offset = 0, limit = 20) => api.get('/gifs/trending', { params: { offset, limit } }),
  getCategories: () => api.get('/gifs/categories'),
};

export const categoryAPI = {
  list: () => api.get('/categories'),
  create: (data) => api.post('/categories', data),
  update: (id, data) => api.put(`/categories/${id}`, data),
    delete: (id) => api.delete(`/categories/${id}`),
    clearAll: () => api.delete('/categories'),
  reorder: (categoryOrders) => api.put('/categories/reorder', { categoryOrders }),
  suggestChannels: (name) => api.post('/categories/suggest-channels', { name }),
  addChannelToCategory: (id, channelId) => api.post(`/categories/${id}/channels`, { channelId }),
  addBulkChannelsToCategory: (id, channelIds) => api.post(`/categories/${id}/bulk-channels`, { channelIds }),
  removeChannelFromCategory: (id, channelId) => api.delete(`/categories/${id}/channels/${channelId}`),
  syncDepartments: () => api.post('/categories/sync-departments'),
  getDepartments: () => api.get('/categories/departments'),
};



export default api;
