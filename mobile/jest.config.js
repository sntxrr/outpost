const jestExpoPreset = require('jest-expo/jest-preset');

/** @type {import('jest').Config} */
module.exports = {
  preset: 'jest-expo',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],
  modulePaths: ['<rootDir>/node_modules'],
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/tests/integration/'],
  transform: {
    ...jestExpoPreset.transform,
    '\\.mjs$': jestExpoPreset.transform['\\.[jt]sx?$'],
  },
  moduleNameMapper: {
    '^@outpost/api-client$': '<rootDir>/../packages/api-client/src/index.ts',
    '^@outpost/api-client/(.*)$': '<rootDir>/../packages/api-client/src/$1',
    '^@outpost/design-tokens$': '<rootDir>/../packages/design-tokens/src/index.ts',
    '^@outpost/mail-composer-core$': '<rootDir>/../packages/mail-composer-core/src/index.ts',
    '^@outpost/mail-composer-core/(.*)$': '<rootDir>/../packages/mail-composer-core/src/$1',
    '^@outpost/notes-editor-core$': '<rootDir>/../packages/notes-editor-core/src/index.ts',
    '^@outpost/notes-editor-core/text$': '<rootDir>/../packages/notes-editor-core/src/text.ts',
    '^@outpost/notes-editor-core/tags$': '<rootDir>/../packages/notes-editor-core/src/tags.ts',
    '^@outpost/notes-editor-core/emoji$': '<rootDir>/../packages/notes-editor-core/src/emoji-data.ts',
    '^@outpost/notes-editor-core/codemirror-emoji$': '<rootDir>/../packages/notes-editor-core/src/codemirror-emoji.ts',
    '^@outpost/notes-editor-core/session$': '<rootDir>/../packages/notes-editor-core/src/note-session.ts',
    '\\.css$': '<rootDir>/../packages/notes-editor-core/src/css-stub.ts',
    '^@outpost/tasks-quick-add$': '<rootDir>/../packages/tasks-quick-add/src/index.ts',
    '^@/(.*)$': '<rootDir>/src/$1',
    '^lucide-react-native$': '<rootDir>/node_modules/lucide-react-native/dist/cjs/lucide-react-native.js',
    '^lucide-react-native/icons/(.*)$': '<rootDir>/node_modules/lucide-react-native/dist/cjs/icons/$1.js',
  },
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?)|expo(nent)?|@expo(nent)?/.*|@expo-google-fonts/.*|react-navigation|@react-navigation/.*|@sentry/react-native|native-base|react-native-svg|lucide-react-native|react-native-keyboard-controller|react-native-reanimated|react-native-gesture-handler|react-native-worklets|openapi-fetch|eventsource-parser|@tiptap/.*|prosemirror-.*|@codemirror/.*|@lezer/.*|unicode-case-folding|yaml|emojibase-data|plist)',
  ],
};
