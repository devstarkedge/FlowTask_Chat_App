import { useState, useEffect } from 'react';
import { useLiveProfileData } from '../../hooks/useLiveProfileData';
import { usePresenceStore } from '../../stores/presenceStore';
import { useAuthStore } from '../../stores/authStore';
import { Bot } from 'lucide-react';

const COLORS = [
  '#e91e63', '#9c27b0', '#673ab7', '#3f51b5', '#2196f3',
  '#009688', '#4caf50', '#ff9800', '#ff5722', '#795548',
];

function getColor(name) {
  if (!name) return COLORS[0];
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  return COLORS[Math.abs(hash) % COLORS.length];
}

function Avatar({ member, size = 28, showStatus = false }) {
  member = useLiveProfileData(member);
  const baseMember = member || {};
  const targetId = baseMember._id || baseMember.id || baseMember.userId;
  const currentUser = useAuthStore((state) =>
    state.user?._id && targetId && String(state.user._id) === String(targetId) ? state.user : null
  );
  const safeMember = currentUser ? { ...baseMember, ...currentUser } : baseMember;
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
  }, [safeMember.avatar]);

  // Detect FlowTask Bot or automated bot accounts
  const isBotUser = Boolean(
    safeMember.isBot ||
    (safeMember.name && /flowtask\s*bot|flowtask/i.test(safeMember.name))
  );

  // Presence store status
  const presenceStoreVal = usePresenceStore((state) => {
    const p = state.presence;
    return p[safeMember._id || safeMember.userId] || p[safeMember.flowTaskUserId] || p[safeMember.chatUserId];
  });
  const effectiveStatus = presenceStoreVal || safeMember.onlineStatus || 'offline';

  const isOnline = effectiveStatus === 'online';
  const isAway = effectiveStatus === 'away';
  const isDnd = effectiveStatus === 'dnd' || 
    (safeMember.chatPreferences?.dnd?.enabled && (!safeMember.chatPreferences?.dnd?.endAt || new Date(safeMember.chatPreferences.dnd.endAt).getTime() > Date.now())) ||
    (safeMember.chatPreferences?.endAt && new Date(safeMember.chatPreferences.endAt).getTime() > Date.now());
  const bgColor = getColor(safeMember.name);
  const initials = (safeMember.name || '?')[0].toUpperCase();
  const statusSize = Math.max(8, size * 0.3);

  const showImage = Boolean(safeMember.avatar && !imgError);

  return (
    <div className="relative inline-flex shrink-0 select-none">
      {showImage ? (
        <img
          key={safeMember.avatar}
          src={safeMember.avatar}
          alt={safeMember.name || 'User avatar'}
          className="rounded-md object-cover"
          style={{ width: size, height: size }}
          onError={() => setImgError(true)}
        />
      ) : isBotUser ? (
        <div
          className="rounded-md flex items-center justify-center text-white shrink-0"
          style={{
            width: size,
            height: size,
            background: 'linear-gradient(135deg, #4e7cff 0%, #7c3aed 100%)',
            boxShadow: '0 2px 6px rgba(78, 124, 255, 0.25)',
          }}
          title={safeMember.name || 'FlowTask Bot'}
        >
          <Bot size={Math.max(12, Math.round(size * 0.55))} strokeWidth={2.2} />
        </div>
      ) : (
        <div
          className="rounded flex items-center justify-center font-bold text-white select-none"
          style={{
            width: size,
            height: size,
            background: bgColor,
            fontSize: size * 0.4,
          }}
        >
          {initials}
        </div>
      )}

      {showStatus && !isBotUser && (isOnline || isAway || isDnd) && (
        <span
          className="absolute rounded-full border-2"
          style={{
            width: statusSize,
            height: statusSize,
            background: isOnline ? '#44b700' : (isDnd ? 'var(--status-dnd)' : '#ffa726'),
            borderColor: 'var(--bg-primary)',
            bottom: -2,
            right: -2,
          }}
        />
      )}

      {safeMember.customStatus?.emoji && (
        <span
          className="absolute rounded-full"
          style={{
            minWidth: Math.max(14, size * 0.45),
            height: Math.max(14, size * 0.45),
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: Math.max(10, size * 0.35),
            background: 'transparent',
            border: '2px solid var(--bg-primary)',
            bottom: -4,
            left: -4,
          }}
        >
          <span style={{ lineHeight: 1 }}>{safeMember.customStatus.emoji}</span>
        </span>
      )}

      {showStatus && isDnd && !isBotUser && (
        <span
          title="Do Not Disturb"
          className="absolute rounded-full"
          style={{
            minWidth: Math.max(14, size * 0.45),
            height: Math.max(14, size * 0.45),
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: Math.max(10, size * 0.35),
            background: 'transparent',
            border: '2px solid var(--bg-primary)',
            top: -4,
            right: -4,
          }}
        >
          <span style={{ lineHeight: 1 }}>💤</span>
        </span>
      )}
    </div>
  );
}

export default function MemberAvatarGroup({
  members = [],
  max = 5,
  size = 28,
  showStatus = true,
  onShowAll,
}) {
  const visibleMembers = members.slice(0, max);
  const overflowCount = Math.max(0, members.length - max);
  const onlineCount = usePresenceStore((state) => 
    members.filter((m) => {
      const id = m._id || m.userId;
      const p = state.presence;
      const status = (id ? p[id] : null) || p[m.flowTaskUserId] || p[m.chatUserId] || m.onlineStatus;
      return status === 'online';
    }).length
  );

  return (
    <div className="flex items-center gap-1">
      {/* Stacked Avatars */}
      <div className="flex items-center" style={{ marginLeft: 0 }}>
        {visibleMembers.map((member, idx) => (
          <div
            key={member._id || member.flowTaskUserId || idx}
            className="relative"
            style={{
              marginLeft: idx === 0 ? 0 : -8,
              zIndex: visibleMembers.length - idx,
            }}
          >
            <Avatar member={member} size={size} showStatus={showStatus} />
          </div>
        ))}

        {overflowCount > 0 && (
          <button
            onClick={onShowAll}
            className="relative rounded-md flex items-center justify-center font-bold text-white select-none cursor-pointer hover:brightness-110 transition-all"
            style={{
              width: size,
              height: size,
              background: '#4a4d51',
              fontSize: Math.max(10, size * 0.35),
              marginLeft: -8,
              zIndex: 0,
              border: '2px solid var(--bg-primary)',
            }}
            title={overflowCount + ' more members'}
          >
            +{overflowCount}
          </button>
        )}
      </div>

      {/* Member count */}
      {members.length > 0 && (
        <button
          onClick={onShowAll}
          className="flex items-center gap-1 text-xs px-2 py-1 rounded-md cursor-pointer transition-colors hover:opacity-80"
          style={{ color: 'var(--text-muted)' }}
        >
          <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
            {members.length}
          </span>
          {onlineCount > 0 && (
            <span style={{ color: '#44b700' }}> · {onlineCount} online</span>
          )}
        </button>
      )}
    </div>
  );
}

export { Avatar, getColor };
