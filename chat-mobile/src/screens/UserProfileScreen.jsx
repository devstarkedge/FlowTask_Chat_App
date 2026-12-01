import React, { useState, useEffect, useMemo, useRef } from 'react';
import { 
  View, 
  Text, 
  StyleSheet, 
  TouchableOpacity, 
  ScrollView, 
  ActivityIndicator, 
  Image,
  Platform,
  StatusBar,
  useWindowDimensions,
} from 'react-native';
import { useThemeStore } from '../stores/themeStore';
import { useWorkspaceMembers } from '../hooks/queries/useWorkspaceMembers';
import { useChannelStore } from '../stores/channelStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useHuddleUiStore } from '../stores/huddleUiStore';
import * as Clipboard from 'expo-clipboard';
import * as ImagePicker from 'expo-image-picker';
import ENV from '../config/environment';
import { MessageSquare, Clock, Mail, Headphones, UserX, Shield, Camera } from "lucide-react-native";
import { formatMessageTime } from '../utils/dateUtils';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import Toast from 'react-native-toast-message';
import { AppAvatar, HeaderBackButton } from '../components/common';
import AvatarPreviewModal from '../components/AvatarPreviewModal';
import { getAvatarColor } from '../components/Avatar';
import { rnShadowToBoxShadow } from "../utils/styleUtils";
import { scale, verticalScale, moderateScale } from '../utils/responsive';
import { isCustomStatusValid } from '../utils/statusUtils';
import { ensureCapturePermission } from '../utils/capturePermissions';

import { usersAPI } from '../services/api';
import { refreshProfileCaches } from '../services/userProfileEvents';


import { useAuthStore } from '../stores/authStore';

const KNOWN_WORKSPACE_ROLES = new Set(['owner', 'admin', 'member', 'guest']);

const UserProfileScreen = ({ route, navigation }) => {
  const { width } = useWindowDimensions();
  const { user: currentUser } = useAuthStore();
  const user = route.params?.user || currentUser;
  const { colors } = useThemeStore();
  // Use getState() directly — avoids creating a new object on every render
  // which would trigger React re-renders and "Maximum update depth exceeded".
  const state = useWorkspaceStore.getState();
  const activeWorkspaceId = state.activeWorkspaceId;
  const createDM = useChannelStore(s => s.createDM);
  const setActiveChannel = useChannelStore(s => s.setActiveChannel);
  const { data: members = [] } = useWorkspaceMembers(activeWorkspaceId);
  const rawTargetId = user?._id || user?.id;
  const targetId = typeof rawTargetId === 'object' ? rawTargetId?._id || rawTargetId?.id : rawTargetId;
  const targetIdStr = targetId?.toString ? targetId.toString() : targetId;
  const rawCurrentId = currentUser?._id || currentUser?.id;
  const currentId = typeof rawCurrentId === 'object' ? rawCurrentId?._id || rawCurrentId?.id : rawCurrentId;
  const currentUserIdStr = currentId?.toString ? currentId.toString() : currentId;
  const isCurrentUser = Boolean(targetIdStr && currentUserIdStr && targetIdStr === currentUserIdStr);
  const liveOnlineStatus = useWorkspaceStore(s => s.presenceMap?.[targetIdStr]);
  
  const [fetchedUser, setFetchedUser] = useState(null);
  const [isFetchingUser, setIsFetchingUser] = useState(true);

  const memberRecord = members.find(
    (m) => (m.userId?._id || m.userId)?.toString() === targetIdStr
  );

  const liveUser = useMemo(() => {
    let baseUser = isCurrentUser ? { ...user, ...fetchedUser, ...currentUser } : { ...user, ...fetchedUser };
    if (!baseUser.email && memberRecord) {
      baseUser.email = memberRecord.userId?.email || memberRecord.email;
    }
    baseUser.workspaceRole = fetchedUser?.workspaceRole || user?.workspaceRole || memberRecord?.role;
    return baseUser;
  }, [user, fetchedUser, memberRecord, isCurrentUser, currentUser]);

  useEffect(() => {
    if (isCurrentUser) {
      setFetchedUser(null);
      setIsFetchingUser(false);
      useAuthStore.getState().refreshUser().catch(err => console.error('Failed to refresh current profile', err));
      return;
    }
    if (targetId) {
      const fetchFullUser = async () => {
        setIsFetchingUser(true);
        try {
          const { data } = await usersAPI.getUser(targetId);
          setFetchedUser(data?.data || data);
        } catch (err) {
          console.error('Failed to fetch full user profile', err);
        } finally {
          setIsFetchingUser(false);
        }
      };
      fetchFullUser();
    } else {
      setIsFetchingUser(false);
    }
  }, [targetId, isCurrentUser]);

  const [loadingDM, setLoadingDM] = useState(false);
  const [isUpdatingAvatar, setIsUpdatingAvatar] = useState(false);
  const [isChoosingAvatar, setIsChoosingAvatar] = useState(false);
  const [pendingAvatarAsset, setPendingAvatarAsset] = useState(null);
  const isUploadingAvatarRef = useRef(false);
  const [localTime, setLocalTime] = useState('');
  const [showDropdown, setShowDropdown] = useState(false);

  useEffect(() => {
    const updateTime = () => setLocalTime(formatMessageTime(new Date()));
    updateTime();
    const interval = setInterval(updateTime, 1000);
    return () => clearInterval(interval);
  }, []);
  
  if (isFetchingUser && !fetchedUser) {
    return (
      <View style={[styles.container, { backgroundColor: colors.background, justifyContent: 'center', alignItems: 'center' }]}>
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  if (!liveUser) {
    return (
      <View style={[styles.container, { backgroundColor: colors.background, justifyContent: 'center', alignItems: 'center' }]}>
        <UserX size={48} color={colors.textSecondary} />
        <Text style={{ color: colors.textSecondary, marginTop: 16, fontSize: 16 }}>User profile unavailable</Text>
      </View>
    );
  }

  const extractValidAvatarAsset = (result) => {
    const asset = result?.assets?.[0];
    if (result?.canceled || !asset?.uri) return null;
    if (asset.fileSize && asset.fileSize > 5 * 1024 * 1024) {
      Toast.show({ type: 'error', text1: 'Image size must be less than 5MB' });
      return null;
    }
    return asset;
  };

  const uploadAvatarAsset = async (asset) => {
    if (!asset?.uri || isUploadingAvatarRef.current) return false;
    isUploadingAvatarRef.current = true;
    setIsUpdatingAvatar(true);
    try {
      const filename = asset.fileName || asset.uri.split('/').pop() || 'avatar.jpg';
      const res = await usersAPI.uploadAvatar({
        uri: asset.uri,
        name: filename,
        type: asset.mimeType || 'image/jpeg',
      });
      const updatedUser = res.data?.data || res.data?.user;
      const newAvatar = updatedUser?.avatar || res.data?.avatar || null;
      if (newAvatar) {
        useAuthStore.getState().updateUser({ avatar: newAvatar, profilePicture: newAvatar });
        refreshProfileCaches(currentUserIdStr, { avatar: newAvatar });
      }
      Toast.show({ type: 'success', text1: 'Profile photo updated' });
      return true;
    } catch (err) {
      Toast.show({
        type: 'error',
        text1: err?.response?.data?.error || err?.message || 'Failed to update profile photo',
      });
      return false;
    } finally {
      isUploadingAvatarRef.current = false;
      setIsUpdatingAvatar(false);
    }
  };

  const handleCaptureAvatar = async () => {
    if (!isCurrentUser || isUpdatingAvatar || isChoosingAvatar) return;
    try {
      const granted = await ensureCapturePermission(
        ImagePicker.getCameraPermissionsAsync,
        ImagePicker.requestCameraPermissionsAsync,
        'Camera'
      );
      if (!granted) return;

      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        allowsEditing: false,
        quality: 0.85,
      });
      const asset = extractValidAvatarAsset(result);
      if (asset) {
        setPendingAvatarAsset(asset);
      }
    } catch (err) {
      Toast.show({
        type: 'error',
        text1: err?.response?.data?.error || err?.message || 'Failed to capture profile photo',
      });
    }
  };

  const handlePickAvatar = async () => {
    if (!isCurrentUser || isUpdatingAvatar || isChoosingAvatar) return;
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: false,
        quality: 0.85,
      });
      const asset = extractValidAvatarAsset(result);
      if (asset) {
        setPendingAvatarAsset(asset);
      }
    } catch (err) {
      Toast.show({
        type: 'error',
        text1: err?.response?.data?.error || err?.message || 'Failed to update profile photo',
      });
    }
  };

  const handleChooseAnotherAvatar = async () => {
    if (!isCurrentUser || isUpdatingAvatar || isChoosingAvatar) return;
    setIsChoosingAvatar(true);
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: false,
        quality: 0.85,
      });
      const asset = extractValidAvatarAsset(result);
      if (asset) {
        setPendingAvatarAsset(asset);
      }
    } catch (err) {
      Toast.show({
        type: 'error',
        text1: err?.response?.data?.error || err?.message || 'Failed to select profile photo',
      });
    } finally {
      setIsChoosingAvatar(false);
    }
  };

  const handleSavePendingAvatar = async () => {
    if (!pendingAvatarAsset || isUpdatingAvatar || isChoosingAvatar) return;
    const uploaded = await uploadAvatarAsset(pendingAvatarAsset);
    if (uploaded) {
      setPendingAvatarAsset(null);
    }
  };

  const handleRemoveAvatar = async () => {
    if (!isCurrentUser || isUpdatingAvatar) return;
    setIsUpdatingAvatar(true);
    try {
      await usersAPI.removeAvatar();
      useAuthStore.getState().updateUser({ avatar: null, profilePicture: null });
      refreshProfileCaches(currentUserIdStr, { avatar: null });
      Toast.show({ type: 'success', text1: 'Profile photo removed' });
    } catch (err) {
      Toast.show({
        type: 'error',
        text1: err?.response?.data?.error || err?.message || 'Failed to remove profile photo',
      });
    } finally {
      setIsUpdatingAvatar(false);
    }
  };

    const handleMessage = async () => {
    setLoadingDM(true);
    try {

      const channel = await createDM(targetIdStr);
      if (channel) {
        setActiveChannel(channel._id);
        navigation.navigate("Chat", {
          channelId: channel._id,
          channelName: channel.name || liveUser.name,
        });
      }
    } catch (err) {
      Toast.show({ type: 'error', text1: 'Failed to start message' });
    } finally {
      setLoadingDM(false);
    }
  };

  const handleHuddle = async () => {
    try {
      const channel = await createDM(targetIdStr);
      const channelId = channel?._id || channel?.id;
      if (channelId) {
        const workspaceId = useWorkspaceStore.getState().activeWorkspaceId;
        useHuddleUiStore.getState().openPanel({ channelId, workspaceId, label: liveUser.name || 'Huddle' });
      }
    } catch (err) {
      Toast.show({ type: 'error', text1: 'Failed to start huddle' });
    }
  };

  const handleCopyHuddle = async () => {
    try {
      const workspaceId = useWorkspaceStore.getState().activeWorkspaceId;
      const channel = await createDM(targetIdStr);
      const channelId = channel?._id || channel?.id;
      if (channelId) {
        const url = `${ENV.CLIENT_URL}/workspace/${workspaceId}/channel/${channelId}?huddle=1`;
        await Clipboard.setStringAsync(url);
        Toast.show({ type: 'success', text1: 'Huddle link copied to clipboard' });
      }
    } catch (err) {
      Toast.show({ type: 'error', text1: 'Failed to generate huddle link' });
    }
  };

  const imageSize = Math.min(width - scale(32), scale(320));







  const isOnline = liveOnlineStatus === 'online' || liveUser.onlineStatus === 'online';
  const isAway = liveOnlineStatus === 'away' || liveOnlineStatus === 'dnd' || liveUser.onlineStatus === 'away' || liveUser.onlineStatus === 'dnd';
  const isInactiveAccount = liveUser.isActive === false || liveUser.status === 'inactive';
  
  const statusColor = isInactiveAccount ? colors.error : isOnline ? colors.online : isAway ? colors.away : colors.textSecondary;
  const statusText = isInactiveAccount ? 'Inactive' : isOnline ? 'Active' : (liveOnlineStatus === 'away' || liveUser.onlineStatus === 'away') ? 'Away' : (liveOnlineStatus === 'dnd' || liveUser.onlineStatus === 'dnd') ? 'Do Not Disturb' : 'Inactive';

  const workspaceRole =
    (KNOWN_WORKSPACE_ROLES.has(liveUser.workspaceRole) ? liveUser.workspaceRole : null) ||
    (KNOWN_WORKSPACE_ROLES.has(liveUser.role) ? liveUser.role : null) ||
    memberRecord?.role ||
    'member';
  const formattedWorkspaceRole =
    workspaceRole.charAt(0).toUpperCase() + workspaceRole.slice(1);
  const jobTitle =
    liveUser.title ||
    (KNOWN_WORKSPACE_ROLES.has(liveUser.role) ? '' : liveUser.role);

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: colors.background }]} edges={['top']}>
      <StatusBar barStyle={colors.effectiveTheme === 'dark' ? 'light-content' : 'dark-content'} />
      
      {/* Header */}
      <View style={[styles.header, { paddingTop: verticalScale(12) }]}>
        <HeaderBackButton onPress={() => {
          if (navigation.canGoBack()) {
            navigation.goBack();
          } else {
            navigation.navigate('Main');
          }
        }} />
        {/* <TouchableOpacity onPress={() => setShowDropdown(true)} style={[styles.headerButton, { backgroundColor: colors.backgroundSecondary }]}>
          <MoreHorizontal size={24} color={colors.textPrimary} />
        </TouchableOpacity> */}
      </View>

      {/* Dropdown Menu Modal */}
      {/* <Modal visible={showDropdown} transparent animationType="fade" onRequestClose={() => setShowDropdown(false)}>
        <TouchableWithoutFeedback onPress={() => setShowDropdown(false)}>
          <View style={styles.dropdownOverlay}>
            <TouchableWithoutFeedback>
              <View style={[
                styles.dropdownContent, 
                { backgroundColor: colors.backgroundSecondary },
                Platform.OS === 'web' 
                  ? { boxShadow: rnShadowToBoxShadow("#000", { width: scale(0), height: verticalScale(4) }, 0.15, 12) }
                  : { elevation: 8, shadowColor: '#000', shadowOffset: { width: scale(0), height: verticalScale(4) }, shadowOpacity: 0.15, shadowRadius: 12 }
              ]}>
                <TouchableOpacity style={styles.dropdownItem} onPress={handleCopyHuddle}>
                  <Headphones size={20} color={colors.textPrimary} />
                  <Text style={[styles.dropdownText, { color: colors.textPrimary }]}>Copy Huddle Link</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.dropdownItem} onPress={handleCopyDisplayName}>
                  <ExternalLink size={20} color={colors.textPrimary} />
                  <Text style={[styles.dropdownText, { color: colors.textPrimary }]}>Copy Display Name</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.dropdownItem} onPress={handleHideUser}>
                  <UserX size={20} color={colors.error} />
                  <Text style={[styles.dropdownText, { color: colors.error }]}>Hide {liveUser.name?.split(' ')[0]}</Text>
                </TouchableOpacity>
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal> */}

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollContent}>
        {/* Profile Image */}
        <View style={styles.imageContainer}>
          <View style={styles.avatarEditWrap}>
            <AppAvatar user={liveUser} size={imageSize} showStatus={false} />
            {isCurrentUser && (
              <TouchableOpacity
                style={[styles.cameraBadgeBtn, { backgroundColor: colors.primary, borderColor: colors.background }]}
                onPress={handleCaptureAvatar}
                disabled={isUpdatingAvatar}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel="Take profile photo"
              >
                {isUpdatingAvatar ? (
                  <ActivityIndicator size="small" color="#FFFFFF" />
                ) : (
                  <Camera size={20} color="#FFFFFF" />
                )}
              </TouchableOpacity>
            )}
          </View>
          {isCurrentUser && (
            <View style={styles.photoActionRow}>
              <TouchableOpacity
                onPress={handlePickAvatar}
                disabled={isUpdatingAvatar}
                style={[styles.photoActionBtn, { backgroundColor: colors.backgroundSecondary }]}
              >
                <Text style={[styles.photoActionText, { color: colors.primary }]}>
                  {isUpdatingAvatar ? 'Updating…' : (liveUser.avatar || liveUser.profilePicture) ? 'Change photo' : 'Upload photo'}
                </Text>
              </TouchableOpacity>
              {Boolean(liveUser.avatar || liveUser.profilePicture) && !isUpdatingAvatar && (
                <TouchableOpacity
                  onPress={handleRemoveAvatar}
                  style={[styles.photoActionBtn, { backgroundColor: colors.backgroundSecondary }]}
                >
                  <Text style={[styles.photoActionText, { color: colors.error || '#EF4444' }]}>Remove</Text>
                </TouchableOpacity>
              )}
            </View>
          )}
        </View>

        {/* User Info */}
        <View style={styles.infoSection}>
          <Text style={[styles.name, { color: colors.textPrimary }]}>
            {liveUser.displayName || liveUser.name}
          </Text>
          {(liveUser.displayName && liveUser.displayName !== liveUser.name) && (
            <Text style={[styles.fullName, { color: colors.textSecondary }]}>
              {liveUser.name}
            </Text>
          )}

          {jobTitle ? (
            <Text style={[styles.roleText, { color: colors.textSecondary, textTransform: 'capitalize', marginTop: 2, marginBottom: 6 }]}>
              {jobTitle}
            </Text>
          ) : null}

          {isCustomStatusValid(liveUser.customStatus) && (
            <View style={[styles.customStatusRow, { backgroundColor: colors.backgroundSecondary }]}>
              <Text style={styles.customStatusEmoji}>{liveUser.customStatus.emoji || '💬'}</Text>
              <Text style={[styles.customStatusText, { color: colors.textPrimary }]}>
                {liveUser.customStatus.text}
              </Text>
            </View>
          )}
          
          <View style={styles.statusRow}>
            <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
            <Text style={[styles.statusText, { color: colors.textPrimary }]}>{statusText}</Text>
          </View>
          
          <View style={styles.timeRow}>
            <Clock size={20} color={colors.textPrimary} />
            <Text style={[styles.timeText, { color: colors.textPrimary }]}>
              {localTime} local time
            </Text>
          </View>
        </View>

        {/* Action Buttons */}
        {!isCurrentUser && (
          <View style={styles.actionButtons}>
            <TouchableOpacity style={[styles.actionButton, { backgroundColor: colors.backgroundSecondary }]} onPress={handleMessage} activeOpacity={0.7}>
              {loadingDM ? <ActivityIndicator size="small" color={colors.textPrimary} /> : <MessageSquare size={20} color={colors.textPrimary} />}
              <Text style={[styles.actionButtonText, { color: colors.textPrimary }]}>Message</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.actionButton, { backgroundColor: colors.backgroundSecondary }]} onPress={handleHuddle} activeOpacity={0.7}>
              <Headphones size={20} color={colors.textPrimary} />
              <Text style={[styles.actionButtonText, { color: colors.textPrimary }]}>Huddle</Text>
            </TouchableOpacity>
          </View>
        )}

        <View style={[styles.divider, { backgroundColor: colors.border }]} />

        {/* Contact Information */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>Contact Information</Text>
          
          <View style={styles.contactRow}>
            <View style={styles.contactIconContainer}>
              <Mail size={24} color={colors.textPrimary} />
            </View>
            <View style={styles.contactDetails}>
              <Text style={[styles.contactLabel, { color: colors.textSecondary }]}>EMAIL</Text>
              <Text style={[styles.contactEmail, { color: colors.textPrimary }]}>{liveUser.email || 'Not provided'}</Text>
            </View>
          </View>

          <View style={[styles.contactRow, { marginTop: verticalScale(16) }]}>
            <View style={styles.contactIconContainer}>
              <Shield size={24} color={colors.textPrimary} />
            </View>
            <View style={styles.contactDetails}>
              <Text style={[styles.contactLabel, { color: colors.textSecondary }]}>ROLE</Text>
              <Text style={[styles.contactEmail, { color: colors.textPrimary, fontWeight: '700' }]}>
                {formattedWorkspaceRole}
              </Text>
            </View>
          </View>
        </View>

        <View style={{ height: verticalScale(40) }} />
      </ScrollView>

      <AvatarPreviewModal
        visible={Boolean(pendingAvatarAsset)}
        asset={pendingAvatarAsset}
        isSaving={isUpdatingAvatar}
        isChoosing={isChoosingAvatar}
        onSave={handleSavePendingAvatar}
        onChooseImage={handleChooseAnotherAvatar}
        onCancel={() => {
          if (!isUpdatingAvatar && !isChoosingAvatar) {
            setPendingAvatarAsset(null);
          }
        }}
      />
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: scale(16),
    paddingVertical: verticalScale(12),
  },
  headerButton: {
    width: scale(44),
    height: verticalScale(44),
    borderRadius: moderateScale(22),
    justifyContent: 'center',
    alignItems: 'center',
  },
  dropdownOverlay: {
    flex: 1,
  },
  dropdownContent: {
    position: 'absolute',
    top: Platform.OS === 'ios' ? 100 : 70, // Rough estimation depending on safe area
    right: scale(20),
    width: scale(250),
    borderRadius: moderateScale(16),
    paddingVertical: verticalScale(8),
    paddingHorizontal: scale(8),
  },
  dropdownItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: verticalScale(14),
    paddingHorizontal: scale(12),
    gap: 12,
    borderRadius: moderateScale(8),
  },
  dropdownText: {
    fontSize: moderateScale(16),
    fontWeight: '500',
  },
  scrollContent: {
    paddingTop: verticalScale(8),
  },
  imageContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    marginHorizontal: scale(16),
    marginBottom: verticalScale(20),
  },
  infoSection: {
    paddingHorizontal: scale(16),
    marginBottom: verticalScale(20),
  },
  name: {
    fontSize: moderateScale(22),
    fontWeight: '700',
    marginBottom: verticalScale(4),
  },
  fullName: {
    fontSize: moderateScale(16),
    marginBottom: verticalScale(4),
  },
  roleText: {
    fontSize: moderateScale(15),
  },
  customStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: scale(12),
    paddingVertical: verticalScale(8),
    borderRadius: moderateScale(8),
    marginTop: verticalScale(4),
    marginBottom: verticalScale(8),
    alignSelf: 'flex-start',
    gap: 8,
  },
  customStatusEmoji: {
    fontSize: moderateScale(16),
  },
  customStatusText: {
    fontSize: moderateScale(14),
    fontWeight: '500',
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: verticalScale(8),
  },
  statusDot: {
    width: scale(10),
    height: verticalScale(10),
    borderRadius: moderateScale(5),
  },
  statusText: {
    fontSize: moderateScale(16),
  },
  timeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  timeText: {
    fontSize: moderateScale(16),
  },
  actionButtons: {
    flexDirection: 'row',
    paddingHorizontal: scale(16),
    gap: 12,
    marginBottom: verticalScale(24),
  },
  actionButton: {
    flex: 1,
    flexDirection: 'column',
    paddingVertical: verticalScale(14),
    borderRadius: moderateScale(16),
    justifyContent: 'center',
    alignItems: 'center',
    gap: 8,
  },
  actionButtonText: {
    fontSize: moderateScale(16),
    fontWeight: '600',
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    width: '100%',
    marginBottom: verticalScale(24),
  },
  section: {
    marginBottom: verticalScale(24),
  },
  sectionTitle: {
    fontSize: moderateScale(16),
    fontWeight: '700',
    paddingHorizontal: scale(16),
    marginBottom: verticalScale(16),
  },
  contactRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    paddingHorizontal: scale(16),
  },
  contactIconContainer: {
    width: scale(24),
    alignItems: 'center',
  },
  contactDetails: {
    flex: 1,
    gap: 4,
  },
  contactEmail: {
    fontSize: moderateScale(16),
  },
  contactLabel: {
    fontSize: moderateScale(14),
  },
  avatarEditWrap: {
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cameraBadgeBtn: {
    position: 'absolute',
    bottom: 8,
    right: 8,
    width: 42,
    height: 42,
    borderRadius: 21,
    borderWidth: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  photoActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    marginTop: verticalScale(12),
  },
  photoActionBtn: {
    paddingHorizontal: scale(14),
    paddingVertical: verticalScale(7),
    borderRadius: moderateScale(16),
  },
  photoActionText: {
    fontSize: moderateScale(13),
    fontWeight: '600',
  },
});

export default UserProfileScreen;
