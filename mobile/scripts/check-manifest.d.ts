import type { AndroidManifest, InfoPlist } from '@expo/config-plugins';

import type { AppVariant, IdentityManifest } from '../plugins';

export interface CheckManifestResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export function validateManifestInvariants(
  manifest: IdentityManifest,
  options?: { readonly requireTeamId?: boolean },
): string[];

export function validateAndroidManifestPermissions(
  androidManifest: AndroidManifest,
  variant: AppVariant,
): string[];

export function validateNativeModuleAndroidManifest(moduleName: string, xml: string): string[];

export function validateAndroidNetworkSecurityXml(xml: string, variant: AppVariant): string[];

export function validateBackupExclusionXml(
  backupRulesXml: string,
  dataExtractionRulesXml: string,
): string[];

export function validateIosBackupExclusionSwift(swiftSource: string, appGroup: string): string[];

export function validateIosWave1InfoPlist(infoPlist: InfoPlist, variant: AppVariant): string[];

export function validateEvaluatedVariant(
  mobileRoot: string,
  manifest: IdentityManifest,
  variant: AppVariant,
): Promise<string[]>;

export function validateStandaloneDependencies(mobileRoot: string): string[];

export function validateGoogleServicesConfig(options: {
  readonly mobileRoot: string;
  readonly manifest: IdentityManifest;
  readonly requireGoogleServices?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): string[];

export function runAllChecks(options?: {
  readonly mobileRoot?: string;
  readonly requireTeamId?: boolean;
  readonly requireGoogleServices?: boolean;
}): Promise<CheckManifestResult>;
