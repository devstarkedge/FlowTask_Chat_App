import { create } from 'zustand'
import api from '../services/api'
import { notificationAPI } from '../services/api'
import logger from '../utils/logger'
import { normalizeNotification } from '../utils/notificationFormat'
import { useAuthStore } from './authStore'
import { useChannelStore } from './channelStore'

export const extractMutedChannels = (prefs) => {
  const mutedMap = {}
  if (!prefs) return mutedMap

  const extractMutes = (overrides) => {
    if (!overrides) return
    if (overrides instanceof Map) {
      for (const [id, val] of overrides.entries()) {
        if (val?.muted || val?.paused) {
          if (!val.muteUntil || new Date(val.muteUntil) > new Date()) {
            mutedMap[String(id)] = true
          }
        }
      }
      return
    }
    if (typeof overrides === 'object') {
      Object.keys(overrides).forEach((id) => {
        const val = overrides[id]
        if (val?.muted || val?.paused) {
          if (!val.muteUntil || new Date(val.muteUntil) > new Date()) {
            mutedMap[String(id)] = true
          }
        }
      })
    }
  }

  extractMutes(prefs.dms?.overrides)
  extractMutes(prefs.channels?.overrides)
  extractMutes(prefs.groups?.overrides)

  // Legacy fallback if channels was stored as flat map
  if (prefs.channels && typeof prefs.channels === 'object') {
    Object.keys(prefs.channels).forEach((key) => {
      if (key !== 'overrides' && key !== 'defaultLevel') {
        const val = prefs.channels[key]
        if (val?.muted || val?.paused) {
          if (!val.muteUntil || new Date(val.muteUntil) > new Date()) {
            mutedMap[String(key)] = true
          }
        }
      }
    })
  }

  return mutedMap
}

const mergeActivities = (existing = [], incoming = []) => {
  const map = new Map()

  ;[...existing, ...incoming].forEach((item) => {
    if (!item) return
    const id = item._id || item.id || item.activityId
    if (id) {
      const normalized = normalizeNotification(item) || { ...item, _id: id }
      const existingEntry = map.get(id)
      map.set(id, existingEntry ? { ...existingEntry, ...normalized } : normalized)
    }
  })

  return Array.from(map.values()).sort((a, b) => {
    const timeA = new Date(a.createdAt || a.timestamp || Date.now()).getTime()
    const timeB = new Date(b.createdAt || b.timestamp || Date.now()).getTime()
    return timeB - timeA
  })
}

export const useNotificationStore = create((set, get) => ({
  notifications: [],
  unreadCount: 0,
  isLoading: false,
  hasMore: false,
  cursor: null,

  // ─── Notification Preferences ──────────────────────────────────────
  preferences: null,
  mutedChannels: {},
  preferencesLoading: false,

  // ─── Pause state ───────────────────────────────────────────────────
  isPaused: false,
  pauseResumeAt: null,

  // ─── Active filter for notification panel ──────────────────────────
  activeFilter: 'all', // 'all' | 'dms' | 'mentions' | 'threads'

  // ─── Fetch notifications (paginated) ─────────────────────────────────
  fetchNotifications: async (reset = false) => {
    const { isLoading, cursor } = get()
    if (isLoading) return
    if (!reset && cursor === null && get().notifications.length > 0) return

    set({ isLoading: true })
    try {
      const params = { limit: 30 }
      if (!reset && cursor) params.cursor = cursor

      const { data } = await api.get('/notifications', { params })
      const payload = data?.data || data || {}
      const rawItems = payload.notifications || []
      const hasMore = payload.hasMore ?? false
      const nextCursor = payload.nextCursor || null

      set((state) => {
        logger.log('[Desktop][Activity] store before', state.notifications.map((n) => n._id))
        logger.log('[Desktop][Activity] API response', rawItems.map((n) => n._id || n.id || n.activityId))
        const merged = mergeActivities(state.notifications, rawItems)
        logger.log('[Desktop][Activity] API replacing/merging state', merged.map((n) => n._id))
        return {
          notifications: merged,
          hasMore,
          cursor: nextCursor,
          isLoading: false,
        }
      })
      logger.log('[Desktop][Activity] fetch completed', { count: rawItems.length })
    } catch (error) {
      set({ isLoading: false })
      logger.error('Failed to fetch notifications:', error)
    }
  },

  // ─── Fetch unread count ──────────────────────────────────────────────
  fetchUnreadCount: async () => {
    try {
      const { data } = await api.get('/notifications/unread-count')
      const payload = data?.data || data || {}
      set({ unreadCount: payload.count || 0 })
    } catch (error) {
      logger.error('Failed to fetch unread count:', error)
    }
  },

  // ─── Mark single notification as read ────────────────────────────────
  markAsRead: async (notificationId) => {
    try {
      await api.post(`/notifications/${notificationId}/read`)
      set((state) => ({
        notifications: state.notifications.map((n) =>
          n._id === notificationId ? { ...n, isRead: true, readAt: new Date().toISOString() } : n,
        ),
        unreadCount: Math.max(0, state.unreadCount - 1),
      }))
    } catch (error) {
      logger.error('Failed to mark notification as read:', error)
    }
  },

  // ─── Mark all as read ────────────────────────────────────────────────
  markAllAsRead: async () => {
    try {
      await api.post('/notifications/read-all')
      set((state) => ({
        notifications: state.notifications.map((n) => ({
          ...n,
          isRead: true,
          readAt: n.readAt || new Date().toISOString(),
        })),
        unreadCount: 0,
      }))
    } catch (error) {
      logger.error('Failed to mark all notifications as read:', error)
    }
  },

  // ─── Add notification from socket (real-time) ────────────────────────
  addNotification: (notification) => {
    logger.log('[Desktop][Activity] socket received', notification)
    const id = notification?._id || notification?.id || notification?.activityId
    logger.log('[Desktop][Activity] activity ID', id)

    const normalized = normalizeNotification(notification)
    if (!normalized) return

    set((state) => {
      logger.log('[Desktop][Activity] store before', state.notifications.map((n) => n._id))
      const isNew = !state.notifications.some((n) => n._id === normalized._id)
      const merged = mergeActivities(state.notifications, [normalized])
      logger.log('[Desktop][Activity] store after', merged.map((n) => n._id))
      return {
        notifications: merged,
        unreadCount: isNew ? state.unreadCount + 1 : state.unreadCount,
      }
    })
  },

  // ─── Dismiss notification (multi-device sync) ────────────────────────
  dismissNotification: (notificationId) => {
    set((state) => ({
      notifications: state.notifications.filter((n) => n._id !== notificationId),
      unreadCount: Math.max(0, state.unreadCount - 1),
    }))
  },

  setUnreadCount: (count) => {
    if (typeof count !== 'number' || Number.isNaN(count)) return
    set({ unreadCount: Math.max(0, count) })
  },

  // ─── Sync read state (from message read, socket sync, or another device) ──
  syncReadState: ({ notificationId, notificationIds, messageId, messageIds, channelId, allRead, allChannelRead } = {}) => {
    const notifIdSet = new Set(
      [notificationId, ...(Array.isArray(notificationIds) ? notificationIds : [])]
        .filter(Boolean)
        .map(String)
    );
    const msgIdSet = new Set(
      [messageId, ...(Array.isArray(messageIds) ? messageIds : [])]
        .filter(Boolean)
        .map(String)
    );
    const hasSpecificTarget = notifIdSet.size > 0 || msgIdSet.size > 0;

    set((state) => {
      let unreadDelta = 0;
      const updated = state.notifications.map((n) => {
        if (n.isRead) return n;

        let shouldMark = false;
        if (allRead) {
          shouldMark = true;
        } else if (hasSpecificTarget) {
          const nIdStr = String(n._id || '');
          const nMsgId = String(n.messageId || n.sourceId || n.deepLink?.messageId || '');
          if (notifIdSet.has(nIdStr) || (nMsgId && msgIdSet.has(nMsgId))) {
            shouldMark = true;
          }
        } else if (allChannelRead && channelId) {
          const nChanId = String(n.channelId?._id || n.channelId || '');
          if (nChanId === String(channelId)) {
            shouldMark = true;
          }
        }

        if (shouldMark) {
          unreadDelta++;
          return { ...n, isRead: true, readAt: new Date().toISOString() };
        }
        return n;
      });

      return {
        notifications: updated,
        unreadCount: Math.max(0, state.unreadCount - unreadDelta),
      };
    });
  },

  // ─── Set active filter ───────────────────────────────────────────────
  setActiveFilter: (filter) => set({ activeFilter: filter }),

  // ─── Get filtered notifications ──────────────────────────────────────
  getFilteredNotifications: () => {
    const { notifications, activeFilter } = get()
    if (activeFilter === 'all') return notifications
    if (activeFilter === 'dms') return notifications.filter((n) => n.type === 'dm' || n.category === 'dm')
    if (activeFilter === 'mentions') return notifications.filter((n) => n.type === 'mention' || n.category === 'mention' || n.type === 'keyword_match')
    if (activeFilter === 'threads') return notifications.filter((n) => n.type === 'thread_reply' || n.category === 'thread_reply')
    return notifications
  },

  // ─── Fetch notification preferences ──────────────────────────────────
  fetchPreferences: async () => {
    set({ preferencesLoading: true })
    try {
      const { data } = await notificationAPI.getPreferences()
      const prefs = data?.data || data || {}
      const pauseActive = prefs.pause?.active || false
      const resumeAt = prefs.pause?.resumeAt || null
      set({
        preferences: prefs,
        mutedChannels: extractMutedChannels(prefs),
        preferencesLoading: false,
        isPaused: pauseActive,
        pauseResumeAt: resumeAt,
      })
      if (pauseActive && resumeAt) get()._schedulePauseExpiry(resumeAt)
    } catch (error) {
      set({ preferencesLoading: false })
      logger.error('Failed to fetch notification preferences:', error)
    }
  },

  // ─── Update global preferences ───────────────────────────────────────
  updatePreferences: async (updates) => {
    try {
      const { data } = await notificationAPI.updatePreferences(updates)
      const prefs = data?.data || data || {}
      set({
        preferences: prefs,
        mutedChannels: extractMutedChannels(prefs),
        isPaused: prefs.pause?.active || false,
        pauseResumeAt: prefs.pause?.resumeAt || null,
      })
      return true
    } catch (error) {
      logger.error('Failed to update notification preferences:', error)
      return false
    }
  },

  // ─── Update per-channel preference ───────────────────────────────────
  updateChannelPreference: async (channelId, pref) => {
    try {
      const { data } = await notificationAPI.updateChannelPreference(channelId, pref)
      const prefs = data?.data || data || get().preferences
      set({
        preferences: prefs,
        mutedChannels: extractMutedChannels(prefs),
      })
      return true
    } catch (error) {
      logger.error('Failed to update channel preference:', error)
      return false
    }
  },

  // ─── Toggle channel/DM mute (matches chat-mobile) ────────────────────
  toggleChannelMute: async (channelId, isMuted, section = null) => {
    const idStr = String(channelId)
    set((state) => ({
      mutedChannels: { ...state.mutedChannels, [idStr]: Boolean(isMuted) },
    }))

    try {
      let sectionKey = section
      if (!sectionKey) {
        const channel = useChannelStore.getState().channels?.find((c) => String(c._id) === idStr)
        if (channel?.type === 'dm' || channel?.isDM) {
          sectionKey = 'dms'
        } else if (channel?.type === 'private' || channel?.type === 'team' || channel?.visibility === 'private') {
          sectionKey = 'groups'
        } else {
          sectionKey = 'channels'
        }
      }

      const { data } = await notificationAPI.updateChannelPreference(channelId, {
        muted: Boolean(isMuted),
        paused: Boolean(isMuted),
        section: sectionKey,
      })
      const prefs = data?.data || data
      if (prefs) {
        set({
          preferences: prefs,
          mutedChannels: extractMutedChannels(prefs),
        })
      }
      return true
    } catch (error) {
      logger.error('Failed to update channel mute preferences:', error)
      set((state) => ({
        mutedChannels: { ...state.mutedChannels, [idStr]: !isMuted },
      }))
      throw error
    }
  },

  // ─── Pause notifications ─────────────────────────────────────────────
  pauseNotifications: async (duration) => {
    try {
      const { data } = await notificationAPI.pauseNotifications({ duration })
      const prefs = data?.data || data || {}
      const resumeAt = prefs.pause?.resumeAt || null
      set({ preferences: prefs, isPaused: true, pauseResumeAt: resumeAt })
      if (resumeAt) get()._schedulePauseExpiry(resumeAt)
      return true
    } catch (error) {
      logger.error('Failed to pause notifications:', error)
      return false
    }
  },

  // ─── Resume notifications ────────────────────────────────────────────
  resumeNotifications: async () => {
    try {
      const existing = get()._pauseExpiryTimer
      if (existing) clearTimeout(existing)
      const { data } = await notificationAPI.resumeNotifications()
      const prefs = data?.data || data || {}
      set({ preferences: prefs, isPaused: false, pauseResumeAt: null, _pauseExpiryTimer: null })
      return true
    } catch (error) {
      logger.error('Failed to resume notifications:', error)
      return false
    }
  },

  // ─── Update keywords ─────────────────────────────────────────────────
  updateKeywords: async (keywords) => {
    try {
      const { data } = await notificationAPI.updateKeywords(keywords)
      set({ preferences: data?.data || data || get().preferences })
      return true
    } catch (error) {
      logger.error('Failed to update keywords:', error)
      return false
    }
  },

  // ─── Apply preferences from socket sync ──────────────────────────────
  applyPreferences: (prefs) => {
    const pauseActive = prefs.pause?.active || false
    const resumeAt = prefs.pause?.resumeAt || null
    set({
      preferences: prefs,
      mutedChannels: extractMutedChannels(prefs),
      isPaused: pauseActive,
      pauseResumeAt: resumeAt,
    })
    if (pauseActive && resumeAt) {
      get()._schedulePauseExpiry(resumeAt)
    }
  },

  // ─── Schedule client-side auto-expiry of pause ────────────────────────
  _pauseExpiryTimer: null,
  _schedulePauseExpiry: (resumeAt) => {
    const existing = get()._pauseExpiryTimer
    if (existing) clearTimeout(existing)
    const ms = new Date(resumeAt) - Date.now()
    if (ms <= 0) {
      set({ isPaused: false, pauseResumeAt: null, _pauseExpiryTimer: null })
      return
    }
    const timer = setTimeout(() => {
      set({ isPaused: false, pauseResumeAt: null, _pauseExpiryTimer: null })
      // Also clear dnd in authStore so avatar icon removes immediately
      const currentUser = useAuthStore.getState().user
      if (currentUser) {
        useAuthStore.setState({
          user: {
            ...currentUser,
            chatPreferences: {
              ...currentUser.chatPreferences,
              dnd: { ...(currentUser.chatPreferences?.dnd || {}), enabled: false, endAt: null },
            },
          },
        })
      }
    }, ms)
    set({ _pauseExpiryTimer: timer })
  },

  // ─── Clear all state (for workspace switching/logout) ────────────────
  clearNotifications: () => {
    set({
      notifications: [],
      unreadCount: 0,
      isLoading: false,
      hasMore: false,
      cursor: null,
      preferences: null,
      mutedChannels: {},
      preferencesLoading: false,
      isPaused: false,
      pauseResumeAt: null,
      activeFilter: 'all',
    })
  },
}))
