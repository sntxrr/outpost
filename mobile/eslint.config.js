const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');
const noRemoveClippedSubviews = require('./eslint-rules/no-remove-clipped-subviews');
const noRawPrimitives = require('./eslint-rules/no-raw-primitives');

const outpostPlugin = {
  rules: {
    'no-remove-clipped-subviews': noRemoveClippedSubviews,
    'no-raw-primitives': noRawPrimitives,
  },
};

module.exports = defineConfig([
  expoConfig,
  {
    files: ['app/**/*.{js,jsx,ts,tsx}', 'src/**/*.{js,jsx,ts,tsx}'],
    plugins: {
      outpost: outpostPlugin,
    },
    rules: {
      'outpost/no-remove-clipped-subviews': 'error',
    },
  },
  {
    files: ['app/**/*.{js,jsx,ts,tsx}', 'src/**/*.{js,jsx,ts,tsx}'],
    ignores: ['**/*.test.{js,jsx,ts,tsx}', '**/*.spec.{js,jsx,ts,tsx}'],
    plugins: {
      outpost: outpostPlugin,
    },
    rules: {
      'outpost/no-raw-primitives': 'error',
    },
  },
  {
    files: ['eslint-rules/**/*.js', 'plugins/**/*.js', 'scripts/**/*.js'],
    languageOptions: {
      globals: {
        __dirname: 'readonly',
        __filename: 'readonly',
        console: 'readonly',
        module: 'readonly',
        process: 'readonly',
        require: 'readonly',
      },
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
      },
    },
  },
  {
    ignores: ['.expo/**', 'android/**', 'dist/**', 'ios/**', 'node_modules/**'],
  },
]);
