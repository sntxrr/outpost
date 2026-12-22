import React, { useCallback, useMemo, useState } from 'react';
import {
  Linking,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import {
  MailHtmlWebView,
  type MailHtmlContentSizeEvent,
  type MailHtmlLinkPressEvent,
  type MailHtmlZoomChangeEvent,
} from '../../modules/mail-html-webview/src';
import { useOpenExternalLink } from '../navigation/external-link';
import { useTheme } from '../theme';

import { classifyLinkUrl, type PreparedMailHtml } from './html-pipeline';

export const MIN_MAIL_HTML_HEIGHT = 64;
export const MAIL_HTML_LIGHT_CANVAS = '#FFFFFF';
export const ZOOM_RESET_THRESHOLD = 1.02;

export interface MailHtmlReaderProps {
  readonly document: PreparedMailHtml;
  readonly subject?: string;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
  readonly onOpenExternalUrl?: (url: string) => void;
  readonly onComposeMailto?: (url: string) => void;
  readonly onDialTel?: (url: string) => void;
  readonly onContentSizeChange?: (event: MailHtmlContentSizeEvent) => void;
}

/**
 * Shared React Native HTML email reader over the native `MailHtmlWebView`
 * module (ADR-0034).
 *
 * - Single-scroll height sizing (`scrollable={false}`, zero nested vertical scrollbars)
 * - Fixed light `#FFFFFF` email canvas in both Light and Dark modes
 * - Floating `"Reset zoom"` chip when pinch-zoomed beyond 1×
 * - `"This message may be cut off. View full message."` fallback opening an
 *   in-app full-screen modal sheet hosting one scrollable, pinch-zoomable
 *   `MailHtmlWebView` under the identical zero-script sandbox
 * - Defense-in-depth link scheme routing (`https:`, `http:`, `mailto:`, `tel:`)
 */
export function MailHtmlReader(props: MailHtmlReaderProps) {
  const documentId = useMemo(
    () =>
      `${props.document.messageId}:${props.document.securityPolicy.mode}:${props.document.html.length}`,
    [props.document.html.length, props.document.messageId, props.document.securityPolicy.mode],
  );

  return <MailHtmlReaderInner key={documentId} documentId={documentId} {...props} />;
}

interface MailHtmlReaderInnerProps extends MailHtmlReaderProps {
  readonly documentId: string;
}

function MailHtmlReaderInner({
  document,
  documentId,
  subject,
  style,
  testID,
  onOpenExternalUrl,
  onComposeMailto,
  onDialTel,
  onContentSizeChange,
}: MailHtmlReaderInnerProps) {
  const { theme } = useTheme();
  const openExternal = useOpenExternalLink();

  const [measuredHeight, setMeasuredHeight] = useState<number>(MIN_MAIL_HTML_HEIGHT);
  const [isZoomed, setIsZoomed] = useState<boolean>(false);
  const [resetZoomToken, setResetZoomToken] = useState<number>(0);
  const [isPotentiallyClipped, setIsPotentiallyClipped] = useState<boolean>(false);
  const [fullModalOpen, setFullModalOpen] = useState<boolean>(false);
  const [modalResetZoomToken, setModalResetZoomToken] = useState<number>(0);
  const [isModalZoomed, setIsModalZoomed] = useState<boolean>(false);

  const handleContentSizeChange = useCallback(
    (event: MailHtmlContentSizeEvent) => {
      if (Number.isFinite(event.height) && event.height > 0) {
        setMeasuredHeight(Math.max(MIN_MAIL_HTML_HEIGHT, Math.ceil(event.height)));
      }
      setIsPotentiallyClipped(Boolean(event.isPotentiallyClipped));
      onContentSizeChange?.(event);
    },
    [onContentSizeChange],
  );

  const handleLoadError = useCallback(() => {
    setIsPotentiallyClipped(true);
  }, []);

  const handleZoomChange = useCallback((event: MailHtmlZoomChangeEvent) => {
    setIsZoomed(Boolean(event.isZoomed) || event.zoomScale > ZOOM_RESET_THRESHOLD);
  }, []);

  const handleResetZoom = useCallback(() => {
    setResetZoomToken((token) => token + 1);
    setIsZoomed(false);
  }, []);

  const handleModalZoomChange = useCallback((event: MailHtmlZoomChangeEvent) => {
    setIsModalZoomed(Boolean(event.isZoomed) || event.zoomScale > ZOOM_RESET_THRESHOLD);
  }, []);

  const handleModalResetZoom = useCallback(() => {
    setModalResetZoomToken((token) => token + 1);
    setIsModalZoomed(false);
  }, []);

  const handleLinkPress = useCallback(
    (event: MailHtmlLinkPressEvent) => {
      const classified = classifyLinkUrl(event.url);
      if (!classified.allowed) {
        return;
      }
      if (classified.action === 'browser') {
        if (onOpenExternalUrl) {
          onOpenExternalUrl(classified.href);
        } else {
          void openExternal(classified.href);
        }
        return;
      }
      if (classified.action === 'composer') {
        if (onComposeMailto) {
          onComposeMailto(classified.href);
        } else {
          void Linking.openURL(classified.href);
        }
        return;
      }
      if (classified.action === 'dialer') {
        if (onDialTel) {
          onDialTel(classified.href);
        } else {
          void Linking.openURL(classified.href);
        }
      }
    },
    [onComposeMailto, onDialTel, onOpenExternalUrl, openExternal],
  );

  const modalTitle = (subject ?? '').trim() || 'Full message';

  return (
    <View style={[styles.root, style]} testID={testID ?? 'mail-html-reader'}>
      <View
        style={[
          styles.canvas,
          {
            backgroundColor: MAIL_HTML_LIGHT_CANVAS,
            borderRadius: theme.radii.sm,
          },
        ]}
        testID="mail-html-canvas"
      >
        <MailHtmlWebView
          testID="mail-html-webview"
          documentId={documentId}
          html={document.html}
          securityPolicy={document.securityPolicy}
          scrollable={false}
          resetZoomToken={resetZoomToken}
          style={[styles.webView, { height: measuredHeight }]}
          onContentSizeChange={handleContentSizeChange}
          onZoomChange={handleZoomChange}
          onLinkPress={handleLinkPress}
          onLoadError={handleLoadError}
        />

        {isZoomed ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Reset zoom"
            onPress={handleResetZoom}
            testID="mail-html-reset-zoom"
            style={[
              styles.resetZoomChip,
              {
                backgroundColor: theme.colors.bgElevated,
                borderColor: theme.colors.borderStrong,
                borderRadius: theme.radii.pill,
              },
            ]}
          >
            <Text style={[styles.resetZoomLabel, { color: theme.colors.textPrimary }]}>Reset zoom</Text>
          </Pressable>
        ) : null}
      </View>

      {isPotentiallyClipped ? (
        <View
          accessibilityRole="alert"
          testID="mail-html-cutoff-bar"
          style={[
            styles.cutoffBar,
            {
              backgroundColor: theme.colors.bgSubtle,
              borderColor: theme.colors.borderHairline,
            },
          ]}
        >
          <Text style={[styles.cutoffText, { color: theme.colors.textSecondary }]}>
            This message may be cut off.
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="View full message."
            onPress={() => setFullModalOpen(true)}
            testID="mail-html-view-full-button"
            hitSlop={8}
          >
            <Text style={[styles.cutoffAction, { color: theme.colors.accent }]}>
              View full message.
            </Text>
          </Pressable>
        </View>
      ) : null}

      <Modal
        visible={fullModalOpen}
        animationType="slide"
        presentationStyle="fullScreen"
        onRequestClose={() => setFullModalOpen(false)}
      >
        <SafeAreaView
          style={[styles.modalContainer, { backgroundColor: theme.colors.bgCanvas }]}
          testID="mail-html-full-modal"
        >
          <View
            style={[
              styles.modalHeader,
              {
                backgroundColor: theme.colors.bgCanvas,
                borderBottomColor: theme.colors.borderHairline,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[styles.modalTitle, { color: theme.colors.textPrimary }]}
              testID="mail-html-full-modal-title"
            >
              {modalTitle}
            </Text>
            <View style={styles.modalActions}>
              {isModalZoomed ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Reset zoom"
                  onPress={handleModalResetZoom}
                  testID="mail-html-full-modal-reset-zoom"
                  style={styles.modalHeaderButton}
                >
                  <Text style={[styles.modalHeaderAction, { color: theme.colors.accent }]}>
                    Reset zoom
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close full message"
                onPress={() => setFullModalOpen(false)}
                testID="mail-html-full-modal-close"
                style={styles.modalHeaderButton}
              >
                <Text style={[styles.modalHeaderAction, { color: theme.colors.accent }]}>Done</Text>
              </Pressable>
            </View>
          </View>

          <View
            style={[styles.modalCanvas, { backgroundColor: MAIL_HTML_LIGHT_CANVAS }]}
            testID="mail-html-full-modal-canvas"
          >
            {fullModalOpen ? (
              <MailHtmlWebView
                testID="mail-html-full-modal-webview"
                documentId={`${documentId}:modal`}
                html={document.html}
                securityPolicy={document.securityPolicy}
                scrollable={true}
                resetZoomToken={modalResetZoomToken}
                style={styles.modalWebView}
                onZoomChange={handleModalZoomChange}
                onLinkPress={handleLinkPress}
              />
            ) : null}
          </View>
        </SafeAreaView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    width: '100%',
  },
  canvas: {
    width: '100%',
    overflow: 'hidden',
    position: 'relative',
  },
  webView: {
    width: '100%',
    backgroundColor: MAIL_HTML_LIGHT_CANVAS,
  },
  resetZoomChip: {
    position: 'absolute',
    right: 12,
    bottom: 12,
    minHeight: 36,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  resetZoomLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  cutoffBar: {
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    borderRadius: 6,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  cutoffText: {
    fontSize: 13,
  },
  cutoffAction: {
    fontSize: 13,
    fontWeight: '600',
  },
  modalContainer: {
    flex: 1,
  },
  modalHeader: {
    minHeight: 52,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  modalTitle: {
    flex: 1,
    fontSize: 16,
    fontWeight: '600',
  },
  modalActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  modalHeaderButton: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  modalHeaderAction: {
    fontSize: 15,
    fontWeight: '600',
  },
  modalCanvas: {
    flex: 1,
  },
  modalWebView: {
    flex: 1,
    width: '100%',
    backgroundColor: MAIL_HTML_LIGHT_CANVAS,
  },
});
