import { requireNativeViewManager } from 'expo-modules-core';
import React from 'react';
import { View } from 'react-native';

import type { MailHtmlWebViewProps, NativeMailHtmlWebViewProps } from './types';

function resolveNativeMailHtmlWebView(): React.ComponentType<NativeMailHtmlWebViewProps> | null {
  try {
    return requireNativeViewManager<NativeMailHtmlWebViewProps>('MailHtmlWebView');
  } catch {
    return null;
  }
}

const NativeMailHtmlWebView = resolveNativeMailHtmlWebView();

export function isNativeMailHtmlWebViewAvailable(): boolean {
  return NativeMailHtmlWebView !== null;
}

/**
 * Thin React Native bridge for the native `MailHtmlWebView` (Swift `WKWebView`
 * on iOS, Kotlin `android.webkit.WebView` on Android).
 *
 * In non-native test environments where the Expo native view manager is absent,
 * renders a deterministic host `View` carrying the exact native props so unit
 * tests can exercise `MailHtmlReader` through its real event callbacks.
 */
export function MailHtmlWebView({
  documentId,
  html,
  securityPolicy,
  scrollable = false,
  resetZoomToken = 0,
  style,
  testID,
  onContentSizeChange,
  onZoomChange,
  onLinkPress,
  onLoadError,
}: MailHtmlWebViewProps) {
  const nativeProps: NativeMailHtmlWebViewProps = {
    documentId,
    html,
    policyMode: securityPolicy.mode,
    allowedLinkSchemes: securityPolicy.allowedLinkSchemes,
    allowedProxyOrigin: securityPolicy.allowedProxyOrigin,
    allowedProxyPath: securityPolicy.allowedProxyPath,
    allowedProxyPrefix: securityPolicy.allowedProxyPrefix,
    allowDirectImages: securityPolicy.allowDirectImages,
    iosContentRuleListJson: securityPolicy.iosContentRuleListJson,
    scrollable,
    resetZoomToken,
    style,
    testID,
    onContentSizeChange: onContentSizeChange
      ? (event) => onContentSizeChange(event.nativeEvent)
      : undefined,
    onZoomChange: onZoomChange ? (event) => onZoomChange(event.nativeEvent) : undefined,
    onLinkPress: onLinkPress ? (event) => onLinkPress(event.nativeEvent) : undefined,
    onLoadError: onLoadError ? (event) => onLoadError(event.nativeEvent) : undefined,
  };

  if (NativeMailHtmlWebView) {
    return <NativeMailHtmlWebView {...nativeProps} />;
  }

  return <View {...(nativeProps as unknown as Record<string, unknown>)} />;
}
