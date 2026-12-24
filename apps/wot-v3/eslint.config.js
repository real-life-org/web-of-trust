// ESLint: fast editor feedback for the layer rules (architecture §1.2); dependency-cruiser is the
// CI gate. Globs start with `**/src/` so the negative fixtures in tests/boundaries/fixtures/src/
// are judged like the real tree (scripts/check-boundaries-negative.mjs lints them with --no-ignore).
import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import i18next from 'eslint-plugin-i18next'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

const LIB = {
  group: ['@real-life/trust-protocol', '@real-life/trust-protocol/*'],
  message: 'Only src/adapters/rltp may import the core library (architecture §0.1).',
}
const CAPACITOR = {
  group: ['@capacitor/*', '@capacitor-community/*', '@capawesome/*', '@real-life-org/capacitor-*', 'capacitor-*', 'capacitor-*/*'],
  message: 'Only src/platform/capacitor may import Capacitor and native plugins (architecture §1.1).',
}
const HTML5_QRCODE = {
  group: ['html5-qrcode', 'html5-qrcode/*'],
  message: 'Only src/platform/web may import html5-qrcode (architecture §5 table).',
}
const REACT = {
  group: ['react', 'react/*', 'react-dom', 'react-dom/*'],
  message: 'React begins at hooks/ (architecture §1.1).',
}
const restrict = (...patterns) => ({ 'no-restricted-imports': ['error', { patterns }] })

export default defineConfig([
  globalIgnores([
    'dist',
    'dist-harness',
    'dist-fdroid',
    'dist-play',
    'dist-appstore',
    'build-meta',
    'test-results',
    'playwright-report',
    'tests/boundaries/fixtures',
    'tests/build-fixtures',
    // the native shell: Gradle output and the web assets cap sync copies in
    'android',
  ]),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, tseslint.configs.recommended, reactHooks.configs.flat.recommended],
    languageOptions: { ecmaVersion: 2022, globals: globals.browser },
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      // No tool can resolve the target of a template-literal import with variables (architecture §1.2).
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression > TemplateLiteral[expressions.length>0]',
          message: 'Dynamic imports with variables are banned in src/: their target cannot be checked.',
        },
        {
          // a name, a concatenation or a call as the target: as unresolvable as a template (review 432 R1-9)
          selector: "ImportExpression[source.type!='Literal'][source.type!='TemplateLiteral']",
          message: 'Dynamic imports take a string literal: their target must be checkable.',
        },
        {
          selector: "CallExpression[callee.name='require'][arguments.0.type!='Literal']",
          message: 'require() takes a string literal: its target must be checkable.',
        },
        {
          // Vite turns a glob into imports dependency-cruiser never sees (review 432 R2-5)
          selector: "MemberExpression[object.type='MetaProperty'][property.name=/^glob/]",
          message: 'import.meta.glob is banned in src/: its targets cannot be checked.',
        },
      ],
      ...restrict(LIB, CAPACITOR, HTML5_QRCODE),
    },
  },
  { files: ['**/src/port/**', '**/src/flows/**', '**/src/adapters/sim/**', '**/src/adapters/identity/**'], rules: restrict(LIB, CAPACITOR, HTML5_QRCODE, REACT) },
  { files: ['**/src/adapters/rltp/**'], rules: restrict(CAPACITOR, HTML5_QRCODE, REACT) },
  // earlier versions of src/adapters/rltp modules, kept unchanged as the oracle of a test: the rules of
  // the directory they come from
  { files: ['tests/rltp/reference/**'], rules: restrict(CAPACITOR, HTML5_QRCODE, REACT) },
  {
    // the wire tests and the mediator matrix drive the library's VTI mediator adapter itself: the
    // wire's contract is with it
    files: ['tests/rltp/wire-*.test.ts', 'tests/crash/transport-mediator.*'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: ['@real-life/trust-protocol', '@real-life/trust-protocol/testing', '@real-life/trust-protocol/internal'].map((name) => ({ name, message: LIB.message })), patterns: [CAPACITOR, HTML5_QRCODE] },
      ],
    },
  },
  {
    // the login tests run the app against the library's own service side (`./login-service`, with a
    // log from `./did-log`) and script the answers of `holder.login` by the library's own types and
    // errors: the adapter's contract is with them
    files: ['tests/rltp/login.test.ts', 'tests/rltp/login-service.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: ['@real-life/trust-protocol/testing', '@real-life/trust-protocol/internal'].map((name) => ({ name, message: LIB.message })), patterns: [CAPACITOR, HTML5_QRCODE] },
      ],
    },
  },
  {
    // the harness opens a holder on the rows of the library's testing entry over the app's record store
    // (harness.html?measure=gestures&holder=rows): this one module, never src/, and of the library its root, the
    // testing entry and dist/core.js (jcs) only
    files: ['harness/holder-rows.ts', 'tests/boundaries/fixtures/harness/holder-rows.ts'],
    rules: restrict({ regex: '(^|/)@real-life/trust-protocol/(?!testing$|dist/core\\.js$)', message: 'harness/holder-rows.ts takes the root, /testing and dist/core.js of the core library, nothing else.' }, CAPACITOR, HTML5_QRCODE),
  },
  {
    // the record store's tests run the library's own contract suite (`recordStoreContract`, from the
    // testing entry, which src/ may not import) against the adapter, in vitest and in Chromium: the
    // adapter's contract is with the library's port and suite; the tests of the harness's holder on rows hold it to
    // the library's measure of a commit and to stocks of the library's builder
    files: ['tests/rltp/record-store-idb.*', 'tests/rltp/record-pages.test.ts', 'tests/rltp/record-read-ahead.test.ts', 'tests/harness/holder-rows-*.test.ts', 'e2e/record-store-idb/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: ['@real-life/trust-protocol/internal'].map((name) => ({ name, message: LIB.message })), patterns: [CAPACITOR, HTML5_QRCODE] },
      ],
    },
  },
  { files: ['**/src/platform/**'], ignores: ['**/src/platform/capacitor/**', '**/src/platform/web/**'], rules: restrict(LIB, CAPACITOR, HTML5_QRCODE, REACT) },
  { files: ['**/src/platform/web/**'], rules: restrict(LIB, CAPACITOR, REACT) },
  { files: ['**/src/platform/capacitor/**'], rules: restrict(LIB, HTML5_QRCODE, REACT) },
  {
    // Visible text comes from i18n in screens and components (architecture §1.2).
    files: ['**/src/screens/**/*.tsx', '**/src/ui/components/**/*.tsx'],
    plugins: { i18next },
    rules: { 'i18next/no-literal-string': ['error', { mode: 'jsx-text-only' }] },
  },
  {
    files: ['e2e/**', 'playwright.config.ts', 'vite.config.ts', 'scripts/**'],
    languageOptions: { globals: globals.node },
  },
  {
    // the configuration of the native shell (read by the Capacitor CLI, not part of the bundle)
    files: ['capacitor.config.ts'],
    languageOptions: { globals: globals.node },
    rules: restrict(LIB, HTML5_QRCODE, REACT),
  },
])
