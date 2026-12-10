import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

const { Schema, model } = mongoose;

/**
 * ChatUser — supports dual authentication:
 *  1. Native: email/password registration directly in the Chat app
 *  2. FlowTask: SSO via FlowTask JWT tokens
 *
 * Fields:
 *  - Identity fields (name, email, role, etc.)
 *  - Password infrastructure (native auth only)
 *  - Email verification & password reset tokens
 *  - Refresh token rotation for session management
 *  - Chat-specific preferences and presence status
 */

const SALT_ROUNDS = 12;
const MAX_LOGIN_ATTEMPTS = 5;
const LOCK_TIME_MS = 15 * 60 * 1000; // 15 minutes

const chatPreferencesSchema = new Schema({
  theme: {
    mode: {
      type: String,
      enum: ['light', 'dark', 'system'],
      default: 'system',
    },
    sidebarTheme: {
      type: String,
      enum: ['aubergine', 'purple', 'blue', 'green', 'graphite', 'custom'],
      default: 'aubergine',
    },
    accentColor: {
      type: String,
      default: 'blue',
    },
    customColors: {
      type: Map,
      of: String,
      default: new Map(),
    },
  },
  notificationSound: {
    type: Boolean,
    default: true,
  },
  desktopNotifications: {
    type: Boolean,
    default: true,
  },
  sidebarCollapsed: {
    type: Boolean,
    default: false,
  },
  compactMode: {
    type: Boolean,
    default: false,
  },
  // Per-channel mute overrides: Map<channelId, { muted: boolean, muteUntil: Date }>
  channelMutes: {
    type: Map,
    of: new Schema({
      muted: { type: Boolean, default: false },
      muteUntil: { type: Date, default: null },
    }, { _id: false }),
    default: new Map(),
  },
  // Manual DND state (Pause Notifications)
  dnd: {
    enabled: { type: Boolean, default: false },
    // UTC timestamp when manual DND should end. Null when not scheduled.
    endAt: { type: Date, default: null },
    // VIP users whose messages bypass DND (array of ChatUser ObjectId)
    vipUsers: [{ type: Schema.Types.ObjectId, ref: 'ChatUser' }],
  },
  // DND schedule — suppress all notifications during these hours (user's local time)
  dndSchedule: {
    enabled: { type: Boolean, default: false },
    startHour: { type: Number, default: 22, min: 0, max: 23 },
    endHour: { type: Number, default: 8, min: 0, max: 23 },
    timezone: { type: String, default: 'UTC' },
  },
  // Email notification preferences
  emailNotifications: {
    enabled: { type: Boolean, default: true },
    mentions: { type: Boolean, default: true },
    dms: { type: Boolean, default: true },
    threadReplies: { type: Boolean, default: true },
    // Delay before sending email (batch window) — in minutes
    delayMinutes: { type: Number, default: 5, min: 1, max: 60 },
  },
  // Web Push Subscriptions (for browser push notifications)
  pushSubscriptions: [{
    endpoint: { type: String, required: true },
    keys: {
      p256dh: { type: String, required: true },
      auth: { type: String, required: true },
    },
    deviceId: { type: String, default: null },
    browser: { type: String, default: null },
    platform: { type: String, default: 'web' },
    userAgent: { type: String, default: null },
    permissionState: {
      type: String,
      enum: ['default', 'granted', 'denied'],
      default: 'default',
    },
    subscriptionStatus: {
      type: String,
      enum: ['active', 'missing', 'invalid'],
      default: 'active',
    },
    lastPromptedAt: { type: Date, default: null },
    lastDismissedAt: { type: Date, default: null },
    cooldownUntil: { type: Date, default: null },
    dismissCount: { type: Number, default: 0 },
    dontAskAgain: { type: Boolean, default: false },
    lastValidatedAt: { type: Date, default: null },
    lastFailureCode: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
    lastSeenAt: { type: Date, default: null },
  }],
  // Firebase Cloud Messaging tokens (for mobile/desktop push)
  fcmTokens: [{
    token: { type: String, required: true },
    deviceId: { type: String, default: null },
    platform: {
      type: String,
      enum: ['web', 'android', 'ios', 'desktop', 'expo'],
      default: 'web',
    },
    createdAt: { type: Date, default: Date.now },
    lastSeenAt: { type: Date, default: null },
  }],
  // Currently viewed channel (for presence-based notification suppression)
  activeWindowChannel: { type: String, default: null },
}, { _id: false });

const chatUserSchema = new Schema({
  // ─── Auth Provider ────────────────────────────────────────────────────
  authProvider: {
    type: String,
    enum: ['native', 'flowtask'],
    default: 'native',
    required: true,
  },

  // ─── FlowTask-synced fields (only for FlowTask auth) ─────────────────
  flowTaskUserId: {
    type: String,
    // sparse index defined explicitly below
  },
  flowTaskToken: {
    type: String,
    select: false, // Never returned unless explicitly requested
    default: null,
  },
  flowTaskTokenExpiry: {
    type: Date,
    select: false,
    default: null,
  },
  // Set only after the person has completed a real ChatApp login or native
  // registration. FlowTask directory synchronization must not set this field.
  registeredAt: {
    type: Date,
    default: null,
  },
  // ─── Identity ─────────────────────────────────────────────────────────
  flowTaskProfileUpdatedAt: { type: Date, default: null },
  name: {
    type: String,
    required: true,
    maxlength: 50,
  },
  email: {
    type: String,
    required: true,
    lowercase: true,
  },
  role: {
    type: String,
    default: 'employee',
    lowercase: true,
  },
  departmentIds: [{
    type: String,
  }],
  teamId: {
    type: String,
    default: null,
  },
  avatar: {
    type: String,
    default: null,
  },
  isActive: {
    type: Boolean,
    default: true,
    // index: removed — covered by compound { role: 1, isActive: 1 }
  },

  // ─── Account Deletion (soft delete & 90-day recovery) ──────────────────
  accountStatus: {
    type: String,
    enum: ['active', 'deletion_pending'],
    default: 'active',
  },
  deletionRequestedAt: {
    type: Date,
    default: null,
  },
  scheduledDeletionAt: {
    type: Date,
    default: null,
  },
  deletedAt: {
    type: Date,
    default: null,
    select: false,
  },

  // ─── Password (native auth only, excluded from queries by default) ────
  password: {
    type: String,
    select: false, // Never returned unless explicitly requested
    minlength: 8,
  },

  // ─── Email Verification ───────────────────────────────────────────────
  emailVerified: {
    type: Boolean,
    default: false,
  },
  verificationToken: {
    type: String,
    select: false,
  },
  verificationExpiry: {
    type: Date,
    select: false,
  },

  // ─── Password Reset ──────────────────────────────────────────────────
  passwordResetToken: {
    type: String,
    select: false,
  },
  passwordResetExpiry: {
    type: Date,
    select: false,
  },

  // ─── Refresh Tokens (hashed, for rotation-based revocation) ──────────
  refreshTokens: [{
    tokenHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    createdAt: { type: Date, default: Date.now },
    userAgent: { type: String, default: '' },
    rotatedAt: { type: Date, default: null },
    graceUntil: { type: Date, default: null },
    replacedByTokenHash: { type: String, default: null },
  }],

  // ─── Login Lockout (brute-force protection) ──────────────────────────
  loginAttempts: {
    type: Number,
    default: 0,
  },
  lockUntil: {
    type: Date,
    default: null,
  },

  // ─── Chat-owned fields ───────────────────────────────────────────────
  onlineStatus: {
    type: String,
    enum: ['online', 'away', 'dnd', 'offline'],
    default: 'offline',
  },
  manualPresence: {
    type: String,
    enum: ['online', 'away'],
    default: 'online',
  },
  lastSeenAt: {
    type: Date,
    default: null,
  },

  // ─── Custom Status ("In a meeting", "On vacation", etc.) ──────────
  customStatus: {
    emoji: { type: String, default: null, maxlength: 10 },
    text: { type: String, default: null, maxlength: 100 },
    expiresAt: { type: Date, default: null },
  },

  chatPreferences: {
    type: chatPreferencesSchema,
    default: () => ({}),
  },

  socketIds: [{
    type: String,
  }],
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true },
});

// ─── Indexes ─────────────────────────────────────────────────────────────────
// Globally unique email
chatUserSchema.index({ email: 1 }, { unique: true });
// Globally unique flowTaskUserId (sparse — null for native users)
chatUserSchema.index({ flowTaskUserId: 1 }, { unique: true, sparse: true });
// Role/status lookup
chatUserSchema.index({ role: 1, isActive: 1 });
chatUserSchema.index({ onlineStatus: 1 });
chatUserSchema.index({ departmentIds: 1, isActive: 1 });
// Account Deletion Cron Lookup
chatUserSchema.index({ accountStatus: 1, scheduledDeletionAt: 1 });

// ─── Pre-save: Hash password on change ───────────────────────────────────────
// Mongoose 7+ no longer passes a next() callback into pre hooks (an async
// hook resolves/rejects via its own promise). The old `next()` call here
// threw "next is not a function" on every password set — caught by this
// same try/catch and merely logged, which meant a bcrypt failure would fall
// through and let save() persist the plaintext password. Rethrowing instead
// makes the save actually fail closed, as a password hook must.
chatUserSchema.pre('save', async function () {
  if (!this.isModified('password') || !this.password) return;
  try {
    this.password = await bcrypt.hash(this.password, SALT_ROUNDS);
  } catch (err) {
    console.error('Error hashing password:', err);
    throw err;
  }
});

// ─── Instance Methods ────────────────────────────────────────────────────────

/** Compare a candidate password against the stored hash. */
chatUserSchema.methods.comparePassword = async function (candidatePassword) {
  if (!this.password) return false;
  return bcrypt.compare(candidatePassword, this.password);
};

/** Check if the account is currently locked due to failed login attempts. */
chatUserSchema.methods.isLocked = function () {
  return this.lockUntil && this.lockUntil > Date.now();
};

/** Increment login attempts; lock account after MAX_LOGIN_ATTEMPTS. */
chatUserSchema.methods.incrementLoginAttempts = async function () {
  // Reset if lock has expired
  if (this.lockUntil && this.lockUntil < Date.now()) {
    return this.updateOne({
      $set: { loginAttempts: 1 },
      $unset: { lockUntil: 1 },
    });
  }

  const updates = { $inc: { loginAttempts: 1 } };
  if (this.loginAttempts + 1 >= MAX_LOGIN_ATTEMPTS && !this.isLocked()) {
    updates.$set = { lockUntil: new Date(Date.now() + LOCK_TIME_MS) };
  }
  return this.updateOne(updates);
};

/** Reset login attempts after successful login. */
chatUserSchema.methods.resetLoginAttempts = function () {
  return this.updateOne({
    $set: { loginAttempts: 0 },
    $unset: { lockUntil: 1 },
  });
};

chatUserSchema.methods.isAdmin = function () {
  return this.role === 'admin';
};

chatUserSchema.methods.isManagerOrAdmin = function () {
  return ['admin', 'manager'].includes(this.role);
};

chatUserSchema.methods.belongsToDepartment = function (departmentId) {
  return this.role === 'admin' || this.departmentIds.includes(departmentId);
};

// ─── Static Methods ──────────────────────────────────────────────────────────
chatUserSchema.statics.findByFlowTaskId = function (flowTaskUserId) {
  return this.findOne({ flowTaskUserId });
};

chatUserSchema.statics.findActiveByDepartment = function (departmentId) {
  return this.find({ departmentIds: departmentId, isActive: true });
};

const ChatUser = model('ChatUser', chatUserSchema);

export default ChatUser;
