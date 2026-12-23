import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';

function testServerHostSelectors() {
  const message =
    "Pass the host so this test server listens on 127.0.0.1, as in listen(0, '127.0.0.1') or " +
    "listen({ port: 0, host: '127.0.0.1' }), and connect to 127.0.0.1. With no host, Node listens on every " +
    'network interface, and the server can be reached from the network while the suite runs.';
  const listen = "CallExpression[callee.type='MemberExpression'][callee.property.name='listen']";
  const everyAddress = String.raw`/^(0\.0\.0\.0|::|\[::\]|)$/`;
  return [
    `${listen}[arguments.length<2]:not([arguments.0.type='ObjectExpression'])`,
    `${listen} > ObjectExpression.arguments:first-child:not(:has(> Property[key.name='host'])):not(:has(> Property[key.value='host']))`,
    `${listen}[arguments.length>=2]:not([arguments.1.type='Literal']):not([arguments.1.type='TemplateLiteral']):not([arguments.1.name=/host/i]):not([arguments.1.property.name=/host/i])`,
    `${listen} > Literal.arguments:nth-child(2)[value=${everyAddress}]`,
    `${listen} > ObjectExpression.arguments:first-child > Property[key.name='host'] > Literal.value[value=${everyAddress}]`,
  ].map((selector) => ({ selector, message }));
}

export default [
  {
    files: ['src/**/*.ts', 'tests/**/*.ts', 'packages/sdk/src/**/*.ts', 'packages/sdk/test/**/*.ts', 'packages/langchain/src/**/*.ts', 'packages/langchain/test/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2022,
      sourceType: 'module',
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
    },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      'no-console': 'warn',
    },
  },
  /*
   * Test servers listen on 127.0.0.1. A listen() with no host makes Node
   * listen on every network interface, so a server a test starts can be
   * reached from the network for as long as the suite runs. Each selector
   * is one way to leave the host out: no second argument, an options object
   * with no host, a callback or other value where the host goes, or a host
   * that is every address ('0.0.0.0', '::'). A host passed through a
   * variable is accepted when its name says so (host, bindHost).
   */
  {
    files: ['tests/**/*.{ts,js,mjs,cjs}', 'packages/sdk/test/**/*.{ts,js,mjs,cjs}', 'packages/langchain/test/**/*.{ts,js,mjs,cjs}'],
    rules: {
      'no-restricted-syntax': ['error', ...testServerHostSelectors()],
    },
  },
  /*
   * Type-aware rules, on the async surface only (0.10.0). The engine returns
   * promises now, so a forgotten await is a real defect: no-floating-promises
   * catches a result thrown away, no-misused-promises catches a promise passed
   * where a value is expected, and await-thenable catches the opposite mistake —
   * an await on something that was never a promise, which is how a mechanical
   * refactor hides a construction inside what reads like an evaluation.
   */
  {
    files: ['src/eval/**/*.ts', 'src/tools/**/*.ts', 'src/dashboard/routes/**/*.ts', 'src/self-test.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { '@typescript-eslint': tsPlugin },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
    },
  },
  {
    ignores: ['dist/', 'node_modules/', 'dashboard/', 'coverage/'],
  },
];
