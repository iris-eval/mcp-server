/*
 * security.trustProxy / IRIS_TRUST_PROXY: unset unless set, the
 * environment wins over the file, it takes a hop count or a list of
 * addresses and subnets, and `true` (or a /0 subnet, which is the same)
 * refuses startup with the sentence that says what to set instead. What it
 * does on each port is held in tests/integration/behind-a-proxy.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadConfig } from '../../src/config/index.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { trustProxyOf } from '../../src/security/trust-proxy.js';
import { createHttpTransport } from '../../src/transport/http.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import type { IStorageAdapter } from '../../src/types/query.js';
import type { IrisConfig } from '../../src/types/config.js';

const VARS = ['IRIS_HOME', 'IRIS_DB_PATH', 'IRIS_TRUST_PROXY'] as const;
let scratch: string;
let home: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const v of VARS) saved[v] = process.env[v];
  scratch = mkdtempSync(join(tmpdir(), 'iris-config-trust-proxy-'));
  home = join(scratch, 'home');
  mkdirSync(home, { recursive: true });
  process.env.IRIS_HOME = home;
  delete process.env.IRIS_DB_PATH;
  delete process.env.IRIS_TRUST_PROXY;
});

afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const writeConfig = (value: unknown) => writeFileSync(join(home, 'config.json'), JSON.stringify(value));
const INSTEAD = 'Set the number of proxies in front of Iris (1 to 8), or their addresses or subnets (e.g. "loopback" or "10.0.0.0/8")';
const EVERY_HOP = `trusting every hop lets any client write its own address in X-Forwarded-For and walk around every rate limit. ${INSTEAD}`;

describe('the trustProxy setting', () => {
  it('is unset unless set: no hop is trusted', () => {
    expect(defaultConfig.security.trustProxy).toBeUndefined();
    expect(loadConfig().security.trustProxy).toBeUndefined();
    expect(trustProxyOf(undefined)).toBeUndefined();
  });

  it('reads config.json, and the environment over it', () => {
    writeConfig({ security: { trustProxy: 1 } });
    expect(loadConfig().security.trustProxy).toBe(1);
    writeConfig({ security: { trustProxy: ['loopback', '10.0.0.0/8'] } });
    expect(loadConfig().security.trustProxy).toEqual(['loopback', '10.0.0.0/8']);
    process.env.IRIS_TRUST_PROXY = '2';
    expect(loadConfig().security.trustProxy).toBe(2);
    process.env.IRIS_TRUST_PROXY = ' 172.16.0.0/12 , ::1 ';
    expect(loadConfig().security.trustProxy).toEqual(['172.16.0.0/12', '::1']);
  });

  it("takes Express's forms that name the hops: a hop count, addresses, CIDR subnets and its named lists", () => {
    expect(trustProxyOf(1)).toBe(1);
    expect(trustProxyOf('3')).toBe(3);
    expect(trustProxyOf('loopback')).toEqual(['loopback']);
    expect(trustProxyOf('loopback, linklocal, uniquelocal')).toEqual(['loopback', 'linklocal', 'uniquelocal']);
    expect(trustProxyOf(['203.0.113.7', '2001:db8::/32', '192.168.0.0/16'])).toEqual(['203.0.113.7', '2001:db8::/32', '192.168.0.0/16']);
    // Nothing to trust is the default, by any of its spellings.
    for (const none of [false, 0, '0', [], '']) expect(trustProxyOf(none), JSON.stringify(none)).toBeUndefined();
  });

  it('refuses true, and a subnet of every address, with the sentence that says what to set', () => {
    for (const every of [true, 'true', 'TRUE', '*', '0.0.0.0/0', '::/0', ['10.0.0.0/8', '0.0.0.0/0']]) {
      expect(() => trustProxyOf(every), JSON.stringify(every)).toThrow(EVERY_HOP);
    }
    writeConfig({ security: { trustProxy: true } });
    expect(() => loadConfig()).toThrow(/"security\.trustProxy": trusting every hop/);
    writeConfig({});
    process.env.IRIS_TRUST_PROXY = 'true';
    expect(() => loadConfig()).toThrow(/IRIS_TRUST_PROXY="true" is not valid: trusting every hop/);
  });

  it('takes a hop count from 1 to 8, and refuses a larger one with the sentence that says what to set', () => {
    expect(trustProxyOf(8)).toBe(8);
    expect(trustProxyOf('8')).toBe(8);
    for (const count of [9, '9', 1000, Number.MAX_SAFE_INTEGER]) {
      expect(() => trustProxyOf(count), String(count)).toThrow(`${Number(count)} hops is more than any chain of proxies in front of Iris`);
      expect(() => trustProxyOf(count), String(count)).toThrow(INSTEAD);
    }
    writeConfig({ security: { trustProxy: 9 } });
    expect(() => loadConfig()).toThrow(/"security\.trustProxy": 9 hops is more than any chain of proxies/);
    writeConfig({});
    process.env.IRIS_TRUST_PROXY = '1000';
    expect(() => loadConfig()).toThrow(/IRIS_TRUST_PROXY="1000" is not valid: 1000 hops is more than any chain of proxies/);
  });

  it('takes a subnet as wide as an IPv4 /8 or an IPv6 /7, and refuses a wider one; an IPv6 subnet is read for the IPv4 addresses written as IPv6 it holds', () => {
    for (const taken of ['10.0.0.0/8', '::ffff:10.0.0.0/104', 'fc00::/7', '::/81']) expect(trustProxyOf(taken), taken).toEqual([taken]);
    const refused: Array<[string | string[], string]> = [
      ['10.0.0.0/7', '"10.0.0.0/7" is wider than an IPv4 /8'],
      [['0.0.0.0/1', '128.0.0.0/1'], '"0.0.0.0/1" is wider than an IPv4 /8'],
      ['::ffff:0:0/96', '"::ffff:0:0/96" holds every IPv4 address written as IPv6'],
      ['::/80', '"::/80" holds every IPv4 address written as IPv6'],
      ['::ff00:0:0/88', '"::ff00:0:0/88" holds every IPv4 address written as IPv6'],
      ['::/7', '"::/7" holds every IPv4 address written as IPv6'],
      ['::ffff:10.0.0.0/103', '"::ffff:10.0.0.0/103" reads as the IPv4 subnet 10.0.0.0/7, wider than an IPv4 /8'],
      ['fc00::/6', '"fc00::/6" is wider than an IPv6 /7'],
    ];
    for (const [value, why] of refused) {
      expect(() => trustProxyOf(value), JSON.stringify(value)).toThrow(why);
      expect(() => trustProxyOf(value), JSON.stringify(value)).toThrow(INSTEAD);
    }
    writeConfig({ security: { trustProxy: ['10.0.0.0/7'] } });
    expect(() => loadConfig()).toThrow(/"security\.trustProxy": "10\.0\.0\.0\/7" is wider than an IPv4 \/8/);
    writeConfig({});
    process.env.IRIS_TRUST_PROXY = 'loopback, ::/80';
    expect(() => loadConfig()).toThrow(/IRIS_TRUST_PROXY=".*" is not valid: "::\/80" holds every IPv4 address written as IPv6/);
  });

  it('refuses what Express would not read as a hop, naming the entry', () => {
    for (const bad of ['proxy.internal', '10.0.0.0/33', '::1/129', '10.0.0.0/8/1', 'Loopback', '10.0.0.0/255.0.0.0']) {
      expect(() => trustProxyOf(bad), bad).toThrow(`"${bad}" is not an address, a subnet (CIDR, e.g. 10.0.0.0/8) or one of loopback, linklocal, uniquelocal`);
    }
    for (const bad of [-1, 1.5, null, { hops: 1 }, [1]]) {
      writeConfig({ security: { trustProxy: bad } });
      expect(() => loadConfig(), JSON.stringify(bad)).toThrow(/"security\.trustProxy": .*must be the number of proxies in front of Iris/);
    }
  });

  it('is refused by each server factory too, for an embedder that builds its config by hand', async () => {
    const trusting: IrisConfig = {
      ...defaultConfig,
      transport: { ...defaultConfig.transport, host: '127.0.0.1', port: 0 },
      security: { ...defaultConfig.security, trustProxy: true as unknown as number },
    };
    await expect(createHttpTransport(new McpServer({ name: 'iris-eval-test', version: '0.0.0' }), trusting, { debug() {}, info() {}, warn() {}, error() {} })).rejects.toThrow(
      /^security\.trustProxy: trusting every hop/,
    );
    expect(() => createDashboardServer({} as IStorageAdapter, trusting, { debug() {}, info() {}, warn() {}, error() {} })).toThrow(/^security\.trustProxy: trusting every hop/);
  });
});
