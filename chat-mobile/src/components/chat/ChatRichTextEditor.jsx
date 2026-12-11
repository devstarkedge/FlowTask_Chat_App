/**
 * ChatRichTextEditor — TipTap WYSIWYG editor for the mobile message composer.
 *
 * Same architecture as web RichTextEditor / Canvas EditorHtml:
 * TipTap in a WebView, RN posts toggleBold/etc., WebView emits { html, text }.
 * Users see bold/italic/underline visually — never raw Markdown.
 */
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { View, StyleSheet, Platform } from 'react-native';
import { WebView } from 'react-native-webview';
import { buildChatEditorHtml } from './buildChatEditorHtml';
import { moderateScale, verticalScale } from '../../utils/responsive';
import logger from '../../utils/logger';

const ChatRichTextEditor = forwardRef(function ChatRichTextEditor(
  {
    placeholder = 'Message...',
    colors,
    initialHtml = '',
    onUpdate,
    onPasteFiles,
    onSelectionChange,
    onMentionQuery,
    onMentionClose,
    onFocus,
    onBlur,
    minHeight = verticalScale(40),
    maxHeight = verticalScale(140),
    style,
  },
  ref,
) {
  const webRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [height, setHeight] = useState(minHeight);
  const contentHeightRef = useRef(minHeight);
  const pendingContentRef = useRef(null);
  const pendingFocusRef = useRef(null);
  const lastHtmlRef = useRef('');
  const lastTextRef = useRef('');

  // Dynamically re-clamp height when minHeight or maxHeight changes (e.g. keyboard open/close, orientation/screen resize)
  useEffect(() => {
    const raw = contentHeightRef.current || minHeight;
    const clamped = Math.min(maxHeight, Math.max(minHeight, Math.round(raw)));
    setHeight((prev) => (Math.abs(prev - clamped) < 1 ? prev : clamped));
  }, [minHeight, maxHeight]);

  const isDark =
    colors?.background === '#000000' ||
    colors?.background === '#1A1D21' ||
    colors?.isDark === true;

  const htmlSource = useMemo(
    () => ({
      html: buildChatEditorHtml({
        placeholder,
        dark: isDark,
        textColor: colors?.inputText || colors?.textPrimary,
        placeholderColor: colors?.inputPlaceholder || colors?.textTertiary,
        linkColor: colors?.info || '#3B82F6',
      }),
    }),
    [placeholder, isDark, colors?.inputText, colors?.textPrimary, colors?.inputPlaceholder, colors?.textTertiary, colors?.info],
  );

  // Remounting the document requires a fresh ready handshake
  useEffect(() => {
    setReady(false);
    pendingContentRef.current = lastHtmlRef.current || initialHtml || null;
  }, [htmlSource]);

  const sendCommand = useCallback((command, value = null) => {
    if (!webRef.current) return;
    webRef.current.postMessage(JSON.stringify({ command, value }));
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      focus: (position = 'start') => {
        if (ready) sendCommand('focus', position);
        else pendingFocusRef.current = position;
      },
      blur: () => sendCommand('blur'),
      clear: () => {
        lastHtmlRef.current = '';
        lastTextRef.current = '';
        sendCommand('clear');
      },
      setContent: (html, plainText, options = {}) => {
        const next = html || '';
        lastHtmlRef.current = next;
        lastTextRef.current = plainText ?? next.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ');
        const payload = options && typeof options === 'object' && options.focus
          ? { html: next, focus: options.focus }
          : next;
        if (ready) sendCommand('setContent', payload);
        else {
          pendingContentRef.current = payload;
          if (options?.focus) pendingFocusRef.current = options.focus;
        }
      },
      getContent: () => ({
        html: lastHtmlRef.current,
        text: lastTextRef.current,
      }),
      isReady: () => ready,
      toggleBold: () => sendCommand('toggleBold'),
      toggleItalic: () => sendCommand('toggleItalic'),
      toggleUnderline: () => sendCommand('toggleUnderline'),
      toggleStrike: () => sendCommand('toggleStrike'),
      toggleBulletList: () => sendCommand('toggleBulletList'),
      toggleOrderedList: () => sendCommand('toggleOrderedList'),
      toggleBlockquote: () => sendCommand('toggleBlockquote'),
      toggleCode: () => sendCommand('toggleCode'),
      toggleCodeBlock: () => sendCommand('toggleCodeBlock'),
      setLink: (href) => sendCommand('setLink', href),
      insertContent: (content) => sendCommand('insertContent', content),
      insertText: (text) => sendCommand('insertText', text),
      insertMention: (attrs) => sendCommand('insertMention', attrs),
      dismissMention: () => sendCommand('dismissMention'),
      insertEmoji: (emoji) => sendCommand('insertText', emoji),
    }),
    [ready, sendCommand],
  );

  useEffect(() => {
    if (!ready) return;
    sendCommand('setTheme', isDark ? 'dark' : 'light');
  }, [ready, isDark, sendCommand]);

  useEffect(() => {
    if (!ready) return;
    if (pendingContentRef.current != null) {
      sendCommand('setContent', pendingContentRef.current);
      pendingContentRef.current = null;
    } else if (initialHtml) {
      sendCommand('setContent', initialHtml);
    }
    if (pendingFocusRef.current != null) {
      sendCommand('focus', pendingFocusRef.current);
      pendingFocusRef.current = null;
    }
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleMessage = useCallback(
    (event) => {
      let data;
      try {
        data = JSON.parse(event.nativeEvent.data);
      } catch {
        return;
      }

      switch (data.type) {
        case 'pasteFiles':
          onPasteFiles?.(data.files || []);
          break;
        case 'pasteError':
          onPasteFiles?.([], data.message || 'The clipboard file could not be read.');
          break;
        case 'ready':
          setReady(true);
          break;
        case 'update': {
          lastHtmlRef.current = data.html || '';
          lastTextRef.current = data.text || '';
          const isEmpty = !(data.text || '').trim();
          onUpdate?.({
            html: lastHtmlRef.current,
            text: lastTextRef.current,
            isEmpty,
          });
          break;
        }
        case 'selection':
          onSelectionChange?.(data);
          break;
        case 'height': {
          const raw = Math.round(data.height || minHeight);
          contentHeightRef.current = raw;
          const clamped = Math.min(maxHeight, Math.max(minHeight, raw));
          setHeight((prev) => (Math.abs(prev - clamped) < 1 ? prev : clamped));
          break;
        }
        case 'mentionQuery':
          onMentionQuery?.(data.query || '');
          break;
        case 'mentionClose':
          onMentionClose?.();
          break;
        case 'focus':
          onFocus?.();
          break;
        case 'blur':
          onBlur?.();
          break;
        case 'error':
          logger.error('[ChatRichTextEditor]', data.message || data);
          break;
        default:
          break;
      }
    },
    [
      minHeight,
      onPasteFiles,
      maxHeight,
      onUpdate,
      onSelectionChange,
      onMentionQuery,
      onMentionClose,
      onFocus,
      onBlur,
    ],
  );

  const isScrollable =
    (contentHeightRef.current > height + 2) || (height >= maxHeight - 1);

  return (
    <View style={[styles.wrap, { height, minHeight, maxHeight }, style]}>
      <WebView
        ref={webRef}
        source={htmlSource}
        onMessage={handleMessage}
        style={[styles.webview, { backgroundColor: 'transparent' }]}
        containerStyle={{ backgroundColor: 'transparent' }}
        originWhitelist={['*']}
        javaScriptEnabled
        domStorageEnabled
        allowFileAccess
        scrollEnabled={isScrollable}
        showsVerticalScrollIndicator={isScrollable}
        showsHorizontalScrollIndicator={false}
        bounces={false}
        hideKeyboardAccessoryView
        keyboardDisplayRequiresUserAction={false}
        mixedContentMode="always"
        setSupportMultipleWindows={false}
        opaque={false}
        androidLayerType={Platform.OS === 'android' ? 'hardware' : undefined}
        nestedScrollEnabled={true}
        overScrollMode="never"
      />
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: {
    width: '100%',
    minHeight: moderateScale(40),
    overflow: 'hidden',
    backgroundColor: 'transparent',
  },
  webview: {
    flex: 1,
    backgroundColor: 'transparent',
    width: '100%',
  },
});

export default ChatRichTextEditor;
