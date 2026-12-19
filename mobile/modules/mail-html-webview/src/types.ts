import type { StyleProp, ViewStyle } from 'react-native';

import type {
  AllowedLinkScheme,
  MailHtmlFirewallMode,
  MailHtmlSecurityPolicy,
} from '../../../src/mail/html-pipeline';

export interface MailHtmlContentSizeEvent {
  readonly width: number;
  readonly height: number;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly baseScale: number;
  readonly isPotentiallyClipped: boolean;
  readonly clippedReason?: string | null;
}

export interface MailHtmlZoomChangeEvent {
  readonly zoomScale: number;
  readonly isZoomed: boolean;
}

export interface MailHtmlLinkPressEvent {
  readonly url: string;
  readonly scheme: AllowedLinkScheme | string;
}

export interface MailHtmlLoadErrorEvent {
  readonly message: string;
}

export interface MailHtmlNativeEvent<T> {
  readonly nativeEvent: T;
}

export interface NativeMailHtmlWebViewProps {
  readonly documentId: string;
  readonly html: string;
  readonly policyMode: MailHtmlFirewallMode;
  readonly allowedLinkSchemes: readonly string[];
  readonly allowedProxyOrigin?: string | null;
  readonly allowedProxyPath?: string | null;
  readonly allowedProxyPrefix?: string | null;
  readonly allowDirectImages: boolean;
  readonly iosContentRuleListJson: string;
  readonly scrollable: boolean;
  readonly resetZoomToken: number;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
  readonly onContentSizeChange?: (event: MailHtmlNativeEvent<MailHtmlContentSizeEvent>) => void;
  readonly onZoomChange?: (event: MailHtmlNativeEvent<MailHtmlZoomChangeEvent>) => void;
  readonly onLinkPress?: (event: MailHtmlNativeEvent<MailHtmlLinkPressEvent>) => void;
  readonly onLoadError?: (event: MailHtmlNativeEvent<MailHtmlLoadErrorEvent>) => void;
}

export interface MailHtmlWebViewProps {
  readonly documentId: string;
  readonly html: string;
  readonly securityPolicy: MailHtmlSecurityPolicy;
  readonly scrollable?: boolean;
  readonly resetZoomToken?: number;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
  readonly onContentSizeChange?: (event: MailHtmlContentSizeEvent) => void;
  readonly onZoomChange?: (event: MailHtmlZoomChangeEvent) => void;
  readonly onLinkPress?: (event: MailHtmlLinkPressEvent) => void;
  readonly onLoadError?: (event: MailHtmlLoadErrorEvent) => void;
}
