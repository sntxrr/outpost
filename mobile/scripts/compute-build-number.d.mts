export const MAX_BUILD_NUMBER: 2147483647;

export interface ComputeBuildNumberOptions {
  readonly nowMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function parseBuildNumber(raw: string | number, source?: string): number;
export function computeBuildNumber(options?: ComputeBuildNumberOptions): number;
