/** @jest-environment node */
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';

import {
  MAX_BUILD_NUMBER,
  computeBuildNumber,
  parseBuildNumber,
} from './compute-build-number.mjs';

const SCRIPT_PATH = path.resolve(__dirname, 'compute-build-number.mjs');

describe('mobile/scripts/compute-build-number.mjs', () => {
  it('computes floor(UTC Unix seconds / 60) monotonically from the supplied timestamp', () => {
    // 2026-06-15T12:34:59.999Z -> 1781526899.999s -> floor(1781526899 / 60) = 29692114
    const t1 = Date.UTC(2026, 5, 15, 12, 34, 59, 999);
    // 2026-06-15T12:35:00.000Z -> 1781526900.000s -> floor(1781526900 / 60) = 29692115
    const t2 = Date.UTC(2026, 5, 15, 12, 35, 0, 0);

    expect(computeBuildNumber({ nowMs: t1, env: {} })).toBe(29692114);
    expect(computeBuildNumber({ nowMs: t2, env: {} })).toBe(29692115);
    expect(computeBuildNumber({ nowMs: t2, env: {} })).toBeGreaterThan(
      computeBuildNumber({ nowMs: t1, env: {} }),
    );
  });

  it('honors OUTPOST_MOBILE_BUILD_NUMBER override when valid and trims whitespace', () => {
    expect(
      computeBuildNumber({
        nowMs: Date.UTC(2026, 5, 15, 12, 34, 0),
        env: { OUTPOST_MOBILE_BUILD_NUMBER: ' 420001 ' },
      }),
    ).toBe(420001);

    expect(
      computeBuildNumber({
        nowMs: Date.UTC(2026, 5, 15, 12, 34, 0),
        env: { OUTPOST_MOBILE_BUILD_NUMBER: String(MAX_BUILD_NUMBER) },
      }),
    ).toBe(2147483647);
  });

  it('falls back to timestamp calculation when OUTPOST_MOBILE_BUILD_NUMBER is empty or whitespace', () => {
    const fixedMs = Date.UTC(2026, 5, 15, 12, 35, 0);
    expect(
      computeBuildNumber({
        nowMs: fixedMs,
        env: { OUTPOST_MOBILE_BUILD_NUMBER: '   ' },
      }),
    ).toBe(29692115);
  });

  it('rejects non-positive, non-integer, leading-zero, and > 2147483647 overrides', () => {
    const badValues = [
      '0',
      '-1',
      '0123',
      '12.5',
      '1e5',
      'abc',
      '2147483648',
      '999999999999',
      '123abc',
      '+42',
    ];
    for (const bad of badValues) {
      expect(() => parseBuildNumber(bad)).toThrow(/OUTPOST_MOBILE_BUILD_NUMBER/);
      expect(() =>
        computeBuildNumber({
          nowMs: Date.UTC(2026, 5, 15, 12, 35, 0),
          env: { OUTPOST_MOBILE_BUILD_NUMBER: bad },
        }),
      ).toThrow(/positive integer/);
    }
  });

  it('rejects invalid or out-of-range timestamps', () => {
    expect(() => computeBuildNumber({ nowMs: Number.NaN, env: {} })).toThrow(/timestamp/i);
    expect(() => computeBuildNumber({ nowMs: 59_999, env: {} })).toThrow(/range|positive/i);
    expect(() =>
      computeBuildNumber({ nowMs: (MAX_BUILD_NUMBER + 1) * 60_000, env: {} }),
    ).toThrow(/2147483647/);
  });

  it('prints the computed or overridden build number via CLI and exits non-zero on invalid overrides', () => {
    const overrideOut = execFileSync(process.execPath, [SCRIPT_PATH], {
      encoding: 'utf8',
      env: { ...process.env, OUTPOST_MOBILE_BUILD_NUMBER: '31337' },
    });
    expect(overrideOut).toBe('31337\n');

    const envWithoutOverride = { ...process.env };
    delete envWithoutOverride.OUTPOST_MOBILE_BUILD_NUMBER;
    const computedOut = execFileSync(process.execPath, [SCRIPT_PATH], {
      encoding: 'utf8',
      env: envWithoutOverride,
    });
    expect(computedOut.trim()).toMatch(/^[1-9][0-9]*$/);
    const parsed = Number(computedOut.trim());
    expect(parsed).toBeGreaterThanOrEqual(29_000_000);
    expect(parsed).toBeLessThanOrEqual(MAX_BUILD_NUMBER);

    const failed = spawnSync(process.execPath, [SCRIPT_PATH], {
      encoding: 'utf8',
      env: { ...process.env, OUTPOST_MOBILE_BUILD_NUMBER: '2147483648' },
    });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('2147483647');

    const help = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], {
      encoding: 'utf8',
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('OUTPOST_MOBILE_BUILD_NUMBER');
  });
});
