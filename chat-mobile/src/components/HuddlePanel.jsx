import React, { useEffect } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { Headphones, Copy } from 'lucide-react-native';
import * as Clipboard from 'expo-clipboard';
import Toast from 'react-native-toast-message';
import { huddlePeople } from '../features/huddle/utils/huddlePeople';
import { useHuddleStore } from '../stores/huddleStore';
import { useChatStore } from '../stores/chatStore';
import { useThemeStore } from '../stores/themeStore';
import { useAuthStore } from '../stores/authStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useHuddleUiStore } from '../stores/huddleUiStore';
import ENV from '../config/environment';
import { scale, verticalScale, moderateScale } from '../utils/responsive';

export default function HuddlePanel({ channelId, variant = 'banner' }) {
  const colors = useThemeStore((s) => s.colors);
  const user = useAuthStore((s) => s.user);
  const state = useHuddleStore((s) => s.byChannel[channelId]);
  const session = useHuddleStore((s) => s.session);
  const error = useHuddleStore((s) => s.error);
  const busy = useHuddleStore((s) => s.busy);
  const act = useHuddleStore((s) => s.act);
  const load = useHuddleStore((s) => s.load);
  const status = useChatStore((s) => s.connectionStatus);

  useEffect(() => {
    if (channelId && status === 'connected') load(channelId);
  }, [channelId, status, load]);

  const joined = session?.channelId === channelId;
  const isHuddleActive = Boolean(state?.huddle);
  const canOpen = !busy && status === 'connected';
  const participantsText = isHuddleActive
    ? huddlePeople(state.participants, session?.id).map((p) => p.name).join(', ') ||
      'Waiting for participants'
    : '';
  const showEndHuddle = joined && String(state?.huddle?.startedBy) === String(user?._id);
  const showLeaveOther = Boolean(session && !joined);

  const handleOpenPanel = () => {
    if (!canOpen) return;
    useHuddleUiStore.getState().openPanel({ channelId, label: 'Huddle' });
  };

  const handleCopyLink = async () => {
    try {
      const workspaceId = useWorkspaceStore.getState().activeWorkspaceId;
      const url = `${ENV.CLIENT_URL}/workspace/${workspaceId}/channel/${channelId}?huddle=1`;
      await Clipboard.setStringAsync(url);
      Toast.show({ type: 'success', text1: 'Huddle link copied to clipboard' });
    } catch (e) {
      Toast.show({ type: 'error', text1: 'Could not copy link' });
    }
  };

  if (variant === 'details') {
    return (
      <View
        testID="channel-details-huddles"
        style={[styles.detailsContainer, { borderBottomColor: colors.border }]}
      >
        <TouchableOpacity
          style={styles.detailsRow}
          onPress={handleOpenPanel}
          disabled={!canOpen}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel={isHuddleActive ? 'Huddle active' : 'Huddles'}
        >
          <Headphones size={20} color={isHuddleActive ? '#00856b' : colors.textSecondary} />
          <View style={styles.detailsLabelWrap}>
            <View style={styles.titleRow}>
              <Text
                style={[
                  styles.detailsLabel,
                  { color: isHuddleActive ? '#00856b' : colors.textPrimary },
                ]}
              >
                {isHuddleActive ? 'Huddle active' : 'Huddles'}
              </Text>
              {isHuddleActive && <View style={styles.liveDot} />}
            </View>
            {isHuddleActive && (
              <Text
                style={[styles.detailsSubtext, { color: colors.textSecondary }]}
                numberOfLines={1}
              >
                {participantsText}
              </Text>
            )}
          </View>

          <View style={styles.actionsRow}>
            <TouchableOpacity
              onPress={handleCopyLink}
              style={[styles.detailsCopyBtn, { borderColor: colors.border }]}
              accessibilityRole="button"
              accessibilityLabel="Copy Huddle link"
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
            >
              <Copy size={14} color={colors.textSecondary} />
            </TouchableOpacity>

            <TouchableOpacity
              disabled={!canOpen}
              onPress={handleOpenPanel}
              style={[
                styles.detailsActionBtn,
                {
                  backgroundColor: isHuddleActive || joined ? '#00856b' : colors.primary,
                  opacity: canOpen ? 1 : 0.55,
                },
              ]}
              accessibilityRole="button"
            >
              <Text style={styles.detailsActionBtnText}>
                {busy ? 'Working…' : joined ? 'Open' : isHuddleActive ? 'Join' : 'Start'}
              </Text>
            </TouchableOpacity>
          </View>
        </TouchableOpacity>

        {(showEndHuddle || showLeaveOther || !!error) && (
          <View style={styles.detailsFooter}>
            {showEndHuddle && (
              <TouchableOpacity disabled={busy} onPress={() => act('end', channelId)}>
                <Text style={styles.detailsEndText}>End huddle</Text>
              </TouchableOpacity>
            )}
            {showLeaveOther && (
              <TouchableOpacity onPress={() => act('leave', session.channelId)}>
                <Text style={[styles.detailsLeaveText, { color: colors.primary }]}>
                  Leave other huddle
                </Text>
              </TouchableOpacity>
            )}
            {!!error && (
              <Text accessibilityRole="alert" style={styles.detailsEndText}>
                {error}
              </Text>
            )}
          </View>
        )}
      </View>
    );
  }

  return (
    <View
      style={[
        styles.container,
        {
          borderColor: colors.border,
          backgroundColor: colors.background,
        },
      ]}
    >
      <View style={styles.topRow}>
        <View style={styles.titleRow}>
          <Headphones size={16} color={isHuddleActive ? '#00856b' : colors.textPrimary} />
          <Text
            style={[
              styles.titleText,
              { color: isHuddleActive ? '#00856b' : colors.textPrimary },
            ]}
          >
            {isHuddleActive ? 'Huddle active' : 'Huddle'}
          </Text>
          {isHuddleActive && <View style={styles.liveDot} />}
        </View>

        <View style={styles.actionsRow}>
          <TouchableOpacity
            onPress={handleCopyLink}
            style={[styles.copyBtn, { borderColor: colors.border }]}
            accessibilityRole="button"
            accessibilityLabel="Copy Huddle link"
          >
            <Copy size={12} color={colors.textSecondary} style={{ marginRight: scale(4) }} />
            <Text style={[styles.copyBtnText, { color: colors.textSecondary }]}>Copy link</Text>
          </TouchableOpacity>

          <TouchableOpacity
            disabled={busy || status !== 'connected'}
            onPress={() => useHuddleUiStore.getState().openPanel({ channelId, label: 'Huddle' })}
            style={[
              styles.mainBtn,
              {
                backgroundColor: isHuddleActive || joined ? '#00856b' : colors.primary,
              },
            ]}
            accessibilityRole="button"
          >
            <Text style={styles.mainBtnText}>
              {busy ? 'Working…' : joined ? 'Open Huddle' : isHuddleActive ? 'Join' : 'Start'}
            </Text>
          </TouchableOpacity>
        </View>
      </View>

      {isHuddleActive && (
        <Text style={[styles.participantsText, { color: colors.textSecondary }]}>
          {huddlePeople(state.participants, session?.id).map((p) => p.name).join(', ') ||
            'Waiting for participants'}
        </Text>
      )}

      {joined && String(state?.huddle?.startedBy) === String(user?._id) && (
        <TouchableOpacity
          disabled={busy}
          onPress={() => act('end', channelId)}
          style={{ marginTop: verticalScale(4) }}
        >
          <Text style={{ color: colors.error || '#ef4444', fontSize: moderateScale(12) }}>
            End huddle
          </Text>
        </TouchableOpacity>
      )}

      {session && !joined && (
        <TouchableOpacity
          onPress={() => act('leave', session.channelId)}
          style={{ marginTop: verticalScale(4) }}
        >
          <Text style={{ color: colors.primary, fontSize: moderateScale(12) }}>
            Leave other huddle
          </Text>
        </TouchableOpacity>
      )}

      {error && (
        <Text accessibilityRole="alert" style={{ color: colors.error || '#ef4444', fontSize: 12 }}>
          {error}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingHorizontal: scale(14),
    paddingVertical: verticalScale(8),
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: scale(6),
  },
  titleText: {
    fontSize: moderateScale(13.5),
    fontWeight: '600',
  },
  liveDot: {
    width: scale(7),
    height: scale(7),
    borderRadius: scale(3.5),
    backgroundColor: '#10b981',
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: scale(8),
  },
  copyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: verticalScale(4),
    paddingHorizontal: scale(8),
    borderRadius: moderateScale(6),
    borderWidth: StyleSheet.hairlineWidth,
  },
  copyBtnText: {
    fontSize: moderateScale(11.5),
    fontWeight: '500',
  },
  mainBtn: {
    paddingVertical: verticalScale(4),
    paddingHorizontal: scale(10),
    borderRadius: moderateScale(6),
  },
  mainBtnText: {
    color: '#ffffff',
    fontSize: moderateScale(12),
    fontWeight: '600',
  },
  participantsText: {
    fontSize: moderateScale(12),
    marginTop: verticalScale(3),
  },
  detailsContainer: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  detailsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: scale(16),
    paddingVertical: verticalScale(15),
    gap: 12,
  },
  detailsLabelWrap: {
    flex: 1,
  },
  detailsLabel: {
    fontSize: moderateScale(15),
    fontWeight: '500',
  },
  detailsSubtext: {
    fontSize: moderateScale(12.5),
    marginTop: verticalScale(2),
  },
  detailsCopyBtn: {
    width: scale(32),
    height: scale(32),
    borderRadius: scale(16),
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  detailsActionBtn: {
    paddingVertical: verticalScale(6),
    paddingHorizontal: scale(14),
    borderRadius: moderateScale(16),
    alignItems: 'center',
    justifyContent: 'center',
  },
  detailsActionBtnText: {
    color: '#ffffff',
    fontSize: moderateScale(13),
    fontWeight: '600',
  },
  detailsFooter: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: scale(16),
    paddingLeft: scale(48),
    paddingRight: scale(16),
    paddingBottom: verticalScale(12),
  },
  detailsEndText: {
    color: '#E53E3E',
    fontSize: moderateScale(13),
    fontWeight: '600',
  },
  detailsLeaveText: {
    fontSize: moderateScale(13),
    fontWeight: '600',
  },
});
