/*
 * tests/helpers/free-port.ts, on which the tests that start a server of their
 * own depend: a port that somebody else has by the time that the server binds
 * it fails a test that has nothing wrong with it.
 */
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { freePort, freePorts } from '../helpers/free-port.js';

/** The first port that this system gives to a connection which asked for none: Linux states it, and 49152 is where the range of Windows and of macOS begins. */
const LINUX_STATES_IT = '/proc/sys/net/ipv4/ip_local_port_range';
const firstOfTheSystems = existsSync(LINUX_STATES_IT) ? Number(readFileSync(LINUX_STATES_IT, 'utf8').split(/\s/)[0]) : 49_152;

const hold = async (port: number): Promise<() => Promise<void>> => {
  const server = createServer().listen(port, '127.0.0.1');
  await once(server, 'listening');
  return () => new Promise((done) => server.close(() => done()));
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a port for a server that a test starts', () => {
  it('is none that the system gives away by itself, and none twice', async () => {
    const ports = await freePorts(40);
    expect(new Set(ports).size).toBe(40);
    expect(Math.max(...ports)).toBeLessThan(firstOfTheSystems);
    expect(Math.min(...ports)).toBeGreaterThan(1_023);
  });

  it('can be bound', async () => {
    const release = await hold(await freePort());
    await release();
  });

  it('is not one that is in use', async () => {
    const held = await freePort();
    const release = await hold(held);
    // Another copy of the helper, which has not given that port yet, draws it first.
    vi.resetModules();
    const { freePort: afresh } = await import('../helpers/free-port.js');
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce((held - 20_000 + 0.5) / 12_000);
    const next = await afresh();
    expect(random.mock.calls.length).toBeGreaterThan(1);
    expect(next).not.toBe(held);
    await release();
  });
});
