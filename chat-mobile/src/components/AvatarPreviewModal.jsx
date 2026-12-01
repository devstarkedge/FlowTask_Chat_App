import React from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Image,
  ActivityIndicator,
  useWindowDimensions,
  StatusBar,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { X, Image as ImageIcon, Check } from 'lucide-react-native';
import AccessibleModal from './AccessibleModal';
import { useThemeStore } from '../stores/themeStore';
import { scale, verticalScale, moderateScale } from '../utils/responsive';

const AvatarPreviewContent = ({
  asset,
  isSaving,
  isChoosing,
  onSave,
  onChooseImage,
  onCancel,
}) => {
  const { colors } = useThemeStore();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();

  const busy = isSaving || isChoosing;
  const previewSize = Math.max(
    180,
    Math.min(width - scale(48), height * 0.42, scale(320))
  );

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background }]}
      edges={['top', 'bottom', 'left', 'right']}
    >
      <StatusBar
        barStyle={colors.effectiveTheme === 'dark' ? 'light-content' : 'dark-content'}
      />

      {/* Header */}
      <View
        style={[
          styles.header,
          {
            paddingTop: Math.max(insets.top > 0 ? verticalScale(8) : verticalScale(12), verticalScale(8)),
            borderBottomColor: colors.border,
          },
        ]}
      >
        <TouchableOpacity
          onPress={onCancel}
          disabled={busy}
          style={[
            styles.closeBtn,
            { backgroundColor: colors.backgroundSecondary, opacity: busy ? 0.5 : 1 },
          ]}
          accessibilityRole="button"
          accessibilityLabel="Cancel profile photo update"
        >
          <X size={20} color={colors.textPrimary} />
        </TouchableOpacity>

        <Text style={[styles.headerTitle, { color: colors.textPrimary }]}>
          Preview Photo
        </Text>

        <View style={styles.headerSpacer} />
      </View>

      {/* Preview Image */}
      <View style={styles.previewBody}>
        <View
          style={[
            styles.imageFrame,
            {
              width: previewSize,
              height: previewSize,
              borderRadius: previewSize / 2,
              borderColor: colors.border,
              backgroundColor: colors.backgroundSecondary,
            },
          ]}
        >
          {asset?.uri ? (
            <>
              <Image
                testID="avatar-preview-image"
                source={{ uri: asset.uri }}
                style={[
                  styles.previewImage,
                  {
                    width: previewSize,
                    height: previewSize,
                    borderRadius: previewSize / 2,
                  },
                ]}
                resizeMode="cover"
              />
              <View pointerEvents="none" style={styles.cropGridOverlay}>
                <View style={[styles.gridLineV, { left: '33.33%' }]} />
                <View style={[styles.gridLineV, { left: '66.66%' }]} />
                <View style={[styles.gridLineH, { top: '33.33%' }]} />
                <View style={[styles.gridLineH, { top: '66.66%' }]} />
              </View>
            </>
          ) : null}
        </View>
        <Text style={[styles.helperText, { color: colors.textSecondary }]}>
          This is how your profile photo will appear.
        </Text>
      </View>

      {/* Bottom Action Bar */}
      <View
        style={[
          styles.footer,
          {
            borderTopColor: colors.border,
            backgroundColor: colors.background,
            paddingBottom: Math.max(insets.bottom, verticalScale(16)),
          },
        ]}
      >
        <TouchableOpacity
          onPress={onChooseImage}
          disabled={busy}
          activeOpacity={0.8}
          style={[
            styles.actionBtn,
            styles.secondaryBtn,
            {
              backgroundColor: colors.backgroundSecondary,
              borderColor: colors.border,
              opacity: busy ? 0.6 : 1,
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel="Choose Image"
        >
          {isChoosing ? (
            <ActivityIndicator size="small" color={colors.textPrimary} />
          ) : (
            <ImageIcon size={18} color={colors.textPrimary} />
          )}
          <Text style={[styles.btnText, { color: colors.textPrimary }]}>
            Choose Image
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={onSave}
          disabled={busy}
          activeOpacity={0.8}
          style={[
            styles.actionBtn,
            styles.primaryBtn,
            {
              backgroundColor: colors.primary,
              opacity: busy ? 0.7 : 1,
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel="Save Image"
        >
          {isSaving ? (
            <ActivityIndicator size="small" color="#FFFFFF" />
          ) : (
            <Check size={18} color="#FFFFFF" />
          )}
          <Text style={[styles.btnText, { color: '#FFFFFF' }]}>
            {isSaving ? 'Saving...' : 'Save Image'}
          </Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
};

const AvatarPreviewModal = ({
  visible,
  asset,
  isSaving = false,
  isChoosing = false,
  onSave,
  onChooseImage,
  onCancel,
}) => {
  return (
    <AccessibleModal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      statusBarTranslucent={false}
      onRequestClose={() => {
        if (!isSaving && !isChoosing) {
          onCancel?.();
        }
      }}
    >
      <AvatarPreviewContent
        asset={asset}
        isSaving={isSaving}
        isChoosing={isChoosing}
        onSave={onSave}
        onChooseImage={onChooseImage}
        onCancel={onCancel}
      />
    </AccessibleModal>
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
    paddingBottom: verticalScale(12),
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  closeBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    fontSize: moderateScale(17),
    fontWeight: '700',
  },
  headerSpacer: {
    width: 38,
  },
  previewBody: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: scale(24),
  },
  imageFrame: {
    borderWidth: 2,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewImage: {
    backgroundColor: 'transparent',
  },
  cropGridOverlay: {
    ...StyleSheet.absoluteFillObject,
  },
  gridLineV: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: StyleSheet.hairlineWidth,
    backgroundColor: 'rgba(255, 255, 255, 0.35)',
  },
  gridLineH: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: StyleSheet.hairlineWidth,
    backgroundColor: 'rgba(255, 255, 255, 0.35)',
  },
  helperText: {
    marginTop: verticalScale(18),
    fontSize: moderateScale(14),
    textAlign: 'center',
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: scale(12),
    paddingHorizontal: scale(16),
    paddingTop: verticalScale(14),
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  actionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 48,
    paddingVertical: verticalScale(12),
    paddingHorizontal: scale(12),
    borderRadius: moderateScale(12),
  },
  secondaryBtn: {
    borderWidth: 1,
  },
  primaryBtn: {},
  btnText: {
    fontSize: moderateScale(15),
    fontWeight: '600',
  },
});

export default AvatarPreviewModal;
