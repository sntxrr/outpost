import * as nodeModule from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (typeof nodeModule.registerHooks !== 'function') {
  throw new Error(
    `mobile/scripts/node-resolve-mobile.mjs requires Node.js with module.registerHooks (see repo .node-version, Node 26); running ${process.version}.`,
  );
}

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesRootUrl = pathToFileURL(path.resolve(mobileRoot, '..', 'packages') + path.sep).href;
const mobileAnchorUrl = pathToFileURL(path.join(mobileRoot, 'package.json')).href;

// Source-only sibling packages under ../packages/* have no local node_modules.
// When Node ESM resolves a bare package specifier (e.g. openapi-fetch,
// @tanstack/react-query) imported from ../packages/*, fall back to resolving
// from mobile/node_modules so mobile/ remains standalone.
nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        typeof context.parentURL === 'string' &&
        context.parentURL.startsWith(packagesRootUrl) &&
        !specifier.startsWith('.') &&
        !specifier.startsWith('/') &&
        !specifier.startsWith('node:')
      ) {
        return nextResolve(specifier, { ...context, parentURL: mobileAnchorUrl });
      }
      throw error;
    }
  },
});
