/**
 * @file notificationService.js
 * Central Notification Service Layer.
 * Pipeline: Socket/Event → Normalizer → Builder → Deduplication → Active Checks → Delivery → Router
 */

import { notificationConfig } from './config.js'
import { eventMapper } from './eventMapper.js'
import { NotificationBuilder } from './notificationBuilder.js'
import { deduplicationManager } from './deduplicationManager.js'
import { navigationRouter } from './navigationRouter.js'
import React from 'react'
import toast from 'react-hot-toast'
import { showDesktopNotification, flashFrame, onDesktopNotificationFailed } from '../services/desktopService.js'
import { useAuthStore } from '../stores/authStore.js'
import { useChannelStore } from '../stores/channelStore.js'
import { useNotificationStore } from '../stores/notificationStore.js'
import { NotificationType, NotificationPriority, ActiveConversationBehavior } from './types.js'

export class NotificationService {
  constructor() {
    this.audioCache = null
  }

  /**
   * Process an incoming raw event payload through the central notification pipeline.
   * @param {string} rawEventType - Socket event name or internal type
   * @param {any} rawPayload - Raw event data
   * @param {Record<string, any>} [extraContext] - Extra runtime context
   * @returns {import('./types.js').NotificationEvent|null} Built event or null if suppressed/duplicate
   */
  processEvent(rawEventType, rawPayload, extraContext = {}) {
    if (!rawEventType || !rawPayload) return null

    // 1. Gather context
    const authState = useAuthStore?.getState ? useAuthStore.getState() : {}
    const channelState = useChannelStore?.getState ? useChannelStore.getState() : {}
    const notifState = useNotificationStore?.getState ? useNotificationStore.getState() : {}

    const currentUserId = authState.user?._id
    const workspaceId = extraContext.workspaceId || authState.user?.workspaceId

    // Sync current preferences into config
    if (authState.user?.chatPreferences) {
      notificationConfig.syncUserPreferences(authState.user.chatPreferences)
    }

    const context = {
      currentUserId,
      workspaceId,
      channels: channelState.channels || [],
      ...extraContext,
    }

    // 2. Event Normalizer / Mapper
    const intermediateEvent = eventMapper.normalize(rawEventType, rawPayload, context)
    if (!intermediateEvent) return null

    // Self-message suppression (don't notify user of their own messages unless explicit test)
    const authorId = intermediateEvent.sender?.id
    if (currentUserId && authorId && String(authorId) === String(currentUserId) && !extraContext.allowSelf) {
      return null
    }

    // 3. Notification Builder
    const notificationEvent = NotificationBuilder.build(intermediateEvent, context)
    if (!notificationEvent) return null

    // 4. Config enablement check
    if (!notificationConfig.isEnabled(notificationEvent.type)) {
      return null
    }

    // 5. Deduplication Manager
    if (deduplicationManager.checkAndTrack(notificationEvent)) {
      // Event is a duplicate — suppress
      return null
    }

    // 6. Active Conversation & Mute / Pause Checks
    const isSuppressed = this.shouldSuppressNotification(notificationEvent, {
      activeChannelId: channelState.activeChannelId,
      notifStore: notifState,
      currentUserId,
    })

    if (isSuppressed) {
      return notificationEvent
    }

    // 7. Delivery
    this.deliverNotification(notificationEvent)

    return notificationEvent
  }

  /**
   * Determine if notification should be suppressed based on active focus, mute, and DND settings.
   * @param {import('./types.js').NotificationEvent} event
   * @param {Object} options
   * @returns {boolean}
   */
  shouldSuppressNotification(event, { activeChannelId, notifStore }) {
    const isCritical = event.priority === NotificationPriority.HIGH || event.type === NotificationType.ATTENDANCE_REPORT

    // Check pause / DND mode
    if (notifStore?.isPaused && !isCritical) {
      return true
    }

    // Check channel mute / paused status (matches chat-mobile)
    const channelId = event.channelId || event.conversationId
    const senderId = event.sender?.id
    const mutedMap = notifStore?.mutedChannels || {}
    const isMutedInMap = Boolean(
      (channelId && mutedMap[String(channelId)]) ||
      (senderId && mutedMap[String(senderId)])
    )
    if (isMutedInMap && !isCritical) {
      return true
    }
    if (channelId && notifStore?.preferences) {
      const prefs = notifStore.preferences
      const cid = String(channelId)
      const override =
        prefs.dms?.overrides?.[cid] ||
        prefs.channels?.overrides?.[cid] ||
        prefs.groups?.overrides?.[cid] ||
        (prefs.channels?.[cid] && cid !== 'overrides' && cid !== 'defaultLevel' ? prefs.channels[cid] : null)
      if (
        (override?.muted || override?.paused) &&
        (!override.muteUntil || new Date(override.muteUntil) > new Date()) &&
        !isCritical
      ) {
        return true
      }
    }

    // Check active conversation view & window focus
    const config = notificationConfig.getConfig()
    if (
      config.activeConversationBehavior === ActiveConversationBehavior.SUPPRESS ||
      (config.activeConversationBehavior === ActiveConversationBehavior.ALLOW_CRITICAL && !isCritical)
    ) {
      const isViewingActiveChannel =
        activeChannelId && channelId && String(channelId) === String(activeChannelId)
      const isMinimized = typeof window !== 'undefined' && Boolean(window.__taskchatWindowMinimized)
      const isScrolledAway = typeof window !== 'undefined' && Boolean(window.__taskchatChatScrolledAway)
      const isDocumentFocused =
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        !isMinimized &&
        (typeof document.hasFocus === 'function' ? document.hasFocus() : true)

      if (isViewingActiveChannel && isDocumentFocused && !isScrolledAway) {
        return true
      }
    }

    return false
  }

  /**
   * Deliver notification to native Electron, in-app store, and play audio alert.
   * @param {import('./types.js').NotificationEvent} event
   */
  deliverNotification(event) {
    const isDocumentFocused =
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      !(typeof window !== 'undefined' && window.__taskchatWindowMinimized) &&
      (typeof document.hasFocus === 'function' ? document.hasFocus() : true)
    const soundEnabled = notificationConfig.getConfig().soundBehavior?.enabled !== false

    // A. Native Desktop Notification when app is in background, minimized, or tray
    if (!isDocumentFocused) {
      showDesktopNotification(event.title, {
        body: event.body,
        icon: event.sender?.avatar,
        silent: !soundEnabled,
        data: {
          eventId: event.eventId,
          channelId: event.channelId,
          navigationTarget: event.navigationTarget,
        },
      })
      flashFrame(true)
    } else {
      // App is open and focused on another chat/screen: show one in-app alert
      toast(event.body ? `${event.title}: ${event.body}` : event.title, {
        id: event.eventId || undefined,
      })
    }

    // B. In-App Notification Store (only for activity notifications/mentions/tasks)
    if (
      event.type !== NotificationType.NEW_MESSAGE &&
      event.type !== NotificationType.ATTENDANCE_REPORT &&
      event.type !== NotificationType.THREAD_REPLY
    ) {
      const notifStore = useNotificationStore?.getState ? useNotificationStore.getState() : null
      if (notifStore?.addNotification) {
        notifStore.addNotification({
          _id: event.eventId,
          type: event.type,
          title: event.title,
          body: event.body,
          channelId: event.channelId,
          sender: event.sender,
          priority: event.priority,
          metadata: event.metadata,
          navigationTarget: event.navigationTarget,
          createdAt: new Date(event.timestamp || Date.now()).toISOString(),
        })
      }
    }

    // C. Audio sound alert (if enabled)
    this.playSoundAlert()
  }

  /**
   * Play notification alert sound if sound enabled in config.
   */
  playSoundAlert() {
    const config = notificationConfig.getConfig()
    if (!config.soundBehavior?.enabled) return

    try {
      if (typeof window !== 'undefined' && window.Audio) {
        if (!this.audioCache) {
          const base = (typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL) || './'
          this.audioCache = new Audio(`${base}sounds/notification.mp3`)
        }
        this.audioCache.currentTime = 0
        this.audioCache.play().catch(() => {
          this.playSyntheticChime()
        })
      } else {
        this.playSyntheticChime()
      }
    } catch {
      this.playSyntheticChime()
    }
  }

  playSyntheticChime() {
    try {
      if (typeof window === 'undefined') return
      const AudioCtx = window.AudioContext || window.webkitAudioContext
      if (!AudioCtx) return
      const ctx = new AudioCtx()
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.type = 'sine'
      osc.frequency.setValueAtTime(587.33, ctx.currentTime)
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.1)
      gain.gain.setValueAtTime(0.12, ctx.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3)
      osc.start()
      osc.stop(ctx.currentTime + 0.3)
    } catch {}
  }

  /**
   * Setup click navigation router.
   */
  setupNavigation() {
    navigationRouter.setup()

    // Listen for native notification failure (e.g. macOS dev unsigned or system settings blocked)
    onDesktopNotificationFailed((payload) => {
      if (!payload) return
      const { title, body, data } = payload
      toast(
        (t) =>
          React.createElement(
            'div',
            {
              onClick: () => {
                toast.dismiss(t.id)
                if (data?.navigationTarget) {
                  navigationRouter.navigate(data.navigationTarget)
                }
              },
              className: 'cursor-pointer flex flex-col gap-1 py-1',
              style: { maxWidth: 300 },
            },
            React.createElement(
              'div',
              { className: 'font-semibold text-sm flex items-center justify-between', style: { color: 'var(--text-primary)' } },
              title
            ),
            React.createElement(
              'div',
              { className: 'text-xs line-clamp-2', style: { color: 'var(--text-secondary)' } },
              body
            )
          ),
        { duration: 5000, id: data?.eventId || undefined }
      )
    })
  }
}

export const notificationService = new NotificationService()
