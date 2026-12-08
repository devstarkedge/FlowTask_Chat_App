// Presentation groups people; transports must keep the original device sessions.
export function huddlePeople(participants=[],localSessionId) {
  const groups=new Map();
  const rank=p=>p.id===localSessionId?100:(p.connection==='connected'?10:0)+(p.cameraOn?3:0)+(p.audioReady?2:0);
  for(const participant of participants || []) {
    const key=participant.userId?String(participant.userId):participant.id;
    const group=groups.get(key) || [];
    group.push(participant);groups.set(key,group);
  }
  return [...groups.values()].map(group=>{
    const representative=group.reduce((best,p)=>rank(p)>=rank(best)?p:best);
    return {...representative,handRaised:group.some(p=>p.handRaised)};
  });
}

function normalizeUserId(value) {
  if (!value) return null;
  const raw = typeof value === 'object' ? (value._id ?? value.id ?? null) : value;
  if (!raw) return null;
  const str = String(raw).trim();
  return str || null;
}

export function getHuddleHostId(huddle) {
  return normalizeUserId(huddle?.hostId) ?? normalizeUserId(huddle?.startedBy);
}

export function isHuddleHostParticipant(participant, huddle) {
  const hostId = getHuddleHostId(huddle);
  if (!hostId || !participant) return false;
  const participantUserId = normalizeUserId(participant.userId);
  return Boolean(participantUserId && participantUserId === hostId);
}

export function formatHuddleParticipantsText(participants = [], localSessionId, huddle = null) {
  const people = huddlePeople(participants, localSessionId);
  if (!people.length) return '';
  return people
    .map((p) => {
      const name = p.name || 'Participant';
      return isHuddleHostParticipant(p, huddle) ? `${name} (Host)` : name;
    })
    .join(', ');
}
