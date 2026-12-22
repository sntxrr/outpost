import type { ResolvedOutpostIdentity } from '../plugins';

export const EXPECTED_ANDROID_FOREGROUND_SERVICES: Readonly<Record<string, string>>;
export const ALLOWED_ANDROID_FOREGROUND_SERVICE_PERMISSIONS: readonly string[];
export const ANDROID_SHARE_ACTIVITY_NAME: string;
export const ANDROID_SHARE_INTENT_ACTIONS: readonly string[];
export const ANDROID_SHARE_REQUIRED_MIME_TYPES: readonly string[];

export function parsePlistXml(xml: string): unknown;

export function validateAndroidShareModuleManifestXml(
  xml: string,
  options?: {
    readonly variant?: 'production' | 'development';
  },
): string[];

export function validatePrebuiltAndroidManifestXml(
  xml: string,
  options?: {
    readonly variant?: 'production' | 'development';
    readonly isMergedManifest?: boolean;
  },
): string[];

export function validatePrebuiltAndroidDir(options: {
  readonly androidDir: string;
  readonly identity: ResolvedOutpostIdentity;
  readonly requireGoogleServices?: boolean;
  readonly mergedManifestPath?: string;
  readonly shareModuleManifestPath?: string;
}): string[];

export interface PrebuiltIosExtensionXml {
  readonly infoPlistXml: string;
  readonly entitlementsXml: string;
}

export function validatePrebuiltIosPlistAndEntitlements(options: {
  readonly mainInfoPlistXml: string;
  readonly mainEntitlementsXml: string;
  readonly nseInfoPlistXml?: string;
  readonly nseEntitlementsXml?: string;
  readonly extensions?: Readonly<Record<string, PrebuiltIosExtensionXml>>;
  readonly identity: ResolvedOutpostIdentity;
  readonly requireTeamId?: boolean;
  readonly expectNotificationFiltering?: boolean;
  readonly expectMailClient?: boolean;
  readonly pbxprojContents?: string;
}): string[];

export function validatePrebuiltIosDir(options: {
  readonly iosDir: string;
  readonly identity: ResolvedOutpostIdentity;
  readonly requireTeamId?: boolean;
  readonly expectNotificationFiltering?: boolean;
  readonly expectMailClient?: boolean;
}): string[];

export function checkPrebuiltManifests(options?: {
  readonly mobileRoot?: string;
  readonly iosDir?: string;
  readonly androidDir?: string;
  readonly mergedManifestPath?: string;
  readonly platform?: 'all' | 'ios' | 'android';
  readonly variant?: 'production' | 'development';
  readonly requireTeamId?: boolean;
  readonly requireGoogleServices?: boolean;
  readonly expectNotificationFiltering?: boolean;
  readonly expectMailClient?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): {
  readonly ok: boolean;
  readonly errors: readonly string[];
};
