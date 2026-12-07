// Collapse the live notes card once the matching completion summary is available,
// and ensure an active huddle has a single timeline card when the start message
// has not yet arrived in the message store.
const isServerId = id => /^[a-f\d]{24}$/i.test(String(id || ''));

function compareTimelineMessages(a, b) {
  const aId = String(a?._id || '');
  const bId = String(b?._id || '');
  if (isServerId(aId) && isServerId(bId)) return aId.toLowerCase().localeCompare(bId.toLowerCase());
  const aTime = Date.parse(a?.createdAt);
  const bTime = Date.parse(b?.createdAt);
  return Number.isFinite(aTime) && Number.isFinite(bTime) ? aTime - bTime : 0;
}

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
      baseMessages = [...messages, syntheticCallMessage]
        .map((message, index) => ({ message, index }))
        .sort((a, b) => compareTimelineMessages(a.message, b.message) || a.index - b.index)
        .map(entry => entry.message);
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
