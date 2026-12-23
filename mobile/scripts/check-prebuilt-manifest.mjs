#!/usr/bin/env node
/**
 * Post-prebuild native manifest guard for Outpost mobile release pipelines.
 *
 * Inspects real generated Android (`AndroidManifest.xml`, `google-services.json`,
 * Gradle Firebase plugin config, optional merged manifest) and iOS (`Info.plist`,
 * `.entitlements` for main app + `OutpostNotificationService`, optional
 * `project.pbxproj` Team ID) artifacts written by `expo prebuild`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import plugins from '../plugins/index.js';

const {
  ANDROID_BLOCKED_PERMISSIONS,
  ANDROID_FIREBASE_MESSAGING_ACTION,
  ANDROID_GOOGLE_SERVICES_CLASSPATH,
  ANDROID_GOOGLE_SERVICES_DEST_RELATIVE_PATH,
  ANDROID_GOOGLE_SERVICES_PLUGIN,
  ANDROID_IMPORT_MIME_TYPES,
  ANDROID_MAILTO_INTENT_ACTIONS,
  ANDROID_PUSH_SERVICE_NAME,
  ANDROID_PUSH_SERVICE_PRIORITY,
  ANDROID_REQUIRED_PERMISSIONS,
  ANDROID_WEBCAL_SCHEMES,
  APPLE_TEAM_ID_PATTERN,
  IOS_ALLOWED_BACKGROUND_MODES,
  IOS_BACKGROUND_TASK_IDENTIFIERS,
  IOS_EXTENSION_KEYS,
  IOS_IMPORT_DOCUMENT_TYPES,
  IOS_MAIL_CLIENT_ENTITLEMENT,
  IOS_NOTIFICATION_FILTERING_ENTITLEMENT,
  loadIdentityManifest,
  resolveIdentity,
  resolveVariantName,
  validateGoogleServicesJson,
} = plugins;

const IOS_EXTENSION_RULES = Object.freeze({
  notificationServiceExtension: {
    label: 'NSE',
    extensionPointIdentifier: 'com.apple.usernotifications.service',
    principalClass: '$(PRODUCT_MODULE_NAME).NotificationService',
  },
  shareExtension: {
    label: 'Share Extension',
    extensionPointIdentifier: 'com.apple.share-services',
    principalClass: '$(PRODUCT_MODULE_NAME).ShareViewController',
  },
  fileProviderExtension: {
    label: 'File Provider',
    extensionPointIdentifier: 'com.apple.fileprovider-nonui',
    principalClass: '$(PRODUCT_MODULE_NAME).FileProviderExtension',
  },
});

export const EXPECTED_ANDROID_FOREGROUND_SERVICES = Object.freeze({
  'expo.modules.audio.service.AudioControlsService': 'mediaPlayback',
  'androidx.work.impl.foreground.SystemForegroundService': 'dataSync',
});

export const ALLOWED_ANDROID_FOREGROUND_SERVICE_PERMISSIONS = Object.freeze([
  'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
]);

export const ANDROID_SHARE_ACTIVITY_NAME =
  'com.tumbleweedlabs.outpost.share.OutpostShareActivity';

export const ANDROID_SHARE_INTENT_ACTIONS = Object.freeze([
  'android.intent.action.SEND',
  'android.intent.action.SEND_MULTIPLE',
]);

export const ANDROID_SHARE_REQUIRED_MIME_TYPES = Object.freeze([
  'text/plain',
  'image/*',
  'video/*',
  'text/calendar',
  'text/vcard',
  'text/x-vcard',
  '*/*',
]);

export const ANDROID_DOCUMENTS_PROVIDER_NAME =
  'com.tumbleweedlabs.outpost.documents.OutpostDocumentsProvider';

export const ANDROID_DOCUMENTS_PROVIDER_PERMISSION =
  'android.permission.MANAGE_DOCUMENTS';

export const ANDROID_DOCUMENTS_PROVIDER_ACTION =
  'android.content.action.DOCUMENTS_PROVIDER';

function validateAndroidDocumentsProviderInAppNode(
  appNode,
  contextLabel,
  { expectedAuthorities = ['${applicationId}.documents'] } = {},
) {
  const errors = [];
  const providers = appNode.children.filter((c) => c.tag === 'provider');
  const docsProvider = providers.find(
    (provider) => provider.attrs['android:name'] === ANDROID_DOCUMENTS_PROVIDER_NAME,
  );
  if (!docsProvider) {
    errors.push(`${contextLabel} must declare ${ANDROID_DOCUMENTS_PROVIDER_NAME}`);
    return errors;
  }

  const authorities = docsProvider.attrs['android:authorities'];
  if (!expectedAuthorities.includes(authorities)) {
    errors.push(
      `${contextLabel} ${ANDROID_DOCUMENTS_PROVIDER_NAME} must declare android:authorities="${expectedAuthorities[0]}" (got "${String(authorities)}")`,
    );
  }
  if (docsProvider.attrs['android:exported'] !== 'true') {
    errors.push(
      `${contextLabel} must declare ${ANDROID_DOCUMENTS_PROVIDER_NAME} with android:exported="true"`,
    );
  }
  if (docsProvider.attrs['android:grantUriPermissions'] !== 'true') {
    errors.push(
      `${contextLabel} must declare ${ANDROID_DOCUMENTS_PROVIDER_NAME} with android:grantUriPermissions="true"`,
    );
  }
  if (docsProvider.attrs['android:permission'] !== ANDROID_DOCUMENTS_PROVIDER_PERMISSION) {
    errors.push(
      `${contextLabel} must declare ${ANDROID_DOCUMENTS_PROVIDER_NAME} with android:permission="${ANDROID_DOCUMENTS_PROVIDER_PERMISSION}"`,
    );
  }

  const intentFilters = docsProvider.children.filter((c) => c.tag === 'intent-filter');
  const hasDocumentsAction = intentFilters.some((filter) =>
    filter.children.some(
      (child) =>
        child.tag === 'action' &&
        child.attrs['android:name'] === ANDROID_DOCUMENTS_PROVIDER_ACTION,
    ),
  );
  if (!hasDocumentsAction) {
    errors.push(
      `${contextLabel} ${ANDROID_DOCUMENTS_PROVIDER_NAME} must declare ${ANDROID_DOCUMENTS_PROVIDER_ACTION} intent-filter`,
    );
  }

  return errors;
}

export function validateAndroidDocumentsProviderModuleManifestXml(
  xml,
  { variant = 'production' } = {},
) {
  const contextLabel = `${variant} outpost-documents-provider AndroidManifest.xml`;
  let doc;
  try {
    doc = parseXmlDocument(xml);
  } catch (error) {
    return [
      `${contextLabel} parse error: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }

  const manifestNode = doc.children.find((c) => c.tag === 'manifest');
  if (!manifestNode) {
    return [`${contextLabel} is missing <manifest> root element`];
  }

  const errors = [];
  const blockedSet = new Set(ANDROID_BLOCKED_PERMISSIONS);
  for (const child of manifestNode.children) {
    if (child.tag !== 'uses-permission' && child.tag !== 'uses-permission-sdk-23') {
      continue;
    }
    const name = child.attrs['android:name'] ?? '<unknown>';
    if (blockedSet.has(name)) {
      errors.push(`${contextLabel} must not request banned permission "${name}"`);
    } else {
      errors.push(`${contextLabel} must not declare unexpected permission "${name}"`);
    }
  }

  const appNode = manifestNode.children.find((c) => c.tag === 'application');
  if (!appNode) {
    errors.push(`${contextLabel} is missing <application> element`);
    return errors;
  }

  errors.push(
    ...validateAndroidDocumentsProviderInAppNode(appNode, contextLabel, {
      expectedAuthorities: ['${applicationId}.documents'],
    }),
  );
  return errors;
}

function validateAndroidShareActivityInAppNode(appNode, contextLabel) {
  const errors = [];
  const activities = appNode.children.filter((c) => c.tag === 'activity');
  const shareActivity = activities.find(
    (activity) => activity.attrs['android:name'] === ANDROID_SHARE_ACTIVITY_NAME,
  );
  if (!shareActivity) {
    errors.push(`${contextLabel} must declare ${ANDROID_SHARE_ACTIVITY_NAME}`);
    return errors;
  }

  if (shareActivity.attrs['android:exported'] !== 'true') {
    errors.push(
      `${contextLabel} must declare ${ANDROID_SHARE_ACTIVITY_NAME} with android:exported="true"`,
    );
  }

  const intentFilters = shareActivity.children.filter((c) => c.tag === 'intent-filter');
  for (const actionName of ANDROID_SHARE_INTENT_ACTIONS) {
    const matchingFilters = intentFilters.filter(
      (filter) =>
        filter.children.some(
          (child) => child.tag === 'action' && child.attrs['android:name'] === actionName,
        ) &&
        filter.children.some(
          (child) =>
            child.tag === 'category' &&
            child.attrs['android:name'] === 'android.intent.category.DEFAULT',
        ),
    );
    if (matchingFilters.length === 0) {
      errors.push(
        `${contextLabel} ${ANDROID_SHARE_ACTIVITY_NAME} must declare ${actionName} intent-filter with android.intent.category.DEFAULT`,
      );
      continue;
    }
    const declaredMimes = new Set(
      matchingFilters.flatMap((filter) =>
        filter.children
          .filter((child) => child.tag === 'data' && child.attrs['android:mimeType'])
          .map((child) => child.attrs['android:mimeType']),
      ),
    );
    for (const requiredMime of ANDROID_SHARE_REQUIRED_MIME_TYPES) {
      if (!declaredMimes.has(requiredMime)) {
        errors.push(
          `${contextLabel} ${ANDROID_SHARE_ACTIVITY_NAME} ${actionName} intent-filter is missing MIME type "${requiredMime}"`,
        );
      }
    }
  }

  return errors;
}

export function validateAndroidShareModuleManifestXml(
  xml,
  { variant = 'production' } = {},
) {
  const contextLabel = `${variant} outpost-share AndroidManifest.xml`;
  let doc;
  try {
    doc = parseXmlDocument(xml);
  } catch (error) {
    return [
      `${contextLabel} parse error: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }

  const manifestNode = doc.children.find((c) => c.tag === 'manifest');
  if (!manifestNode) {
    return [`${contextLabel} is missing <manifest> root element`];
  }

  const errors = [];
  const blockedSet = new Set(ANDROID_BLOCKED_PERMISSIONS);
  for (const child of manifestNode.children) {
    if (child.tag !== 'uses-permission' && child.tag !== 'uses-permission-sdk-23') {
      continue;
    }
    const name = child.attrs['android:name'] ?? '<unknown>';
    if (blockedSet.has(name)) {
      errors.push(`${contextLabel} must not request banned permission "${name}"`);
    } else {
      errors.push(`${contextLabel} must not declare unexpected permission "${name}"`);
    }
  }

  const appNode = manifestNode.children.find((c) => c.tag === 'application');
  if (!appNode) {
    errors.push(`${contextLabel} is missing <application> element`);
    return errors;
  }

  errors.push(...validateAndroidShareActivityInAppNode(appNode, contextLabel));
  return errors;
}

function decodeXmlEntities(text) {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g,
    (match, entity) => {
      switch (entity) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default:
          if (entity.startsWith('#x')) {
            return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
          }
          if (entity.startsWith('#')) {
            return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
          }
          return match;
      }
    },
  );
}

function parseTagAttributes(rawAttrs) {
  const attrs = {};
  const attrPattern = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of rawAttrs.matchAll(attrPattern)) {
    const rawValue = match[2] !== undefined ? match[2] : (match[3] ?? '');
    attrs[match[1]] = decodeXmlEntities(rawValue);
  }
  return attrs;
}

/**
 * Minimal strict XML DOM parser for AndroidManifest.xml and Apple XML plists.
 * Strips XML comments/declarations/DOCTYPE before tokenizing so commented-out
 * elements can neither trigger false positives nor satisfy required elements.
 */
function parseXmlDocument(xml) {
  if (typeof xml !== 'string' || xml.trim().length === 0) {
    throw new Error('XML input is empty.');
  }

  const stripped = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '');

  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const tokenPattern = /<!\[CDATA\[([\s\S]*?)\]\]>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*)(\/?)\s*>|([^<]+)/g;

  let lastIndex = 0;
  for (const match of stripped.matchAll(tokenPattern)) {
    if (match.index !== lastIndex) {
      const unexpected = stripped.slice(lastIndex, match.index).trim();
      if (unexpected.length > 0) {
        throw new Error(`Malformed XML near: ${unexpected.slice(0, 60)}`);
      }
    }
    lastIndex = match.index + match[0].length;

    const current = stack[stack.length - 1];
    if (match[1] !== undefined) {
      current.text += match[1];
    } else if (match[2] !== undefined) {
      const closingTag = match[2];
      if (stack.length <= 1 || current.tag !== closingTag) {
        throw new Error(`Mismatched closing XML tag </${closingTag}> (expected </${current.tag}>).`);
      }
      stack.pop();
    } else if (match[3] !== undefined) {
      const node = {
        tag: match[3],
        attrs: parseTagAttributes(match[4] ?? ''),
        children: [],
        text: '',
      };
      current.children.push(node);
      if (match[5] !== '/') {
        stack.push(node);
      }
    } else if (match[6] !== undefined) {
      current.text += decodeXmlEntities(match[6]);
    }
  }

  if (lastIndex < stripped.length) {
    const trailing = stripped.slice(lastIndex).trim();
    if (trailing.length > 0) {
      throw new Error(`Malformed trailing XML near: ${trailing.slice(0, 60)}`);
    }
  }

  if (stack.length !== 1) {
    throw new Error(`Unclosed XML tag <${stack[stack.length - 1].tag}>.`);
  }

  return root;
}

function parsePlistNode(node) {
  switch (node.tag) {
    case 'dict': {
      const result = {};
      for (let i = 0; i < node.children.length; i += 2) {
        const keyNode = node.children[i];
        const valueNode = node.children[i + 1];
        if (!keyNode || keyNode.tag !== 'key' || !valueNode) {
          throw new Error('Malformed plist <dict>: expected alternating <key> and value nodes.');
        }
        result[keyNode.text] = parsePlistNode(valueNode);
      }
      return result;
    }
    case 'array':
      return node.children.map(parsePlistNode);
    case 'string':
    case 'date':
    case 'data':
      return node.text;
    case 'true':
      return true;
    case 'false':
      return false;
    case 'integer': {
      const n = Number.parseInt(node.text.trim(), 10);
      if (!Number.isSafeInteger(n)) {
        throw new Error(`Invalid plist <integer>: "${node.text}"`);
      }
      return n;
    }
    case 'real': {
      const n = Number.parseFloat(node.text.trim());
      if (!Number.isFinite(n)) {
        throw new Error(`Invalid plist <real>: "${node.text}"`);
      }
      return n;
    }
    default:
      throw new Error(`Unsupported plist tag <${node.tag}>.`);
  }
}

export function parsePlistXml(xml) {
  const doc = parseXmlDocument(xml);
  const plistNode = doc.children.find((child) => child.tag === 'plist');
  if (!plistNode || plistNode.children.length === 0) {
    throw new Error('Invalid plist XML: missing <plist> root element or value.');
  }
  return parsePlistNode(plistNode.children[0]);
}

function sortedUniqueStrings(values) {
  if (!Array.isArray(values)) {
    return [];
  }
  return [...new Set(values.filter((v) => typeof v === 'string'))].sort();
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

export function validatePrebuiltAndroidManifestXml(
  xml,
  { variant = 'production', isMergedManifest = false, applicationId } = {},
) {
  const errors = [];
  let doc;
  try {
    doc = parseXmlDocument(xml);
  } catch (error) {
    return [
      `${variant} prebuilt AndroidManifest.xml parse error: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }

  const manifestNode = doc.children.find((c) => c.tag === 'manifest');
  if (!manifestNode) {
    return [`${variant} prebuilt AndroidManifest.xml is missing <manifest> root element`];
  }

  const blockedSet = new Set(ANDROID_BLOCKED_PERMISSIONS);
  const allowedFgsPerms = new Set(ALLOWED_ANDROID_FOREGROUND_SERVICE_PERMISSIONS);
  const removedBlocked = new Set();
  const activePermissions = new Set();

  for (const child of manifestNode.children) {
    if (child.tag !== 'uses-permission' && child.tag !== 'uses-permission-sdk-23') {
      continue;
    }
    const name = child.attrs['android:name'];
    if (!name) continue;

    const isRemoved = child.attrs['tools:node'] === 'remove';
    if (blockedSet.has(name)) {
      if (isRemoved) {
        if (child.tag === 'uses-permission') {
          removedBlocked.add(name);
        }
      } else {
        errors.push(
          `${variant} prebuilt AndroidManifest.xml must not request banned permission "${name}" (via <${child.tag}>)`,
        );
      }
      continue;
    }

    if (!isRemoved) {
      activePermissions.add(name);
      if (
        name.startsWith('android.permission.FOREGROUND_SERVICE_') &&
        !allowedFgsPerms.has(name)
      ) {
        errors.push(
          `${variant} prebuilt AndroidManifest.xml declares unexpected foreground service permission "${name}"`,
        );
      }
    }
  }

  if (!isMergedManifest) {
    for (const permission of ANDROID_BLOCKED_PERMISSIONS) {
      if (!removedBlocked.has(permission)) {
        errors.push(
          `${variant} prebuilt AndroidManifest.xml must block "${permission}" with tools:node="remove"`,
        );
      }
    }
  }

  for (const permission of ANDROID_REQUIRED_PERMISSIONS) {
    if (!activePermissions.has(permission)) {
      errors.push(`${variant} prebuilt AndroidManifest.xml is missing required permission "${permission}"`);
    }
  }

  const appNode = manifestNode.children.find((c) => c.tag === 'application');
  if (!appNode) {
    errors.push(`${variant} prebuilt AndroidManifest.xml is missing <application> element`);
    return errors;
  }

  if (appNode.attrs['android:allowBackup'] !== 'false') {
    errors.push(`${variant} prebuilt AndroidManifest.xml must set android:allowBackup="false"`);
  }
  if (variant === 'production' && appNode.attrs['android:usesCleartextTraffic'] !== 'false') {
    errors.push(
      'production prebuilt AndroidManifest.xml must set android:usesCleartextTraffic="false"',
    );
  }

  const services = appNode.children.filter((c) => c.tag === 'service');
  let sawAudioForegroundService = false;
  let pushServiceNode = null;

  for (const service of services) {
    const serviceName = service.attrs['android:name'] ?? '';
    const fgsType = service.attrs['android:foregroundServiceType'];

    if (fgsType !== undefined) {
      const expectedType = EXPECTED_ANDROID_FOREGROUND_SERVICES[serviceName];
      if (!expectedType) {
        errors.push(
          `${variant} prebuilt AndroidManifest.xml declares unexpected foreground service "${serviceName}" (foregroundServiceType="${fgsType}")`,
        );
      } else if (fgsType !== expectedType) {
        errors.push(
          `${variant} prebuilt AndroidManifest.xml foreground service "${serviceName}" has foregroundServiceType="${fgsType}", expected "${expectedType}"`,
        );
      } else if (serviceName === 'expo.modules.audio.service.AudioControlsService') {
        sawAudioForegroundService = true;
      }
    }

    if (serviceName === ANDROID_PUSH_SERVICE_NAME) {
      pushServiceNode = service;
    }
  }

  if (!sawAudioForegroundService) {
    errors.push(
      `${variant} prebuilt AndroidManifest.xml must declare expo.modules.audio.service.AudioControlsService with android:foregroundServiceType="mediaPlayback"`,
    );
  }

  if (!pushServiceNode) {
    errors.push(
      `${variant} prebuilt AndroidManifest.xml must declare ${ANDROID_PUSH_SERVICE_NAME}`,
    );
  } else {
    if (pushServiceNode.attrs['android:exported'] !== 'false') {
      errors.push(
        `${variant} prebuilt AndroidManifest.xml must declare ${ANDROID_PUSH_SERVICE_NAME} with android:exported="false"`,
      );
    }

    const intentFilters = pushServiceNode.children.filter((c) => c.tag === 'intent-filter');
    const hasPriorityZeroMessagingFilter = intentFilters.some(
      (filter) =>
        filter.attrs['android:priority'] === String(ANDROID_PUSH_SERVICE_PRIORITY) &&
        filter.children.some(
          (child) =>
            child.tag === 'action' &&
            child.attrs['android:name'] === ANDROID_FIREBASE_MESSAGING_ACTION,
        ),
    );
    if (!hasPriorityZeroMessagingFilter) {
      errors.push(
        `${variant} prebuilt AndroidManifest.xml ${ANDROID_PUSH_SERVICE_NAME} must declare ${ANDROID_FIREBASE_MESSAGING_ACTION} intent-filter at android:priority="${ANDROID_PUSH_SERVICE_PRIORITY}"`,
      );
    }
  }

  const activities = appNode.children.filter((c) => c.tag === 'activity');
  for (const actionName of ANDROID_MAILTO_INTENT_ACTIONS) {
    const hasMailtoIntentFilter = activities.some((activity) =>
      activity.children
        .filter((c) => c.tag === 'intent-filter')
        .some(
          (filter) =>
            filter.children.some(
              (child) => child.tag === 'action' && child.attrs['android:name'] === actionName,
            ) &&
            filter.children.some(
              (child) => child.tag === 'data' && child.attrs['android:scheme'] === 'mailto',
            ) &&
            filter.children.some(
              (child) =>
                child.tag === 'category' &&
                child.attrs['android:name'] === 'android.intent.category.DEFAULT',
            ) &&
            filter.children.some(
              (child) =>
                child.tag === 'category' &&
                child.attrs['android:name'] === 'android.intent.category.BROWSABLE',
            ),
        ),
    );
    if (!hasMailtoIntentFilter) {
      errors.push(
        `${variant} prebuilt AndroidManifest.xml must declare ${actionName} intent-filter for mailto: (DEFAULT + BROWSABLE)`,
      );
    }
  }

  for (const mimeType of ANDROID_IMPORT_MIME_TYPES) {
    const hasMimeFilter = activities.some((activity) =>
      activity.children
        .filter((c) => c.tag === 'intent-filter')
        .some(
          (filter) =>
            filter.children.some(
              (child) =>
                child.tag === 'action' &&
                child.attrs['android:name'] === 'android.intent.action.VIEW',
            ) &&
            filter.children.some(
              (child) => child.tag === 'data' && child.attrs['android:mimeType'] === mimeType,
            ) &&
            filter.children.some(
              (child) =>
                child.tag === 'category' &&
                child.attrs['android:name'] === 'android.intent.category.DEFAULT',
            ),
        ),
    );
    if (!hasMimeFilter) {
      errors.push(
        `${variant} prebuilt AndroidManifest.xml must declare ACTION_VIEW intent-filter for MIME type "${mimeType}"`,
      );
    }
  }

  for (const scheme of ANDROID_WEBCAL_SCHEMES) {
    const hasWebcalFilter = activities.some((activity) =>
      activity.children
        .filter((c) => c.tag === 'intent-filter')
        .some(
          (filter) =>
            filter.children.some(
              (child) =>
                child.tag === 'action' &&
                child.attrs['android:name'] === 'android.intent.action.VIEW',
            ) &&
            filter.children.some(
              (child) => child.tag === 'data' && child.attrs['android:scheme'] === scheme,
            ) &&
            filter.children.some(
              (child) =>
                child.tag === 'category' &&
                child.attrs['android:name'] === 'android.intent.category.DEFAULT',
            ) &&
            filter.children.some(
              (child) =>
                child.tag === 'category' &&
                child.attrs['android:name'] === 'android.intent.category.BROWSABLE',
            ),
        ),
    );
    if (!hasWebcalFilter) {
      errors.push(
        `${variant} prebuilt AndroidManifest.xml must declare ACTION_VIEW intent-filter for ${scheme}:// (DEFAULT + BROWSABLE)`,
      );
    }
  }

  if (isMergedManifest) {
    errors.push(
      ...validateAndroidShareActivityInAppNode(
        appNode,
        `${variant} merged AndroidManifest.xml`,
      ),
    );
    const expectedAuthorities = applicationId
      ? [`${applicationId}.documents`, '${applicationId}.documents']
      : [
          variant === 'development'
            ? 'com.tumbleweedlabs.outpost.dev.documents'
            : 'com.tumbleweedlabs.outpost.documents',
          '${applicationId}.documents',
        ];
    errors.push(
      ...validateAndroidDocumentsProviderInAppNode(
        appNode,
        `${variant} merged AndroidManifest.xml`,
        { expectedAuthorities },
      ),
    );
  }

  return errors;
}

export function validatePrebuiltAndroidDir({
  androidDir,
  identity,
  requireGoogleServices = false,
  mergedManifestPath,
  shareModuleManifestPath,
  documentsProviderModuleManifestPath,
}) {
  const errors = [];
  const manifestPath = path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml');
  if (!fs.existsSync(manifestPath)) {
    errors.push(`Prebuilt AndroidManifest.xml not found at "${manifestPath}"`);
  } else {
    const xml = fs.readFileSync(manifestPath, 'utf8');
    errors.push(
      ...validatePrebuiltAndroidManifestXml(xml, {
        variant: identity.variant,
        isMergedManifest: false,
      }),
    );
  }

  if (shareModuleManifestPath) {
    if (!fs.existsSync(shareModuleManifestPath)) {
      errors.push(`Android outpost-share manifest not found at "${shareModuleManifestPath}"`);
    } else {
      const shareXml = fs.readFileSync(shareModuleManifestPath, 'utf8');
      errors.push(
        ...validateAndroidShareModuleManifestXml(shareXml, {
          variant: identity.variant,
        }),
      );
    }
  }

  if (documentsProviderModuleManifestPath) {
    if (!fs.existsSync(documentsProviderModuleManifestPath)) {
      errors.push(
        `Android outpost-documents-provider manifest not found at "${documentsProviderModuleManifestPath}"`,
      );
    } else {
      const docsXml = fs.readFileSync(documentsProviderModuleManifestPath, 'utf8');
      errors.push(
        ...validateAndroidDocumentsProviderModuleManifestXml(docsXml, {
          variant: identity.variant,
        }),
      );
    }
  }

  if (mergedManifestPath) {
    if (!fs.existsSync(mergedManifestPath)) {
      errors.push(`Merged AndroidManifest.xml not found at "${mergedManifestPath}"`);
    } else {
      const mergedXml = fs.readFileSync(mergedManifestPath, 'utf8');
      errors.push(
        ...validatePrebuiltAndroidManifestXml(mergedXml, {
          variant: identity.variant,
          isMergedManifest: true,
          applicationId: identity.android.applicationId,
        }),
      );
    }
  }

  const googleServicesPath = path.join(androidDir, ANDROID_GOOGLE_SERVICES_DEST_RELATIVE_PATH);
  if (fs.existsSync(googleServicesPath)) {
    try {
      validateGoogleServicesJson(
        fs.readFileSync(googleServicesPath, 'utf8'),
        identity.android.applicationId,
      );
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  } else if (requireGoogleServices) {
    errors.push(
      `Release Android prebuild is missing ${ANDROID_GOOGLE_SERVICES_DEST_RELATIVE_PATH} (required when OUTPOST_REQUIRE_GOOGLE_SERVICES=1)`,
    );
  }

  if (requireGoogleServices) {
    const projectGradlePath = path.join(androidDir, 'build.gradle');
    if (!fs.existsSync(projectGradlePath)) {
      errors.push(`Android project build.gradle not found at "${projectGradlePath}"`);
    } else {
      const projectGradle = fs.readFileSync(projectGradlePath, 'utf8');
      if (!projectGradle.includes(ANDROID_GOOGLE_SERVICES_CLASSPATH)) {
        errors.push(
          `Android project build.gradle must register ${ANDROID_GOOGLE_SERVICES_CLASSPATH} classpath when OUTPOST_REQUIRE_GOOGLE_SERVICES=1`,
        );
      }
    }

    const appGradlePath = path.join(androidDir, 'app', 'build.gradle');
    if (!fs.existsSync(appGradlePath)) {
      errors.push(`Android app build.gradle not found at "${appGradlePath}"`);
    } else {
      const appGradle = fs.readFileSync(appGradlePath, 'utf8');
      const pluginPattern = new RegExp(
        `apply\\s+plugin:\\s*['"]${ANDROID_GOOGLE_SERVICES_PLUGIN.replace(/\./g, '\\.')}['"]`,
      );
      if (!pluginPattern.test(appGradle)) {
        errors.push(
          `Android app build.gradle must apply '${ANDROID_GOOGLE_SERVICES_PLUGIN}' when OUTPOST_REQUIRE_GOOGLE_SERVICES=1`,
        );
      }
    }
  }

  return errors;
}

function getEnabledIosExtensions(identity) {
  const result = [];
  for (const key of IOS_EXTENSION_KEYS) {
    const target = identity.ios.targets?.[key];
    if (target && target.enabled && !target.testOnly) {
      result.push({
        key,
        target,
        rule: IOS_EXTENSION_RULES[key],
      });
    }
  }
  return result;
}

export function validatePrebuiltIosPlistAndEntitlements({
  mainInfoPlistXml,
  mainEntitlementsXml,
  nseInfoPlistXml,
  nseEntitlementsXml,
  extensions,
  identity,
  requireTeamId = false,
  expectNotificationFiltering,
  expectMailClient,
  pbxprojContents,
}) {
  const errors = [];
  const variant = identity.variant;
  const enabledExtensions = getEnabledIosExtensions(identity);
  const effectiveExpectFiltering =
    expectNotificationFiltering ?? Boolean(identity.entitlements?.iosNotificationFiltering);
  const effectiveExpectMailClient =
    expectMailClient ?? Boolean(identity.entitlements?.iosMailClient);

  const extensionXmlMap = {
    ...(nseInfoPlistXml !== undefined || nseEntitlementsXml !== undefined
      ? {
          notificationServiceExtension: {
            infoPlistXml: nseInfoPlistXml,
            entitlementsXml: nseEntitlementsXml,
          },
        }
      : {}),
    ...(extensions ?? {}),
  };

  if (requireTeamId) {
    if (!identity.iosTeamId || !APPLE_TEAM_ID_PATTERN.test(identity.iosTeamId)) {
      errors.push(
        'Apple Team ID is required when OUTPOST_REQUIRE_TEAM_ID=1 (set publisher.iosTeamId in mobile/identity.manifest.json or APPLE_TEAM_ID)',
      );
    } else if (typeof pbxprojContents === 'string') {
      const escapedTeamId = identity.iosTeamId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const teamPattern = new RegExp(`DEVELOPMENT_TEAM\\s*=\\s*"?${escapedTeamId}"?\\s*;`);
      const buildSettingsBlocks = [
        ...pbxprojContents.matchAll(/buildSettings\s*=\s*\{([\s\S]*?)\};/g),
      ].map((m) => m[1]);

      if (buildSettingsBlocks.length > 0) {
        const expectedBundleIds = [
          { label: 'main app', bundleId: identity.ios.bundleIdentifier },
          ...enabledExtensions.map(({ target, rule }) => ({
            label: rule.label,
            bundleId: target.bundleIdentifier,
          })),
        ];
        for (const { label, bundleId } of expectedBundleIds) {
          const escapedBundleId = bundleId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const bundlePattern = new RegExp(
            `PRODUCT_BUNDLE_IDENTIFIER\\s*=\\s*"?${escapedBundleId}"?\\s*;`,
          );
          const matchingBlocks = buildSettingsBlocks.filter((block) => bundlePattern.test(block));
          if (matchingBlocks.length === 0) {
            errors.push(
              `${variant} Xcode project.pbxproj is missing buildSettings for ${label} target (${bundleId})`,
            );
          } else if (matchingBlocks.some((block) => !teamPattern.test(block))) {
            errors.push(
              `${variant} Xcode project.pbxproj ${label} target (${bundleId}) is missing DEVELOPMENT_TEAM = ${identity.iosTeamId}`,
            );
          }
        }
      } else if (!teamPattern.test(pbxprojContents)) {
        errors.push(
          `${variant} Xcode project.pbxproj is missing DEVELOPMENT_TEAM = ${identity.iosTeamId}`,
        );
      }
    }
  }

  let mainInfo;
  let mainEntitlements;
  try {
    mainInfo = parsePlistXml(mainInfoPlistXml);
  } catch (error) {
    errors.push(
      `${variant} iOS main Info.plist parse error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    mainEntitlements = parsePlistXml(mainEntitlementsXml);
  } catch (error) {
    errors.push(
      `${variant} iOS main entitlements parse error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const parsedExtensions = [];
  for (const ext of enabledExtensions) {
    const extXml = extensionXmlMap[ext.key];
    if (!extXml || !extXml.infoPlistXml || !extXml.entitlementsXml) {
      errors.push(
        `${variant} iOS ${ext.rule.label} (${ext.target.name}) Info.plist and entitlements are required`,
      );
      continue;
    }
    let extInfo;
    let extEntitlements;
    try {
      extInfo = parsePlistXml(extXml.infoPlistXml);
    } catch (error) {
      errors.push(
        `${variant} iOS ${ext.rule.label} Info.plist parse error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      extEntitlements = parsePlistXml(extXml.entitlementsXml);
    } catch (error) {
      errors.push(
        `${variant} iOS ${ext.rule.label} entitlements parse error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (extInfo && extEntitlements) {
      parsedExtensions.push({ ...ext, info: extInfo, entitlements: extEntitlements });
    }
  }

  if (errors.length > 0 && (!mainInfo || !mainEntitlements)) {
    return errors;
  }

  // Main app Info.plist
  if (mainInfo && typeof mainInfo === 'object') {
    const bgModes = Array.isArray(mainInfo.UIBackgroundModes) ? mainInfo.UIBackgroundModes : [];
    const allowedModes = new Set(IOS_ALLOWED_BACKGROUND_MODES);
    for (const requiredMode of IOS_ALLOWED_BACKGROUND_MODES) {
      if (!bgModes.includes(requiredMode)) {
        errors.push(`${variant} iOS Info.plist UIBackgroundModes must include "${requiredMode}"`);
      }
    }
    for (const mode of bgModes) {
      if (!allowedModes.has(mode)) {
        errors.push(
          `${variant} iOS Info.plist declares unexpected UIBackgroundModes entry "${String(mode)}"`,
        );
      }
    }

    const bgTaskIds = Array.isArray(mainInfo.BGTaskSchedulerPermittedIdentifiers)
      ? mainInfo.BGTaskSchedulerPermittedIdentifiers
      : [];
    for (const requiredId of IOS_BACKGROUND_TASK_IDENTIFIERS) {
      if (!bgTaskIds.includes(requiredId)) {
        errors.push(
          `${variant} iOS Info.plist BGTaskSchedulerPermittedIdentifiers must include "${requiredId}"`,
        );
      }
    }
    if (bgTaskIds.includes('com.expo.modules.backgroundtask.processing')) {
      errors.push(
        `${variant} iOS Info.plist BGTaskSchedulerPermittedIdentifiers must not include legacy "com.expo.modules.backgroundtask.processing"`,
      );
    }

    const faceIdUsage = mainInfo.NSFaceIDUsageDescription;
    if (typeof faceIdUsage !== 'string' || faceIdUsage.trim() === '') {
      errors.push(
        `${variant} iOS main Info.plist must set a non-empty NSFaceIDUsageDescription for App Lock`,
      );
    } else if (!/app lock/i.test(faceIdUsage)) {
      errors.push(
        `${variant} iOS main Info.plist NSFaceIDUsageDescription must explain App Lock`,
      );
    }

    if (mainInfo.OutpostAppGroup !== identity.ios.appGroup) {
      errors.push(
        `${variant} iOS main Info.plist OutpostAppGroup ("${String(mainInfo.OutpostAppGroup)}") !== expected "${identity.ios.appGroup}"`,
      );
    }
    if (mainInfo.OutpostKeychainAccessGroup !== identity.ios.keychainAccessGroup) {
      errors.push(
        `${variant} iOS main Info.plist OutpostKeychainAccessGroup ("${String(mainInfo.OutpostKeychainAccessGroup)}") !== expected "${identity.ios.keychainAccessGroup}"`,
      );
    }
    if (mainInfo.OutpostOAuthClientId !== identity.oauth.clientId) {
      errors.push(
        `${variant} iOS main Info.plist OutpostOAuthClientId ("${String(mainInfo.OutpostOAuthClientId)}") !== expected "${identity.oauth.clientId}"`,
      );
    }
    if (mainInfo.OutpostOAuthRedirectUri !== identity.oauth.redirectUri) {
      errors.push(
        `${variant} iOS main Info.plist OutpostOAuthRedirectUri ("${String(mainInfo.OutpostOAuthRedirectUri)}") !== expected "${identity.oauth.redirectUri}"`,
      );
    }
    const urlTypes = Array.isArray(mainInfo.CFBundleURLTypes) ? mainInfo.CFBundleURLTypes : [];
    const hasOAuthScheme = urlTypes.some(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        Array.isArray(entry.CFBundleURLSchemes) &&
        entry.CFBundleURLSchemes.includes(identity.oauth.scheme),
    );
    if (!hasOAuthScheme) {
      errors.push(
        `${variant} iOS main Info.plist CFBundleURLTypes is missing OAuth scheme "${identity.oauth.scheme}"`,
      );
    }
    const hasMailtoScheme = urlTypes.some(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        Array.isArray(entry.CFBundleURLSchemes) &&
        entry.CFBundleURLSchemes.includes('mailto'),
    );
    if (effectiveExpectMailClient && !hasMailtoScheme) {
      errors.push(
        `${variant} iOS main Info.plist CFBundleURLTypes must include "mailto" scheme when iosMailClient is enabled`,
      );
    } else if (!effectiveExpectMailClient && hasMailtoScheme) {
      errors.push(
        `${variant} iOS main Info.plist CFBundleURLTypes must not include "mailto" scheme when iosMailClient is disabled`,
      );
    }
    if (effectiveExpectMailClient && mainInfo.OutpostMailClientEnabled !== true) {
      errors.push(
        `${variant} iOS main Info.plist must set OutpostMailClientEnabled = true when iosMailClient is enabled`,
      );
    }
    if (variant === 'production' && mainInfo.NSAppTransportSecurity?.NSAllowsArbitraryLoads !== false) {
      errors.push(
        'production iOS main Info.plist must set NSAppTransportSecurity.NSAllowsArbitraryLoads = false',
      );
    }
    if (mainInfo.LSSupportsOpeningDocumentsInPlace === true) {
      errors.push(
        `${variant} iOS main Info.plist must keep LSSupportsOpeningDocumentsInPlace = false`,
      );
    }
    const docTypes = Array.isArray(mainInfo.CFBundleDocumentTypes)
      ? mainInfo.CFBundleDocumentTypes
      : [];
    for (const reqDocType of IOS_IMPORT_DOCUMENT_TYPES) {
      for (const uti of reqDocType.LSItemContentTypes) {
        const matched = docTypes.find(
          (entry) =>
            entry &&
            typeof entry === 'object' &&
            Array.isArray(entry.LSItemContentTypes) &&
            entry.LSItemContentTypes.includes(uti),
        );
        if (!matched) {
          errors.push(
            `${variant} iOS main Info.plist CFBundleDocumentTypes is missing UTI "${uti}"`,
          );
        } else if (matched.LSHandlerRank !== reqDocType.LSHandlerRank) {
          errors.push(
            `${variant} iOS main Info.plist CFBundleDocumentTypes entry for "${uti}" must set LSHandlerRank = "${reqDocType.LSHandlerRank}", got "${String(matched.LSHandlerRank)}"`,
          );
        }
      }
    }
  }

  // Main app entitlements
  let mainAppGroups = [];
  let mainKeychainGroups = [];
  if (mainEntitlements && typeof mainEntitlements === 'object') {
    mainAppGroups = sortedUniqueStrings(mainEntitlements['com.apple.security.application-groups']);
    mainKeychainGroups = sortedUniqueStrings(mainEntitlements['keychain-access-groups']);

    if (!mainAppGroups.includes(identity.ios.appGroup)) {
      errors.push(
        `${variant} iOS main entitlements missing expected App Group "${identity.ios.appGroup}"`,
      );
    }
    if (!mainKeychainGroups.includes(identity.ios.keychainAccessGroup)) {
      errors.push(
        `${variant} iOS main entitlements missing expected Keychain Access Group "${identity.ios.keychainAccessGroup}"`,
      );
    }
    if (
      mainEntitlements['aps-environment'] !== 'development' &&
      mainEntitlements['aps-environment'] !== 'production'
    ) {
      errors.push(
        `${variant} iOS main entitlements must set aps-environment to "development" or "production", got "${String(mainEntitlements['aps-environment'])}"`,
      );
    }

    const hasMailClientEntitlement = mainEntitlements[IOS_MAIL_CLIENT_ENTITLEMENT] === true;
    const hasAnyMailClientKey = Object.prototype.hasOwnProperty.call(
      mainEntitlements,
      IOS_MAIL_CLIENT_ENTITLEMENT,
    );
    if (effectiveExpectMailClient && !hasMailClientEntitlement) {
      errors.push(
        `${variant} iOS main entitlements must set ${IOS_MAIL_CLIENT_ENTITLEMENT} = true when iosMailClient is enabled`,
      );
    } else if (!effectiveExpectMailClient && hasAnyMailClientKey) {
      errors.push(
        `${variant} iOS main entitlements must not include ${IOS_MAIL_CLIENT_ENTITLEMENT} unless iosMailClient is enabled`,
      );
    }
  }

  // Every enabled iOS extension Info.plist + entitlements parity
  for (const { key, target, rule, info: extInfo, entitlements: extEntitlements } of parsedExtensions) {
    if (extInfo && typeof extInfo === 'object') {
      if (
        extInfo.CFBundleIdentifier !== target.bundleIdentifier &&
        extInfo.CFBundleIdentifier !== '$(PRODUCT_BUNDLE_IDENTIFIER)'
      ) {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist CFBundleIdentifier ("${String(extInfo.CFBundleIdentifier)}") !== expected "${target.bundleIdentifier}"`,
        );
      }
      if (extInfo.CFBundlePackageType !== 'XPC!') {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist CFBundlePackageType must be "XPC!", got "${String(extInfo.CFBundlePackageType)}"`,
        );
      }
      if (extInfo.CFBundleShortVersionString !== '$(MARKETING_VERSION)') {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist CFBundleShortVersionString must be "$(MARKETING_VERSION)", got "${String(extInfo.CFBundleShortVersionString)}"`,
        );
      }
      if (extInfo.CFBundleVersion !== '$(CURRENT_PROJECT_VERSION)') {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist CFBundleVersion must be "$(CURRENT_PROJECT_VERSION)", got "${String(extInfo.CFBundleVersion)}"`,
        );
      }
      if (extInfo.NSExtension?.NSExtensionPointIdentifier !== rule.extensionPointIdentifier) {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist NSExtensionPointIdentifier must be "${rule.extensionPointIdentifier}"`,
        );
      }
      if (extInfo.NSExtension?.NSExtensionPrincipalClass !== rule.principalClass) {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist NSExtensionPrincipalClass must be "${rule.principalClass}"`,
        );
      }
      if (extInfo.OutpostAppGroup !== identity.ios.appGroup) {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist OutpostAppGroup ("${String(extInfo.OutpostAppGroup)}") !== expected "${identity.ios.appGroup}"`,
        );
      }
      if (extInfo.OutpostKeychainAccessGroup !== identity.ios.keychainAccessGroup) {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist OutpostKeychainAccessGroup ("${String(extInfo.OutpostKeychainAccessGroup)}") !== expected "${identity.ios.keychainAccessGroup}"`,
        );
      }
      if (variant === 'production' && extInfo.NSAppTransportSecurity?.NSAllowsArbitraryLoads !== false) {
        errors.push(
          `production iOS ${rule.label} Info.plist must set NSAppTransportSecurity.NSAllowsArbitraryLoads = false`,
        );
      }

      if (key === 'notificationServiceExtension') {
        if (effectiveExpectFiltering && extInfo.OutpostNotificationFilteringEnabled !== true) {
          errors.push(
            `${variant} iOS NSE Info.plist must set OutpostNotificationFilteringEnabled = true when iosNotificationFiltering is enabled`,
          );
        }
      } else if (key === 'shareExtension') {
        const activationRule = extInfo.NSExtension?.NSExtensionAttributes?.NSExtensionActivationRule;
        if (activationRule === undefined) {
          errors.push(
            `${variant} iOS Share Extension Info.plist must declare NSExtensionAttributes.NSExtensionActivationRule`,
          );
        } else if (typeof activationRule === 'string' && activationRule.includes('TRUEPREDICATE')) {
          errors.push(
            `${variant} iOS Share Extension Info.plist must not use TRUEPREDICATE in NSExtensionActivationRule`,
          );
        }
        if (extInfo.OutpostOAuthScheme !== identity.oauth.scheme) {
          errors.push(
            `${variant} iOS Share Extension Info.plist OutpostOAuthScheme ("${String(extInfo.OutpostOAuthScheme)}") !== expected "${identity.oauth.scheme}"`,
          );
        }
        if (
          typeof extInfo.NSFaceIDUsageDescription !== 'string' ||
          extInfo.NSFaceIDUsageDescription.trim() === ''
        ) {
          errors.push(
            `${variant} iOS Share Extension Info.plist must set a non-empty NSFaceIDUsageDescription`,
          );
        }
      } else if (key === 'fileProviderExtension') {
        if (extInfo.NSExtension?.NSExtensionFileProviderSupportsEnumeration !== true) {
          errors.push(
            `${variant} iOS File Provider Info.plist must set NSExtensionFileProviderSupportsEnumeration = true`,
          );
        }
        if (
          Object.prototype.hasOwnProperty.call(
            extInfo.NSExtension ?? {},
            'NSExtensionFileProviderDocumentGroup',
          )
        ) {
          errors.push(
            `${variant} iOS File Provider Info.plist must omit legacy NSExtensionFileProviderDocumentGroup`,
          );
        }
      }
    }

    if (extEntitlements && typeof extEntitlements === 'object' && mainEntitlements) {
      const extAppGroups = sortedUniqueStrings(
        extEntitlements['com.apple.security.application-groups'],
      );
      const extKeychainGroups = sortedUniqueStrings(extEntitlements['keychain-access-groups']);

      if (!extAppGroups.includes(identity.ios.appGroup)) {
        errors.push(
          `${variant} iOS ${rule.label} entitlements missing expected App Group "${identity.ios.appGroup}"`,
        );
      }
      if (!arraysEqual(mainAppGroups, extAppGroups)) {
        errors.push(
          `${variant} iOS main app and ${rule.label} App Group parity mismatch: main=${JSON.stringify(mainAppGroups)}, ext=${JSON.stringify(extAppGroups)}`,
        );
      }

      if (!extKeychainGroups.includes(identity.ios.keychainAccessGroup)) {
        errors.push(
          `${variant} iOS ${rule.label} entitlements missing expected Keychain Access Group "${identity.ios.keychainAccessGroup}"`,
        );
      }
      if (!arraysEqual(mainKeychainGroups, extKeychainGroups)) {
        errors.push(
          `${variant} iOS main app and ${rule.label} Keychain Access Group parity mismatch: main=${JSON.stringify(mainKeychainGroups)}, ext=${JSON.stringify(extKeychainGroups)}`,
        );
      }

      if (key === 'notificationServiceExtension') {
        const hasFilteringEntitlement =
          extEntitlements[IOS_NOTIFICATION_FILTERING_ENTITLEMENT] === true;
        const hasAnyFilteringKey = Object.prototype.hasOwnProperty.call(
          extEntitlements,
          IOS_NOTIFICATION_FILTERING_ENTITLEMENT,
        );
        if (effectiveExpectFiltering && !hasFilteringEntitlement) {
          errors.push(
            `${variant} iOS NSE entitlements must set ${IOS_NOTIFICATION_FILTERING_ENTITLEMENT} = true when iosNotificationFiltering is enabled`,
          );
        } else if (!effectiveExpectFiltering && hasAnyFilteringKey) {
          errors.push(
            `${variant} iOS NSE entitlements must not include ${IOS_NOTIFICATION_FILTERING_ENTITLEMENT} unless iosNotificationFiltering is enabled`,
          );
        }
      }
    }
  }

  return errors;
}

export function validatePrebuiltIosDir({
  iosDir,
  identity,
  requireTeamId = false,
  expectNotificationFiltering,
  expectMailClient,
}) {
  const errors = [];
  const projectName = identity.displayName.replace(/\s+/g, '');
  const enabledExtensions = getEnabledIosExtensions(identity);
  if (!enabledExtensions.some((ext) => ext.key === 'notificationServiceExtension')) {
    return [`${identity.variant} identity manifest is missing enabled notificationServiceExtension`];
  }
  if (!enabledExtensions.some((ext) => ext.key === 'shareExtension')) {
    return [`${identity.variant} identity manifest is missing enabled shareExtension`];
  }
  if (!enabledExtensions.some((ext) => ext.key === 'fileProviderExtension')) {
    return [`${identity.variant} identity manifest is missing enabled fileProviderExtension`];
  }

  if (identity.variant === 'production') {
    const forbiddenHelperDir = path.join(iosDir, 'OutpostAuthRefreshHelper');
    if (fs.existsSync(forbiddenHelperDir)) {
      errors.push(
        `production iOS prebuild must not include test-only OutpostAuthRefreshHelper directory ("${forbiddenHelperDir}")`,
      );
    }
  }

  const mainInfoPath = path.join(iosDir, projectName, 'Info.plist');
  const mainEntPath = path.join(iosDir, projectName, `${projectName}.entitlements`);
  const pbxprojPath = path.join(iosDir, `${projectName}.xcodeproj`, 'project.pbxproj');

  const requiredFiles = [
    ['main Info.plist', mainInfoPath],
    ['main entitlements', mainEntPath],
  ];
  const extPaths = {};
  for (const { key, target, rule } of enabledExtensions) {
    const infoPath = path.join(iosDir, target.name, 'Info.plist');
    const entPath = path.join(iosDir, target.name, `${target.name}.entitlements`);
    extPaths[key] = { infoPath, entPath };
    requiredFiles.push(
      [`${rule.label} (${target.name}) Info.plist`, infoPath],
      [`${rule.label} (${target.name}) entitlements`, entPath],
    );
  }
  if (requireTeamId) {
    requiredFiles.push(['Xcode project.pbxproj', pbxprojPath]);
  }

  for (const [label, filePath] of requiredFiles) {
    if (!fs.existsSync(filePath)) {
      errors.push(`Prebuilt iOS ${label} not found at "${filePath}"`);
    }
  }

  if (errors.length > 0) {
    return errors;
  }

  const pbxprojContents = fs.existsSync(pbxprojPath)
    ? fs.readFileSync(pbxprojPath, 'utf8')
    : undefined;

  const extensions = {};
  for (const [key, { infoPath, entPath }] of Object.entries(extPaths)) {
    extensions[key] = {
      infoPlistXml: fs.readFileSync(infoPath, 'utf8'),
      entitlementsXml: fs.readFileSync(entPath, 'utf8'),
    };
  }

  errors.push(
    ...validatePrebuiltIosPlistAndEntitlements({
      mainInfoPlistXml: fs.readFileSync(mainInfoPath, 'utf8'),
      mainEntitlementsXml: fs.readFileSync(mainEntPath, 'utf8'),
      extensions,
      identity,
      requireTeamId,
      expectNotificationFiltering,
      expectMailClient,
      pbxprojContents,
    }),
  );

  return errors;
}

export function checkPrebuiltManifests({
  mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  iosDir,
  androidDir,
  mergedManifestPath,
  platform = 'all',
  variant,
  requireTeamId,
  requireGoogleServices,
  expectNotificationFiltering,
  expectMailClient,
  env = process.env,
} = {}) {
  if (platform !== 'all' && platform !== 'ios' && platform !== 'android') {
    throw new Error(`Invalid platform "${String(platform)}". Expected "all", "ios", or "android".`);
  }

  const resolvedVariant = resolveVariantName(variant ?? env.APP_VARIANT);
  const manifest = loadIdentityManifest(path.join(mobileRoot, 'identity.manifest.json'));
  const identity = resolveIdentity(manifest, resolvedVariant, env);

  const effectiveRequireTeamId = requireTeamId ?? env.OUTPOST_REQUIRE_TEAM_ID === '1';
  const effectiveRequireGoogleServices =
    requireGoogleServices ?? env.OUTPOST_REQUIRE_GOOGLE_SERVICES === '1';
  const effectiveExpectFiltering =
    expectNotificationFiltering ?? identity.entitlements.iosNotificationFiltering;
  const effectiveExpectMailClient = expectMailClient ?? identity.entitlements.iosMailClient;

  const errors = [];

  if (platform === 'all' || platform === 'android') {
    errors.push(
      ...validatePrebuiltAndroidDir({
        androidDir: androidDir ?? path.join(mobileRoot, 'android'),
        identity,
        requireGoogleServices: effectiveRequireGoogleServices,
        mergedManifestPath,
        shareModuleManifestPath: path.join(
          mobileRoot,
          'modules',
          'outpost-share',
          'android',
          'src',
          'main',
          'AndroidManifest.xml',
        ),
        documentsProviderModuleManifestPath: path.join(
          mobileRoot,
          'modules',
          'outpost-documents-provider',
          'android',
          'src',
          'main',
          'AndroidManifest.xml',
        ),
      }),
    );
  }

  if (platform === 'all' || platform === 'ios') {
    errors.push(
      ...validatePrebuiltIosDir({
        iosDir: iosDir ?? path.join(mobileRoot, 'ios'),
        identity,
        requireTeamId: effectiveRequireTeamId,
        expectNotificationFiltering: effectiveExpectFiltering,
        expectMailClient: effectiveExpectMailClient,
      }),
    );
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

function usage() {
  return [
    'Usage: node mobile/scripts/check-prebuilt-manifest.mjs [options]',
    '',
    'Options:',
    '  --platform <all|ios|android>     Platform(s) to validate (default: all)',
    '  --variant <production|development>  App variant (default: APP_VARIANT or development)',
    '  --mobile-root <path>             Path to mobile/ directory',
    '  --ios-dir <path>                 Path to prebuilt ios/ directory',
    '  --android-dir <path>             Path to prebuilt android/ directory',
    '  --merged-manifest <path>         Optional Gradle merged AndroidManifest.xml to validate',
    '  --require-team-id                Require Apple Team ID (or OUTPOST_REQUIRE_TEAM_ID=1)',
    '  --require-google-services        Require Firebase google-services.json + Gradle plugin (or OUTPOST_REQUIRE_GOOGLE_SERVICES=1)',
    '  --expect-notification-filtering  Require iOS notification filtering entitlement (default: manifest or OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING)',
    '  --expect-mail-client             Require iOS mail-client entitlement & mailto URL type (default: manifest or OUTPOST_ENABLE_IOS_MAIL_CLIENT)',
    '  -h, --help                       Show this help text',
  ].join('\n');
}

function requireArgValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--platform':
        opts.platform = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--variant':
        opts.variant = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--mobile-root':
        opts.mobileRoot = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--ios-dir':
        opts.iosDir = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--android-dir':
        opts.androidDir = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--merged-manifest':
        opts.mergedManifestPath = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--require-team-id':
        opts.requireTeamId = true;
        break;
      case '--require-google-services':
        opts.requireGoogleServices = true;
        break;
      case '--expect-notification-filtering':
        opts.expectNotificationFiltering = true;
        break;
      case '--expect-mail-client':
        opts.expectMailClient = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage());
    process.exit(2);
  }

  if (opts.help) {
    console.log(usage());
    return;
  }

  try {
    const result = checkPrebuiltManifests(opts);
    if (!result.ok) {
      console.error('prebuilt native manifest check failed:');
      for (const err of result.errors) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }
    const platformLabel = opts.platform ?? 'all';
    console.log(`prebuilt native manifest check passed (platform=${platformLabel}).`);
  } catch (error) {
    console.error(
      `prebuilt native manifest check errored: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
