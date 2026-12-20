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
