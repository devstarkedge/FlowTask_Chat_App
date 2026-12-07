import { orderMessageRecords } from '../../../utils/messageTimeline';

// Collapse the live notes card once the matching completion summary is available,
// and ensure an active huddle has a single timeline card when the start message
// has not yet arrived in the paginated message cache.
export function getHuddleTimeline(messages, unreadBoundary, activeHuddleState) {
  let baseMessages = messages;
  const activeHuddle = activeHuddleState?.huddle;
  const activeParticipantCount = activeHuddleState?.participants?.length ?? 0;
  if (activeHuddle?._id && activeParticipantCount > 0) {
    const activeId = String(activeHuddle._id);
    const hasCallCard = messages.some(
      message =>
        message.huddleMeta?.kind !== 'notes' &&
        (String(message._id) === activeId || String(message.huddleMeta?.huddleId || '') === activeId)
    );
    if (!hasCallCard) {
      const syntheticCallMessage = {
        _id: activeId,
        channelId: activeHuddle.channelId,
        authorId: activeHuddle.startedBy,
        contentType: 'system',
        content: 'Ongoing Call',
        createdAt: activeHuddle.startedAt || new Date().toISOString(),
        huddleMeta: {
          kind: 'active',
          huddleId: activeId,
          startedAt: activeHuddle.startedAt,
          endedAt: null,
          callType: activeHuddle.callType || 'audio',
          attendees: [],
        },
      };
      baseMessages = orderMessageRecords([...messages, syntheticCallMessage]);
    }
  }

  const completed=new Set(baseMessages.filter(message=>message.huddleMeta?.kind!=='notes' && message.huddleMeta?.endedAt && message.huddleMeta?.huddleId).map(message=>String(message.huddleMeta.huddleId)));
  const visible=baseMessages.filter(message=>!(message.huddleMeta?.kind==='notes' && completed.has(String(message.huddleMeta.huddleId))));
  if(visible.length===baseMessages.length)return {messages:baseMessages,unreadBoundary};
  const visibleIds=new Set(visible.map(message=>message._id));
  let boundary=unreadBoundary;
  if(unreadBoundary && !visibleIds.has(unreadBoundary)) {
    const index=baseMessages.findIndex(message=>message._id===unreadBoundary);
    for(let i=index-1;i>=0;i--)if(visibleIds.has(baseMessages[i]._id)){boundary=baseMessages[i]._id;break;}
  }
  return {messages:visible,unreadBoundary:boundary};
}
