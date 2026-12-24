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

export interface IosEntitlementFlags {
  readonly iosNotificationFiltering: boolean;
  readonly iosMailClient: boolean;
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
  readonly entitlements: IosEntitlementFlags;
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
  readonly entitlements: IosEntitlementFlags;
}

export interface AndroidNetworkSecurityPluginOptions {
  readonly variant: AppVariant;
}

export interface BackupExclusionPluginOptions {
  readonly appGroup: string;
}

export interface OutpostIdentityPluginOptions {
  readonly identity: ResolvedOutpostIdentity;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface AndroidPushPluginOptions {
  readonly variant?: AppVariant;
  readonly applicationId?: string;
  readonly googleServicesFile?: string | null;
  readonly requireGoogleServices?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export type IosExtensionKey =
  | 'notificationServiceExtension'
  | 'shareExtension'
  | 'fileProviderExtension';

export interface IosExtensionPodGroup {
  readonly varName: string;
  readonly podspecRelativePath: string;
  readonly podPath: string;
  readonly podNames: readonly string[];
}

export interface IosExtensionTargetConfig {
  readonly extensionKey: IosExtensionKey;
  readonly targetName: string;
  readonly bundleIdentifier: string;
  readonly variant: AppVariant;
  readonly appGroup: string;
  readonly keychainAccessGroup: string;
  readonly extensionPointIdentifier: string;
  readonly principalClass: string;
  readonly podfileMarker: string;
  readonly sourceDirParts: readonly string[];
  readonly defaultStubFilename: string;
  readonly systemFrameworks: readonly string[];
  readonly pods: readonly IosExtensionPodGroup[];
  readonly swiftCompilationFlags: readonly string[];
  readonly enableNotificationFiltering: boolean;
  readonly entitlements: {
    readonly 'com.apple.security.application-groups': readonly string[];
    readonly 'keychain-access-groups': readonly string[];
    readonly 'com.apple.developer.usernotifications.filtering'?: true;
  };
  readonly infoPlist: {
    readonly CFBundleDisplayName: string;
    readonly CFBundleIdentifier: string;
    readonly CFBundleName: string;
    readonly NSExtension: Readonly<Record<string, unknown>>;
    readonly OutpostAppGroup: string;
    readonly OutpostKeychainAccessGroup: string;
    readonly OutpostOAuthClientId: string;
    readonly OutpostIdentityVariant: AppVariant;
    readonly OutpostNotificationFilteringEnabled?: boolean;
    readonly OutpostOAuthScheme?: string;
    readonly NSFaceIDUsageDescription?: string;
  };
}

export type IosNotificationServiceTargetConfig = IosExtensionTargetConfig;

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
export const IOS_EXTENSION_KEYS: readonly IosExtensionKey[];
export const IOS_FILE_PROVIDER_PODFILE_MARKER: string;
export const IOS_HELPER_PODFILE_MARKER: string;
export const IOS_MAIL_CLIENT_ENTITLEMENT: 'com.apple.developer.mail-client';
export const IOS_MAIL_CLIENT_ENV: string;
export const ANDROID_IMPORT_MIME_TYPES: readonly string[];
export const ANDROID_MAILTO_INTENT_ACTIONS: readonly string[];
export const ANDROID_WEBCAL_SCHEMES: readonly string[];
export const IOS_IMPORT_DOCUMENT_TYPES: readonly {
  readonly CFBundleTypeName: string;
  readonly LSHandlerRank: 'Alternate';
  readonly LSItemContentTypes: readonly string[];
}[];
export const IOS_NOTIFICATION_SERVICE_PODFILE_MARKER: string;
export const IOS_NOTIFICATION_FILTERING_ENTITLEMENT: 'com.apple.developer.usernotifications.filtering';
export const IOS_NOTIFICATION_FILTERING_ENV: string;
export const IOS_NOTIFICATION_FILTERING_SWIFT_FLAG: string;
export const IOS_SHARE_EXTENSION_PODFILE_MARKER: string;
export const IOS_SPM_SUBSPEC_PODFILE_MARKER: string;

export const ANDROID_PUSH_SERVICE_NAME: string;
export const ANDROID_FIREBASE_MESSAGING_ACTION: string;
export const ANDROID_PUSH_SERVICE_PRIORITY: number;
export const ANDROID_GOOGLE_SERVICES_CLASSPATH: string;
export const ANDROID_GOOGLE_SERVICES_VERSION: string;
export const ANDROID_GOOGLE_SERVICES_PLUGIN: string;
export const ANDROID_GOOGLE_SERVICES_DEST_RELATIVE_PATH: string;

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
  env?: Readonly<Record<string, string | undefined>>,
): Record<string, unknown>;
export function applyIosIdentityInfoPlist(
  infoPlist: InfoPlist,
  identity: ResolvedOutpostIdentity,
  env?: Readonly<Record<string, string | undefined>>,
): InfoPlist;
export function applyAndroidIdentityManifest(androidManifest: AndroidManifest): AndroidManifest;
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
export function addIosHelperTargetToXcodeProject(
  project: unknown,
  helper: IosHelperTargetConfig,
  iosTeamId: string | null,
): void;
export function resolveBooleanEntitlementFlag(
  manifestValue: boolean,
  env: Readonly<Record<string, string | undefined>> | undefined,
  envName: string,
): boolean;
export function applyAndroidMainActivityMailtoSendTo(contents: string): string;
export function resolveIosMailClientEnabled(
  identity: ResolvedOutpostIdentity,
  env?: Readonly<Record<string, string | undefined>>,
): boolean;
export function resolveIosNotificationFilteringEnabled(
  identity: ResolvedOutpostIdentity,
  env?: Readonly<Record<string, string | undefined>>,
): boolean;
export function buildIosExtensionTargetConfig(
  identity: ResolvedOutpostIdentity,
  extensionKey: IosExtensionKey,
  env?: Readonly<Record<string, string | undefined>>,
): IosExtensionTargetConfig | null;
export function buildEnabledIosExtensionTargetConfigs(
  identity: ResolvedOutpostIdentity,
  env?: Readonly<Record<string, string | undefined>>,
): IosExtensionTargetConfig[];
export function renderIosExtensionEntitlementsPlist(ext: IosExtensionTargetConfig): string;
export function renderIosExtensionInfoPlist(ext: IosExtensionTargetConfig): string;
export function renderIosExtensionStubSwift(ext: IosExtensionTargetConfig): string;
export function applyIosExtensionPodfileTarget(
  podfileContents: string,
  ext: IosExtensionTargetConfig,
): string;
export function addIosExtensionTargetToXcodeProject(
  project: unknown,
  ext: IosExtensionTargetConfig,
  iosTeamId: string | null,
  options?: {
    readonly version?: string;
    readonly buildNumber?: string;
    readonly sourceFiles?: readonly string[];
    readonly helperTargetName?: string;
  },
): void;
export function buildIosNotificationServiceTargetConfig(
  identity: ResolvedOutpostIdentity,
  env?: Readonly<Record<string, string | undefined>>,
): IosNotificationServiceTargetConfig | null;
export function renderIosNotificationServiceEntitlementsPlist(
  nse: IosNotificationServiceTargetConfig,
): string;
export function renderIosNotificationServiceInfoPlist(
  nse: IosNotificationServiceTargetConfig,
): string;
export function renderIosNotificationServiceStubSwift(
  nse: IosNotificationServiceTargetConfig,
): string;
export function applyIosNotificationServicePodfileTarget(
  podfileContents: string,
  nse: IosNotificationServiceTargetConfig,
): string;
export function applyIosSpmSubspecSupportToPodfile(podfileContents: string): string;
export function addIosNotificationServiceTargetToXcodeProject(
  project: unknown,
  nse: IosNotificationServiceTargetConfig,
  iosTeamId: string | null,
  options?: {
    readonly version?: string;
    readonly buildNumber?: string;
    readonly sourceFiles?: readonly string[];
    readonly helperTargetName?: string;
  },
): void;
export const withOutpostIdentity: ConfigPlugin<OutpostIdentityPluginOptions>;

export function applyAndroidPushMessagingServiceManifest(
  androidManifest: AndroidManifest,
): AndroidManifest;
export function resolveGoogleServicesFilePath(options: {
  readonly projectRoot: string;
  readonly variant?: AppVariant;
  readonly googleServicesFile?: string | null;
  readonly requireGoogleServices?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): string | null;
export function validateGoogleServicesJson(
  rawJson: string,
  expectedApplicationId?: string,
): Record<string, unknown>;
export function applyGoogleServicesProjectGradle(contents: string): string;
export function applyGoogleServicesAppGradle(contents: string): string;
export const withAndroidPush: ConfigPlugin<AndroidPushPluginOptions | void>;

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
export const IOS_BACKGROUND_APP_REFRESH_TASK_IDENTIFIER: string;
export const IOS_BACKGROUND_PROCESSING_TASK_IDENTIFIER: string;
export const IOS_BACKGROUND_TASK_IDENTIFIERS: readonly string[];
export const IOS_CAMERA_USAGE_DESCRIPTION: string;
export const IOS_FACE_ID_USAGE_DESCRIPTION: string;
export const IOS_MAPS_QUERY_SCHEMES: readonly string[];
export const IOS_MICROPHONE_USAGE_DESCRIPTION: string;
export const IOS_PHOTO_LIBRARY_USAGE_DESCRIPTION: string;
export function applyAndroidPermissionHygieneManifest(
  androidManifest: AndroidManifest,
): AndroidManifest;
export function applyIosBackgroundAndPermissionInfoPlist(infoPlist: InfoPlist): InfoPlist;
export const withOutpostPermissions: ConfigPlugin<void>;
