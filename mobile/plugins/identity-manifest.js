const fs = require('node:fs');
const path = require('node:path');

const APPLE_TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;
const IOS_NOTIFICATION_FILTERING_ENV = 'OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING';
const IOS_MAIL_CLIENT_ENV = 'OUTPOST_ENABLE_IOS_MAIL_CLIENT';

function defaultManifestPath() {
  return path.resolve(__dirname, '..', 'identity.manifest.json');
}

function resolveBooleanEntitlementFlag(manifestValue, env, envName) {
  if (typeof manifestValue !== 'boolean') {
    throw new Error(`Committed manifest entitlement flag for ${envName} must be a boolean.`);
  }
  const raw = env?.[envName];
  if (raw === undefined || raw === null) {
    return manifestValue;
  }
  const trimmed = String(raw).trim().toLowerCase();
  if (trimmed === '') {
    return manifestValue;
  }
  if (trimmed === '1' || trimmed === 'true') {
    return true;
  }
  if (trimmed === '0' || trimmed === 'false') {
    return false;
  }
  throw new Error(
    `Invalid ${envName} value "${String(raw)}". Expected "1", "0", "true", "false", or unset.`,
  );
}

function resolveVariantName(rawVariant) {
  const normalized = (rawVariant ?? 'development').trim();
  if (normalized === 'production' || normalized === 'development') {
    return normalized;
  }
  throw new Error(
    `Invalid APP_VARIANT "${normalized}". Expected "development" or "production".`,
  );
}

function validateAppleTeamId(teamId, source) {
  const trimmed = String(teamId).trim();
  if (!APPLE_TEAM_ID_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid Apple Team ID from ${source}: "${trimmed}". Expected 10 uppercase alphanumeric characters.`,
    );
  }
  return trimmed;
}

function loadIdentityManifest(manifestPath = defaultManifestPath()) {
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const parsed = JSON.parse(raw);

  if (parsed.schemaVersion !== 1) {
    throw new Error(
      `Unsupported identity.manifest.json schemaVersion: ${String(parsed.schemaVersion)}`,
    );
  }
  if (!parsed.publisher || parsed.publisher.accountType !== 'individual') {
    throw new Error('identity.manifest.json publisher.accountType must be "individual" (ADR-0035).');
  }
  if (!parsed.oauth || !parsed.oauth.clientId || !Array.isArray(parsed.oauth.scopes)) {
    throw new Error('identity.manifest.json is missing required oauth configuration.');
  }
  if (
    !parsed.entitlements ||
    typeof parsed.entitlements.iosNotificationFiltering !== 'boolean' ||
    typeof parsed.entitlements.iosMailClient !== 'boolean'
  ) {
    throw new Error(
      'identity.manifest.json must declare boolean entitlements.iosNotificationFiltering and entitlements.iosMailClient.',
    );
  }
  if (!parsed.variants?.production || !parsed.variants?.development) {
    throw new Error(
      'identity.manifest.json must declare both "production" and "development" variants.',
    );
  }

  return parsed;
}

function resolveIdentity(manifest, variant, env = process.env) {
  const variantConfig = manifest.variants[variant];
  if (!variantConfig) {
    throw new Error(`Unknown manifest variant "${String(variant)}".`);
  }

  const manifestTeamId = manifest.publisher.iosTeamId
    ? validateAppleTeamId(manifest.publisher.iosTeamId, 'identity.manifest.json')
    : null;
  const envTeamIdRaw = env[manifest.publisher.iosTeamIdEnv];
  const envTeamId =
    typeof envTeamIdRaw === 'string' && envTeamIdRaw.trim().length > 0
      ? validateAppleTeamId(envTeamIdRaw, `env.${manifest.publisher.iosTeamIdEnv}`)
      : null;

  if (manifestTeamId && envTeamId && manifestTeamId !== envTeamId) {
    throw new Error(
      `Apple Team ID mismatch: identity.manifest.json has "${manifestTeamId}" but ${manifest.publisher.iosTeamIdEnv} has "${envTeamId}".`,
    );
  }

  const manifestEntitlements = manifest.entitlements ?? {
    iosNotificationFiltering: false,
    iosMailClient: false,
  };
  const entitlements = {
    iosNotificationFiltering: resolveBooleanEntitlementFlag(
      manifestEntitlements.iosNotificationFiltering,
      env,
      IOS_NOTIFICATION_FILTERING_ENV,
    ),
    iosMailClient: resolveBooleanEntitlementFlag(
      manifestEntitlements.iosMailClient,
      env,
      IOS_MAIL_CLIENT_ENV,
    ),
  };

  return {
    variant,
    displayName: variantConfig.displayName,
    publisherAccountType: manifest.publisher.accountType,
    iosTeamId: manifestTeamId ?? envTeamId,
    ios: variantConfig.ios,
    android: variantConfig.android,
    oauth: {
      clientId: manifest.oauth.clientId,
      scopes: manifest.oauth.scopes,
      scheme: variantConfig.oauth.scheme,
      redirectUri: variantConfig.oauth.redirectUri,
    },
    pushRelayUrl: manifest.pushRelay.url,
    entitlements,
  };
}

module.exports = {
  APPLE_TEAM_ID_PATTERN,
  IOS_MAIL_CLIENT_ENV,
  IOS_NOTIFICATION_FILTERING_ENV,
  defaultManifestPath,
  loadIdentityManifest,
  resolveBooleanEntitlementFlag,
  resolveIdentity,
  resolveVariantName,
  validateAppleTeamId,
};
