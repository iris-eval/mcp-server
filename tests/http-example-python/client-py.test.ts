/*
 * The HTTP transport walkthrough's Python client, examples/http-transport/client.py, run
 * as its Option A from the reader's directory: it starts Iris itself and keeps the
 * walkthrough's data in the walkthrough's home, and it starts nothing when its ports
 * already answer. These are the two cases client.ts runs in
 * tests/integration/http-example-walkthrough.test.ts, whose header says what they change
 * and what they guarantee.
 *
 * client.py needs the MCP Python SDK 2.x, which most Pythons do not have. So the root
 * configuration leaves this folder out, and the root suite counts the same tests on every
 * machine; CI's http-example-python job runs this file with the SDK at the version
 * requirements.txt beside it pins. Without the SDK this file fails: it never skips.
 */
import { afterEach, describe } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cleanUp, clientPy, optionACases } from '../helpers/http-walkthrough.js';

/**
 * A Python that can run client.py. Each candidate imports the SDK and opens nothing else. On
 * Windows only `python` is tried: `python3` there can be the store's installer stub.
 */
const python = (process.platform === 'win32' ? ['python'] : ['python3', 'python']).find(
  (command) => spawnSync(command, ['-c', 'from mcp import Client'], { stdio: 'ignore' }).status === 0,
);
if (python === undefined) {
  throw new Error('No python on PATH can import the MCP SDK (from mcp import Client). Install the version CI runs with: python -m pip install -r tests/http-example-python/requirements.txt');
}

afterEach(cleanUp);

describe('the HTTP transport walkthrough, its Python client', () => {
  optionACases({ name: 'client.py', command: python, args: [clientPy] });
});
