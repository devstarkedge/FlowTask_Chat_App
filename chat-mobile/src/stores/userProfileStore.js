import { create } from 'zustand';

/**
 * Lightweight in-memory store holding live profile updates (avatar, name, email)
 * keyed by userId. Updated on socket `user:profile:updated` events and local
 * profile cache refreshes so all mounted AppAvatar instances (including those
 * inside memoized message items or route-param views) reflect the latest
 * profile picture immediately for both the current user and other participants.
 */
export const useUserProfileStore = create((set) => ({
  profilesById: {},

  upsertProfile: (userId, updates) => {
    if (!userId || !updates || typeof updates !== 'object') return;
    const id = String(userId);
    set((state) => {
      const existing = state.profilesById[id] || {};
      const oldVersion = Date.parse(existing.flowTaskProfileUpdatedAt);
      const newVersion = Date.parse(updates.flowTaskProfileUpdatedAt);
      if (
        Number.isFinite(oldVersion) &&
        Number.isFinite(newVersion) &&
        newVersion < oldVersion
      ) {
        return state;
      }

      const nextProfile = { ...existing };
      if (Object.prototype.hasOwnProperty.call(updates, 'avatar')) {
        nextProfile.avatar = updates.avatar;
        nextProfile.profilePicture = updates.avatar;
      }
      if (Object.prototype.hasOwnProperty.call(updates, 'name') && updates.name !== undefined) {
        nextProfile.name = updates.name;
      }
      if (Object.prototype.hasOwnProperty.call(updates, 'email') && updates.email !== undefined) {
        nextProfile.email = updates.email;
      }
      if (updates.flowTaskProfileUpdatedAt) {
        nextProfile.flowTaskProfileUpdatedAt = updates.flowTaskProfileUpdatedAt;
      }

      return {
        profilesById: {
          ...state.profilesById,
          [id]: nextProfile,
        },
      };
    });
  },

  clearProfiles: () => set({ profilesById: {} }),
}));
