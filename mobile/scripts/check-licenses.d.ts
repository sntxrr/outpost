export interface MobileLicenseViolation {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly lockKey: string;
}

export interface MobileLicenseCheckResult {
  readonly checkedCount: number;
  readonly violations: readonly MobileLicenseViolation[];
}

export function collectFirstPartyPackages(mobileRoot: string): Set<string>;
export function isFirstPartyPackage(
  dep: { readonly name?: string; readonly version?: string } | null | undefined,
  firstParty: ReadonlySet<string>,
): boolean;
export function isLicenseExpressionAllowed(
  expression: string,
  allowedSet?: ReadonlySet<string>,
): boolean;
export function checkMobileLicenses(mobileRoot: string): MobileLicenseCheckResult;

export interface NativeDependency {
  readonly ecosystem: 'cocoapods' | 'spm' | 'maven';
  readonly name: string;
  readonly version: string;
  readonly source: string;
}

export const NATIVE_DEPENDENCY_LICENSES: Readonly<
  Record<string, { readonly license: string; readonly versions: readonly string[]; readonly source: string }>
>;
export function collectNativeDependencies(mobileRoot: string): NativeDependency[];
export function checkNativeDependencyLicenses(mobileRoot: string): MobileLicenseCheckResult;
