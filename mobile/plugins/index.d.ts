import type { AndroidManifest, ConfigPlugin, InfoPlist } from '@expo/config-plugins';

export type AppVariant = 'production' | 'development';

export interface IosTargetIdentity {
  readonly name: string;
  readonly bundleIdentifier: string;
  readonly appGroup: string;
  readonly keychainAccessGroup: string;
  readonly testOnly: boolean;
  readonly enabled: boolean;
}

export interface IdentityVariantConfig {
  readonly displayName: string;
  readonly ios: {
    readonly bundleIdentifier: string;
    readonly appGroup: string;
    readonly keychainAccessGroup: string;
    readonly targets: Readonly<Record<string, IosTargetIdentity>>;
  };
  readonly android: {
    readonly applicationId: string;
  };
  readonly oauth: {
    readonly scheme: string;
    readonly redirectUri: string;
  };
}

export interface IdentityManifest {
  readonly schemaVersion: 1;
  readonly publisher: {
    readonly accountType: 'individual';
    readonly iosTeamId: string | null;
    readonly iosTeamIdEnv: string;
  };
  readonly oauth: {
    readonly clientId: string;
    readonly scopes: readonly string[];
    readonly redirectPath: string;
  };
  readonly pushRelay: {
    readonly url: string | null;
  };
  readonly variants: Readonly<Record<AppVariant, IdentityVariantConfig>>;
}

export interface ResolvedOutpostIdentity {
  readonly variant: AppVariant;
  readonly displayName: string;
  readonly publisherAccountType: 'individual';
  readonly iosTeamId: string | null;
  readonly ios: IdentityVariantConfig['ios'];
  readonly android: IdentityVariantConfig['android'];
  readonly oauth: {
    readonly clientId: string;
    readonly scopes: readonly string[];
    readonly scheme: string;
    readonly redirectUri: string;
  };
  readonly pushRelayUrl: string | null;
}

export interface AndroidNetworkSecurityPluginOptions {
  readonly variant: AppVariant;
}

export interface BackupExclusionPluginOptions {
  readonly appGroup: string;
}

export interface OutpostIdentityPluginOptions {
  readonly identity: ResolvedOutpostIdentity;
}

export interface IosHelperTargetConfig {
  readonly targetName: string;
  readonly bundleIdentifier: string;
  readonly appGroup: string;
  readonly keychainAccessGroup: string;
  readonly entitlements: {
    readonly 'com.apple.security.application-groups': readonly string[];
    readonly 'keychain-access-groups': readonly string[];
  };
  readonly infoPlist: {
    readonly CFBundleDisplayName: string;
    readonly CFBundleIdentifier: string;
    readonly CFBundleName: string;
    readonly OutpostAppGroup: string;
    readonly OutpostKeychainAccessGroup: string;
    readonly OutpostOAuthClientId: string;
    readonly OutpostTestOnlyHelper: true;
  };
}

export const APPLE_TEAM_ID_PATTERN: RegExp;
export const ANDROID_NETWORK_SECURITY_CONFIG_RESOURCE: string;
export const ANDROID_NETWORK_SECURITY_XML_RELATIVE_PATH: string;
export const ANDROID_NETWORK_SECURITY_DEBUG_XML_RELATIVE_PATH: string;
export const ANDROID_BACKUP_RULES_RESOURCE: string;
export const ANDROID_DATA_EXTRACTION_RULES_RESOURCE: string;
export const ANDROID_BACKUP_RULES_RELATIVE_PATH: string;
export const ANDROID_DATA_EXTRACTION_RULES_RELATIVE_PATH: string;
export const IOS_BACKUP_EXCLUSION_SWIFT_FILENAME: string;
export const IOS_BACKUP_EXCLUSION_MARKER: string;
export const IOS_HELPER_PODFILE_MARKER: string;

export function defaultManifestPath(): string;
export function resolveVariantName(rawVariant: string | undefined): AppVariant;
export function validateAppleTeamId(teamId: string, source: string): string;
export function loadIdentityManifest(manifestPath?: string): IdentityManifest;
export function resolveIdentity(
  manifest: IdentityManifest,
  variant: AppVariant,
  env?: Readonly<Record<string, string | undefined>>,
): ResolvedOutpostIdentity;

export function renderAndroidNetworkSecurityConfig(): string;
export function renderAndroidDebugNetworkSecurityConfig(): string;
export function applyAndroidNetworkSecurityManifest(
  androidManifest: AndroidManifest,
  variant: AppVariant,
): AndroidManifest;
export const withAndroidNetworkSecurity: ConfigPlugin<AndroidNetworkSecurityPluginOptions>;

export function renderAndroidBackupRules(): string;
export function renderAndroidDataExtractionRules(): string;
export function applyAndroidBackupExclusionManifest(
  androidManifest: AndroidManifest,
): AndroidManifest;
export function renderIosBackupExclusionSwift(appGroup: string): string;
export function applyIosBackupExclusionToAppDelegate(contents: string, appGroup: string): string;
export const withBackupExclusion: ConfigPlugin<BackupExclusionPluginOptions>;

export function applyIosIdentityEntitlements(
  entitlements: Record<string, unknown>,
  identity: ResolvedOutpostIdentity,
): Record<string, unknown>;
export function applyIosIdentityInfoPlist(
  infoPlist: InfoPlist,
  identity: ResolvedOutpostIdentity,
): InfoPlist;
export function applyIosHelperPodfileTarget(
  podfileContents: string,
  helper: IosHelperTargetConfig,
): string;
export function buildIosHelperTargetConfig(
  identity: ResolvedOutpostIdentity,
): IosHelperTargetConfig | null;
export function renderIosHelperTargetEntitlementsPlist(helper: IosHelperTargetConfig): string;
export function renderIosHelperTargetInfoPlist(helper: IosHelperTargetConfig): string;
export function renderIosHelperStubSwift(helper: IosHelperTargetConfig): string;
export const withOutpostIdentity: ConfigPlugin<OutpostIdentityPluginOptions>;

export const PALETTE_IDS: readonly string[];
export function writeOutpostAppIconSets(sourceDir: string, xcassetsDir: string): number;
export const withOutpostAppIcons: ConfigPlugin<void>;

export const ANDROID_PROGUARD_RULES_MARKER: string;
export const ANDROID_PROGUARD_RULES_RELATIVE_PATH: string;
export function renderOutpostAndroidProguardBlock(): string;
export function applyAndroidProguardRules(contents: string): string;
export const withAndroidProguardRules: ConfigPlugin<void>;

export const ANDROID_BLOCKED_PERMISSIONS: readonly string[];
export const ANDROID_LINK_INTENT_QUERIES: readonly {
  readonly action: string;
  readonly scheme: string;
}[];
export const ANDROID_REQUIRED_PERMISSIONS: readonly string[];
export const IOS_ALLOWED_BACKGROUND_MODES: readonly string[];
export const IOS_BACKGROUND_MAIL_TASK_IDENTIFIER: string;
export const IOS_CAMERA_USAGE_DESCRIPTION: string;
export const IOS_MAPS_QUERY_SCHEMES: readonly string[];
export const IOS_MICROPHONE_USAGE_DESCRIPTION: string;
export const IOS_PHOTO_LIBRARY_USAGE_DESCRIPTION: string;
export function applyAndroidPermissionHygieneManifest(
  androidManifest: AndroidManifest,
): AndroidManifest;
export function applyIosBackgroundAndPermissionInfoPlist(infoPlist: InfoPlist): InfoPlist;
export const withOutpostPermissions: ConfigPlugin<void>;
