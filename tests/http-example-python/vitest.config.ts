import { defineConfig } from 'vitest/config';

// The HTTP walkthrough's Python client needs the MCP Python SDK, so it runs in CI's
// http-example-python job, which installs the version requirements.txt pins, and the root
// config excludes it: the root suite then counts the same tests on every machine.
export default defineConfig({
  test: {
    globals: true,
    include: ['tests/http-example-python/**/*.test.ts'],
    // The runtime guard first, as in every configuration whose tests evaluate (src/runtime-guard.ts).
    setupFiles: ['./tests/setup/runtime-guard.ts', './tests/setup/iris-home.ts'],
  },
});
