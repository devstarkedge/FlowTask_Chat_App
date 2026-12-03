import React from 'react';
import BaseAvatar from '../Avatar';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { useAuthStore } from '../../stores/authStore';
import { useUserProfileStore } from '../../stores/userProfileStore';

/**
 * AppAvatar
 * Thin wrapper around the legacy `Avatar` component to provide a
 * centralized import path going forward (src/components/common).
 * It dynamically subscribes to live onlineStatus from workspaceStore
 * and live profile updates (avatar/name) from authStore & userProfileStore.
 */
const AppAvatar = (props) => {
  const { user, member } = props;
  const rawTargetId = user?._id || user?.id || member?._id || member?.id || user?.userId || member?.userId;
  const targetId = typeof rawTargetId === 'object' ? rawTargetId?._id || rawTargetId?.id : rawTargetId;
  const targetIdStr = targetId?.toString ? targetId.toString() : targetId;
  const currentProfile = useAuthStore((s) =>
    s.user?._id && targetIdStr && String(s.user._id) === String(targetIdStr) ? s.user : null
  );
  const liveProfile = useUserProfileStore((s) => (targetIdStr ? s.profilesById?.[targetIdStr] : null));

  // Only re-render if THIS specific user's status changes
  const liveOnlineStatus = useWorkspaceStore((s) => s.presenceMap?.[targetIdStr]);

  const baseData = user || member || {};
  let resolvedProfile = currentProfile;
  if (!resolvedProfile && liveProfile) {
    const propVersion = Date.parse(baseData.flowTaskProfileUpdatedAt);
    const liveVersion = Date.parse(liveProfile.flowTaskProfileUpdatedAt);
    const propIsNewer =
      Number.isFinite(propVersion) && Number.isFinite(liveVersion) && propVersion > liveVersion;
    if (!propIsNewer) {
      resolvedProfile = liveProfile;
    }
  }

  // Single source of truth is now liveOnlineStatus (populated by sockets & API interceptor).
  // Fall back to prop only if completely unknown.
  const finalStatus = liveOnlineStatus || user?.onlineStatus || member?.onlineStatus || 'offline';

  const injectedProps = { ...props };
  if (user) injectedProps.user = { ...user, ...(resolvedProfile || {}), onlineStatus: finalStatus };
  else if (member) injectedProps.member = { ...member, ...(resolvedProfile || {}), onlineStatus: finalStatus };
  else injectedProps.user = { onlineStatus: finalStatus };

  return <BaseAvatar {...injectedProps} />;
};

export default AppAvatar;
