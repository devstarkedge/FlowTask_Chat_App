import { isReportingChannel, hasReportingAccess, canAccessReportingChannel } from '../reporting/reportingAccess.js';
import { withReportingMemberCounts } from '../reporting/reportingMemberCounts.js';
import { decryptPreview } from '../../services/encryption/messageEncryption.service.js';
import Channel from "./Channel.model.js";
import crypto from "crypto";
import ChannelMember from "./ChannelMember.model.js";
import PendingChannelParticipant from "./PendingChannelParticipant.model.js";
import ChannelPin from "./ChannelPin.model.js";
import channelRepository from "./channel.repository.js";
import auditLogService from "../../services/auditLog.service.js";
import { isRecipientChannel } from "./recipientChannelAccess.js";
import favoritesService from "../favorites/favorites.service.js";
import userRepository from "../users/user.repository.js";
import flowtaskService from "../flowtask/flowtask.service.js";
import workspaceRepository from "../workspaces/workspace.repository.js";
import WorkspaceMembership from "../workspaces/WorkspaceMembership.model.js";
import directMessageService from "../dms/directMessage.service.js";
import messageRepository from "../messages/message.repository.js";
import {
  emitToChannel,
  emitToUser,
  emitToWorkspace,
  joinChannelRoom,
  leaveChannelRoom,
  reconcileChannelRoomAccess,
} from "../../sockets/socketManager.js";
import {
  slugify,
  projectChannelSlug,
  teamChannelSlug,
  appendCollisionSuffix,
} from "../../utils/slugify.js";
import { sanitizeHtml, stripHtml, truncate } from "../../utils/sanitize.js";
import logger from "../../utils/logger.js";
import { isRetryableMongoError, mapWithConcurrency } from "../../utils/mongoRetry.js";
import { withProjectChannelLock } from "../flowtask/projectChannelLock.service.js";
import {
  canAccessFlowTaskProjectChannel,
  getAuthorizedProjectUserIds,
  hasSnapshotProjectAccess,
  isFlowTaskWorkspaceAdmin,
  projectSourceVisibility,
  isFlowTaskProjectChannel,
} from "../flowtask/projectAccess.service.js";
import {
  CHANNEL_TYPES,
  CHANNEL_VISIBILITY,
  SYSTEM_CHANNELS,
  SOCKET_EVENTS,
  CHANNEL_MEMBER_ROLES,
} from "../../config/constants.js";
import {
  ValidationError,
  NotFoundError,
  ForbiddenError,
  ConflictError,
} from "../../middleware/errorHandler.js";

/**
 * Channel Service — business logic for channel CRUD, membership, and FlowTask entity mapping.
 *
 * Key rules from spec §4.2:
 *   - Project channels auto-created on project.created webhook
 *   - Departments organize channels without creating a channel of their own
 *   - DM channels created on first message between two users
 *   - System channels bootstrapped on first server boot
 */

/**
 * Determine if a channel is a custom workspace channel (not sourced from FlowTask or system).
 */
export function isCustomChannel(channel) {
  if (!channel) return false;
  if (channel.systemManaged) return false;
  if (channel.flowTaskRef && (channel.flowTaskRef.entityType || channel.flowTaskRef.entityId)) return false;
  if (['project', 'department', 'team', 'system'].includes(channel.type)) return false;
  if (channel.type === 'dm' || channel.type === 'self' || channel.recipientOnly) return false;
  if (channel.slug && typeof channel.slug === 'string' && channel.slug.startsWith('flowtask-')) return false;
  return true;
}

class ChannelService {
  // ──────────────────── Channel Creation ────────────────────────────────────

  /**
   * Create a project channel from a FlowTask project (board) event.
   * Called by webhook handler on project.created.
   */
  async createProjectChannel(board, creatorFlowTaskId, workspaceId) {
    if (!workspaceId) {
      throw new ValidationError(
        "workspaceId is required to create a project channel",
      );
    }

    const boardId = board._id || board.id;
    const boardName = board.name || board.title;
    const deptObj = typeof board.department === 'object' ? board.department : null;
    const deptName = deptObj?.name || 'general';
    const deptId = deptObj?._id || deptObj?.id || (typeof board.department === 'string' ? board.department : null);
    const teamId = typeof board.team === 'object'
      ? board.team?._id || board.team?.id || null
      : board.team || null;
    const flowTaskMetadata = {
      teamId: teamId?.toString() || null,
      sourceVisibility: projectSourceVisibility(board),
      sourceUpdatedAt: this.projectSourceUpdatedAt(board),
    };

    const existing = await channelRepository.findByFlowTaskRef(
      "board",
      boardId,
      workspaceId,
    );
    if (existing) {
      if (existing.archivedReason === "project_deleted") {
        if (existing.$locals) existing.$locals.flowTaskCreated = false;
        else existing.__flowTaskCreated = false;
        return existing;
      }
      await this.updateProjectAccessMetadata(existing, board, workspaceId);
      if (existing.visibility !== CHANNEL_VISIBILITY.PRIVATE) {
        const migrated = await channelRepository.update(
          existing._id,
          {
            visibility: CHANNEL_VISIBILITY.PRIVATE,
            type: CHANNEL_TYPES.PROJECT,
            systemManaged: true,
          },
          workspaceId,
        );
        emitToWorkspace(workspaceId, SOCKET_EVENTS.CHANNEL_UPDATED, {
          channelId: migrated._id,
          updates: {
            visibility: CHANNEL_VISIBILITY.PRIVATE,
            type: CHANNEL_TYPES.PROJECT,
          },
        });
        await reconcileChannelRoomAccess(migrated._id.toString(), workspaceId);
        logger.info("Migrated mapped FlowTask channel to private in place", {
          boardId,
          channelId: migrated._id,
        });
        if (migrated.$locals) migrated.$locals.flowTaskCreated = false;
        else migrated.__flowTaskCreated = false;
        return migrated;
      }
      logger.info("Project channel already exists", {
        boardId,
        slug: existing.slug,
      });
      if (existing.$locals) existing.$locals.flowTaskCreated = false;
      else existing.__flowTaskCreated = false;
      return existing;
    }

    const resolvedCreator = creatorFlowTaskId
      ? await userRepository.findByFlowTaskId(creatorFlowTaskId, workspaceId)
      : null;
    const creator = resolvedCreator && (
      resolvedCreator.authProvider === "native" || resolvedCreator.registeredAt
    )
      ? resolvedCreator
      : null;

    let slug = projectChannelSlug(deptName, boardName, boardId);
    if (await channelRepository.slugExists(slug, workspaceId)) {
      slug = appendCollisionSuffix(slug, boardId);
    }

    // Participant access comes from the authoritative hierarchy snapshot.
    // Keep the actor as audit metadata without granting transient membership.
    const members = [];

    let channel;
    try {
      channel = await channelRepository.create({
      name: boardName,
      slug,
      type: CHANNEL_TYPES.PROJECT,
      flowTaskRef: { entityType: "board", entityId: boardId },
      flowTaskMetadata,
      description: board.description
        ? truncate(stripHtml(board.description), 200)
        : "",
      visibility: CHANNEL_VISIBILITY.PRIVATE,
      members,
      memberCount: members.length,
      createdBy: creator?._id || null,
      workspaceId,
      systemManaged: true,
      adminOverrides: {
        allowRename: false,
        allowArchive: false,
        allowMemberEdit: false,
      },
      departmentRef: deptId
        ? { departmentId: deptId.toString(), departmentName: deptName }
        : { departmentId: null, departmentName: null },
      });
      if (channel.$locals) channel.$locals.flowTaskCreated = true;
      else channel.__flowTaskCreated = true;
    } catch (error) {
      if (error?.code !== 11000) throw error;
      channel = await channelRepository.findByFlowTaskRef("board", boardId, workspaceId);
      if (!channel) throw error;
      if (channel.$locals) channel.$locals.flowTaskCreated = false;
      else channel.__flowTaskCreated = false;
      logger.info("Concurrent project-channel create resolved by mapping", {
        boardId,
        channelId: channel._id,
      });
    }

    // Admin access does not create participant records. Subscribe connected
    // workspace admins before the first project message/activity is emitted.
    const authorizedUserIds = await getAuthorizedProjectUserIds(channel, workspaceId);
    await Promise.all(authorizedUserIds.map(async (userId) => {
      await joinChannelRoom(userId, channel._id.toString(), workspaceId);
      emitToUser(userId, SOCKET_EVENTS.CHANNEL_LIST_INVALIDATED, {
        workspaceId, channelId: channel._id.toString(), reason: 'project_created',
      }, workspaceId);
    }));

    logger.info("Project channel created", {
      channelId: channel._id,
      slug,
      boardId,
    });

    return channel;
  }

  /**
   * Create or get a team channel.
   */
  async getOrCreateTeamChannel(teamId, teamName, workspaceId) {
    if (!workspaceId) {
      throw new ValidationError(
        "workspaceId is required to create a team channel",
      );
    }

    const existing = await channelRepository.findByFlowTaskRef(
      "team",
      teamId,
      workspaceId,
    );
    if (existing) return existing;

    let slug = teamChannelSlug(teamName, teamId);
    if (await channelRepository.slugExists(slug, workspaceId)) {
      slug = appendCollisionSuffix(slug, teamId);
    }

    const channel = await channelRepository.create({
      name: teamName,
      slug,
      type: CHANNEL_TYPES.TEAM,
      flowTaskRef: { entityType: "team", entityId: teamId },
      visibility: CHANNEL_VISIBILITY.PRIVATE,
      members: [],
      memberCount: 0,
      workspaceId,
    });

    logger.info("Team channel created", {
      channelId: channel._id,
      slug,
      teamId,
    });
    return channel;
  }

  /**
   * Create or get a DM channel between two users OR a self-DM.
   * Both user IDs must be valid ChatUser _id values within the same workspace.
   *
   * @param {string} user1Id - ChatUser _id of the initiating user
   * @param {string} user2Id - ChatUser _id of the target user (can be same as user1Id for self-DM)
   * @param {string} workspaceId - Workspace scope (required)
   * @returns {Promise<Channel>}
   */
  async getOrCreateDM(user1Id, user2Id, workspaceId) {
    // ── Workspace is mandatory for DM creation (multi-tenant isolation) ──
    if (!workspaceId) {
      throw new ValidationError(
        "workspaceId is required to create a DM channel",
      );
    }

    const id1 = user1Id.toString();
    const id2 = user2Id.toString();

    // ── Self-DM: single-user conversation ──
    const isSelfDM = id1 === id2;
    const ids = isSelfDM ? [id1] : [id1, id2].sort();
    const dmKey = isSelfDM ? id1 : `${ids[0]}:${ids[1]}`;

    // ── Check for existing DM channel ──
    const existing = await channelRepository.findDMChannel(ids, workspaceId);
    if (existing) {
      // DM v2 foundation: ensure dedicated DM record mirrors legacy channel.
      await directMessageService
        .ensureForChannel({
          workspaceId,
          memberIds: ids,
          legacyChannelId: existing._id,
          createdBy: user1Id,
        })
        .catch((error) => {
          logger.warn("Failed to ensure DM v2 record for existing channel", {
            channelId: existing._id,
            workspaceId,
            error: error.message,
          });
        });
      return existing;
    }

    // ── Validate user(s) exist in ChatApp within this workspace ──
    const user1 = await userRepository.findById(ids[0]);
    if (!user1) {
      throw new NotFoundError("User not found");
    }

    let user2 = null;
    if (!isSelfDM) {
      user2 = await userRepository.findById(ids[1]);
      if (!user2) {
        throw new NotFoundError("One or both users not found");
      }
    }

    // ── Verify user(s) are active members of this workspace ──
    const membership1 = await WorkspaceMembership.findOne({
      userId: ids[0],
      workspaceId,
      isActive: true,
    }).lean();

    if (!membership1) {
      throw new ForbiddenError(
        "User must be an active member of the workspace",
      );
    }

    if (!isSelfDM) {
      const membership2 = await WorkspaceMembership.findOne({
        userId: ids[1],
        workspaceId,
        isActive: true,
      }).lean();

      if (!membership2) {
        throw new ForbiddenError(
          "Both users must be active members of the workspace",
        );
      }
    }

    let channel;
    try {
      const channelName = isSelfDM
        ? `${user1.name} (You)`
        : `${user1.name}, ${user2.name}`;
      const channelSlug = isSelfDM
        ? `dm-self-${ids[0]}`
        : `dm-${ids[0]}-${ids[1]}`;
      const members = isSelfDM
        ? [{ userId: ids[0], role: CHANNEL_MEMBER_ROLES.MEMBER }]
        : [
            { userId: ids[0], role: CHANNEL_MEMBER_ROLES.MEMBER },
            { userId: ids[1], role: CHANNEL_MEMBER_ROLES.MEMBER },
          ];

      channel = await channelRepository.create({
        name: channelName,
        slug: channelSlug,
        type: CHANNEL_TYPES.DM,
        visibility: CHANNEL_VISIBILITY.PRIVATE,
        dmParticipants: ids,
        dmKey,
        members,
        memberCount: ids.length,
        workspaceId,
        createdBy: user1Id,
      });
    } catch (error) {
      // Race-safe path: another request created the DM first.
      if (error?.code === 11000) {
        const winner = await channelRepository.findDMChannel(ids, workspaceId);
        if (winner) {
          await directMessageService
            .ensureForChannel({
              workspaceId,
              memberIds: ids,
              legacyChannelId: winner._id,
              createdBy: user1Id,
            })
            .catch(() => {});
          return winner;
        }
      }
      throw error;
    }

    // Persist member(s) to ChannelMember collection
    const channelId = channel._id.toString();
    if (isSelfDM) {
      await ChannelMember.addMember(
        channelId,
        ids[0],
        workspaceId,
        CHANNEL_MEMBER_ROLES.MEMBER,
      );
    } else {
      await Promise.all([
        ChannelMember.addMember(
          channelId,
          ids[0],
          workspaceId,
          CHANNEL_MEMBER_ROLES.MEMBER,
        ),
        ChannelMember.addMember(
          channelId,
          ids[1],
          workspaceId,
          CHANNEL_MEMBER_ROLES.MEMBER,
        ),
      ]);
    }

    // DM v2 foundation: dual-write a dedicated DirectMessage record.
    await directMessageService
      .ensureForChannel({
        workspaceId,
        memberIds: ids,
        legacyChannelId: channel._id,
        createdBy: user1Id,
      })
      .catch((error) => {
        logger.warn("Failed to ensure DM v2 record for newly created channel", {
          channelId: channel._id,
          workspaceId,
          error: error.message,
        });
      });

    // Auto-join user(s) to the workspace-scoped channel room
    joinChannelRoom(ids[0], channel._id.toString(), workspaceId);
    if (!isSelfDM) {
      joinChannelRoom(ids[1], channel._id.toString(), workspaceId);
    }

    // Build a safe channel payload for emission
    const channelPayload = {
      _id: channel._id.toString(),
      name: channel.name,
      slug: channel.slug,
      type: channel.type,
      visibility: channel.visibility,
      dmParticipants: channel.dmParticipants,
      workspaceId: channel.workspaceId,
      memberCount: channel.memberCount,
      createdBy: channel.createdBy,
    };

    try {
      const decorated = await this._decorateDMChannels([channelPayload], ids[0], workspaceId);
      if (decorated && decorated[0]) {
        emitToUser(ids[0], SOCKET_EVENTS.CHANNEL_ADDED, { channel: decorated[0] }, workspaceId);
      }
      
      if (!isSelfDM) {
        const decoratedRecipient = await this._decorateDMChannels([channelPayload], ids[1], workspaceId);
        if (decoratedRecipient && decoratedRecipient[0]) {
          emitToUser(ids[1], SOCKET_EVENTS.CHANNEL_ADDED, { channel: decoratedRecipient[0] }, workspaceId);
        }
      }
    } catch (err) {
      logger.error("Failed to emit CHANNEL_ADDED for DM creation", { error: err.message });
    }

    logger.info("DM channel created", {
      channelId: channel._id,
      participants: ids,
      isSelfDM,
      workspaceId,
    });

    return channel;
  }

  /**
   * Resolve a target user identifier to a ChatUser _id.
   * Accepts either a ChatUser _id (ObjectId) or a flowTaskUserId string.
   * Validates the target exists within the given workspace.
   *
   * @param {string} targetUserId - ChatUser _id or flowTaskUserId
   * @param {string} workspaceId - Workspace scope
   * @param {string} workspaceName - Workspace display name (for error messages)
   * @returns {Promise<{ chatUserId: string, user: object }>}
   */
  async resolveAndValidateDMTarget(
    targetUserId,
    workspaceId,
    workspaceName,
    flowTaskToken = null,
  ) {
    let targetUser = null;

    // Strategy 1: Try as a ChatUser _id (24-char hex ObjectId)
    if (/^[0-9a-fA-F]{24}$/.test(targetUserId)) {
      targetUser = await userRepository.findById(targetUserId);
    }

    // Strategy 2: Try as a FlowTask user id. This resolves an existing
    // ChatApp identity but never grants workspace access as a DM side effect.
    if (!targetUser) {
      const resolved = await userRepository.resolveWorkspaceMember(targetUserId, workspaceId);
      targetUser = resolved?.user || null;
    }

    // Strategy 3: Fetch from FlowTask service if we have a token
    if (
      !targetUser &&
      flowTaskToken &&
      !/^[0-9a-fA-F]{24}$/.test(targetUserId)
    ) {
      try {
        const ftu = await flowtaskService.getUser(targetUserId, flowTaskToken);
        if (ftu && ftu._id && ftu.email) {
          targetUser = await userRepository.upsertFromFlowTask(ftu);
        }
      } catch (err) {
        logger.warn("Failed to resolve target user via FlowTask API", {
          targetUserId,
          error: err.message,
          workspaceId,
        });
      }
    }

    // ── Target user does not exist in ChatApp ──
    if (!targetUser) {
      throw new NotFoundError(
        `User '${targetUserId}' not found in workspace '${workspaceName || workspaceId}'.`,
      );
    }

    if (!targetUser.isActive) {
      throw new ForbiddenError(
        `${targetUser.name}'s account is deactivated in this workspace.`,
      );
    }

    // ── Verify workspace membership (ChatUser is global — workspace link is via WorkspaceMembership) ──
    const membership = await workspaceRepository.getMembership(
      targetUser._id,
      workspaceId,
    );

    if (!membership) {
      throw new ForbiddenError(
        `User '${targetUser.name}' is not a member of workspace '${workspaceName || workspaceId}'.`,
      );
    }

    return { chatUserId: targetUser._id.toString(), user: targetUser };
  }

  /**
   * Create a custom channel (user-initiated).
   * Public channels auto-add all active workspace members.
   * Private channels only include the creator (and optional memberIds).
   */
  async createCustomChannel(data, creatorId, workspaceId) {
    if (!workspaceId) {
      throw new ValidationError("workspaceId is required to create a channel");
    }

    const visibility = data.visibility || CHANNEL_VISIBILITY.PRIVATE;
    if (data.recipientOnly && visibility !== CHANNEL_VISIBILITY.PRIVATE) {
      throw new ValidationError('Recipient conversations must remain private');
    }

    let slug = slugify(data.name);
    if (await channelRepository.slugExists(slug, workspaceId)) {
      slug = appendCollisionSuffix(slug, Date.now().toString(36));
    }

    const channelName = slugify(data.name) || data.name;

    const members = [{ userId: creatorId, role: CHANNEL_MEMBER_ROLES.OWNER }];

    // Add initial members if provided (for private channels or explicit invites)
    if (data.memberIds?.length) {
      for (const memberId of data.memberIds) {
        if (memberId.toString() !== creatorId.toString()) {
          members.push({ userId: memberId, role: CHANNEL_MEMBER_ROLES.MEMBER });
        }
      }
    }

    // Derive type from visibility (not always 'project')
    const channelType = visibility === CHANNEL_VISIBILITY.PUBLIC
      ? CHANNEL_TYPES.PUBLIC
      : CHANNEL_TYPES.PRIVATE;

    const channel = await channelRepository.create({
      name: channelName,
      slug,
      type: channelType,
      recipientOnly: data.recipientOnly === true,
      nameFromMembers: data.recipientOnly === true && data.nameFromMembers === true,
      description: data.description ? sanitizeHtml(data.description) : '',
      visibility,
      members,
      memberCount: members.length,
      createdBy: creatorId,
      workspaceId,
    });

    // Persist initial members to ChannelMember collection (source of truth for
    // findByMember which powers channel list on page refresh / reconnect).
    const channelId = channel._id.toString();
    const wsId = workspaceId.toString();
    await Promise.all(
      members.map((m) =>
        ChannelMember.addMember(channelId, m.userId, wsId, m.role),
      ),
    );

    // Build full channel payload for socket events (so frontend can render icons correctly)
    const channelPayload = {
      _id: channel._id,
      name: channel.name,
      slug: channel.slug,
      type: channel.type,
      visibility: channel.visibility,
      description: channel.description,
      memberCount: channel.memberCount,
      workspaceId: channel.workspaceId,
      createdBy: channel.createdBy,
    };

    if (channel.recipientOnly) {
      Object.assign(channelPayload, (await this._decorateRecipientGroups([channel], workspaceId))[0]);
    }

    // Join creator to channel room
    joinChannelRoom(creatorId.toString(), channelId, wsId);

    // Get creator details to populate in invite notifications
    const creatorUser = await userRepository.findById(creatorId);
    const creatorName = creatorUser?.name || 'Someone';
    const creatorAvatar = creatorUser?.avatar || null;

    // Notify explicitly added members (for private channels or explicit invites)
    for (const member of members) {
      if (member.userId.toString() !== creatorId.toString()) {
        emitToUser(member.userId.toString(), SOCKET_EVENTS.CHANNEL_ADDED, {
          channel: channelPayload,
        }, wsId);
        joinChannelRoom(member.userId.toString(), channelId, wsId);

        // Persist channel invite notification
        import("../notifications/notification.service.js").then(
          ({ default: notificationService }) => {
            notificationService
              .createChannelInviteNotification({
                workspaceId: channel.workspaceId,
                recipientId: member.userId,
                channelId: channel._id,
                channelName: channel.name,
                inviterName: creatorName,
                inviterId: creatorId,
                inviterAvatar: creatorAvatar,
              })
              .catch(() => {});
          },
        );
      }
    }

    // PUBLIC CHANNEL: auto-add all workspace members
    if (visibility === CHANNEL_VISIBILITY.PUBLIC) {
      await this._autoPopulatePublicChannel(channel, creatorId, wsId, channelPayload);
    }

    return channel;
  }

  /**
   * Auto-add all active workspace members to a newly created public channel.
   * Uses bulk upsert for dedup safety and performance.
   * @private
   */
  async _autoPopulatePublicChannel(channel, creatorId, workspaceId, channelPayload) {
    try {
      const memberships = await WorkspaceMembership.find({
        workspaceId,
        isActive: true,
      }).select('userId').lean();

      // Filter out creator and any already-added members
      const existingIds = new Set(channel.members.map((m) => m.userId.toString()));
      const newMemberUserIds = memberships
        .map((m) => m.userId.toString())
        .filter((uid) => !existingIds.has(uid));

      if (newMemberUserIds.length === 0) return;

      // Bulk upsert into ChannelMember collection (dedup-safe)
      const channelId = channel._id.toString();
      const bulkOps = newMemberUserIds.map((uid) => ({
        updateOne: {
          filter: { channelId: channel._id, userId: uid },
          update: {
            $setOnInsert: { channelId: channel._id, userId: uid, joinedAt: new Date() },
            $set: { isActive: true, workspaceId, role: CHANNEL_MEMBER_ROLES.MEMBER },
          },
          upsert: true,
        },
      }));
      await ChannelMember.bulkWrite(bulkOps);

      // Update embedded members array and memberCount atomically
      const embeddedMembers = newMemberUserIds.map((uid) => ({
        userId: uid,
        role: CHANNEL_MEMBER_ROLES.MEMBER,
        joinedAt: new Date(),
      }));
      await Channel.findOneAndUpdate(
        { _id: channel._id },
        {
          $push: { members: { $each: embeddedMembers } },
          $inc: { memberCount: newMemberUserIds.length },
        },
      );

      // Fetch creator details for invite notifications
      const creatorUser = await userRepository.findById(creatorId);
      const creatorName = creatorUser?.name || 'Someone';

      // Notify each new member via socket and join them to channel room
      for (const uid of newMemberUserIds) {
        emitToUser(uid, SOCKET_EVENTS.CHANNEL_ADDED, { channel: channelPayload }, workspaceId);
        joinChannelRoom(uid, channelId, workspaceId);
      }

      // Persist channel invite notification for auto-added members
      import("../notifications/notification.service.js").then(
        ({ default: notificationService }) => {
          for (const uid of newMemberUserIds) {
            notificationService
              .createChannelInviteNotification({
                workspaceId,
                recipientId: uid,
                channelId: channel._id,
                channelName: channel.name,
                inviterName: creatorName,
                inviterId: creatorId,
              })
              .catch((err) => {
                logger.warn('Failed to send public channel auto-add notification', { userId: uid, error: err.message });
              });
          }
        },
      );

      logger.info('[PUBLIC_CHANNEL] Auto-added workspace members', {
        channelId,
        channelName: channel.name,
        workspaceId,
        addedCount: newMemberUserIds.length,
      });
    } catch (error) {
      // Non-critical — log but don't fail channel creation
      logger.error('[PUBLIC_CHANNEL] Failed to auto-populate members', {
        channelId: channel._id,
        workspaceId,
        error: error.message,
      });
    }
  }

  // ──────────────────── System Channel Bootstrap ────────────────────────────

  /**
   * Ensure system channels exist on first boot.
   * Idempotent — safe to call on every startup.
   */
  async bootstrapSystemChannels(workspaceId) {
    const systemChannelConfigs = Object.values(SYSTEM_CHANNELS);
    let created = 0;

    for (const config of systemChannelConfigs) {
      const existing = await channelRepository.findBySlug(
        config.slug,
        workspaceId,
      );
      if (existing) continue;

      await channelRepository.create({
        name: config.name,
        slug: config.slug,
        type: CHANNEL_TYPES.SYSTEM,
        description: config.description,
        visibility:
          config.visibility === "public"
            ? CHANNEL_VISIBILITY.PUBLIC
            : CHANNEL_VISIBILITY.PRIVATE,
        members: [],
        memberCount: 0,
        ...(workspaceId && { workspaceId }),
      });

      created++;
      logger.info(`System channel created: ${config.slug}`);
    }

    if (created > 0) {
      logger.info(`Bootstrapped ${created} system channels`);
    }
  }

  /**
   * Sync all project channels for a user from FlowTask boards.
   * Called during login/sync to create channels for existing projects.
   */
  async syncProjectChannelsForUser(token, chatUser, workspaceId, options = {}) {
    const flowTaskService = (await import("../flowtask/flowtask.service.js"))
      .default;

    const { default: WorkspaceMapping } = await import('../flowtask/WorkspaceMapping.model.js');
    const mapping = await WorkspaceMapping.findOne({
      chatWorkspaceId: workspaceId,
      status: 'active',
    }).lean();
    const flowTaskWorkspaceId = options.flowTaskWorkspaceId || mapping?.flowTaskWorkspaceId;
    if (!flowTaskWorkspaceId) {
      throw new ForbiddenError('No active FlowTask workspace mapping is available for project synchronization');
    }
    const flowTaskRequest = { workspaceId: flowTaskWorkspaceId, useCache: false };

    // Auto-sync FlowTask departments/categories
    try {
      const { syncDepartments } = await import("../categories/syncDepartmentsService.js");
      await syncDepartments(workspaceId).catch((err) => {
        logger.warn("Department sync deferred during project channel sync", { error: err.message, workspaceId });
      });
    } catch {}

    let boards;
    try {
      boards = await flowTaskService.getUserBoards(token, flowTaskRequest);
    } catch (error) {
      logger.warn("Failed to fetch boards for channel sync", {
        userId: chatUser._id,
        error: error.message,
      });
      return { totalBoards: 0, created: 0, completed: 0, failed: 0, results: [] };
    }

    if (!boards || !Array.isArray(boards) || boards.length === 0) {
      logger.debug("No boards found for user", { userId: chatUser._id });
      return { totalBoards: 0, created: 0, completed: 0, failed: 0, results: [] };
    }

    const requestedBoardIds = options.boardIds?.length
      ? new Set(options.boardIds.map(String))
      : null;
    const eligibleBoards = boards.filter((board) => {
      const boardId = board?._id || board?.id;
      return boardId && !board.isArchived && (!requestedBoardIds || requestedBoardIds.has(String(boardId)));
    });
    const counters = { created: 0, completed: 0, failed: 0, processed: 0 };
    if (options.onBoardsDiscovered) {
      try {
        await options.onBoardsDiscovered(eligibleBoards.map((board) => ({
          boardId: String(board._id || board.id),
          boardName: board.name || board.title || '',
          status: 'pending',
          retryable: false,
        })));
      } catch (error) {
        logger.warn('Failed to persist discovered project boards', {
          jobId: options.jobId,
          requestId: options.requestId,
          workspaceId,
          error: error.message,
        });
      }
    }

    const reportBoardState = async (state) => {
      if (!options.onBoardState) return;
      try {
        await options.onBoardState(state);
      } catch (error) {
        logger.warn('Failed to persist project-board sync state', {
          jobId: options.jobId,
          requestId: options.requestId,
          workspaceId,
          boardId: state.boardId,
          error: error.message,
        });
      }
    };

    const results = await mapWithConcurrency(
      eligibleBoards,
      options.concurrency || 3,
      async (board) => {
        const boardId = String(board._id || board.id);
        await reportBoardState({
          boardId,
          boardName: board.name || board.title || '',
          status: 'processing',
          retryable: false,
          error: null,
        });
      try {
        // Deep sync: board members + card/subtask/nano assignees
        let memberIds = [];
        let participants = [];
        let membershipVersion = 0;
        let authoritativeSnapshotLoaded = false;
        let ownerId = typeof board.owner === "string"
          ? board.owner
          : board.owner?._id || board.owner?.id;

        let deepFetchError = null;
        try {
          const deepResult = await flowTaskService.getBoardDeepMembers(
            boardId,
            token,
            { ...flowTaskRequest, requireSnapshot: projectSourceVisibility(board) === 'private' },
          );
          memberIds = [...deepResult.memberIds];
          participants = deepResult.participants || [];
          membershipVersion = deepResult.membershipVersion || 0;
          authoritativeSnapshotLoaded = Array.isArray(deepResult.participants);
          if (authoritativeSnapshotLoaded) ownerId = deepResult.ownerFlowTaskId;

          // Extract owner from deep result sources
          if (deepResult.sources) {
            for (const [userId, sources] of deepResult.sources) {
              if (sources.includes('board')) {
                ownerId = userId;
                break;
              }
            }
          }
        } catch (deepErr) {
          if (projectSourceVisibility(board) === 'private') throw deepErr;
          deepFetchError = deepErr;
          // Fallback to shallow board members if deep fetch fails
          logger.warn('[CHANNEL_SYNC] Deep member fetch failed, using shallow members', {
            boardId,
            error: deepErr.message,
          });
          memberIds = (board.members || [])
            .map((m) => (typeof m === "string" ? m : m._id || m.id))
            .filter(Boolean);
          if (ownerId && !memberIds.includes(ownerId)) {
            memberIds.push(ownerId);
          }
        }

        if (!authoritativeSnapshotLoaded && memberIds.length === 0 && deepFetchError) {
          throw deepFetchError;
        }

        let channel;
        await withProjectChannelLock(
          { workspaceId, boardId, jobId: options.jobId },
          async () => {
            channel = await this.createProjectChannel(
              board,
              chatUser.flowTaskUserId,
              workspaceId,
            );
            if (authoritativeSnapshotLoaded || memberIds.length > 0) {
              await this.reconcileProjectMembers(
                channel._id,
                participants.length > 0 ? participants : memberIds,
                workspaceId,
                {
                  ownerFlowTaskId: ownerId,
                  membershipVersion,
                  syncContext: {
                    jobId: options.jobId,
                    requestId: options.requestId,
                    boardId,
                    userId: chatUser._id?.toString?.(),
                  },
                },
              );
            }
          },
        );

        const createdNow = channel.$locals?.flowTaskCreated === true
          || channel.__flowTaskCreated === true;
        counters.created += createdNow ? 1 : 0;
        counters.completed += 1;
        const result = {
          boardId,
          boardName: board.name || board.title || '',
          status: 'completed',
          created: createdNow,
          retryable: false,
          error: null,
        };
        await reportBoardState(result);
        return result;
      } catch (error) {
        const retryable = error.retryable === true
          || isRetryableMongoError(error)
          || (error.isAxiosError && !error.response)
          || Number(error.response?.status) >= 500
          || ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED'].includes(error.code);
        counters.failed += 1;
        logger.error("Failed to sync project channel", {
          jobId: options.jobId,
          requestId: options.requestId,
          workspaceId,
          userId: chatUser._id,
          boardId,
          boardName: board.name,
          retryable,
          error: error.message,
        });
        const result = {
          boardId,
          boardName: board.name || board.title || '',
          status: 'failed',
          created: false,
          retryable,
          error: error.message,
        };
        await reportBoardState(result);
        return result;
      } finally {
        counters.processed += 1;
        if (options.onProgress) {
          try {
            await options.onProgress({
              totalBoards: eligibleBoards.length,
              processedBoards: counters.processed,
              completedBoards: counters.completed,
              failedBoards: counters.failed,
            });
          } catch (progressError) {
            logger.warn('Failed to persist project-channel sync progress', {
              jobId: options.jobId,
              requestId: options.requestId,
              workspaceId,
              boardId,
              error: progressError.message,
            });
          }
        }
      }
      },
    );

    logger.info("[CHANNEL_SYNC] Project channels synced for user", {
      jobId: options.jobId,
      requestId: options.requestId,
      userId: chatUser._id,
      workspaceId,
      totalBoards: eligibleBoards.length,
      created: counters.created,
      synced: counters.completed,
      failed: counters.failed,
    });
    return {
      totalBoards: eligibleBoards.length,
      created: counters.created,
      completed: counters.completed,
      failed: counters.failed,
      results,
    };
  }

  // Provider deliveries and login synchronization can arrive out of order.
  projectSourceUpdatedAt(board) {
    const value = board.sourceUpdatedAt || board.updatedAt;
    const date = value ? new Date(value) : null;
    return date && Number.isFinite(+date) ? date : null;
  }

  async updateProjectAccessMetadata(channel, board, workspaceId) {
    const sourceVisibility = projectSourceVisibility(board);
    if (!sourceVisibility) return;
    const sourceUpdatedAt = this.projectSourceUpdatedAt(board);
    const updateOrder = [{ 'flowTaskMetadata.sourceUpdatedAt': null }];
    if (sourceUpdatedAt) updateOrder.push({ 'flowTaskMetadata.sourceUpdatedAt': { $lt: sourceUpdatedAt } });
    else updateOrder[0]['flowTaskMetadata.sourceVisibility'] = null;
    const teamId = board.team?._id || board.team?.id || board.team || null;
    const updated = await Channel.findOneAndUpdate(
      { _id: channel._id, workspaceId, archivedReason: { $ne: 'project_deleted' }, $or: updateOrder },
      { $set: { 'flowTaskMetadata.sourceVisibility': sourceVisibility,
        'flowTaskMetadata.sourceUpdatedAt': sourceUpdatedAt, 'flowTaskMetadata.teamId': teamId ? String(teamId) : null } },
      { new: true, projection: { flowTaskMetadata: 1 } }
    ).lean();
    if (!updated) return;
    const changed = channel.flowTaskMetadata?.sourceVisibility !== sourceVisibility;
    channel.flowTaskMetadata = updated.flowTaskMetadata;
    if (changed) await reconcileChannelRoomAccess(String(channel._id), workspaceId);
  }

  // ──────────────────── Channel Retrieval ───────────────────────────────────

  /**
   * Get all channels for a user with unread counts.
   * @param {string} userId - User ID
   * @param {string} workspaceId - Workspace ID
   * @param {object|string} [membership] - Active workspace membership (or legacy role)
   */
  async getChannelsForUser(userId, workspaceId, membership = null, { includeSidebarDetails = true } = {}) {
    // FlowTask access is workspace-scoped.  Never use ChatUser.role here: a
    // user can hold different FlowTask roles in different linked workspaces.
    if (!membership || typeof membership === 'string') {
      const legacyRole = typeof membership === 'string' ? membership : null;
      membership = await WorkspaceMembership.findOne({
        userId,
        workspaceId,
        isActive: true,
      }).lean();
      if (!membership && legacyRole) membership = { role: legacyRole };
    }

    const role = membership?.role || 'member';
    const isGuest = role === 'guest';
    const isAdmin = role === 'admin' || role === 'owner';
    const isProjectAdmin = isFlowTaskWorkspaceAdmin(membership) &&
      String(membership.workspaceId) === String(workspaceId) && String(membership.userId) === String(userId);
    const [workspace, memberChannels] = await Promise.all([
      workspaceRepository.findById(workspaceId),
      channelRepository.findByMember(userId, { workspaceId }),
    ]);
    const isFlowTaskWorkspace = workspace?.source === 'flowtask';
    let channels;

    if (isAdmin || isProjectAdmin) {
      // FlowTask admin access is independent of ChatApp workspace management.
      // Project channels remain private; scoped admins see all source visibilities.
      const workspaceChannels = await Channel.find({
        workspaceId,
        isArchived: false,
        type: { $ne: 'dm' },
        recipientOnly: { $ne: true },
        $or: [
          ...(isAdmin ? [{ visibility: CHANNEL_VISIBILITY.PUBLIC }, { type: CHANNEL_TYPES.SYSTEM }] : []),
          ...(isProjectAdmin ? [
            { type: CHANNEL_TYPES.PROJECT },
            { 'flowTaskRef.entityType': 'board' },
          ] : []),
        ],
      }).lean();
      const nonDmMemberChannels = memberChannels.filter(
        (c) => c.type !== 'dm' && !c.recipientOnly,
      );
      const dmOnly = memberChannels.filter(isRecipientChannel);

      channels = [
        ...workspaceChannels.filter(channel => !isFlowTaskProjectChannel(channel) || hasSnapshotProjectAccess(channel, membership)),
        ...nonDmMemberChannels, ...dmOnly,
      ];
    } else {
      // Regular members and guests only see channels they are explicitly members of (plus public system channels below).
      channels = memberChannels;
    }

    channels = channels.filter(channel => !isReportingChannel(channel) || hasReportingAccess(channel, membership));

    // Legacy department channels were generated merely from department/user
    // creation. Departments now organize real channels; they are not channels.
    channels = [...new Map(channels.map((channel) => [channel._id.toString(), channel])).values()]
      .filter((channel) => !(channel.type === CHANNEL_TYPES.DEPARTMENT && channel.flowTaskRef?.entityType === "department"));

    // Guests only see channels they are explicit members of
    if (isGuest) {
      if (!includeSidebarDetails) return channels;
      const decorated = await this._decorateDMChannels(await withReportingMemberCounts(channels, workspaceId), userId, workspaceId);

      // Merge per-user pin/star state
      const pins = await ChannelPin.getPinsForUser(userId, workspaceId);
      const pinMap = new Map(pins.map((p) => [p.channelId.toString(), p]));

      const withPins = decorated.map((ch) => {
        const raw = ch.toObject ? ch.toObject() : ch;
        const pin = pinMap.get(raw._id.toString());
        return {
          ...raw,
          isPinned: pin?.isPinned || false,
          isStarred: pin?.isStarred || false,
          pinnedOrder: pin?.pinnedOrder || 0,
        };
      });

      logger.debug?.('[CHANNEL_FETCH] Channels resolved for guest user', {
        userId,
        workspaceId,
        memberChannels: channels.length,
        total: withPins.length,
      });

      return withPins;
    }

    // Include any public channels the user might not yet have a ChannelMember
    // record for (e.g. race condition, legacy data, or first load after join).
    const publicChannels = await channelRepository.findPublicChannels(workspaceId);
    const existingIds = new Set(channels.map((c) => c._id.toString()));
    const missingPublic = publicChannels
      .filter((pc) => !existingIds.has(pc._id.toString()))
      .map((pc) => (pc.toObject ? pc.toObject() : pc));


    const all = (isAdmin && !isFlowTaskWorkspace)
      ? channels
      : [...channels, ...missingPublic];

    const hiddenSlugs = Object.values(SYSTEM_CHANNELS)
      .filter((sc) => sc.uiHidden)
      .map((sc) => sc.slug);
    const visibleChannels = all.filter((c) =>
      (!isReportingChannel(c) || hasReportingAccess(c, membership)) &&
      !hiddenSlugs.includes(c.slug)
      && !(c.type === CHANNEL_TYPES.DEPARTMENT && c.flowTaskRef?.entityType === "department"),
    );

    // Unread/access-only callers need the same authorization without sidebar
    // profiles, pins or latest-message aggregation.
    if (!includeSidebarDetails) return visibleChannels;
    const channelIdsStr = visibleChannels.map(c => String(c._id));
    const [decorated, pins, latestMessagesMap] = await Promise.all([
      withReportingMemberCounts(visibleChannels, workspaceId).then(channels => this._decorateDMChannels(channels, userId, workspaceId)),
      ChannelPin.getPinsForUser(userId, workspaceId),
      messageRepository.getLatestMessagesForChannels(channelIdsStr, workspaceId).catch(() => new Map()),
    ]);
    const pinMap = new Map(pins.map((p) => [p.channelId.toString(), p]));

    const withPins = decorated.map((ch) => {
      const raw = ch.toObject ? ch.toObject() : ch;
      const pin = pinMap.get(raw._id.toString());
      
      const actuallyHasMessage = latestMessagesMap.has(raw._id.toString());
      
      let safePreview = decryptPreview(raw.lastMessagePreview, workspaceId || raw.workspaceId);
      let safeTimestamp = raw.lastMessageAt;
      
      // If the channel has NO valid messages left in the database,
      // forcefully scrub both the preview and the timestamp so the client
      // renders a clean "No messages yet" state without stale dates.
      if (!actuallyHasMessage) {
        safePreview = '';
        safeTimestamp = null;
        
        // Fire-and-forget fix the DB record to prevent future stale state
        if (raw.lastMessagePreview || raw.lastMessageAt) {
          channelRepository.updateLastMessage(raw._id.toString(), '', null, workspaceId?.toString()).catch(() => {});
        }
      }
      
      return {
        ...raw,
        lastMessagePreview: safePreview,
        lastMessageAt: safeTimestamp,
        isPinned: pin?.isPinned || false,
        isStarred: pin?.isStarred || false,
        pinnedOrder: pin?.pinnedOrder || 0,
      };
    });

    logger.debug?.('[CHANNEL_FETCH] Channels resolved for sidebar', {
      userId,
      workspaceId,
      memberChannels: channels.length,
      missingPublic: missingPublic.length,
      total: withPins.length,
      pinned: pins.filter((p) => p.isPinned).length,
    });

    return withPins;
  }

  async _decorateRecipientGroups(channels, workspaceId) {
    const groups = channels.filter((channel) => channel.recipientOnly
      && (!workspaceId || String(channel.workspaceId) === String(workspaceId)));
    if (!groups.length) return channels;
    const ids = [...new Set(groups.flatMap((group) => group.members || [])
      .map((member) => String(member.userId?._id || member.userId)))];
    const users = await userRepository.findByIds(ids);
    const byId = new Map(users.map((user) => [String(user._id), {
      _id: String(user._id), name: user.name, avatar: user.avatar,
      email: user.email, flowTaskUserId: user.flowTaskUserId,
      flowTaskProfileUpdatedAt: user.flowTaskProfileUpdatedAt,
    }]));
    return channels.map((channel) => {
      if (!channel.recipientOnly || (workspaceId && String(channel.workspaceId) !== String(workspaceId))) return channel;
      const raw = channel.toObject ? channel.toObject() : channel;
      const participants = (raw.members || []).map((member) => byId.get(String(member.userId?._id || member.userId))).filter(Boolean);
      return { ...raw, participants,
        name: raw.nameFromMembers ? participants.map((user) => user.name).join(', ').slice(0, 80) || raw.name : raw.name };
    });
  }

  async _decorateDMChannels(channels, currentUserId, workspaceId) {
    channels = await this._decorateRecipientGroups(channels, workspaceId);
    const currentId = currentUserId?.toString();
    if (!currentId) return channels;

    const dmChannels = channels.filter((c) => c.type === CHANNEL_TYPES.DM);
    if (dmChannels.length === 0) return channels;

    const recipientIds = new Set();
    for (const dm of dmChannels) {
      const participants = Array.isArray(dm.dmParticipants)
        ? dm.dmParticipants.map((p) => p?.toString())
        : [];
      
      // Self-DM: single participant
      if (participants.length === 1 && participants[0] === currentId) {
        recipientIds.add(currentId);
      } else if (participants.length > 2) {
        for (const p of participants) {
          if (p) recipientIds.add(p);
        }
      } else {
        // Regular DM: find the other user
        const recipientId = participants.find((p) => p && p !== currentId);
        if (recipientId) recipientIds.add(recipientId);
      }
    }

    if (recipientIds.size === 0) return channels;

    const users = await userRepository.findByIds([...recipientIds]);
    const byId = new Map(users.map((u) => [u._id.toString(), u]));

    return channels.map((channel) => {
      if (channel.type !== CHANNEL_TYPES.DM) return channel;

      const participants = Array.isArray(channel.dmParticipants)
        ? channel.dmParticipants.map((p) => p?.toString())
        : [];
      
      // Self-DM detection
      const isSelfDM = participants.length === 1 && participants[0] === currentId;
      
      if (isSelfDM) {
        const currentUser = byId.get(currentId);
        const raw = channel.toObject ? channel.toObject() : channel;
        return {
          ...raw,
          dmRecipientId: currentId,
          isSelfDM: true,
          name: `${currentUser?.name || 'You'} (You)`,
          avatar: currentUser?.avatar || raw.avatar || null,
        };
      }
      
      // Group DM (3+ participants)
      if (participants.length > 2) {
        const allParticipants = participants
          .map((p) => byId.get(p))
          .filter(Boolean);
        const otherParticipants = participants
          .filter((p) => p && p !== currentId)
          .map((p) => byId.get(p))
          .filter(Boolean);
        const raw = channel.toObject ? channel.toObject() : channel;
        return {
          ...raw,
          dmRecipientId: null,
          isSelfDM: false,
          isGroupDM: true,
          dmParticipantNames: allParticipants.map((u) => u.name),
          participants: allParticipants.map((u) => ({
            _id: String(u._id),
            name: u.name,
            avatar: u.avatar || null,
            email: u.email,
            flowTaskUserId: u.flowTaskUserId,
          })),
          name: otherParticipants.map((u) => u.name).join(', ').slice(0, 80) || raw.name || 'Group DM',
          avatar: null,
        };
      }

      // Regular DM
      const recipientId = participants.find((p) => p && p !== currentId) || null;
      const recipient = recipientId ? byId.get(recipientId) : null;

      const raw = channel.toObject ? channel.toObject() : channel;
      return {
        ...raw,
        dmRecipientId: recipientId,
        isSelfDM: false,
        name: recipient?.name || raw.name || "Direct message",
        avatar: recipient?.avatar || raw.avatar || null,
      };
    });
  }

  /**
   * Get a single channel by ID with access check.
   * Uses permission engine for default-deny access control.
   */
  async getChannelById(channelId, userId, workspaceId, membership = null) {
    const channel = await channelRepository.findById(channelId, {
      workspaceId,
    });
    if (!channel || channel.archivedReason === "project_deleted") {
      throw new NotFoundError("Channel not found");
    }

    if (isReportingChannel(channel) && userId) {
      if (!await canAccessReportingChannel(channel, userId, workspaceId)) throw new ForbiddenError('Reporting channel access denied');
      return (await withReportingMemberCounts([channel], workspaceId))[0];
    }

    // Permission-based access check (default-deny)
    if (userId) {
      if (isFlowTaskProjectChannel(channel)) {
        const allowed = await canAccessFlowTaskProjectChannel(
          channel,
          userId,
          workspaceId,
          membership,
        );
        if (!allowed) throw new ForbiddenError("Access denied to this channel");
      } else {
        const user = await userRepository.findById(userId);
        const activeMembership = membership || await WorkspaceMembership.findOne({
          userId,
          workspaceId,
          isActive: true,
        }).lean();
        if (!activeMembership) {
          throw new ForbiddenError("Workspace membership is required");
        }
        if (user) {
        const permissionEngine = (await import("../../services/permissionEngine.js")).default;
        const scopedUser = {
          ...(user.toObject ? user.toObject() : user),
          workspaceRole: activeMembership.role,
          flowTaskAccess: activeMembership.flowTaskAccess || null,
        };
        const canAccessChannel = permissionEngine.canAccessChannel(scopedUser, channel);
        const isPersistedMember = canAccessChannel
          ? true
          : await ChannelMember.isMember(channelId, userId);

        if (!canAccessChannel && !isPersistedMember) {
          throw new ForbiddenError("Access denied to this channel");
        }
        }
      }
    }

    return channel;
  }

  /**
   * Get a single channel by slug.
   */
  async getChannelBySlug(slug, workspaceId, userId, membership = null) {
    const channel = await channelRepository.findBySlug(slug, workspaceId);
    if (!channel) {
      throw new NotFoundError("Channel not found");
    }
    return this.getChannelById(channel._id, userId, workspaceId, membership);
  }

  // ──────────────────── Membership Management ──────────────────────────────

  /**
   * Add a member to a channel.
   * Validates that the target user is an active workspace member (prevents cross-workspace injection).
   */
  async addMember(
    channelId,
    userId,
    role = CHANNEL_MEMBER_ROLES.MEMBER,
    workspaceId,
    addedByUserId = null,
    addedByName = null,
  ) {
    const channel = await channelRepository.findById(channelId, {
      workspaceId,
    });
    if (!channel) throw new NotFoundError("Channel not found");
    if (isReportingChannel(channel)) throw new ForbiddenError('Attendance reporting channels are managed by FlowTask');
    if (channel.isArchived) throw new ForbiddenError("Channel is archived");

    const effectiveWsId = channel.workspaceId?.toString();
    const resolvedWorkspaceId = effectiveWsId || workspaceId;
    const { chatUserId } = await this.resolveAndValidateDMTarget(
      userId,
      resolvedWorkspaceId,
      null,
    );

    // Handle already-existing members gracefully without duplicate records
    const isAlreadyMember = channel.hasMember(chatUserId) || (await ChannelMember.isMember(channelId, chatUserId));
    if (isAlreadyMember) {
      return channel;
    }

    // Always go through repository to keep ChannelMember and embedded members in sync.
    const updated = await channelRepository.addMember(
      channelId,
      chatUserId,
      role,
      effectiveWsId,
    );

    const userToAdd = await userRepository.findById(chatUserId);
    auditLogService.logMemberAdded(
      channelId,
      channel.name,
      chatUserId,
      userToAdd?.name || 'Member',
      effectiveWsId,
      'manual',
    );

    // Send full channel payload so frontend can render icons, categorize, etc.
    const channelPayload = {
      _id: updated._id,
      name: updated.name,
      slug: updated.slug,
      type: updated.type,
      visibility: updated.visibility,
      description: updated.description,
      memberCount: updated.memberCount,
      workspaceId: updated.workspaceId,
      createdBy: updated.createdBy,
    };

    // Notify the user and make their socket join the room
    emitToUser(chatUserId.toString(), SOCKET_EVENTS.CHANNEL_ADDED, {
      channel: channelPayload,
    }, effectiveWsId);
    joinChannelRoom(chatUserId.toString(), channelId.toString(), effectiveWsId);

    // Notify channel
    emitToChannel(
      channelId.toString(),
      SOCKET_EVENTS.MEMBER_JOINED,
      {
        channelId,
        userId: chatUserId,
      },
      channel.workspaceId?.toString(),
    );

    // Persist channel invite notification
    import("../notifications/notification.service.js").then(
      async ({ default: notificationService }) => {
        let inviterName = addedByName || "Someone";
        let inviterAvatar = null;
        if (addedByUserId) {
          const inviter = await userRepository.findById(addedByUserId);
          if (inviter) {
            inviterName = addedByName || inviter.name || inviter.displayName || inviter.username || "Someone";
            inviterAvatar = inviter.avatar || null;
          }
        }
        await notificationService
          .createChannelInviteNotification({
            workspaceId: resolvedWorkspaceId || channel.workspaceId,
            recipientId: chatUserId,
            channelId: channel._id,
            channelName: channel.name,
            inviterName,
            inviterId: addedByUserId,
            inviterAvatar,
          })
          .catch((err) => {
            logger.warn("Failed to send channel invite notification", { error: err.message });
          });
      },
    );

    return updated;
  }

  /**
   * Add multiple members to a channel (bulk, for project sync).
   */
  async syncMembers(channelId, flowTaskUserIds, workspaceId) {
    const channel = await channelRepository.findById(channelId, {
      workspaceId,
    });
    if (!channel) throw new NotFoundError("Channel not found");

    const chatUsers = await userRepository.resolveWorkspaceMembers(
      flowTaskUserIds,
      workspaceId,
    );
    const chatUserIds = chatUsers.map((u) => u._id);

    // Filter out existing members
    const newMembers = chatUserIds.filter((uid) => !channel.hasMember(uid));

    if (newMembers.length === 0) return channel;

    const updated = await channelRepository.addMembers(
      channelId,
      newMembers.map((uid) => ({
        userId: uid,
        role: CHANNEL_MEMBER_ROLES.MEMBER,
      })),
    );

    // Notify and join rooms
    const syncChannelPayload = {
      _id: updated._id,
      name: updated.name,
      slug: updated.slug,
      type: updated.type,
      visibility: updated.visibility,
      description: updated.description,
      memberCount: updated.memberCount,
      workspaceId: updated.workspaceId,
      createdBy: updated.createdBy,
    };
    for (const uid of newMembers) {
      emitToUser(uid.toString(), SOCKET_EVENTS.CHANNEL_ADDED, {
        channel: syncChannelPayload,
      }, channel.workspaceId?.toString());
      joinChannelRoom(uid.toString(), channelId.toString(), channel.workspaceId?.toString());
    }

    logger.info("Members synced to channel", {
      channelId,
      added: newMembers.length,
    });

    return updated;
  }

  /**
   * Reconcile a project channel to the exact FlowTask project member set.
   * This is the persistent source-of-truth path used for project channels.
   */
  async reconcileProjectMembers(
    channelId,
    flowTaskParticipants,
    workspaceId,
    options = {},
  ) {
    const lockToken = crypto.randomUUID();
    const delays = [25, 75, 150, 300, 600];
    let locked = false;

    for (const delay of delays) {
      const now = new Date();
      const claimed = await Channel.findOneAndUpdate(
        {
          _id: channelId,
          $or: [
            { 'membershipSyncLock.expiresAt': { $lt: now } },
            { 'membershipSyncLock.expiresAt': null },
            { membershipSyncLock: { $exists: false } },
          ],
        },
        {
          $set: {
            membershipSyncLock: {
              token: lockToken,
              expiresAt: new Date(Date.now() + 60_000),
            },
          },
        },
        { returnDocument: 'after' },
      );
      if (claimed) {
        locked = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }

    if (!locked) {
      const error = new ConflictError('Project membership reconciliation is busy; retry');
      error.retryable = true;
      throw error;
    }

    const heartbeat = setInterval(() => {
      Channel.updateOne(
        { _id: channelId, 'membershipSyncLock.token': lockToken },
        { $set: { 'membershipSyncLock.expiresAt': new Date(Date.now() + 60_000) } },
      ).catch((error) => logger.warn('Project membership lock heartbeat failed', {
        channelId,
        workspaceId,
        jobId: options.syncContext?.jobId,
        boardId: options.syncContext?.boardId,
        error: error.message,
      }));
    }, 20_000);
    heartbeat.unref?.();

    try {
      return await this._reconcileProjectMembersUnlocked(
        channelId,
        flowTaskParticipants,
        workspaceId,
        options,
      );
    } finally {
      clearInterval(heartbeat);
      await Channel.updateOne(
        { _id: channelId, 'membershipSyncLock.token': lockToken },
        {
          $set: {
            'membershipSyncLock.token': null,
            'membershipSyncLock.expiresAt': null,
          },
        },
      );
    }
  }

  async _reconcileProjectMembersUnlocked(
    channelId,
    flowTaskParticipants,
    workspaceId,
    { ownerFlowTaskId = null, membershipVersion = 0, syncContext = {} } = {},
  ) {
    const channel = await channelRepository.findById(channelId, {
      workspaceId,
    });
    if (!channel) throw new NotFoundError("Channel not found");

    if (
      (membershipVersion > 0 || channel.flowTaskMetadata?.sourceVisibility === 'private') &&
      (channel.flowTaskMembershipVersion || 0) > membershipVersion
    ) {
      logger.info("Ignored stale project membership snapshot", {
        channelId,
        receivedVersion: membershipVersion,
        appliedVersion: channel.flowTaskMembershipVersion,
      });
      return channel;
    }

    const effectiveWorkspaceId = channel.workspaceId?.toString() || workspaceId;
    const desiredFlowTaskIds = new Set();
    const participantById = new Map();

    for (const participant of flowTaskParticipants || []) {
      const flowTaskUserId = typeof participant === "string"
        ? participant
        : participant?.flowTaskUserId || participant?._id || participant?.id;
      if (!flowTaskUserId) continue;
      const normalizedId = flowTaskUserId.toString();
      desiredFlowTaskIds.add(normalizedId);
      participantById.set(normalizedId, typeof participant === "string"
        ? { flowTaskUserId: normalizedId }
        : participant);
    }
    if (ownerFlowTaskId) {
      desiredFlowTaskIds.add(ownerFlowTaskId.toString());
    }

    const existingMembers = await channelRepository.listActiveMembers(channelId, {
      workspaceId: effectiveWorkspaceId,
    });
    const existingUserIds = new Set(
      existingMembers
        .map((member) => member.userId?._id?.toString() || member.userId?.toString())
        .filter(Boolean),
    );

    const candidateEmails = [...participantById.values()]
      .map((participant) => participant.email?.trim().toLowerCase())
      .filter(Boolean);
    const chatUsers = desiredFlowTaskIds.size > 0
      ? await userRepository.findByFlowTaskIdentityCandidates(
          [...desiredFlowTaskIds],
          [...new Set(candidateEmails)],
        )
      : [];
    const usersByFlowTaskId = new Map(
      chatUsers
        .filter((user) => user.flowTaskUserId)
        .map((user) => [user.flowTaskUserId.toString(), user]),
    );
    const usersByVerifiedEmail = new Map(
      chatUsers
        .filter((user) => user.emailVerified && user.email)
        .map((user) => [user.email.trim().toLowerCase(), user]),
    );
    const registeredMatches = [];
    const claimedChatUserIds = new Map();

    for (const flowTaskUserId of desiredFlowTaskIds) {
      const participant = participantById.get(flowTaskUserId) || {};
      const normalizedEmail = participant.email?.trim().toLowerCase();
      const byId = usersByFlowTaskId.get(flowTaskUserId);
      const byEmail = normalizedEmail
        ? usersByVerifiedEmail.get(normalizedEmail)
        : null;

      if (byId && byEmail && byId._id.toString() !== byEmail._id.toString()) {
        throw new ConflictError(
          `FlowTask identity conflict for participant ${flowTaskUserId}`,
        );
      }

      let user = byId || byEmail;
      if (!user || user.isActive === false) continue;
      if (user.authProvider !== "native" && !user.registeredAt) continue;

      const userId = user._id.toString();
      const previouslyClaimedFlowTaskId = claimedChatUserIds.get(userId);
      if (
        previouslyClaimedFlowTaskId &&
        previouslyClaimedFlowTaskId !== flowTaskUserId
      ) {
        throw new ConflictError(
          `ChatApp identity matches multiple FlowTask participants: ${userId}`,
        );
      }

      if (user.flowTaskUserId && user.flowTaskUserId.toString() !== flowTaskUserId) {
        throw new ConflictError(
          `Verified email is already linked to another FlowTask identity: ${userId}`,
        );
      }
      if (!user.flowTaskUserId) {
        const linkedUser = await userRepository.linkFlowTaskIdentity(
          user._id,
          flowTaskUserId,
        );
        if (!linkedUser) {
          throw new ConflictError(
            `FlowTask identity could not be linked safely: ${flowTaskUserId}`,
          );
        }
        user = linkedUser;
      }

      claimedChatUserIds.set(userId, flowTaskUserId);
      registeredMatches.push({ user, flowTaskUserId });
    }

    const registeredUsers = registeredMatches.map(({ user }) => user);
    const desiredMembers = registeredUsers.map((user) => ({
      userId: user._id,
      role:
        ownerFlowTaskId &&
        user.flowTaskUserId?.toString() === ownerFlowTaskId.toString()
          ? CHANNEL_MEMBER_ROLES.OWNER
          : CHANNEL_MEMBER_ROLES.MEMBER,
    }));

    const desiredUserIds = new Set(
      desiredMembers.map((member) => member.userId.toString()),
    );

    const updated = await channelRepository.reconcileMembers(
      channelId,
      desiredMembers,
      effectiveWorkspaceId,
      syncContext,
    );

    const registeredFlowTaskIds = new Set(
      registeredMatches.map(({ flowTaskUserId }) => flowTaskUserId),
    );
    const pendingParticipants = [...desiredFlowTaskIds]
      .filter((flowTaskUserId) => !registeredFlowTaskIds.has(flowTaskUserId))
      .map((flowTaskUserId) => participantById.get(flowTaskUserId) || { flowTaskUserId });
    const pendingIds = pendingParticipants.map((participant) => participant.flowTaskUserId);

    await PendingChannelParticipant.updateMany(
      {
        channelId,
        isActive: true,
        flowTaskUserId: { $nin: pendingIds },
      },
      { $set: { isActive: false } },
    );

    if (pendingParticipants.length > 0) {
      await PendingChannelParticipant.bulkWrite(
        pendingParticipants.map((participant) => ({
          updateOne: {
            filter: { channelId, flowTaskUserId: participant.flowTaskUserId },
            update: {
              $set: {
                workspaceId: effectiveWorkspaceId,
                normalizedEmail: participant.email?.trim().toLowerCase() || "",
                name: participant.name || "FlowTask participant",
                avatar: participant.avatar || null,
                // Pending FlowTask participants have no ChatApp workspace
                // membership yet. Preserve a supplied source role, but never
                // manufacture an employee role for them.
                role: participant.role || null,
                sources: participant.sources || [],
                isActive: true,
                convertedToUserId: null,
                convertedAt: null,
              },
            },
            upsert: true,
          },
        })),
        { ordered: false },
      );
    }

    if (registeredFlowTaskIds.size > 0) {
      await PendingChannelParticipant.updateMany(
        {
          channelId,
          flowTaskUserId: { $in: [...registeredFlowTaskIds] },
        },
        { $set: { isActive: false, convertedAt: new Date() } },
      );
    }

    if (membershipVersion > 0) {
      await Channel.updateOne(
        { _id: channelId },
        { $max: { flowTaskMembershipVersion: membershipVersion } },
      );
    }

    const syncChannelPayload = updated
      ? {
          _id: updated._id,
          name: updated.name,
          slug: updated.slug,
          type: updated.type,
          visibility: updated.visibility,
          description: updated.description,
          memberCount: updated.memberCount,
          workspaceId: updated.workspaceId,
          createdBy: updated.createdBy,
        }
      : null;

    for (const user of registeredUsers) {
      const userId = user._id.toString();
      if (existingUserIds.has(userId) || !syncChannelPayload) continue;

      emitToUser(
        userId,
        SOCKET_EVENTS.CHANNEL_ADDED,
        { channel: syncChannelPayload },
        effectiveWorkspaceId,
      );
      emitToUser(
        userId,
        SOCKET_EVENTS.CHANNEL_CREATED,
        { channel: syncChannelPayload },
        effectiveWorkspaceId,
      );
      emitToUser(
        userId,
        SOCKET_EVENTS.CHANNEL_LIST_INVALIDATED,
        { workspaceId: effectiveWorkspaceId, channelId: channelId.toString(), reason: 'project_member_added' },
        effectiveWorkspaceId,
      );
      joinChannelRoom(userId, channelId.toString(), effectiveWorkspaceId);
    }

    for (const userId of existingUserIds) {
      if (desiredUserIds.has(userId)) continue;

      // Check if user is still authorized as member
      const stillAuthorized = await canAccessFlowTaskProjectChannel(
        updated || channel,
        userId,
        effectiveWorkspaceId,
      );
      if (stillAuthorized) continue;

      const { default: ReadReceipt } = await import('../readReceipts/readReceipt.model.js');
      const { default: Notification } = await import('../notifications/Notification.model.js');
      await Promise.all([
        ReadReceipt.deleteMany({ userId, channelId, workspaceId: effectiveWorkspaceId }),
        Notification.deleteMany({ recipientId: userId, channelId, workspaceId: effectiveWorkspaceId }),
      ]);

      emitToUser(
        userId,
        SOCKET_EVENTS.CHANNEL_REMOVED,
        { channelId: channelId.toString(), workspaceId: effectiveWorkspaceId, reason: 'project_member_removed' },
        effectiveWorkspaceId,
      );
      emitToUser(
        userId,
        SOCKET_EVENTS.CHANNEL_LIST_INVALIDATED,
        { workspaceId: effectiveWorkspaceId, channelId: channelId.toString(), reason: 'project_member_removed' },
        effectiveWorkspaceId,
      );
      await leaveChannelRoom(userId, channelId.toString(), effectiveWorkspaceId);
    }

    await reconcileChannelRoomAccess(channelId.toString(), effectiveWorkspaceId);

    emitToChannel(
      channelId.toString(),
      SOCKET_EVENTS.CHANNEL_MEMBERS_UPDATED,
      {
        channelId,
        memberCount: updated?.memberCount || desiredMembers.length,
      },
      effectiveWorkspaceId,
    );

    logger.info("Project channel members reconciled", {
      channelId,
      desired: desiredMembers.length,
      added: [...desiredUserIds].filter((userId) => !existingUserIds.has(userId))
        .length,
      removed: [...existingUserIds].filter((userId) => !desiredUserIds.has(userId))
        .length,
    });

    return updated;
  }

  /**
   * Convert pending project participants after a real ChatApp account signs in.
   * Stable FlowTask ID wins; normalized verified email is the fallback.
   */
  async activatePendingParticipantsForUser(chatUser, workspaceId) {
    const identityFilters = [];
    if (chatUser.flowTaskUserId) {
      identityFilters.push({ flowTaskUserId: chatUser.flowTaskUserId.toString() });
    }
    if (chatUser.emailVerified && chatUser.email) {
      identityFilters.push({ normalizedEmail: chatUser.email.trim().toLowerCase() });
    }
    if (identityFilters.length === 0) return { converted: 0 };

    const pendingFilter = {
      isActive: true,
      $or: identityFilters,
    };
    if (workspaceId) pendingFilter.workspaceId = workspaceId;
    const pending = await PendingChannelParticipant.find(pendingFilter).lean();
    if (pending.length === 0) return { converted: 0 };

    // Pending rows can outlive channels that were archived or deleted. Do not let
    // that stale cleanup work turn an otherwise valid sign-in into a 403.
    const pendingChannelIds = [...new Set(
      pending.map((item) => item.channelId.toString()),
    )];
    const activeChannels = await Channel.find({
      _id: { $in: pendingChannelIds },
      isArchived: false,
    }).select('_id workspaceId').lean();
    const activeChannelWorkspaces = new Map(
      activeChannels.map((channel) => [
        channel._id.toString(),
        channel.workspaceId.toString(),
      ]),
    );
    const activePending = pending.filter((item) =>
      activeChannelWorkspaces.get(item.channelId.toString())
        === item.workspaceId.toString(),
    );
    const stalePending = pending.filter((item) =>
      !activePending.includes(item),
    );
    if (stalePending.length > 0) {
      await PendingChannelParticipant.updateMany(
        { _id: { $in: stalePending.map((item) => item._id) } },
        { $set: { isActive: false } },
      );
    }

    const pendingFlowTaskIds = [...new Set(
      activePending.map((item) => item.flowTaskUserId).filter(Boolean),
    )];
    if (
      chatUser.flowTaskUserId &&
      pendingFlowTaskIds.some(
        (flowTaskUserId) =>
          flowTaskUserId !== chatUser.flowTaskUserId.toString(),
      )
    ) {
      throw new ConflictError(
        'Verified email matches a different pending FlowTask identity',
      );
    }
    if (!chatUser.flowTaskUserId && pendingFlowTaskIds.length > 1) {
      throw new ConflictError(
        'Verified email matches multiple pending FlowTask identities',
      );
    }
    if (!chatUser.flowTaskUserId && pendingFlowTaskIds.length === 1) {
      const linkedUser = await userRepository.linkFlowTaskIdentity(
        chatUser._id,
        pendingFlowTaskIds[0],
      );
      if (!linkedUser) {
        throw new ConflictError('Pending FlowTask identity could not be linked safely');
      }
      chatUser.flowTaskUserId = linkedUser.flowTaskUserId;
    }

    const workspaceIds = [...new Set(activePending.map((item) => item.workspaceId.toString()))];
    const activeMemberships = await WorkspaceMembership.find({
      userId: chatUser._id,
      workspaceId: { $in: workspaceIds },
      isActive: true,
    }).select('workspaceId').lean();
    const activeWorkspaceIds = new Set(
      activeMemberships.map((membership) => membership.workspaceId.toString()),
    );
    const eligiblePending = activePending.filter((item) =>
      activeWorkspaceIds.has(item.workspaceId.toString()),
    );

    const channels = new Map();
    for (const item of eligiblePending) {
      channels.set(item.channelId.toString(), item.workspaceId.toString());
    }
    const activatedChannelIds = new Set();
    const staleDuringActivationIds = new Set();
    for (const [channelId, pendingWorkspaceId] of channels) {
      try {
        await this.addMember(
          channelId,
          chatUser._id,
          CHANNEL_MEMBER_ROLES.MEMBER,
          pendingWorkspaceId,
        );
        activatedChannelIds.add(channelId);
      } catch (error) {
        const channelBecameUnavailable =
          error instanceof NotFoundError
          || (error instanceof ForbiddenError && error.message === 'Channel is archived');
        if (!channelBecameUnavailable) throw error;

        staleDuringActivationIds.add(channelId);
        logger.warn('Skipping stale pending channel during sign-in', {
          channelId,
          workspaceId: pendingWorkspaceId,
          chatUserId: chatUser._id,
          reason: error.message,
        });
      }
    }

    const convertedPending = eligiblePending.filter((item) =>
      activatedChannelIds.has(item.channelId.toString()),
    );
    const staleDuringActivation = eligiblePending.filter((item) =>
      staleDuringActivationIds.has(item.channelId.toString()),
    );
    if (staleDuringActivation.length > 0) {
      await PendingChannelParticipant.updateMany(
        { _id: { $in: staleDuringActivation.map((item) => item._id) } },
        { $set: { isActive: false } },
      );
    }

    if (convertedPending.length > 0) {
      await PendingChannelParticipant.updateMany(
        { _id: { $in: convertedPending.map((item) => item._id) } },
        {
          $set: {
            isActive: false,
            convertedToUserId: chatUser._id,
            convertedAt: new Date(),
          },
        },
      );

      for (const [channelId, pendingWorkspaceId] of channels) {
        if (!activatedChannelIds.has(channelId)) continue;
        emitToChannel(
          channelId,
          SOCKET_EVENTS.CHANNEL_MEMBERS_UPDATED,
          { channelId },
          pendingWorkspaceId,
        );
      }
    }

    logger.info("Pending FlowTask participants activated", {
      workspaceId: workspaceId || 'all-matching-workspaces',
      chatUserId: chatUser._id,
      converted: convertedPending.length,
      deferred: activePending.length - eligiblePending.length,
      stale: stalePending.length + staleDuringActivation.length,
    });
    return { converted: convertedPending.length };
  }

  /**
   * Remove a member from a channel.
   */
  async removeMember(channelId, userId, removedBy, workspaceId) {
    const channel = await channelRepository.findById(channelId, {
      workspaceId,
    });
    if (!channel) throw new NotFoundError("Channel not found");
    if (isReportingChannel(channel)) throw new ForbiddenError('Attendance reporting channels are managed by FlowTask');

    if (!channel.hasMember(userId) && !(await ChannelMember.isMember(channelId, userId))) return channel;

    // Prevent removing the last owner unless it's a system action
    if (channel.getMemberRole(userId) === CHANNEL_MEMBER_ROLES.OWNER) {
      const owners = channel.members.filter(
        (m) => m.role === CHANNEL_MEMBER_ROLES.OWNER,
      );
      if (owners.length <= 1 && removedBy !== "system") {
        throw new ForbiddenError("Cannot remove the last channel owner");
      }
    }

    const updated = await channelRepository.removeMember(
      channelId,
      userId,
      channel.workspaceId,
    );

    const effectiveWsId = channel.workspaceId?.toString();
    leaveChannelRoom(userId.toString(), channelId.toString(), effectiveWsId);

    emitToUser(
      userId.toString(),
      SOCKET_EVENTS.CHANNEL_REMOVED,
      { channelId: channelId.toString(), workspaceId: effectiveWsId },
      effectiveWsId,
    );
    emitToChannel(
      channelId.toString(),
      SOCKET_EVENTS.MEMBER_LEFT,
      { channelId: channelId.toString(), userId: userId.toString() },
      effectiveWsId,
    );
    emitToChannel(
      channelId.toString(),
      SOCKET_EVENTS.CHANNEL_MEMBERS_UPDATED,
      { channelId: channelId.toString(), memberCount: updated.memberCount },
      effectiveWsId,
    );

    const removedUser = await userRepository.findById(userId);
    auditLogService.logMemberRemoved(
      channelId,
      channel.name,
      userId,
      removedUser?.name || 'Member',
      effectiveWsId,
      'manual',
    );

    // Persist channel remove notification
    if (userId.toString() !== removedBy?.toString()) {
      import("../notifications/notification.service.js").then(
        async ({ default: notificationService }) => {
          let removerName = "System";
          if (removedBy && removedBy !== "system") {
            const remover = await userRepository.findById(removedBy);
            if (remover) removerName = remover.name;
          }
          notificationService
            .createChannelRemoveNotification({
              workspaceId: channel.workspaceId,
              recipientId: userId,
              channelId: channel._id,
              channelName: channel.name,
              removerName,
              removerId: removedBy === "system" ? null : removedBy,
            })
            .catch(() => {});
        },
      );
    }

    return updated;
  }

  // ──────────────────── Channel Updates ─────────────────────────────────────

  /**
   * Update channel details (name, description, topic, visibility).
   */
  async updateChannel(channelId, updates, userId, workspaceId) {
    const channel = await channelRepository.findById(channelId, {
      workspaceId,
    });
    if (!channel || channel.archivedReason === "project_deleted") throw new NotFoundError("Channel not found");
    if (isReportingChannel(channel)) throw new ForbiddenError('Attendance reporting channels are managed by FlowTask');
    if (isFlowTaskProjectChannel(channel) && updates.visibility !== undefined && updates.visibility !== CHANNEL_VISIBILITY.PRIVATE) {
      throw new ForbiddenError('FlowTask project channels must remain private');
    }
    if (channel.recipientOnly && updates.visibility !== undefined && updates.visibility !== CHANNEL_VISIBILITY.PRIVATE) {
      throw new ForbiddenError('Recipient conversations must remain private');
    }
    if (channel.isArchived && updates.isArchived !== false) {
      throw new ForbiddenError("Channel is archived");
    }

    // System-managed channel protection
    if (channel.systemManaged && userId !== null) {
      if (updates.name && !channel.adminOverrides?.allowRename) {
        throw new ForbiddenError(
          "Cannot rename a system-managed channel. Enable admin override first.",
        );
      }
      if (updates.slug && !channel.adminOverrides?.allowRename) {
        throw new ForbiddenError(
          "Cannot change the slug of a system-managed channel.",
        );
      }
      if (updates.visibility !== undefined) {
        throw new ForbiddenError(
          "Cannot change visibility of a system-managed channel.",
        );
      }
      if (updates.adminOverrides !== undefined) {
        throw new ForbiddenError(
          "Only system actions can modify admin overrides on system-managed channels.",
        );
      }
    }

    const allowed = {};
    if (channel.recipientOnly && updates.name !== undefined) allowed.nameFromMembers = false;
    if (updates.name !== undefined) {
      allowed.name = this.isCustomChannel(channel)
        ? (slugify(updates.name) || sanitizeHtml(updates.name))
        : sanitizeHtml(updates.name);
    }
    if (updates.slug !== undefined) {
      allowed.slug = updates.slug;
    }
    if (updates.description !== undefined) {
      allowed.description = sanitizeHtml(updates.description);
    }
    if (updates.topic !== undefined) {
      allowed.topic = sanitizeHtml(updates.topic);
    }
    if (updates.visibility !== undefined) {
      const normalizedVisibility = updates.visibility?.toLowerCase?.();
      if (
        normalizedVisibility === CHANNEL_VISIBILITY.PUBLIC ||
        normalizedVisibility === CHANNEL_VISIBILITY.PRIVATE
      ) {
        allowed.visibility = normalizedVisibility;
        if (this.isCustomChannel(channel)) {
          allowed.type =
            normalizedVisibility === CHANNEL_VISIBILITY.PUBLIC
              ? CHANNEL_TYPES.PUBLIC
              : CHANNEL_TYPES.PRIVATE;
        }
      }
    }
    if (updates.adminOverrides !== undefined) {
      allowed.adminOverrides = updates.adminOverrides;
    }
    if (updates.departmentRef !== undefined) {
      allowed.departmentRef = updates.departmentRef;
    }
    if (updates.isArchived !== undefined) {
      allowed.isArchived = updates.isArchived;
      if (!updates.isArchived) {
        allowed.archivedAt = null;
        allowed.archivedBy = null;
      }
    }
    if (updates.flowTaskMetadata !== undefined && userId === null) {
      allowed.flowTaskMetadata = updates.flowTaskMetadata;
    }
    if (updates.allowAllMembersEditCanvas !== undefined) {
      allowed.allowAllMembersEditCanvas = Boolean(updates.allowAllMembersEditCanvas);
    }

    // Detect visibility change for workspace-wide broadcast
    const visibilityChanged =
      allowed.visibility !== undefined &&
      allowed.visibility !== channel.visibility;

    const updated = await channelRepository.update(
      channelId,
      allowed,
      workspaceId,
    );

    const socketPayload = {
      channelId,
      updates: allowed,
      updatedBy: userId,
    };

    // Always notify channel members
    emitToChannel(
      channelId.toString(),
      SOCKET_EVENTS.CHANNEL_UPDATED,
      socketPayload,
      channel.workspaceId?.toString(),
    );

    // When visibility changes, broadcast to the entire workspace so non-members
    // also update their channel lists (e.g., channel directory, search results).
    if (visibilityChanged) {
      const wsId = channel.workspaceId?.toString() || workspaceId;
      if (wsId) {
        emitToWorkspace(wsId, SOCKET_EVENTS.CHANNEL_UPDATED, socketPayload);
      }
    }

    return updated;
  }

  /**
   * Archive a channel.
   */
  async archiveChannel(channelId, userId, workspaceId, reason = "") {
    const channel = await channelRepository.findById(channelId, {
      workspaceId,
    });
    if (!channel) throw new NotFoundError("Channel not found");
    if (isReportingChannel(channel)) throw new ForbiddenError('Attendance reporting channels are managed by FlowTask');

    if (channel.type === CHANNEL_TYPES.SYSTEM) {
      throw new ForbiddenError("Cannot archive system channels");
    }

    // System-managed channel protection
    if (
      channel.systemManaged &&
      userId !== "system" &&
      !channel.adminOverrides?.allowArchive
    ) {
      throw new ForbiddenError(
        "Cannot archive a system-managed channel. Enable admin override first.",
      );
    }

    const archiveReason = channel.archivedReason === "project_deleted" ? "project_deleted" : reason;
    const updated = await channelRepository.archive(channelId, archiveReason, workspaceId);

    emitToChannel(
      channelId.toString(),
      SOCKET_EVENTS.CHANNEL_UPDATED,
      {
        channelId,
        updates: { isArchived: true },
        archivedBy: userId,
      },
      channel.workspaceId?.toString(),
    );

    logger.info("Channel archived", { channelId, archivedBy: userId });
    return updated;
  }

  /**
   * Determine if a channel is a custom workspace channel (not sourced from FlowTask or system).
   */
  isCustomChannel(channel) {
    if (!channel) return false;
    if (channel.systemManaged) return false;
    if (channel.flowTaskRef && (channel.flowTaskRef.entityType || channel.flowTaskRef.entityId)) return false;
    if (['project', 'department', 'team', 'system'].includes(channel.type)) return false;
    if (channel.type === 'dm' || channel.type === 'self' || channel.recipientOnly) return false;
    if (channel.slug && typeof channel.slug === 'string' && channel.slug.startsWith('flowtask-')) return false;
    return true;
  }

  /**
   * Delete a custom workspace channel.
   * Removes channel, memberships, pins, related records, and notifies former members.
   */
  async deleteChannel(channelId, actorId, actorName, workspaceId) {
    const channel = await channelRepository.findById(channelId, { workspaceId });
    if (!channel) {
      throw new NotFoundError("Channel not found");
    }

    if (!this.isCustomChannel(channel)) {
      throw new ForbiddenError(
        "Only custom workspace channels can be deleted. FlowTask-managed and system channels cannot be deleted.",
      );
    }

    const effectiveWsId = channel.workspaceId?.toString() || workspaceId?.toString();

    // Collect all former member user IDs before deleting memberships
    const memberIds = await ChannelMember.getMemberIds(channelId);
    const embeddedMemberIds = (channel.members || []).map((m) => m.userId.toString());
    const allFormerMemberIds = [...new Set([...memberIds, ...embeddedMemberIds])];

    // Clean up channel document, memberships, and pins in repository
    await channelRepository.deleteChannel(channelId, effectiveWsId);

    // Clean up related associations across data models
    try {
      const [
        { default: Category },
        { default: UserFavorite },
        { default: Draft },
        { default: Message },
        { default: Thread },
        { default: MessageReaction },
        { default: SavedMessage },
        { default: ScheduledMessage },
        { default: ReadReceipt },
        { default: Notification },
      ] = await Promise.all([
        import("../categories/Category.model.js"),
        import("../favorites/UserFavorite.model.js"),
        import("../drafts/Draft.model.js"),
        import("../messages/Message.model.js"),
        import("../threads/Thread.model.js"),
        import("../messages/MessageReaction.model.js"),
        import("../messages/SavedMessage.model.js"),
        import("../messages/ScheduledMessage.model.js"),
        import("../readReceipts/readReceipt.model.js"),
        import("../notifications/Notification.model.js"),
      ]);

      await Promise.allSettled([
        Category.updateMany({ workspaceId: effectiveWsId, channelIds: channelId }, { $pull: { channelIds: channelId } }),
        UserFavorite.deleteMany({ workspaceId: effectiveWsId, targetId: channelId }),
        PendingChannelParticipant.deleteMany({ channelId }),
        Draft.deleteMany({ channelId, workspaceId: effectiveWsId }),
        Message.deleteMany({ channelId, workspaceId: effectiveWsId }),
        Thread.deleteMany({ channelId, workspaceId: effectiveWsId }),
        MessageReaction.deleteMany({ channelId }),
        SavedMessage.deleteMany({ channelId }),
        ScheduledMessage.deleteMany({ channelId, workspaceId: effectiveWsId }),
        ReadReceipt.deleteMany({ channelId, workspaceId: effectiveWsId }),
        Notification.deleteMany({ channelId, workspaceId: effectiveWsId }),
      ]);
    } catch (cleanupErr) {
      logger.warn("Secondary channel cleanup error (non-fatal)", { channelId, error: cleanupErr.message });
    }

    // Notify all former members so views update immediately
    for (const memberId of allFormerMemberIds) {
      emitToUser(
        memberId,
        SOCKET_EVENTS.CHANNEL_REMOVED,
        { channelId: channelId.toString(), workspaceId: effectiveWsId },
        effectiveWsId,
      );
      emitToUser(
        memberId,
        SOCKET_EVENTS.CHANNEL_DELETED,
        { channelId: channelId.toString(), workspaceId: effectiveWsId },
        effectiveWsId,
      );
      leaveChannelRoom(memberId, channelId.toString(), effectiveWsId);
    }

    // Broadcast to workspace
    emitToWorkspace(effectiveWsId, SOCKET_EVENTS.CHANNEL_DELETED, {
      channelId: channelId.toString(),
      workspaceId: effectiveWsId,
    });
    emitToWorkspace(effectiveWsId, SOCKET_EVENTS.CHANNEL_REMOVED, {
      channelId: channelId.toString(),
      workspaceId: effectiveWsId,
    });

    // Record audit log entry
    auditLogService.logChannelDeleted(
      channelId,
      channel.name,
      actorId,
      actorName,
      effectiveWsId,
    );

    logger.info("Custom channel deleted", { channelId, deletedBy: actorId, workspaceId: effectiveWsId });
    return true;
  }

  /**
   * Search channels by name.
   */
  async searchChannels(query, userId, workspaceId) {
    const channels = await channelRepository.search(query, userId, 20, workspaceId);
    const membership = await WorkspaceMembership.findOne({ userId, workspaceId, isActive: true }).lean();
    const authorized = channels.filter(channel => !isReportingChannel(channel) || hasReportingAccess(channel, membership));
    return this._decorateDMChannels(authorized, userId, workspaceId);
  }

  // ──────────────────── Channel Members ─────────────────────────────────────

  /**
   * Get persisted members for a channel from the ChatApp database.
   * Project channels are reconciled from FlowTask, but the database remains the
   * runtime source of truth for refresh-safe rendering.
   */
  async getAggregatedMembers(channelId, token, workspaceId) {
    const channel = await channelRepository.findById(channelId, {
      workspaceId,
    });
    if (!channel) throw new NotFoundError("Channel not found");

    const effectiveWorkspaceId = channel.workspaceId?.toString() || workspaceId;
    const creatorIdStr = channel.createdBy?._id?.toString() || channel.createdBy?.toString() || null;

    const [members, pendingParticipants] = await Promise.all([
      channelRepository.listActiveMembers(channelId, {
        workspaceId: effectiveWorkspaceId,
      }),
      PendingChannelParticipant.find({
        channelId,
        workspaceId: effectiveWorkspaceId,
        isActive: true,
      }).lean(),
    ]);

    // ChatUser is a global identity and its `role` must never decide how a
    // person is represented inside a workspace. Resolve the exact active
    // workspace membership once for the channel's persisted users so the
    // channel panel, profile, and server authorization all see the same role.
    const memberUserIds = members
      .map((member) => member.userId?._id || member.userId)
      .filter(Boolean);
    const workspaceMemberships = memberUserIds.length > 0
      ? await WorkspaceMembership.find({
          workspaceId: effectiveWorkspaceId,
          userId: { $in: memberUserIds },
          isActive: true,
        }).select('userId role flowTaskAccess.role').lean()
      : [];
    const membershipByUserId = new Map(
      workspaceMemberships.map((membership) => [
        membership.userId.toString(),
        membership,
      ]),
    );

    // Determine the single authoritative channel Host:
    // 1. The original channel creator (if still an active member)
    // 2. Otherwise, the earliest active member with role === 'owner'
    let hostUserId = null;
    if (
      creatorIdStr &&
      members.some((m) => (m.userId?._id || m.userId)?.toString() === creatorIdStr)
    ) {
      hostUserId = creatorIdStr;
    } else {
      const owners = members
        .filter((m) => m.userId && m.role === CHANNEL_MEMBER_ROLES.OWNER)
        .sort((a, b) => new Date(a.joinedAt || 0) - new Date(b.joinedAt || 0));
      if (owners.length > 0) {
        hostUserId = (owners[0].userId?._id || owners[0].userId).toString();
      }
    }

    const activeMembers = members
      .map((member) => {
        const user = member.userId;
        if (!user) return null;

        const membership = membershipByUserId.get(user._id.toString());

        return {
          _id: user._id,
          flowTaskUserId: user.flowTaskUserId,
          name: user.name,
          email: user.email,
          avatar: user.avatar,
          // Deliberately no ChatUser.role fallback: a global identity role is
          // not valid workspace authorization or workspace member metadata.
          role: membership?.role || null,
          workspaceRole: membership?.role || null,
          flowTaskRole: membership?.flowTaskAccess?.role || null,
          onlineStatus: user.onlineStatus || "offline",
          isActive: user.isActive !== false,
          registrationStatus: "active",
          source: ["channel"],
          channelRole: member.role,
          isHost: Boolean(hostUserId && user._id.toString() === hostUserId),
          joinedAt: member.joinedAt,
        };
      })
      .filter(Boolean);

    const pendingMembers = pendingParticipants.map((participant) => ({
      _id: `pending:${participant.flowTaskUserId}`,
      flowTaskUserId: participant.flowTaskUserId,
      name: participant.name,
      email: participant.normalizedEmail,
      avatar: participant.avatar,
      role: participant.role,
      onlineStatus: "offline",
      isActive: false,
      registrationStatus: "faded",
      source: participant.sources,
      channelRole: "participant",
      joinedAt: participant.createdAt,
    }));

    return [...activeMembers, ...pendingMembers]
      .sort((a, b) => {
      // Channel host first, then online status, then alphabetical
      if (Boolean(a.isHost) !== Boolean(b.isHost)) return a.isHost ? -1 : 1;
      // Online first, then alphabetical
      const onlineOrder = { online: 0, away: 1, dnd: 2, offline: 3 };
      const aOrder = onlineOrder[a.onlineStatus] ?? 3;
      const bOrder = onlineOrder[b.onlineStatus] ?? 3;
      if (aOrder !== bOrder) return aOrder - bOrder;
      return (a.name || "").localeCompare(b.name || "");
    });
  }

  async getAIDMChannel(userId, workspaceId) {
    return Channel.findOne({
      workspaceId,
      slug: `ai-${userId}`,
    });
  }

  async createAIDMChannel(userId, workspaceId) {
    const slug = `ai-${userId}`;
    const channel = await Channel.findOneAndUpdate(
      { workspaceId, slug },
      {
        $setOnInsert: {
          name: "ChatBot",
          slug,
          type: "dm",
          isAI: true,
          members: [{ userId }],
          memberCount: 1,
          workspaceId,
        }
      },
      { upsert: true, new: true }
    );

    return channel;
  }

  // ──────────────────── Pin / Star ─────────────────────────────────────────

  /**
   * Toggle pin state for a channel (per-user).
   */
  async togglePinChannel(userId, channelId, workspaceId) {
    const channel = await channelRepository.findById(channelId, { workspaceId });
    if (!channel) throw new NotFoundError('Channel not found');

    const result = await ChannelPin.togglePin(userId, channelId, workspaceId);

    // Emit to the user so other tabs update
    emitToUser(userId.toString(), SOCKET_EVENTS.CHANNEL_UPDATED, {
      channelId: channelId.toString(),
      updates: { isPinned: result.isPinned },
    }, workspaceId?.toString());

    return result;
  }

  /**
   * Toggle star state for a channel (per-user).
   */
  async toggleStarChannel(userId, channelId, workspaceId) {
    const channel = await channelRepository.findById(channelId, { workspaceId });
    if (!channel) throw new NotFoundError('Channel not found');

    const result = await ChannelPin.toggleStar(userId, channelId, workspaceId);

    // Keep the favorites system (UserFavorite) in sync so the web app's
    // favorites-driven star UI reflects mobile changes in real time.
    try {
      const targetType =
        channel.visibility === 'private' || channel.type === 'private'
          ? 'private_channel'
          : channel.type === 'project'
            ? 'project'
            : channel.type === 'dm'
              ? 'dm'
              : 'channel';
      await favoritesService.syncChannelFavorite(
        userId,
        workspaceId,
        channelId,
        targetType,
        result.isStarred,
      );
    } catch (err) {
      logger.warn('[Channel] Failed to sync channel favorite:', err?.message || err);
    }

    emitToUser(userId.toString(), SOCKET_EVENTS.CHANNEL_UPDATED, {
      channelId: channelId.toString(),
      updates: { isStarred: result.isStarred },
    }, workspaceId?.toString());

    return result;
  }
}
export default new ChannelService();
