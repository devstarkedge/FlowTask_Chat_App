import { create } from 'zustand';
import storage from '../services/storage';
import { authAPI } from '../services/api';
import { primeApiCache, setCachedToken, clearApiCache } from '../services/api';
import { secureSet, secureGet, secureMultiRemove } from '../utils/secureStorage';

let profileRequest = null;
let profileRevision = 0;
let sessionEpoch = 0;
let activeTeardownPromise = null;

const SESSION_ASYNC_KEYS = [
  'chat_user',
  'active_workspace_id',
  'flowtask-workspace-storage',
  'expo_push_token',
];

const SESSION_SECURE_KEYS = [
  'chat_access_token',
  'chat_refresh_token',
  'flowtask_token',
  'pending_invite_code',
];

async function readSessionFromStorage() {
  return Promise.all([
    secureGet('chat_access_token'),
    secureGet('chat_refresh_token'),
    storage.getItem('chat_user'),
    storage.getItem('active_workspace_id'),
    secureGet('flowtask_token'),
  ]);
}

async function teardownLocalSession({ set, reason = 'logout' }) {
  console.log(`[Auth] Tearing down local session (${reason})...`);

  try {
    const { stopProactiveRefresh } = require('../services/tokenRefreshScheduler');
    stopProactiveRefresh();
  } catch (_) {}

  try {
    const { disconnectSocket } = require('../services/socket');
    disconnectSocket();
  } catch (_) {}

  try {
    const SocketManager = require('../chat/services/SocketManager').default;
    SocketManager?.disconnect?.();
  } catch (_) {}

  try {
    const { useHuddleStore } = require('./huddleStore');
    const { useHuddleUiStore } = require('./huddleUiStore');
    useHuddleStore.getState().reset?.();
    useHuddleUiStore.getState().clearInvitations?.();
  } catch (_) {}

  clearApiCache();

  await secureMultiRemove(SESSION_SECURE_KEYS).catch((err) =>
    console.log('[Auth] Secure store clearing error:', err?.message)
  );

  // Remove only session/auth-related AsyncStorage keys; preserve app settings & push_installation_id
  await storage.multiRemove(SESSION_ASYNC_KEYS).catch((err) =>
    console.log('[Auth] AsyncStorage session clearing error:', err?.message)
  );

  set({ accessToken: null, refreshToken: null, user: null, error: null, isLoading: false });

  try {
    const { queryClient } = require('../queries/queryClient');
    queryClient?.clear?.();
  } catch (_) {}

  try {
    const { useChannelStore } = require('./channelStore');
    const { useChatStore } = require('./chatStore');
    const { useThreadStore } = require('./threadStore');
    const { useLaterStore } = require('./laterStore');
    const { useDraftStore } = require('./draftStore');
    const { useScheduledStore } = require('./scheduledStore');
    const { useWorkspaceStore } = require('./workspaceStore');
    const { useUIStore } = require('./uiStore');
    const { useNotificationStore } = require('./notificationStore');
    const { useNotificationPrefStore } = require('./notificationPrefStore');
    const { useUserProfileStore } = require('./userProfileStore');

    useUserProfileStore.getState().clearProfiles?.();
    useChannelStore.setState({ activeChannelId: null, unreads: {} });
    useChatStore.setState({ messagesByChannel: {}, hasMore: {}, typingByChannel: {}, connectionStatus: 'disconnected' });
    useThreadStore.getState().clearThreads?.();
    useLaterStore.getState().clearSavedMessages?.();
    useDraftStore.getState().clearAllDrafts?.();
    useScheduledStore.getState().clearScheduledMessages?.();
    useWorkspaceStore.getState().clearWorkspaceState?.();
    useNotificationStore.getState().clearNotifications?.();
    useNotificationPrefStore.getState().clearPreferences?.();
    useUIStore.setState({ isDrawerOpen: false });
  } catch (e) {
    console.log('[Auth] Store state reset warning:', e?.message);
  }
}

export const useAuthStore = create((set, get) => ({
  accessToken: null,
  refreshToken: null,
  user: null,
  isLoading: false,
  isInitialized: false,
  error: null,
  flowtaskEnabled: true,

  // Flow 1: Session Restore (never clears credentials on transient/network/storage errors)
  init: async () => {
    const startEpoch = sessionEpoch;
    console.info('[AuthDiag] init_start', { startEpoch });
    try {
      let sessionValues;
      try {
        sessionValues = await readSessionFromStorage();
      } catch (readErr) {
        console.warn('[AuthDiag] init_storage_read_retry', { error: readErr?.message || 'unknown' });
        // Retry once after a brief delay for transient iOS Keychain / Android Keystore wakeup
        await new Promise((resolve) => setTimeout(resolve, 150));
        sessionValues = await readSessionFromStorage();
      }

      if (startEpoch !== sessionEpoch) {
        console.warn('[AuthDiag] init_aborted_epoch_changed', { startEpoch, currentEpoch: sessionEpoch });
        set({ isInitialized: true });
        return;
      }

      const [storedAccessToken, refreshToken, userJson, activeWorkspaceId, flowtaskToken] = sessionValues;
      let accessToken = storedAccessToken;
      let user = null;
      try {
        user = userJson ? JSON.parse(userJson) : null;
      } catch (_) {
        user = null;
      }

      let tokenMeta = { expired: null, expiresInSec: null };
      try {
        const { parseJwtPayload } = require('../services/tokenRefreshScheduler');
        const payload = parseJwtPayload(accessToken);
        if (payload?.exp) {
          const remaining = payload.exp - Math.floor(Date.now() / 1000);
          tokenMeta = { expired: remaining <= 0, expiresInSec: remaining };
        }
      } catch (_) {}

      console.info('[AuthDiag] init_storage_state', {
        hasAccessToken: Boolean(accessToken),
        hasRefreshToken: Boolean(refreshToken),
        hasUser: Boolean(user?._id || user?.id),
        hasWorkspaceId: Boolean(activeWorkspaceId),
        hasFlowtaskToken: Boolean(flowtaskToken),
        ...tokenMeta,
      });

      // Prime the synchronous API interceptor cache immediately from parallel reads
      await primeApiCache({ accessToken, workspaceId: activeWorkspaceId, flowtaskToken });

      // Restore or refresh access token if expired, expiring soon, or missing while refreshToken exists
      if (refreshToken) {
        try {
          const { isTokenExpiringSoon, refreshAccessTokenSilently, scheduleNextRefresh } = require('../services/tokenRefreshScheduler');
          if (!accessToken || isTokenExpiringSoon(accessToken, 0)) {
            console.info('[AuthDiag] init_refresh_attempt', { reason: !accessToken ? 'missing_access_token' : 'expired_access_token' });
            const renewedToken = await refreshAccessTokenSilently().catch(() => null);
            console.info('[AuthDiag] init_refresh_result', {
              renewed: Boolean(renewedToken),
              epochUnchanged: startEpoch === sessionEpoch,
            });
            if (startEpoch !== sessionEpoch) {
              set({ isInitialized: true });
              return;
            }
            if (renewedToken) {
              accessToken = renewedToken;
            }
          } else if (isTokenExpiringSoon(accessToken, 60)) {
            console.info('[AuthDiag] init_refresh_background');
            // Expiring soon but still valid: refresh in background without blocking startup
            refreshAccessTokenSilently().catch(() => {});
          } else {
            scheduleNextRefresh(accessToken);
          }
        } catch (refreshSetupErr) {
          console.warn('[AuthDiag] init_refresh_setup_error', { error: refreshSetupErr?.message || 'unknown' });
        }
      }

      if (startEpoch !== sessionEpoch) {
        set({ isInitialized: true });
        return;
      }

      console.info('[AuthDiag] init_complete', {
        authenticated: Boolean(accessToken),
        hasRefreshToken: Boolean(get().refreshToken || refreshToken),
        hasUser: Boolean(user?._id || user?.id),
      });

      set({
        accessToken,
        refreshToken: get().refreshToken || refreshToken,
        user,
        isInitialized: true,
      });
    } catch (err) {
      console.warn('[AuthDiag] init_error_preserving_state', { error: err?.message || 'unknown' });
      set({ isInitialized: true });
    }
  },

  setTokens: async (accessToken, refreshToken) => {
    await secureSet('chat_access_token', accessToken);
    if (refreshToken) await secureSet('chat_refresh_token', refreshToken);
    setCachedToken(accessToken);
    set({ accessToken, refreshToken: refreshToken || get().refreshToken });
    try {
      const { scheduleNextRefresh } = require('../services/tokenRefreshScheduler');
      scheduleNextRefresh(accessToken);
    } catch (_) {}
  },

  loginNative: async ({ email, password }) => {
    set({ isLoading: true, error: null });
    try {
      const { data } = await authAPI.login({ email, password });
      const { user, accessToken, refreshToken, flowTaskToken } = data.data;
      
      await secureSet('chat_access_token', accessToken);
      await secureSet('chat_refresh_token', refreshToken);
      if (flowTaskToken) await secureSet('flowtask_token', flowTaskToken);
      await storage.setItem('chat_user', JSON.stringify(user));
      
      setCachedToken(accessToken);
      set({ accessToken, refreshToken, user, isLoading: false });
      try {
        const { scheduleNextRefresh } = require('../services/tokenRefreshScheduler');
        scheduleNextRefresh(accessToken);
      } catch (_) {}
      return data;
    } catch (error) {
      const msg = error.response?.data?.error?.message || 'Login failed';
      set({ isLoading: false, error: msg });
      throw error;
    }
  },

  loginFlowTask: async (token) => {
    set({ isLoading: true, error: null });
    try {
      const { data } = await authAPI.loginFlowTask(token);
      const { user, accessToken, refreshToken, flowTaskToken } = data.data;
      
      await secureSet('chat_access_token', accessToken);
      await secureSet('chat_refresh_token', refreshToken);
      await storage.setItem('chat_user', JSON.stringify(user));
      if (flowTaskToken) await secureSet('flowtask_token', flowTaskToken);
      
      setCachedToken(accessToken);
      set({ accessToken, refreshToken, user, isLoading: false });
      try {
        const { scheduleNextRefresh } = require('../services/tokenRefreshScheduler');
        scheduleNextRefresh(accessToken);
      } catch (_) {}
      return data;
    } catch (error) {
      const msg = error.response?.data?.error?.message || 'FlowTask login failed';
      set({ isLoading: false, error: msg });
      throw error;
    }
  },

  register: async (userData) => {
    set({ isLoading: true, error: null });
    try {
      const { data } = await authAPI.register(userData);
      set({ isLoading: false });
      return data;
    } catch (error) {
      const msg = error.response?.data?.error?.message || 'Registration failed';
      set({ isLoading: false, error: msg });
      throw error;
    }
  },

  // Flow 2: Explicit Sign Out (user-initiated)
  logout: async () => {
    if (activeTeardownPromise) return activeTeardownPromise;

    sessionEpoch += 1;
    const logoutUserId = get().user?._id || get().user?.id || null;
    const refreshToken = get().refreshToken || (await secureGet('chat_refresh_token').catch(() => null));

    activeTeardownPromise = (async () => {
      console.log('[Logout] Starting explicit sign-out cleanup...');
      try {
        const { stopProactiveRefresh } = require('../services/tokenRefreshScheduler');
        stopProactiveRefresh();
      } catch (_) {}

      try {
        const { disconnectSocket } = require('../services/socket');
        disconnectSocket();
      } catch (_) {}

      try {
        const SocketManager = require('../chat/services/SocketManager').default;
        SocketManager?.disconnect?.();
      } catch (_) {}

      const [pushToken, installationId] = await Promise.all([
        storage.getItem('expo_push_token').catch(() => null),
        storage.getItem('push_installation_id').catch(() => null),
      ]);

      // Unregister push BEFORE clearing API cache so DELETE /push/fcm-token stays authenticated
      try {
        const { unregisterPushNotifications } = require('../services/pushNotificationService');
        await unregisterPushNotifications({ expectedUserId: logoutUserId });
      } catch (e) {
        console.log('[Logout] Push unregister error (non-blocking):', e?.message);
      }

      // Revoke refresh token & device binding on server (bounded timeout so offline sign-out doesn't hang)
      try {
        if (refreshToken || pushToken || installationId) {
          await Promise.race([
            authAPI.logout({ refreshToken, pushToken, installationId }),
            new Promise((resolve) => setTimeout(resolve, 5000)),
          ]).catch(() => {});
        }
      } catch (e) {
        console.log('[Logout] Server logout notification error (non-blocking):', e?.message);
      }

      await teardownLocalSession({ set, reason: 'explicit_logout' });
      console.log('[Logout] Explicit sign-out finished.');
    })().finally(() => {
      activeTeardownPromise = null;
    });

    return activeTeardownPromise;
  },

  // Flow 3: Security-Driven Session Invalidation (only when backend explicitly revokes refresh token)
  invalidateSession: async (reason = 'session_revoked') => {
    if (activeTeardownPromise) return activeTeardownPromise;

    sessionEpoch += 1;
    const userId = get().user?._id || get().user?.id || null;
    const refreshToken = get().refreshToken || (await secureGet('chat_refresh_token').catch(() => null));

    activeTeardownPromise = (async () => {
      console.warn(`[Auth] Invalidating session (${reason})...`);
      try {
        const { stopProactiveRefresh } = require('../services/tokenRefreshScheduler');
        stopProactiveRefresh();
      } catch (_) {}

      try {
        const { disconnectSocket } = require('../services/socket');
        disconnectSocket();
      } catch (_) {}

      try {
        const SocketManager = require('../chat/services/SocketManager').default;
        SocketManager?.disconnect?.();
      } catch (_) {}

      const [pushToken, installationId] = await Promise.all([
        storage.getItem('expo_push_token').catch(() => null),
        storage.getItem('push_installation_id').catch(() => null),
      ]);

      try {
        const { unregisterPushNotifications } = require('../services/pushNotificationService');
        await unregisterPushNotifications({ expectedUserId: userId });
      } catch (_) {}

      try {
        if (refreshToken || pushToken || installationId) {
          await Promise.race([
            authAPI.logout({ refreshToken, pushToken, installationId }),
            new Promise((resolve) => setTimeout(resolve, 3000)),
          ]).catch(() => {});
        }
      } catch (_) {}

      await teardownLocalSession({ set, reason });
    })().finally(() => {
      activeTeardownPromise = null;
    });

    return activeTeardownPromise;
  },

  // Update user role (for socket events, no API call)
  updateUserRole: (newRole, workspaceId) => {
    set((state) => {
      if (!state.user) return state;
      const updatedUser = { ...state.user, role: newRole };
      return { user: updatedUser };
    });
  },

  updateUser: (updates) => {
    profileRevision += 1;
    set((state) => {
      if (!state.user) return state;
      const updatedUser = { ...state.user, ...updates };
      storage.setItem('chat_user', JSON.stringify(updatedUser)).catch(() => {});
      return { user: updatedUser };
    });
  },

  refreshUser: () => {
    const { accessToken, user } = get();
    if (!accessToken || !user?._id) return Promise.resolve(null);
    if (profileRequest?.token === accessToken) return profileRequest.promise;
    const revision = profileRevision;
    const request = { token: accessToken };
    request.promise = authAPI.me().then(({ data }) => {
      const latest = data?.data?.user;
      const current = get();
      // An older REST response must not replace a newer socket update or session.
      if (latest?._id === user._id && current.user?._id === user._id && current.accessToken === accessToken && revision === profileRevision) {
        get().updateUser(latest);
        const { refreshProfileCaches } = require('../services/userProfileEvents');
        refreshProfileCaches(latest._id, {
          name: latest.name, avatar: latest.avatar, email: latest.email,
          flowTaskProfileUpdatedAt: latest.flowTaskProfileUpdatedAt,
        });
        return latest;
      }
      return null;
    }).finally(() => { if (profileRequest === request) profileRequest = null; });
    profileRequest = request;
    return request.promise;
  },

  deleteAccount: async (password) => {
    set({ isLoading: true, error: null });
    try {
      await authAPI.deleteAccount(password);
      await get().logout();
    } catch (error) {
      const msg = error.response?.data?.error?.message || error.response?.data?.message || 'Failed to delete account';
      set({ isLoading: false, error: msg });
      throw error;
    }
  },

  clearError: () => set({ error: null }),
}));
