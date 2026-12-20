const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const packagesRoot = path.resolve(projectRoot, '../packages');
const webRoot = path.resolve(projectRoot, '../web');

/** @type {import('expo/metro-config').MetroConfig} */
const config = getDefaultConfig(projectRoot);

// Watch sibling source-only shared packages (e.g. packages/design-tokens) while
// resolving shared-package dependencies from mobile/node_modules and keeping
// web/ out of Metro's module graph.
// Note: disableHierarchicalLookup is intentionally omitted because npm nests
// transitive dependencies (e.g. expo-router/node_modules/@expo/metro-runtime)
// that Metro resolves via hierarchical lookup within mobile/node_modules.
config.watchFolders = [packagesRoot];
config.resolver.nodeModulesPaths = [path.resolve(projectRoot, 'node_modules')];
config.resolver.extraNodeModules = {
  '@outpost/api-client': path.resolve(packagesRoot, 'api-client'),
  '@outpost/design-tokens': path.resolve(packagesRoot, 'design-tokens/src'),
  '@outpost/mail-composer-core': path.resolve(packagesRoot, 'mail-composer-core'),
  '@outpost/notes-editor-core': path.resolve(packagesRoot, 'notes-editor-core'),
  '@outpost/tasks-quick-add': path.resolve(packagesRoot, 'tasks-quick-add'),
};
const escapedWebRoot = webRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const existingBlockList = config.resolver.blockList;
const webBlockPattern = new RegExp(`^${escapedWebRoot}[\\\\/].*$`);
config.resolver.blockList = Array.isArray(existingBlockList)
  ? [...existingBlockList, webBlockPattern]
  : existingBlockList
    ? [existingBlockList, webBlockPattern]
    : [webBlockPattern];

module.exports = config;
