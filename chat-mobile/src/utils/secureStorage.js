/**
 * Native credentials must use secure storage. AsyncStorage is web-only.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import logger from './logger';

let SecureStore = null;
if (Platform.OS !== 'web') {
  try {
    SecureStore = require('expo-secure-store');
  } catch (_) {
    // Native operations below fail closed rather than storing tokens in plaintext.
  }
}

const isNative = Platform.OS !== 'web';
function nativeStorage() {
  if (!SecureStore?.setItemAsync || !SecureStore?.getItemAsync || !SecureStore?.deleteItemAsync) {
    throw new Error('Secure storage is unavailable. Reinstall a supported TaskChat build.');
  }
  return SecureStore;
}

const OPTIONS = {
  keychainAccessible: SecureStore?.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY ?? SecureStore?.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export const secureSet = async (key, value) => {
  if (isNative) {
    const storage = nativeStorage();
    try {
      await storage.setItemAsync(key, value, OPTIONS);
      await AsyncStorage.removeItem(key);
    } catch (e) {
      logger.warn('[SecureStorage] secureSet failed', { key, error: e?.message || 'unknown' });
      throw e;
    }
  } else {
    await AsyncStorage.setItem(key, value);
  }
};

export const secureGet = async (key) => {
  if (isNative) {
    const storage = nativeStorage();
    try {
      const val = await storage.getItemAsync(key, OPTIONS);
      if (val !== null && val !== undefined) return val;
      const fallbackVal = await storage.getItemAsync(key);
      if (fallbackVal !== null && fallbackVal !== undefined) {
        logger.info('[SecureStorage] Read succeeded via default-options fallback', { key });
      }
      return fallbackVal;
    } catch (e) {
      logger.warn('[SecureStorage] getItemAsync(OPTIONS) threw, trying fallback', {
        key,
        error: e?.message || 'unknown',
      });
      return await storage.getItemAsync(key).catch((fallbackErr) => {
        logger.error('[SecureStorage] Fallback getItemAsync also failed', {
          key,
          error: fallbackErr?.message || 'unknown',
        });
        return null;
      });
    }
  }
  return AsyncStorage.getItem(key);
};

export const secureDelete = async (key) => {
  if (isNative) {
    const storage = nativeStorage();
    await Promise.all([storage.deleteItemAsync(key), AsyncStorage.removeItem(key)]);
  } else {
    await AsyncStorage.removeItem(key);
  }
};

export const secureMultiRemove = async (keys) => {
  await Promise.all(keys.map(secureDelete));
};
