import mongoose from 'mongoose';
import Huddle from './Huddle.model.js';
import Channel from '../channels/Channel.model.js';
import ChannelMember from '../channels/ChannelMember.model.js';
import ChatUser from '../users/ChatUser.model.js';
import Message from '../messages/Message.model.js';
import channelService from '../channels/channel.service.js';
import {
  CHANNEL_MEMBER_ROLES,
  CHANNEL_TYPES,
  CHANNEL_VISIBILITY,
  SOCKET_EVENTS,
} from '../../config/constants.js';
import { emitToChannel, emitToUser, joinChannelRoom } from '../../sockets/socketManager.js';
import { messageSocketPayload } from '../../utils/socketPayload.js';
import logger from '../../utils/logger.js';

const perHuddleQueue = new Map();

function serializeByHuddle(huddleId, task) {
  const key = String(huddleId);
  const previous = perHuddleQueue.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  perHuddleQueue.set(key, next);
  next.finally(() => {
    if (perHuddleQueue.get(key) === next) {
      perHuddleQueue.delete(key);
    }
  });
  return next;
}

function uniqueStringIds(ids) {
  return [...new Set((ids || []).filter(Boolean).map((id) => String(id)))];
}

function buildGroupChannelPayload(channel) {
  const raw = channel.toObject ? channel.toObject() : channel;
  return {
    _id: String(raw._id),
    name: raw.name,
    slug: raw.slug,
    type: raw.type,
    visibility: raw.visibility,
    dmParticipants: (raw.dmParticipants || []).map((id) => String(id)),
    nameFromMembers: raw.nameFromMembers === true,
    huddleId: raw.huddleId ? String(raw.huddleId) : null,
    members: raw.members || [],
    memberCount: raw.memberCount ?? (raw.members?.length || 0),
    workspaceId: String(raw.workspaceId),
    createdBy: raw.createdBy ? String(raw.createdBy) : null,
    lastMessageAt: raw.lastMessageAt || null,
    lastMessagePreview: raw.lastMessagePreview || null,
  };
}

export function createHuddleGroupChatService({
  HuddleModel = Huddle,
  ChannelModel = Channel,
  ChannelMemberModel = ChannelMember,
  UserModel = ChatUser,
  MessageModel = Message,
  decorateDMChannels = (channels, userId, wsId) => channelService._decorateDMChannels(channels, userId, wsId),
  emitUser = emitToUser,
  emitChannel = emitToChannel,
  joinRoom = joinChannelRoom,
  serializeMessage = messageSocketPayload,
  now = () => new Date(),
} = {}) {
  async function syncMembershipAndNotify({ groupChannel, workspaceId, huddle, joiningUserId, isNewGroup }) {
    const wsId = String(workspaceId);
    const groupId = String(groupChannel._id);
    const joinId = String(joiningUserId);
    const existingIds = uniqueStringIds([
      ...(groupChannel.dmParticipants || []),
      ...(groupChannel.members || []).map((m) => m.userId?._id || m.userId),
    ]);

    if (isNewGroup) {
      await Promise.all(
        existingIds.map((uid) =>
          ChannelMemberModel.addMember(
            groupId,
            uid,
            wsId,
            uid === String(huddle.startedBy) ? CHANNEL_MEMBER_ROLES.OWNER : CHANNEL_MEMBER_ROLES.MEMBER,
          ),
        ),
      );

      const joinUser = await UserModel.findById(joinId).select('name avatar').lean();
      const createdAt = now();
      const systemMessageId = new mongoose.Types.ObjectId();
      await MessageModel.updateOne(
        { _id: systemMessageId },
        {
          $setOnInsert: {
            workspaceId,
            channelId: groupChannel._id,
            authorId: joiningUserId,
            senderSnapshot: {
              name: joinUser?.name || 'Huddle',
              avatar: joinUser?.avatar || null,
            },
            contentType: 'system',
            content: `${joinUser?.name || 'A teammate'} joined the call — group chat created`,
            createdAt,
            updatedAt: createdAt,
          },
        },
        { upsert: true, timestamps: false },
      );

      const preview = 'Group chat created from huddle';
      await ChannelModel.updateOne(
        { _id: groupChannel._id, workspaceId },
        { $set: { lastMessageAt: createdAt, lastMessagePreview: preview } },
      );
      groupChannel.lastMessageAt = createdAt;
      groupChannel.lastMessagePreview = preview;

      const basePayload = buildGroupChannelPayload(groupChannel);
      for (const uid of existingIds) {
        joinRoom(uid, groupId, wsId);
        const decorated = await decorateDMChannels([basePayload], uid, wsId);
        emitUser(uid, SOCKET_EVENTS.CHANNEL_ADDED, { channel: decorated?.[0] || basePayload }, wsId);
      }

      const savedMessage = await MessageModel.findById(systemMessageId).lean();
      if (savedMessage) {
        emitChannel(groupId, SOCKET_EVENTS.MESSAGE_CREATE, { message: serializeMessage(savedMessage) }, wsId);
      }

      return { created: true, added: false, groupChannel };
    }

    // Existing group chat: check if joining user is already a member (idempotency)
    const alreadyParticipant = existingIds.includes(joinId)
      && (groupChannel.members || []).some((m) => String(m.userId?._id || m.userId) === joinId);

    if (alreadyParticipant) {
      joinRoom(joinId, groupId, wsId);
      return { created: false, added: false, groupChannel };
    }

    const updatedIds = uniqueStringIds([...existingIds, joinId]);
    const users = await UserModel.find({ _id: { $in: updatedIds } }).select('_id name avatar').lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));
    const updatedName = updatedIds
      .map((uid) => byId.get(uid)?.name)
      .filter(Boolean)
      .join(', ')
      .slice(0, 80) || groupChannel.name;

    await ChannelModel.updateOne(
      { _id: groupChannel._id, workspaceId },
      {
        $addToSet: { dmParticipants: joinId },
        $set: { name: updatedName, memberCount: updatedIds.length },
      },
    );
    await ChannelModel.updateOne(
      { _id: groupChannel._id, workspaceId, 'members.userId': { $ne: joinId } },
      {
        $push: {
          members: {
            userId: joinId,
            role: CHANNEL_MEMBER_ROLES.MEMBER,
            joinedAt: now(),
          },
        },
        $set: { memberCount: updatedIds.length },
      },
    );
    await ChannelMemberModel.addMember(groupId, joinId, wsId, CHANNEL_MEMBER_ROLES.MEMBER);

    const refreshed = await ChannelModel.findOne({ _id: groupChannel._id, workspaceId }).lean();
    const updatedChannel = refreshed || {
      ...(groupChannel.toObject ? groupChannel.toObject() : groupChannel),
      dmParticipants: updatedIds,
      memberCount: updatedIds.length,
      name: updatedName,
    };

    const joinUser = byId.get(joinId) || await UserModel.findById(joinId).select('name avatar').lean();
    const joinTime = now();
    const joinMsgId = new mongoose.Types.ObjectId();
    await MessageModel.updateOne(
      { _id: joinMsgId },
      {
        $setOnInsert: {
          workspaceId,
          channelId: groupChannel._id,
          authorId: joiningUserId,
          senderSnapshot: {
            name: joinUser?.name || 'Huddle',
            avatar: joinUser?.avatar || null,
          },
          contentType: 'system',
          content: `${joinUser?.name || 'A teammate'} joined the huddle`,
          createdAt: joinTime,
          updatedAt: joinTime,
        },
      },
      { upsert: true, timestamps: false },
    );
    await ChannelModel.updateOne(
      { _id: groupChannel._id, workspaceId },
      { $set: { lastMessageAt: joinTime, lastMessagePreview: `${joinUser?.name || 'Teammate'} joined the huddle` } },
    );
    updatedChannel.lastMessageAt = joinTime;

    const basePayload = buildGroupChannelPayload(updatedChannel);
    joinRoom(joinId, groupId, wsId);
    const decoratedForNew = await decorateDMChannels([basePayload], joinId, wsId);
    emitUser(joinId, SOCKET_EVENTS.CHANNEL_ADDED, { channel: decoratedForNew?.[0] || basePayload }, wsId);

    for (const uid of existingIds) {
      if (uid === joinId) continue;
      const decorated = await decorateDMChannels([basePayload], uid, wsId);
      const item = decorated?.[0] || basePayload;
      emitUser(uid, SOCKET_EVENTS.CHANNEL_UPDATED, {
        channelId: groupId,
        updates: {
          dmParticipants: item.dmParticipants,
          dmParticipantNames: item.dmParticipantNames,
          participants: item.participants,
          members: item.members,
          memberCount: item.memberCount,
          name: item.name,
          lastMessageAt: item.lastMessageAt,
        },
      }, wsId);
    }

    const savedJoinMsg = await MessageModel.findById(joinMsgId).lean();
    if (savedJoinMsg) {
      emitChannel(groupId, SOCKET_EVENTS.MESSAGE_CREATE, { message: serializeMessage(savedJoinMsg) }, wsId);
    }

    return { created: false, added: true, groupChannel: updatedChannel };
  }

  async function ensureGroupChatForHuddleJoin({ workspaceId, channelId, huddleId, joiningUserId }) {
    if (!workspaceId || !channelId || !huddleId || !joiningUserId) return null;

    return serializeByHuddle(huddleId, async () => {
      const channel = await ChannelModel.findOne({ _id: channelId, workspaceId })
        .select('type dmParticipants workspaceId isArchived')
        .lean();

      // Only convert ongoing 1-to-1 DM calls into a separate group chat.
      if (!channel || channel.isArchived || channel.type !== CHANNEL_TYPES.DM) return null;
      const baseParticipants = uniqueStringIds(channel.dmParticipants);
      if (baseParticipants.length !== 2) return null;

      const huddle = await HuddleModel.findOne({ _id: huddleId, workspaceId })
        .select('_id workspaceId channelId startedBy groupChannelId attendees status')
        .lean();
      if (!huddle || huddle.status !== 'active') return null;

      const joinId = String(joiningUserId);
      // Clear accepted pending invite for this user.
      await HuddleModel.updateOne(
        { _id: huddle._id },
        { $pull: { pendingInvites: { userId: joiningUserId } } },
      ).catch(() => {});

      let existingGroupId = huddle.groupChannelId;
      if (!existingGroupId) {
        const byHuddle = await ChannelModel.findOne({ workspaceId, huddleId: huddle._id }).lean();
        if (byHuddle) {
          existingGroupId = byHuddle._id;
          await HuddleModel.updateOne(
            { _id: huddle._id, groupChannelId: null },
            { $set: { groupChannelId: byHuddle._id } },
          );
        }
      }

      if (existingGroupId) {
        const existingGroup = await ChannelModel.findOne({ _id: existingGroupId, workspaceId }).lean();
        if (existingGroup) {
          return syncMembershipAndNotify({
            groupChannel: existingGroup,
            workspaceId,
            huddle,
            joiningUserId,
            isNewGroup: false,
          });
        }
      }

      // If only the original 2 DM participants have joined so far, do NOT create a group chat.
      if (baseParticipants.includes(joinId)) {
        return null;
      }

      const participantIds = uniqueStringIds([...baseParticipants, joinId]);
      const users = await UserModel.find({ _id: { $in: participantIds } }).select('_id name').lean();
      const byId = new Map(users.map((u) => [String(u._id), u.name]));
      const groupName = participantIds.map((uid) => byId.get(uid)).filter(Boolean).join(', ').slice(0, 80) || 'Group Huddle';
      const slug = `huddle-dm-${String(huddle._id)}`;
      const members = participantIds.map((uid) => ({
        userId: uid,
        role: uid === String(huddle.startedBy) ? CHANNEL_MEMBER_ROLES.OWNER : CHANNEL_MEMBER_ROLES.MEMBER,
      }));

      let createdGroup = null;
      try {
        createdGroup = await ChannelModel.create({
          name: groupName,
          slug,
          type: CHANNEL_TYPES.DM,
          visibility: CHANNEL_VISIBILITY.PRIVATE,
          dmParticipants: participantIds,
          dmKey: null,
          nameFromMembers: true,
          huddleId: huddle._id,
          members,
          memberCount: members.length,
          workspaceId,
          createdBy: huddle.startedBy || joiningUserId,
          lastMessageAt: now(),
        });
      } catch (error) {
        if (error?.code === 11000) {
          const winner = await ChannelModel.findOne({ workspaceId, huddleId: huddle._id }).lean();
          if (winner) {
            await HuddleModel.updateOne(
              { _id: huddle._id, groupChannelId: null },
              { $set: { groupChannelId: winner._id } },
            );
            return syncMembershipAndNotify({
              groupChannel: winner,
              workspaceId,
              huddle,
              joiningUserId,
              isNewGroup: false,
            });
          }
        }
        logger.error('Failed to create huddle group chat', {
          huddleId: String(huddle._id),
          workspaceId: String(workspaceId),
          error: error.message,
        });
        throw error;
      }

      const linked = await HuddleModel.findOneAndUpdate(
        { _id: huddle._id, groupChannelId: null },
        { $set: { groupChannelId: createdGroup._id } },
        { returnDocument: 'after' },
      ).lean();

      if (!linked) {
        // Another replica linked a group first; clean up our unreferenced channel if different.
        const currentHuddle = await HuddleModel.findById(huddle._id).select('groupChannelId').lean();
        if (currentHuddle?.groupChannelId && String(currentHuddle.groupChannelId) !== String(createdGroup._id)) {
          await ChannelModel.deleteOne({ _id: createdGroup._id }).catch(() => {});
          const winner = await ChannelModel.findOne({ _id: currentHuddle.groupChannelId, workspaceId }).lean();
          if (winner) {
            return syncMembershipAndNotify({
              groupChannel: winner,
              workspaceId,
              huddle,
              joiningUserId,
              isNewGroup: false,
            });
          }
        }
      }

      return syncMembershipAndNotify({
        groupChannel: createdGroup,
        workspaceId,
        huddle,
        joiningUserId,
        isNewGroup: true,
      });
    });
  }

  return { ensureGroupChatForHuddleJoin };
}

export default createHuddleGroupChatService();
