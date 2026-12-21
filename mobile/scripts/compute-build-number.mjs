#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Android versionCode is a signed 32-bit integer (max 2,147,483,647).
export const MAX_BUILD_NUMBER = 2147483647;

const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/;

export function parseBuildNumber(raw, source = 'OUTPOST_MOBILE_BUILD_NUMBER') {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new Error(
      `Invalid ${source}: expected a positive integer <= ${MAX_BUILD_NUMBER}.`,
    );
  }

  const trimmed = String(raw).trim();
  if (!POSITIVE_INT_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid ${source} "${String(raw)}": must be a positive integer <= ${MAX_BUILD_NUMBER}.`,
    );
  }

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_BUILD_NUMBER) {
    throw new Error(
      `Invalid ${source} "${trimmed}": must be a positive integer <= ${MAX_BUILD_NUMBER}.`,
    );
  }

  return parsed;
}

export function computeBuildNumber({ nowMs = Date.now(), env = process.env } = {}) {
  const overrideRaw = env?.OUTPOST_MOBILE_BUILD_NUMBER;
  if (overrideRaw !== undefined && String(overrideRaw).trim().length > 0) {
    return parseBuildNumber(overrideRaw, 'OUTPOST_MOBILE_BUILD_NUMBER');
  }

  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new Error(`Invalid timestamp nowMs: ${String(nowMs)}.`);
  }

  const buildNumber = Math.floor(Math.floor(nowMs / 1000) / 60);
  if (!Number.isSafeInteger(buildNumber) || buildNumber < 1 || buildNumber > MAX_BUILD_NUMBER) {
    throw new Error(
      `Computed build number ${String(buildNumber)} is out of valid range (1..${MAX_BUILD_NUMBER}).`,
    );
  }

  return buildNumber;
}

function usage() {
  return [
    'Usage: node mobile/scripts/compute-build-number.mjs [--help]',
    '',
    'Computes a monotonic mobile build number for iOS CFBundleVersion and Android versionCode:',
    '  floor(UTC Unix seconds / 60)',
    '',
    'Environment:',
    `  OUTPOST_MOBILE_BUILD_NUMBER  Optional positive integer override (1..${MAX_BUILD_NUMBER}).`,
  ].join('\n');
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('-h') || args.includes('--help')) {
    console.log(usage());
    return;
  }
  if (args.length > 0) {
    console.error(`Unexpected argument(s): ${args.join(' ')}`);
    console.error(usage());
    process.exit(2);
  }

  try {
    const buildNumber = computeBuildNumber();
    process.stdout.write(`${buildNumber}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
