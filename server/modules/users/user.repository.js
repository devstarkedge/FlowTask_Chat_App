import ChatUser from './ChatUser.model.js';
import { BOT } from '../../config/constants.js';

function normalizePushSubscription(subscription = {}) {
  return {
    endpoint: subscription.endpoint,
    keys: subscription.keys,
    deviceId: subscription.deviceId || null,
    browser: subscription.browser || null,
    platform: subscription.platform || 'web',
    userAgent: subscription.userAgent || null,
    permissionState: subscription.permissionState || 'default',
    subscriptionStatus: subscription.subscriptionStatus || 'active',
    lastPromptedAt: subscription.lastPromptedAt || null,
    lastDismissedAt: subscription.lastDismissedAt || null,
    cooldownUntil: subscription.cooldownUntil || null,
    dismissCount: Number.isFinite(subscription.dismissCount) ? subscription.dismissCount : 0,
    dontAskAgain: Boolean(subscription.dontAskAgain),
    lastValidatedAt: subscription.lastValidatedAt || new Date(),
    lastFailureCode: subscription.lastFailureCode || null,
    createdAt: subscription.createdAt || new Date(),
    lastSeenAt: subscription.lastSeenAt || new Date(),
  };
}

/**
 * User Repository — data access layer for ChatUser documents.
 * Supports both native (email/password) and FlowTask SSO users.
 * Users have global identity; workspace scoping is via WorkspaceMembership.
 */

class UserRepository {
  // ─── Generic ─────────────────────────────────────────────────────────

  /**
   * Create a new ChatUser.
   * @param {object} data
   * @returns {Promise<ChatUser>}
   */
  async create(data) {
    const user = new ChatUser(data);
    return user.save();
  }

  /**
   * Find user by ChatUser _id.
   * @param {string} id
   * @returns {Promise<ChatUser|null>}
   */
  async findById(id) {
    return ChatUser.findById(id).exec();
  }

  /**
   * Find multiple users by IDs.
   * @param {string[]} ids
   * @returns {Promise<ChatUser[]>}
   */
  async findByIds(ids) {
    return ChatUser.find({ _id: { $in: ids } }).exec();
  }

  // ─── Native Auth ─────────────────────────────────────────────────────

  /**
   * Create a native (email/password) user.
   * @param {{ name: string, email: string, password: string }} data
   * @returns {Promise<ChatUser>}
   */
  async createNativeUser({ name, email, password }) {
    const user = new ChatUser({
      authProvider: 'native',
      name,
      email,
      password,
      role: 'employee',
    });
    return user.save();
  }

  /**
   * Find user by email — includes password for login verification.
   * @param {string} email
   * @returns {Promise<ChatUser|null>}
   */
  async findByEmail(email) {
    return ChatUser.findOne({ email: email.toLowerCase() })
      .select('+password +loginAttempts +lockUntil')
      .exec();
  }

  /**
   * Find by email (without sensitive fields).
   * @param {string} email
   * @returns {Promise<ChatUser|null>}
   */
  async findByEmailPublic(email) {
    return ChatUser.findOne({ email: email.toLowerCase() }).exec();
  }

  /**
   * Find user by verification token.
   * @param {string} token
   * @returns {Promise<ChatUser|null>}
   */
  async findByVerificationToken(token) {
    return ChatUser.findOne({
      verificationToken: token,
      verificationExpiry: { $gt: new Date() },
    }).select('+verificationToken +verificationExpiry').exec();
  }

  /**
   * Mark user email as verified, clear verification token.
   * @param {string} userId
   * @returns {Promise<ChatUser|null>}
   */
  async verifyEmail(userId) {
    return ChatUser.findByIdAndUpdate(userId, {
      $set: { emailVerified: true },
      $unset: { verificationToken: 1, verificationExpiry: 1 },
    }, { returnDocument: 'after' }).exec();
  }

  /**
   * Find user by password reset token.
   * @param {string} token
   * @returns {Promise<ChatUser|null>}
   */
  async findByResetToken(token) {
    return ChatUser.findOne({
      passwordResetToken: token,
      passwordResetExpiry: { $gt: new Date() },
    }).select('+passwordResetToken +passwordResetExpiry +password').exec();
  }

  // ─── Refresh Tokens ──────────────────────────────────────────────────

  /**
   * Add a hashed refresh token to the user's token list.
   * @param {string} userId
   * @param {{ tokenHash: string, expiresAt: Date, userAgent: string }} tokenData
   * @returns {Promise<ChatUser|null>}
   */
  async addRefreshToken(userId, tokenData) {
    return ChatUser.findByIdAndUpdate(userId, {
      $push: { refreshTokens: tokenData },
    }, { returnDocument: 'after' }).exec();
  }

  /**
   * Remove a specific refresh token by hash (and any grace-linked predecessor/successor).
   * @param {string} userId
   * @param {string} tokenHash
   * @returns {Promise<ChatUser|null>}
   */
  async removeRefreshToken(userId, tokenHash) {
    return ChatUser.findByIdAndUpdate(userId, {
      $pull: {
        refreshTokens: {
          $or: [
            { tokenHash },
            { replacedByTokenHash: tokenHash },
          ],
        },
      },
    }, { returnDocument: 'after' }).exec();
  }

  /**
   * Mark an existing refresh token as rotated with a bounded grace window
   * so network drops, client timeouts, or server restarts don't falsely revoke
   * a valid mobile session.
   * @param {string} userId
   * @param {string} tokenHash
   * @param {{ rotatedAt: Date, graceUntil: Date, replacedByTokenHash: string }} graceData
   * @returns {Promise<ChatUser|null>}
   */
  async markRefreshTokenRotated(userId, tokenHash, { rotatedAt, graceUntil, replacedByTokenHash }) {
    return ChatUser.findOneAndUpdate(
      { _id: userId, 'refreshTokens.tokenHash': tokenHash },
      {
        $set: {
          'refreshTokens.$.rotatedAt': rotatedAt,
          'refreshTokens.$.graceUntil': graceUntil,
          'refreshTokens.$.replacedByTokenHash': replacedByTokenHash,
        },
      },
      { returnDocument: 'after' },
    ).exec();
  }

  /**
   * Clear all refresh tokens (full logout from all devices).
   * @param {string} userId
   * @returns {Promise<ChatUser|null>}
   */
  async clearAllRefreshTokens(userId) {
    return ChatUser.findByIdAndUpdate(userId, {
      $set: { refreshTokens: [] },
    }, { returnDocument: 'after' }).exec();
  }

  /**
   * Remove expired refresh tokens (and expired grace entries) for a user.
   * @param {string} userId
   * @returns {Promise<void>}
   */
  async pruneExpiredRefreshTokens(userId) {
    const now = new Date();
    await ChatUser.findByIdAndUpdate(userId, {
      $pull: {
        refreshTokens: {
          $or: [
            { expiresAt: { $lt: now } },
            { graceUntil: { $ne: null, $lt: now } },
          ],
        },
      },
    });
  }

  // ─── FlowTask ────────────────────────────────────────────────────────

  /**
   * Find user by FlowTask user ID.
   * @param {string} flowTaskUserId
   * @returns {Promise<ChatUser|null>}
   */
  async findByFlowTaskId(flowTaskUserId) {
    return ChatUser.findByFlowTaskId(flowTaskUserId);
  }

  /**
   * Resolve a ChatUser by FlowTask id and retrieve their active
   * WorkspaceMembership in `workspaceId`. Workspace access is provisioned
   * only by signed FlowTask SSO/webhook access, never by a lookup.
   *
   * This is a read-only identity and membership resolver. Display and action
   * callers can use it safely because it cannot grant a default role.
   *
   * @param {string} flowTaskUserId
   * @param {string} workspaceId
   * @returns {Promise<{user: object, membership: object|null}|null>} null if no ChatUser exists for this FlowTask id at all
   */
  async resolveWorkspaceMember(flowTaskUserId, workspaceId) {
    const user = await ChatUser.findByFlowTaskId(flowTaskUserId);
    if (!user) return null;
    if (!workspaceId) return { user, membership: null };

    const { default: workspaceRepository } = await import('../workspaces/workspace.repository.js');
    let membership = await workspaceRepository.getMembership(user._id, workspaceId);

    // FlowTask workspace access can only originate from its signed SSO or
    // webhook access snapshot. Channel/DM lookup must not create a default
    // member role as a side effect.
    if (!membership) return { user, membership: null };

    return { user, membership };
  }

  /**
   * Find or create a ChatUser from FlowTask user data.
   * Upserts to handle race conditions during initial sync.
   *
   * @param {object} flowTaskUser - User data from FlowTask API
   * @returns {Promise<ChatUser>}
   */
  async upsertFromFlowTask(flowTaskUser, options = {}) {
    const rawId = flowTaskUser._id || flowTaskUser.id;
    if (!rawId) {
      throw new Error('upsertFromFlowTask requires a valid FlowTask user ID');
    }
    const flowTaskUserId = String(rawId);
    const { name, email, avatar } = flowTaskUser;
    const markRegistered = typeof options === 'object' && options.markRegistered === true;
    const createIfMissing = typeof options === 'object' && options.createIfMissing === true;
    const normalizedEmail = email?.trim().toLowerCase();

    const [byFlowTaskId, byEmail] = await Promise.all([
      ChatUser.findOne({ flowTaskUserId }),
      normalizedEmail ? ChatUser.findOne({ email: normalizedEmail }) : null,
    ]);

    // Primary identity match is by flowTaskUserId. If missing on ChatUser, safely link matching email account.
    const existing = byFlowTaskId || byEmail;
    if (!existing && !createIfMissing) return null;
    const filter = existing ? { _id: existing._id } : { flowTaskUserId };
    const incomingVersion = flowTaskUser.profileUpdatedAt || flowTaskUser.updatedAt;
    const keepCurrentProfile = existing?.flowTaskProfileUpdatedAt
      && (!incomingVersion || new Date(incomingVersion) < existing.flowTaskProfileUpdatedAt);
    if (existing && incomingVersion && !keepCurrentProfile) filter.$or = [
      { flowTaskProfileUpdatedAt: null },
      { flowTaskProfileUpdatedAt: { $lte: new Date(incomingVersion) } },
    ];
    if (existing && !incomingVersion && !keepCurrentProfile) filter.flowTaskProfileUpdatedAt = null;

    const updated = await ChatUser.findOneAndUpdate(
      filter,
      {
        $set: {
          authProvider: existing?.authProvider || 'flowtask',
          flowTaskUserId,
          ...(!keepCurrentProfile ? { name, email: normalizedEmail, avatar: avatar || null } : {}),
          ...(!keepCurrentProfile && incomingVersion ? { flowTaskProfileUpdatedAt: incomingVersion } : {}),
          isActive: true,
          emailVerified: true, // FlowTask users are pre-verified
          ...(markRegistered ? { registeredAt: new Date() } : {}),
        },
        $setOnInsert: {
          onlineStatus: 'offline',
          chatPreferences: {},
        },
      },
      { upsert: !existing, returnDocument: 'after' },
    );
    
    return updated || ChatUser.findById(existing._id).exec();
  }

  // Profile webhooks must never relink an account by email or insert a user.
  async updateFlowTaskProfile(flowTaskUser, userId) {
    const updates = {};
    for (const field of ['name', 'email', 'avatar']) {
      if (flowTaskUser[field] !== undefined) updates[field] = flowTaskUser[field];
    }
    if (updates.email) updates.email = updates.email.trim().toLowerCase();
    const version = flowTaskUser.profileUpdatedAt || flowTaskUser.updatedAt;
    const filter = { _id: userId, flowTaskUserId: String(flowTaskUser._id) };
    if (version) {
      updates.flowTaskProfileUpdatedAt = new Date(version);
      filter.$or = [
        { flowTaskProfileUpdatedAt: null },
        { flowTaskProfileUpdatedAt: { $lte: updates.flowTaskProfileUpdatedAt } },
      ];
    } else {
      // Unversioned legacy deliveries must not overwrite a newer snapshot.
      filter.flowTaskProfileUpdatedAt = null;
    }
    return ChatUser.findOneAndUpdate(filter, { $set: updates }, {
      returnDocument: 'after', runValidators: true, upsert: false,
    }).exec();
  }

  async setOnlineStatus(userId, status) {
    const update = { onlineStatus: status };
    if (status === 'online' || status === 'away') {
      update.manualPresence = status;
    }
    if (status === 'offline') {
      update.lastSeenAt = new Date();
    }
    return ChatUser.findByIdAndUpdate(userId, update, { returnDocument: 'after' }).exec();
  }

  /**
   * Add a socket ID to a user's active connections.
   * @param {string} userId
   * @param {string} socketId
   * @returns {Promise<ChatUser|null>}
   */
  async addSocketId(userId, socketId) {
    const user = await ChatUser.findById(userId);
    const newStatus = user && user.manualPresence === 'away' ? 'away' : 'online';

    return ChatUser.findByIdAndUpdate(
      userId,
      {
        $addToSet: { socketIds: socketId },
        $set: { onlineStatus: newStatus },
      },
      { returnDocument: 'after' },
    );
  }

  /**
   * Remove a socket ID from a user's active connections.
   * If no more sockets remain, set status to offline.
   * @param {string} userId
   * @param {string} socketId
   * @returns {Promise<ChatUser|null>}
   */
  async removeSocketId(userId, socketId) {
    const user = await ChatUser.findByIdAndUpdate(
      userId,
      { $pull: { socketIds: socketId } },
      { returnDocument: 'after' },
    );

    if (user && user.socketIds.length === 0) {
      user.onlineStatus = 'offline';
      user.lastSeenAt = new Date();
      await user.save();
    }

    return user;
  }

  /**
   * Update user's chat preferences.
   * @param {string} userId
   * @param {object} preferences - Partial preferences update
   * @returns {Promise<ChatUser|null>}
   */
  async updatePreferences(userId, preferences) {
    const setFields = {};
    for (const [key, value] of Object.entries(preferences)) {
      setFields[`chatPreferences.${key}`] = value;
    }
    return ChatUser.findByIdAndUpdate(userId, { $set: setFields }, { returnDocument: 'after' }).exec();
  }

  /**
   * Add a web-push subscription to a user's preferences (avoid duplicates by endpoint).
   * @param {string} userId
   * @param {object} subscription
   * @returns {Promise<ChatUser|null>}
   */
  async addPushSubscription(userId, subscription) {
    if (!subscription || !subscription.endpoint) return null;
    const normalized = normalizePushSubscription(subscription);

    // Remove any existing record for the same endpoint or device to avoid duplicate
    // active subscriptions when the browser refreshes or rotates keys.
    const removalFilter = [{ endpoint: normalized.endpoint }];
    if (normalized.deviceId) {
      removalFilter.push({ deviceId: normalized.deviceId });
    }

    await ChatUser.findByIdAndUpdate(userId, {
      $pull: { 'chatPreferences.pushSubscriptions': { $or: removalFilter } }
    }).exec();

    // Add the new subscription
    return ChatUser.findByIdAndUpdate(
      userId,
      { $push: { 'chatPreferences.pushSubscriptions': normalized } },
      { returnDocument: 'after' },
    ).exec();
  }

  /**
   * Remove a push subscription by endpoint.
   * @param {string} userId
   * @param {string} endpoint
   * @returns {Promise<ChatUser|null>}
   */
  async removePushSubscription(userId, endpoint) {
    if (!endpoint) return null;
    return ChatUser.findByIdAndUpdate(
      userId,
      { $pull: { 'chatPreferences.pushSubscriptions': { endpoint } } },
      { returnDocument: 'after' },
    ).exec();
  }

  /**
   * Get push subscriptions for a user.
   * @param {string} userId
   * @returns {Promise<Array>}
   */
  async getPushSubscriptions(userId) {
    const user = await ChatUser.findById(userId).select('chatPreferences.pushSubscriptions').lean();
    return user?.chatPreferences?.pushSubscriptions || [];
  }

  /**
   * Get a push subscription for the current device.
   * Matches by endpoint first, then by deviceId when available.
   * @param {string} userId
   * @param {{ endpoint?: string, deviceId?: string }} currentDevice
   * @returns {Promise<object|null>}
   */
  async getPushSubscriptionForDevice(userId, currentDevice = {}) {
    const subs = await this.getPushSubscriptions(userId);
    if (!subs.length) return null;

    if (currentDevice.endpoint) {
      const byEndpoint = subs.find((sub) => sub.endpoint === currentDevice.endpoint);
      if (byEndpoint) return byEndpoint;
    }

    if (currentDevice.deviceId) {
      return subs.find((sub) => sub.deviceId && sub.deviceId === currentDevice.deviceId) || null;
    }

    return null;
  }

  /**
   * Find user by department.
   * @param {string} departmentId
   * @returns {Promise<ChatUser[]>}
   */
  async findByDepartment(departmentId) {
    return ChatUser.findActiveByDepartment(departmentId);
  }

  /**
   * Get all active users by role.
   * @param {string} role
   * @param {string} [workspaceId] - If provided, scopes via WorkspaceMembership
   * @returns {Promise<ChatUser[]>}
   */
  async findByRole(role, workspaceId) {
    if (workspaceId) {
      const { default: WorkspaceMembership } = await import('../workspaces/WorkspaceMembership.model.js');
      const memberships = await WorkspaceMembership.find({ workspaceId, isActive: true }).lean();
      const memberIds = memberships.map((m) => m.userId);
      return ChatUser.find({ _id: { $in: memberIds }, role, isActive: true }).exec();
    }
    return ChatUser.find({ role, isActive: true }).exec();
  }

  /**
   * Get all online users (for presence sidebar).
   * @param {string} [workspaceId] - If provided, scopes via WorkspaceMembership
   * @returns {Promise<ChatUser[]>}
   */
  async findOnline(workspaceId) {
    const baseFilter = {
      onlineStatus: { $in: ['online', 'away', 'dnd'] },
      isActive: true,
    };
    if (workspaceId) {
      const { default: WorkspaceMembership } = await import('../workspaces/WorkspaceMembership.model.js');
      const memberships = await WorkspaceMembership.find({ workspaceId, isActive: true }).lean();
      const memberIds = memberships.map((m) => m.userId);
      baseFilter._id = { $in: memberIds };
    }
    return ChatUser.find(baseFilter)
      .select('name email avatar onlineStatus flowTaskUserId flowTaskProfileUpdatedAt')
      .lean();
  }

  /**
   * Search users by name or email.
   * @param {string} query
   * @param {number} [limit=10]
   * @param {string} [workspaceId] - If provided, scopes via WorkspaceMembership
   * @returns {Promise<ChatUser[]>}
   */
  async search(query, limit = 10, workspaceId) {
    const regex = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const baseFilter = {
      isActive: true,
      $or: [
        { name: regex },
        { email: regex },
      ],
    };
    if (workspaceId) {
      const { default: WorkspaceMembership } = await import('../workspaces/WorkspaceMembership.model.js');
      const memberships = await WorkspaceMembership.find({ workspaceId, isActive: true }).lean();
      const memberIds = memberships.map((m) => m.userId);
      baseFilter._id = { $in: memberIds };
    }
    return ChatUser.find(baseFilter)
      .limit(limit)
      .select('name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .lean();
  }

  /**
   * Get all active users for a workspace (via WorkspaceMembership).
   * Supports optional search filtering by name or email.
   *
   * @param {string} workspaceId - Required workspace scope
   * @param {string} [searchQuery] - Optional name/email filter
   * @returns {Promise<object[]>}
   */
  async findAllForWorkspace(workspaceId, searchQuery) {
    if (!workspaceId) {
      throw new Error('findAllForWorkspace requires a valid workspaceId');
    }
    const { default: WorkspaceMembership } = await import('../workspaces/WorkspaceMembership.model.js');
    const memberships = await WorkspaceMembership.find({ workspaceId, isActive: true })
      .select('userId role flowTaskAccess.role')
      .lean();
    const memberIds = memberships.map((m) => m.userId);
    const membershipByUserId = new Map(
      memberships.map((membership) => [membership.userId.toString(), membership]),
    );

    const filter = { _id: { $in: memberIds }, isActive: true };

    if (searchQuery && searchQuery.trim().length >= 1) {
      const regex = new RegExp(searchQuery.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: regex }, { email: regex }];
    }

    const users = await ChatUser.find(filter)
      .select('name email avatar flowTaskUserId onlineStatus flowTaskProfileUpdatedAt')
      .sort({ name: 1 })
      .lean();

    return users.map((user) => {
      const membership = membershipByUserId.get(user._id.toString());
      return {
        ...user,
        role: membership?.role || null,
        workspaceRole: membership?.role || null,
        flowTaskRole: membership?.flowTaskAccess?.role || null,
      };
    });
  }

  /**
   * Deactivate a user.
   * @param {string} flowTaskUserId
   * @returns {Promise<ChatUser|null>}
   */
  async deactivate(flowTaskUserId) {
    return ChatUser.findOneAndUpdate(
      { flowTaskUserId },
      { isActive: false, onlineStatus: 'offline', socketIds: [] },
      { returnDocument: 'after' },
    );
  }

  /**
   * Find a user by ID including the password hash (for re-authentication
   * before destructive actions like account deletion).
   * @param {string} id
   * @returns {Promise<ChatUser|null>}
   */
  async findByIdWithPassword(id) {
    return ChatUser.findById(id).select('+password').exec();
  }

  /**
   * Request account deletion: set status to pending and schedule deletion date.
   * Leaves identity and credentials intact for recovery.
   * @param {string} id
   * @param {Date} scheduledDeletionAt
   * @returns {Promise<ChatUser|null>}
   */
  async requestDeletion(id, scheduledDeletionAt) {
    return ChatUser.findByIdAndUpdate(
      id,
      {
        $set: {
          accountStatus: 'deletion_pending',
          deletionRequestedAt: new Date(),
          scheduledDeletionAt,
        }
      },
      { returnDocument: 'after' }
    );
  }

  /**
   * Cancel account deletion and restore to active state.
   * @param {string} id
   * @returns {Promise<ChatUser|null>}
   */
  async recoverAccount(id) {
    return ChatUser.findByIdAndUpdate(
      id,
      {
        $set: {
          accountStatus: 'active',
          deletionRequestedAt: null,
          scheduledDeletionAt: null,
        }
      },
      { returnDocument: 'after' }
    );
  }

  /**
   * Soft-delete an account: deactivate, anonymize identity fields
   * (freeing the unique email), clear credentials and revoke all sessions.
   * @param {string} id
   * @returns {Promise<ChatUser|null>}
   */
  async softDelete(id) {
    return ChatUser.findByIdAndUpdate(
      id,
      {
        $set: {   
          isActive: false,
          onlineStatus: 'offline',
          accountStatus: 'active', // reset to avoid cron re-processing
          deletionRequestedAt: null,
          scheduledDeletionAt: null,
          name: 'Deleted User',
          email: `deleted-${id.toString()}`,
          password: undefined,
          refreshTokens: [],
          socketIds: [],
          deletedAt: new Date(),
        },
      },
      { returnDocument: 'after' },
    );
  }

  /**
   * Find multiple users by FlowTask IDs.
   * @param {string[]} flowTaskUserIds
   * @returns {Promise<ChatUser[]>}
   */
  async findByFlowTaskIds(flowTaskUserIds) {
    return ChatUser.find({
      flowTaskUserId: { $in: flowTaskUserIds },
    }).exec();
  }

  /**
   * Plural form of resolveWorkspaceMember; it batches identity lookup only
   * and does not create workspace membership.
   * @param {string[]} flowTaskUserIds
   * @param {string} workspaceId
   * @returns {Promise<object[]>} the resolved ChatUser documents
   */
  async resolveWorkspaceMembers(flowTaskUserIds, workspaceId) {
    const users = await ChatUser.find({ flowTaskUserId: { $in: flowTaskUserIds } }).exec();
    if (!workspaceId || users.length === 0) return users;

    // Do not convert project participation into workspace membership. The
    // FlowTask user lifecycle webhook/SSO path provisions the exact role.
    return users;

    return users;
  }

  /**
   * Resolve existing accounts for an authoritative FlowTask participant set.
   * Email candidates are restricted to verified ChatApp identities; callers
   * still enforce one-to-one ID/email agreement before granting access.
   */
  async findByFlowTaskIdentityCandidates(flowTaskUserIds = [], verifiedEmails = []) {
    const clauses = [];
    if (flowTaskUserIds.length > 0) {
      clauses.push({ flowTaskUserId: { $in: flowTaskUserIds } });
    }
    if (verifiedEmails.length > 0) {
      clauses.push({
        email: { $in: verifiedEmails.map((email) => email.trim().toLowerCase()) },
        emailVerified: true,
      });
    }
    if (clauses.length === 0) return [];

    return ChatUser.find({ $or: clauses }).exec();
  }

  async linkFlowTaskIdentity(userId, flowTaskUserId) {
    return ChatUser.findOneAndUpdate(
      {
        _id: userId,
        $or: [
          { flowTaskUserId: { $exists: false } },
          { flowTaskUserId: null },
          { flowTaskUserId },
        ],
      },
      { $set: { flowTaskUserId } },
      { returnDocument: 'after' },
    );
  }

  /**
   * Clear all socket IDs and set all users offline.
   * Called on server startup to recover from crashes that left stale socket state.
   * @returns {Promise<{modifiedCount: number}>}
   */
  async clearAllSocketIds() {
    const result = await ChatUser.updateMany(
      { $or: [{ socketIds: { $ne: [] } }, { onlineStatus: { $ne: 'offline' } }] },
      { $set: { socketIds: [], onlineStatus: 'offline', lastSeenAt: new Date() } },
    );
    return { modifiedCount: result.modifiedCount };
  }

  /**
   * Set custom status for a user.
   * @param {string} userId
   * @param {{ emoji?: string, text?: string, expiresAt?: Date }} status
   * @returns {Promise<ChatUser|null>}
   */
  async setCustomStatus(userId, status) {
    return ChatUser.findByIdAndUpdate(
      userId,
      { $set: { customStatus: status } },
      { returnDocument: 'after' },
    ).exec();
  }

  /**
   * Get or create the system bot user (cached after first call).
   * @returns {Promise<ChatUser>}
   */
  async ensureBotUser() {
    if (this._botUser) return this._botUser;

    this._botUser = await ChatUser.findOne({ flowTaskUserId: BOT.SYSTEM_USER_ID }).exec();
    if (this._botUser) return this._botUser;

    this._botUser = await ChatUser.create({
      authProvider: 'flowtask',
      flowTaskUserId: BOT.SYSTEM_USER_ID,
      name: BOT.DISPLAY_NAME,
      email: 'bot@flowtask.system',
      role: 'bot',
      isActive: true,
      emailVerified: true,
      avatar: BOT.AVATAR,
    });
    return this._botUser;
  }

  /**
   * Clear custom status for a user.
   * @param {string} userId
   * @returns {Promise<ChatUser|null>}
   */
  async clearCustomStatus(userId) {
    return ChatUser.findByIdAndUpdate(
      userId,
      { $set: { customStatus: { emoji: null, text: null, expiresAt: null } } },
      { returnDocument: 'after' },
    ).exec();
  }

  /**
   * Generic update method for ChatUser.
   * @param {string} userId
   * @param {object} updates
   * @returns {Promise<ChatUser|null>}
   */
  async update(userId, updates) {
    return ChatUser.findByIdAndUpdate(
      userId,
      { $set: updates },
      { returnDocument: 'after' },
    ).exec();
  }
}

export default new UserRepository();
