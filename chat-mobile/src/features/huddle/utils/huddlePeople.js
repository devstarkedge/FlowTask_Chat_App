/**
 * Derive uppercase call avatar initials from a participant's display name:
 * first character of the first word and first character of the last word
 * (or single character for one-word names), falling back to '?' when empty.
 */
export function getParticipantInitials(name) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) return '?';
  const parts = trimmed.split(/\s+/);
  const first = Array.from(parts[0])[0] || '';
  if (parts.length === 1) return first.toUpperCase() || '?';
  const last = Array.from(parts[parts.length - 1])[0] || '';
  return `${first}${last}`.toUpperCase() || '?';
}

// Presentation groups people; transports must keep the original device sessions.
export function huddlePeople(participants=[],localSessionId) {
  const groups=new Map();
  const rank=p=>p.id===localSessionId?100:(p.connection==='connected'?10:0)+(p.cameraOn?3:0)+(p.audioReady?2:0);
  for(const participant of participants || []) {
    if (!participant || participant.connection === 'disconnected') continue;
    const key=participant.userId?String(participant.userId):participant.id;
    const group=groups.get(key) || [];
    group.push(participant);groups.set(key,group);
  }
  return [...groups.values()].map(group=>{
    const representative=group.reduce((best,p)=>rank(p)>=rank(best)?p:best);
    return {...representative,handRaised:group.some(p=>p.handRaised)};
  });
}

/**
 * Compute responsive participant tile dimensions and scroll behavior
 * for 1, 2, 3, 4, 5+ participants across portrait/landscape phone and tablet sizes.
 */
export function computeParticipantGridLayout(count, stageWidth, stageHeight) {
  const safeWidth = Math.max(Number(stageWidth) || 0, 260);
  const safeHeight = Math.max(Number(stageHeight) || 0, 280);
  const gap = 10;

  if (count <= 1) {
    return {
      mode: 'solo',
      columns: 1,
      gap,
      tileWidth: safeWidth,
      tileHeight: Math.min(Math.floor(safeHeight * 0.78), 460),
      scrollable: false,
      avatarSize: 96,
    };
  }

  if (count === 2) {
    const isWide = safeWidth >= 600 && safeWidth > safeHeight;
    if (isWide) {
      const tileWidth = Math.floor((safeWidth - gap) / 2);
      const tileHeight = Math.max(Math.min(safeHeight, 420), 180);
      return {
        mode: 'grid',
        columns: 2,
        gap,
        tileWidth,
        tileHeight,
        scrollable: false,
        avatarSize: 84,
      };
    }
    const tileHeight = Math.max(Math.floor((safeHeight - gap) / 2), 150);
    return {
      mode: 'grid',
      columns: 1,
      gap,
      tileWidth: safeWidth,
      tileHeight,
      scrollable: tileHeight * 2 + gap > safeHeight,
      avatarSize: 80,
    };
  }

  const columns = count >= 5 && safeWidth >= 600 ? 3 : 2;
  const rows = Math.ceil(count / columns);
  const tileWidth = Math.floor((safeWidth - gap * (columns - 1)) / columns);

  if (count <= 4) {
    const idealHeight = Math.floor((safeHeight - gap * (rows - 1)) / rows);
    const tileHeight = Math.max(idealHeight, 140);
    return {
      mode: 'grid',
      columns,
      gap,
      tileWidth,
      tileHeight,
      scrollable: tileHeight * rows + gap * (rows - 1) > safeHeight,
      avatarSize: Math.min(72, Math.max(52, Math.floor(Math.min(tileWidth, tileHeight) * 0.4))),
    };
  }

  const visibleRowTarget = safeWidth >= 600 ? 2.5 : 3;
  const idealHeight = Math.floor((safeHeight - gap * 2) / visibleRowTarget);
  const tileHeight = Math.max(Math.min(idealHeight, 210), 136);
  return {
    mode: 'grid',
    columns,
    gap,
    tileWidth,
    tileHeight,
    scrollable: tileHeight * rows + gap * (rows - 1) > safeHeight,
    avatarSize: Math.min(68, Math.max(48, Math.floor(Math.min(tileWidth, tileHeight) * 0.38))),
  };
}

function normalizeUserId(value) {
  if (!value) return null;
  const raw = typeof value === 'object' ? (value._id ?? value.id ?? null) : value;
  if (!raw) return null;
  const str = String(raw).trim();
  return str || null;
}

/**
 * Extract the normalized current host user ID from a huddle/call record.
 * Prefers authoritative server-synced `hostId`, falling back to `startedBy`
 * when `hostId` is not yet present on older payloads.
 */
export function getHuddleHostId(huddle) {
  return normalizeUserId(huddle?.hostId) ?? normalizeUserId(huddle?.startedBy);
}

/**
 * Determine whether a call participant is the host by comparing user IDs
 * against the authoritative host ID (never by array position or display name).
 */
export function isHuddleHostParticipant(participant, huddle) {
  const hostId = getHuddleHostId(huddle);
  if (!hostId || !participant) return false;
  const participantUserId = normalizeUserId(participant.userId);
  return Boolean(participantUserId && participantUserId === hostId);
}

/**
 * Format the active huddle participant list for summary rows/banners,
 * appending "(Host)" to the call starter's name when host metadata is present.
 */
export function formatHuddleParticipantsText(participants = [], localSessionId, huddle = null) {
  const people = huddlePeople(participants, localSessionId);
  if (!people.length) return 'Waiting for participants';
  return people
    .map((p) => {
      const name = p.name || 'Participant';
      return isHuddleHostParticipant(p, huddle) ? `${name} (Host)` : name;
    })
    .join(', ');
}
