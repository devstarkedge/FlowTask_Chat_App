import { z } from "zod";
import { CHANNEL_VISIBILITY } from "../config/constants.js";
import env from "../config/environment.js";

/**
 * Zod validation schemas for all API endpoints.
 * Centralized to ensure consistent validation across the application.
 */

// ─── Common ──────────────────────────────────────────────────────────────────

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, "Invalid ObjectId");

// ─── Messages ────────────────────────────────────────────────────────────────

export const sendMessageSchema = z
  .object({
    content: z.string().optional().default(""),
    htmlContent: z.string().optional(),
    contentType: z
      .enum(["text", "system", "bot", "file", "gif", "task_update", "activity", "audio", "video", "canvas_share"])
      .optional(),
    attachments: z
      .array(
        z.object({
          fileName: z.string().min(1).max(255),
          originalName: z.string().max(255).optional().nullable(),
          mimeType: z.string().min(1).max(100),
          fileSize: z
            .number()
            .int()
            .nonnegative()
            .max(env.MAX_FILE_SIZE),
          url: z.union([z.string().url(), z.string().startsWith("/")]),
          thumbnailUrl: z.string().nullish(),
          source: z.enum(["chat_upload", "flowtask_link"]).optional(),
        }),
      )
      .max(10)
      .optional(),
    fileReferences: z.array(objectId).max(10).optional(),
    flowTaskRef: z
      .object({
        entityType: z.string(),
        entityId: z.string(),
      })
      .optional(),
    threadId: z.string().optional(),
    parentMessageId: z.string().optional(),
    tempId: z.string().max(100).optional(),
    mentions: z
      .array(
        z.object({
          userId: z.string().min(1),
          username: z.string().optional(),
          type: z.enum(["user", "channel"]).optional().default("user"),
        }),
      )
      .max(50)
      .optional(),
    audioMeta: z
      .object({
        duration: z.number().optional(),
        audioUrl: z.string().url().optional(),
      })
      .optional(),
    videoMeta: z
      .object({
        duration: z.number().optional(),
        videoUrl: z.union([z.string().url(), z.string().startsWith("/")]).optional(),
        thumbnailUrl: z.string().nullish(),
        width: z.number().optional(),
        height: z.number().optional(),
      })
      .optional(),
    gifMeta: z
      .object({
        provider: z.string(),
        providerId: z.string(),
        gifUrl: z.string().url(),
        previewUrl: z.string().url(),
        width: z.number(),
        height: z.number(),
        title: z.string().optional(),
      })
      .optional(),
    canvasMeta: z
      .object({
        canvasId: z.string(),
        title: z.string().optional(),
        publicToken: z.string().optional().nullable(),
        permission: z.string().optional(),
        previewText: z.string().optional().nullable(),
      })
      .optional(),
    clientSeq: z.number().int().positive().optional(),
    clientSessionId: z.string().max(100).optional(),
  })
  .refine(
    (data) =>
      data.content ||
      (data.attachments && data.attachments.length > 0) ||
      (data.fileReferences && data.fileReferences.length > 0) ||
      data.gifMeta ||
      data.canvasMeta,
    { message: "Message must have content, attachments, a GIF, or a canvas share" },
  );

export const editMessageSchema = z.object({
  content: z.string().optional().default(""),
  htmlContent: z.string().optional().default(""),
  fileReferences: z.array(objectId).max(10).optional(),
  mentions: z
    .array(
      z.object({
        userId: z.string().min(1),
        username: z.string().optional(),
        type: z.enum(["user", "channel"]).optional().default("user"),
      }),
    )
    .max(50)
    .optional(),
  attachments: z.array(z.object({
    fileName: z.string().min(1).max(255),
    originalName: z.string().max(255).optional().nullable(),
    mimeType: z.string().min(1).max(100),
    fileSize: z.number().int().nonnegative().max(env.MAX_FILE_SIZE),
    url: z.union([z.string().url(), z.string().startsWith("/")]),
    thumbnailUrl: z.string().nullish(),
    source: z.enum(["chat_upload", "flowtask_link"]).optional(),
    flowTaskAttachmentId: z.string().nullish(),
  })).max(10).optional(),
}).refine(
  (data) => (data.content && data.content.trim()) || (data.fileReferences && data.fileReferences.length > 0) || (data.attachments && data.attachments.length > 0),
  { message: "Message must have content or file references" }
);

export const reactionSchema = z.object({
  emoji: z.string().min(1, "Emoji is required").max(50), // Limit length since some emojis use multiple codepoints
});

export const searchMessagesSchema = z.object({
  q: z.string().min(1, "Search query required").max(200),
  channelId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
});

// ─── Channels ────────────────────────────────────────────────────────────────

export const createChannelSchema = z.object({
  name: z.string().min(2, "Channel name must be 2-80 characters").max(80),
  description: z.string().max(500).optional().default(""),
  visibility: z
    .enum([CHANNEL_VISIBILITY.PUBLIC, CHANNEL_VISIBILITY.PRIVATE])
    .optional()
    .default(CHANNEL_VISIBILITY.PRIVATE),
  memberIds: z.array(objectId).max(100).optional().default([]),
});

export const updateChannelSchema = z.object({
  name: z.string().min(2).max(80).optional(),
  description: z.string().max(500).optional(),
  topic: z.string().max(250).optional(),
  visibility: z
    .enum([CHANNEL_VISIBILITY.PUBLIC, CHANNEL_VISIBILITY.PRIVATE])
    .optional(),
});

export const createDMSchema = z.object({
  // Accept both ChatUser _id (24-char ObjectId) and flowTaskUserId (arbitrary string)
  targetUserId: z.string().min(1, "targetUserId is required").max(128),
});

// ─── Threads ─────────────────────────────────────────────────────────────────

export const createThreadSchema = z.object({
  rootMessageId: objectId,
  title: z.string().max(200).optional(),
});

export const threadReplySchema = z.object({
  content: z.string().min(1),
  htmlContent: z.string().optional(),
});

export const updateThreadTitleSchema = z.object({
  title: z.string().min(1).max(200),
});

// ─── Auth ────────────────────────────────────────────────────────────────────

export const registerSchema = z.object({
  name: z.string().min(2, "Name must be 2-50 characters").max(50),
  email: z.string().email("Invalid email address"),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(128)
    .regex(/[a-z]/, "Password must contain a lowercase letter")
    .regex(/[A-Z]/, "Password must contain an uppercase letter")
    .regex(/[0-9]/, "Password must contain a number"),
});

export const loginSchema = z.object({
  email: z.string().email("Invalid email address"),
  password: z.string().min(1, "Password is required"),
});

export const loginFlowTaskSchema = z.object({
  token: z.string().min(1, "FlowTask token is required"),
});

export const forgotPasswordSchema = z.object({
  email: z.string().email("Invalid email address"),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(1, "Reset token is required"),
  newPassword: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(128)
    .regex(/[a-z]/, "Password must contain a lowercase letter")
    .regex(/[A-Z]/, "Password must contain an uppercase letter")
    .regex(/[0-9]/, "Password must contain a number"),
});

export const refreshTokenSchema = z.object({
  refreshToken: z.string().min(1, "Refresh token is required"),
});

export const updatePreferencesSchema = z.object({
  theme: z.enum(["dark", "light", "system"]).optional(),
  sidebarTheme: z
    .enum(["aubergine", "purple", "blue", "green", "graphite", "custom"])
    .optional(),
  customTheme: z
    .object({
      sidebarBg: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
      sidebarText: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
      accentColor: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
      sidebarActive: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
    })
    .optional(),
  notificationSound: z.boolean().optional(),
  desktopNotifications: z.boolean().optional(),
  sidebarCollapsed: z.boolean().optional(),
  compactMode: z.boolean().optional(),
});

export const scheduleMessageSchema = z
  .object({
    content: z.string().optional().default(""),
    htmlContent: z.string().optional().default(""),
    threadId: z.string().optional(),
    parentMessageId: z.string().optional(),
    scheduledAt: z.string().min(1, "scheduledAt is required"),
    attachments: z
      .array(
        z.object({
          fileName: z.string().max(255).optional(),
          mimeType: z.string().max(100).optional(),
          fileSize: z.number().int().positive().optional(),
          url: z.string().optional(),
          thumbnailUrl: z.string().optional(),
        }),
      )
      .max(10)
      .optional()
      .default([]),
    mentions: z
      .array(
        z.object({
          userId: z.string().min(1),
          username: z.string().optional(),
          type: z.enum(["user", "channel"]).optional().default("user"),
        }),
      )
      .max(50)
      .optional()
      .default([]),
    fileReferences: z.array(objectId).max(10).optional(),
  })
  .refine(
    (data) =>
      (data.content && data.content.trim()) ||
      (data.attachments && data.attachments.length > 0) ||
      (data.fileReferences && data.fileReferences.length > 0),
    { message: "Message must have content or attachments" },
  );

// ─── Workspaces ──────────────────────────────────────────────────────────────

export const createWorkspaceSchema = z.object({
  name: z.string().min(2, "Workspace name must be 2-100 characters").max(100),
  description: z.string().max(500).optional().default(""),
  plan: z.enum(["free", "pro", "enterprise"]).optional().default("free"),
  slug: z.string().max(100).optional(),
  logo: z.string().url("Invalid logo URL").optional().nullable(),
});

// ─── Invites ─────────────────────────────────────────────────────────────────

export const inviteByEmailSchema = z
  .object({
    email: z.string().email("Invalid email address").max(255),
    role: z.enum(["admin", "member", "guest"]).optional().default("member"),
    inviteType: z.enum(["member", "guest"]).optional().default("member"),
    channels: z.array(objectId).max(50).optional().default([]),
    domainRestriction: z
      .string()
      .regex(/^@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/, "Invalid domain format (e.g., @company.com)")
      .max(100)
      .optional(),
  })
  .refine(
    (data) => {
      // If inviteType is guest, role must be guest
      if (data.inviteType === "guest") {
        return data.role === "guest";
      }
      return true;
    },
    { message: "Guest invite type must have guest role" }
  );

export const getAllInvitesSchema = z.object({
  status: z.enum(["pending", "accepted", "expired", "revoked"]).optional(),
  inviteType: z.enum(["member", "guest"]).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});

export const updateDomainRestrictionsSchema = z.object({
  enabled: z.boolean(),
  allowedDomains: z
    .array(
      z.string().regex(/^@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/, "Invalid domain format")
    )
    .max(20),
});

export const updateGuestSettingsSchema = z.object({
  maxGuests: z.number().int().min(-1).optional(),
  guestChannelRestriction: z.boolean().optional(),
});

export const updateSecuritySettingsSchema = z.object({
  requireEmailVerification: z.boolean().optional(),
  sessionTimeout: z.string().optional(),
  twoFactorEnabled: z.boolean().optional(),
  passwordPolicy: z.object({
    minLength: z.number().int().min(6).max(128).optional(),
    requireSpecialChar: z.boolean().optional(),
    requireNumber: z.boolean().optional(),
    requireUppercase: z.boolean().optional(),
  }).optional(),
});

export const updateNotificationSettingsSchema = z.object({
  mentions: z.boolean().optional(),
  directMessages: z.boolean().optional(),
  threadReplies: z.boolean().optional(),
  taskUpdates: z.boolean().optional(),
  workspaceAnnouncements: z.boolean().optional(),
  channelNotifications: z.boolean().optional(),
  emailNotifications: z.boolean().optional(),
  pushNotifications: z.boolean().optional(),
  notificationDigest: z.enum(['all', 'mentions', 'dms', 'off']).optional(),
});

export const updateIntegrationSettingsSchema = z.object({
  autoCreateChannels: z.boolean().optional(),
  syncMembers: z.boolean().optional(),
  integrationEnabled: z.boolean().optional(),
});

export const getWorkspaceSettingsSchema = z.object({
  type: z.enum(['security', 'notifications', 'integrations', 'all']).optional().default('all'),
});
