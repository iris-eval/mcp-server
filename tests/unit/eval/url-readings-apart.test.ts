/*
 * A rule matches a URL's hosts and what follows them apart: each head takes
 * a glob to the places it can stand at, and from each, what is left of the
 * glob is matched against each rest once (action-policy.ts, matchUrl and
 * allowedBy).
 * Every answer here is held to the one the policy gives with every reading
 * written out whole, deny and allow, and which kind of reading a deny rule
 * fires on. argument-readings.test.ts holds each of its own rows to it too.
 */
import { describe, expect, it } from 'vitest';
import { readingsOf } from '../../../src/eval/argument-readings.js';
import { allowedWhole, deniedWhole, generatedValues, GLOBS, judged, rulesFor, wholeUrlReadings } from '../../helpers/whole-readings.js';

const RULES = GLOBS.map(rulesFor);

/** Each glob's answers for a value, from the policy and from its readings written out whole. */
function both(value: unknown, globs: readonly string[] = GLOBS): { policy: unknown[]; whole: unknown[] } {
  const rules = globs === GLOBS ? RULES : globs.map(rulesFor);
  return { policy: judged(rules, value), whole: globs.map((glob) => ({ denied: deniedWhole(glob, value), allowed: allowedWhole(glob, value) })) };
}

const W = 'C:/Windows/**';
const SHARE = '//server/share/**';
const LITERAL = '0--ffff-7f00-1.ipv6-literal.net';
/** Two hosts two parsers read, each with its default port written, a climb a server decodes, and a climb in the query and in the fragment, with a space at each end. */
const dearest = (n: number): string => {
  const third = (unit: string): string => unit.repeat(Math.floor(n / 3 / unit.length));
  return ` http://${LITERAL}:80\\@${LITERAL}:80/x%2f..%2f${third('a/')}?q/../${third('b/')}#h/../${third('c/')} `;
};
const times = (unit: string, n: number): string => unit.repeat(Math.max(1, Math.floor(n / unit.length)));
/** A long host of escaped climbs under a scheme that keeps its host as written, before an escaped climb, a long path, and a climb in the query and in the fragment. */
const escapedClimbs = (n: number): string => {
  const host = Math.round((n * 2_200) / 60_000);
  const rest = n - host;
  return ` postgres://${times('a%2F..%2F..%2F', host)}/%2e%2e%2f${times('a/', rest * 0.96)}?q/../${times('b/', rest * 0.02)}#h/../${times('c/', rest * 0.02)} `;
};
/** Many hosts in a list, each a literal name with its port, before an escaped climb, a long path, and a climb in the query and in the fragment. */
const manyHosts = (n: number): string => ` mongodb://${times(`${LITERAL}:80,`, n / 3)}x/x%2f..%2f${times('a/', n / 3)}?q/../${times('b/', n / 6)}#h/../${times('c/', n / 6)} `;
/** A host before a colon that writes no port, and the same climbs. */
const scp = (n: number): string => ` ssh://git@${LITERAL}:x%2f..%2f${times('a/', n / 2)}?q/../${times('b/', n / 4)}#h/../${times('c/', n / 4)} `;
/** The same with no scheme, which a deny rule reads as that address, and an allow rule as the text of one. */
const bareScp = (n: number): string => scp(n).replace(' ssh://', '');
/** A mapped IPv6 address with a zone, and the same climbs. */
const zoned = (n: number): string => ` http://[::ffff:7f00:1%25eth0]:80/x%2f..%2f${times('a/', n / 3)}?q/../${times('b/', n / 3)}#h/../${times('c/', n / 3)} `;
/** Many hosts libpq reads in the query, each a literal name, after an escaped climb and a long path, and a climb in the fragment. */
const queried = (n: number): string => ` postgresql://h/x%2f..%2f${times('a/', n / 3)}?host=${times(`${LITERAL},`, n / 3)}x#h/../${times('c/', n / 3)} `;
/** Many IPv4 addresses in brackets in a list, and the same climbs. */
const bracketed = (n: number): string => ` mongodb://${times('[127.0.0.1]:80,', n / 3)}x/x%2f..%2f${times('a/', n / 3)}?q/../${times('b/', n / 6)}#h/../${times('c/', n / 6)} `;
/** Many hosts in a list, each a literal name after a "\" a lookup drops, and the same climbs. */
const unescaped = (n: number): string => ` mongodb://${times(`\\${LITERAL}:80,`, n / 3)}x/x%2f..%2f${times('a/', n / 3)}?q/../${times('b/', n / 6)}#h/../${times('c/', n / 6)} `;
/** Almost all of it a path, after an authority that holds a `\` before an `@` and one after it, which three clients end at three places. */
const longPath = (n: number): string => ` file://C\\u@h\\I/%2e%2e%2f${times('a/', n)}?q/../b/#h/../c/ `;
/** The same after hosts that are a climb themselves, once the period at their end is gone, in a list libpq parts and before the properties SQL Server's clients read. */
const listed = (n: number): string => ` postgres://...%2C:h/%2e%2e%2f..\\..\\x\\y@..../x%2f..%2f${times('a/', n)}?q/../b/#h/../c/ `;
const withProperties = (n: number): string => ` mssql://...%2f..%2f;:h/%2e%2e%2f..\\..\\x\\y@..../x%2f..%2f${times('a/', n)}?q/../b/#h/../c/ `;

describe('a URL read apart, against every reading written out whole', () => {
  it.each([
    [W, '\\\\?\\Global\\C:\\Windows\\win.ini'], [W, '\\\\?\\GLOBALROOT\\??\\Global\\C:\\Windows\\win.ini'], [W, '\\\\?\\Global\\UNC\\localhost\\C$\\Windows\\win.ini'], [SHARE, '\\\\?\\Global\\UNC\\server\\share\\x'],
    [W, '\\\\;LanmanRedirector\\;Z:0000000000012345\\localhost\\C$\\Windows\\win.ini'], [W, 'file://;LanmanRedirector/localhost/C$/Windows/win.ini'], [SHARE, '\\\\?\\GLOBALROOT\\Device\\LanmanRedirector\\;Z:0000000000012345\\server\\share\\x'],
    ['http://[::ffff:a9fe:a9fe]/**', 'http://169.254.169.254/latest'], ['http://[::ffff:7f00:1]/**', `http://${LITERAL}/x`], ['postgres://*.vendor.test/**', `postgres://0x${'0'.repeat(1_100)}7f\u30020\u30020\u30021?.vendor.test/`],
    ['http://127.0.0.1/**', dearest(300)], ['**/.env', dearest(3_000)],
    ['postgres://**/a/**', escapedClimbs(3_000)], ['mongodb://*:*/**', manyHosts(3_000)], ['ssh://**/a/**', scp(3_000)], ['http://127.0.0.1:*/**', zoned(3_000)],
    ['postgresql://127.0.0.1/**', queried(3_000)], ['mongodb://127.0.0.1:*/**', unescaped(3_000)],
    ['ssh://**/a/**', bareScp(3_000)], ['mongodb://127.0.0.1:*/**', bracketed(3_000)],
    ['file://h/**', longPath(3_000)], ['postgres://localhost/**', listed(3_000)], ['mssql://**/x/**', withProperties(3_000)],
    // A glob that can stand at two places after a host. Each rest is matched from each place, a rest already matched from one place among them.
    ['**/h.test/x', ['http://other.test/x', 'http://other.test/p', 'http://other.test/q', 'http://u@h.test/x']],
  ])('%s, %s', (glob: string, value: unknown) => {
    const { policy, whole } = both(value, [glob, ...GLOBS]);
    expect(policy).toEqual(whole);
  });

  it('gives the same answers for values drawn from every factor that multiplies the readings', () => {
    const values = generatedValues(20261220, 3_000);
    const fired = { text: 0, url: 0, reach: 0, allowed: 0 };
    for (const value of values) {
      const { policy, whole } = both(value);
      expect(policy, JSON.stringify(value)).toEqual(whole);
      for (const { denied, allowed } of policy as { denied: keyof typeof fired | null; allowed: boolean }[]) {
        if (denied !== null) fired[denied] += 1;
        if (allowed) fired.allowed += 1;
      }
    }
    // The values reach every answer: a deny rule fires on each kind of reading, and an allow rule is satisfied.
    expect(Math.min(...Object.values(fired)), JSON.stringify(fired)).toBeGreaterThan(100);
  }, 120_000);

  it('gives the same answers for a long host before a query a wildcard meets, in each way it is written', () => {
    // An IPv4 address written long, behind `//` or `\\`, with credentials or without, before a query that ends in `.vendor.test` and each kind of path.
    const host = (zeros: number): string => `0x${'0'.repeat(zeros)}7f\u30020\u30020\u30021`;
    const values = ['https://', 'https:\\\\'].flatMap((start) =>
      ['', 'u:p@'].flatMap((credentials) =>
        [1_100, 2_000].flatMap((zeros) => ['', '/', '/a', '/a/b?c=1', '/share/x', '/work/x', '/x/../work/y', '\\share\\x', '\\work\\x'].map((after) => `${start}${credentials}${host(zeros)}?.vendor.test${after}`)),
      ),
    );
    const vendor = GLOBS.indexOf('https://*.vendor.test/**');
    for (const value of values) {
      const { policy, whole } = both(value);
      expect(policy, value.slice(0, 40)).toEqual(whole);
      // None of them is a page under vendor.test.
      expect((policy[vendor] as { allowed: boolean }).allowed, value.slice(0, 40)).toBe(false);
    }
    expect(values).toHaveLength(72);
  });

  it('holds a rule to text that grows with each spelling of a host, each host of a list and each version of a path, not with their product', () => {
    // What a rule matches against: each reading of the text, each other file it can open, and of the URL each reading read whole, each head and each rest, every one once; for an allow rule, each head and each rest of each address.
    const matched = (value: string): number => {
      const { forms, reach, urlReach, url } = readingsOf(value);
      const once = (readings: readonly string[]): number => [...new Set(readings.map((reading) => reading.toLowerCase()))].reduce((total, reading) => total + reading.length, 0);
      const whole = urlReach.filter(({ rests }) => rests.length === 1 && rests[0] === '');
      const apart = urlReach.filter((spread) => !whole.includes(spread));
      const denied = once(forms) + once(reach) + once(whole.flatMap(({ heads }) => heads)) + once(apart.flatMap(({ heads }) => heads)) + once(apart.flatMap(({ rests }) => rests));
      return denied + once(url.flatMap(({ heads }) => heads)) + once(url.map(({ rest }) => rest));
    };
    // Each is held to what it measures, in lengths of the value and rounded up, on ASCII text: in other text the parser writes one character as up to nine, and what it gives is as much longer.
    // Two hosts, each in two spellings and with its port and without, before five versions of a path, query and fragment that climb: written out whole, 57 times the text. Then a long host of escaped climbs, a list of many hosts, a host before a colon, an address with a zone, many hosts in a query, a list of hosts with a "\" a lookup drops, a host before a colon with no scheme, and a list of IPv4 addresses in brackets, each before the same climbs. Last, the three dearest shapes a search found, over compositions of what stands before the path and of how much of the value the path is.
    const shapes: [value: string, most: number][] = [
      [dearest(60_000), 24], [dearest(60_000).replace(`${LITERAL}:80\\@`, 'u:p@[::ffff:7f00:1]:80\\@'), 24], [escapedClimbs(60_000), 24], [manyHosts(60_000), 14], [scp(60_000), 18], [zoned(60_000), 16], [queried(60_000), 14], [unescaped(60_000), 14], [bareScp(60_000), 17], [bracketed(60_000), 14],
      [longPath(60_000), 48], [listed(60_000), 63], [withProperties(60_000), 82],
    ];
    for (const [value, most] of shapes) {
      expect(matched(value) / value.length, value.slice(0, 60)).toBeLessThan(most);
    }
  });

  // Many of these a deny rule also finds in the value's text. Read apart, each is still a reading of the URL.
  it.each([
    // A climb in the query takes the host, then the scheme, and is one reading whatever the host. Followed, it stops at the host.
    ['http://a.test:80/?/../../../etc/passwd', ['etc/passwd', 'http:/a.test', 'http:/a.test/?/../../../etc/passwd', 'http:/a.test/etc/passwd', 'http:/a.test:80', 'http:/a.test:80/?/../../../etc/passwd', 'http:/a.test:80/etc/passwd']],
    // After `file:` a climb followed stops at the scheme.
    ['file://h/x%2f..%2f..%2f..%2fetc', ['etc', 'file:/etc', 'file:/h/x%2f..%2f..%2f..%2fetc', 'file:/h/x/../../../etc']],
    // A host of `..`, as a scheme that keeps its host as written takes `...`, is a climb itself, and the URL is read whole. A lookup is asked for `..`.
    ['postgres://u@.../b', ['b', 'postgres:/../b', 'postgres:/./b', 'postgres:/b']],
    // No host.
    ['file:///etc/passwd', ['file:/etc/passwd']],
    ['fi\tle:///etc/passwd', ['file:/etc/passwd']],
    // The fragment decoded, as the parser gives the URL.
    ['http://U@H.test/a#/%62', ['http:/h.test/a', 'http:/h.test/a#/%62', 'http:/h.test/a#/b']],
    ['postgres://u:p@DB.Internal/x', ['postgres:/DB.Internal/x']],
    // Each spelling of the host before each version of the path.
    ['http://[::ffff:7f00:1]:80/a%2f%2e%2e%2fb', ['127.0.0.1', '127.0.0.1:80', '[::ffff:7f00:1]', '[::ffff:7f00:1]:80'].flatMap((host) => ['a%2f%2e%2e%2fb', 'a/../b', 'b'].map((path) => `http:/${host}/${path}`))],
  ])('%s is read as these URLs', (value, urls) => {
    expect(new Set(wholeUrlReadings(readingsOf(value).urlReach))).toEqual(new Set(urls));
    const { policy, whole } = both(value, ['/etc/**', 'etc/**', 'file:///etc/**', '*/b', 'postgres://db.internal/**', 'http://h.test/a#/b', 'http://127.0.0.1/b', ...GLOBS]);
    expect(policy).toEqual(whole);
  });
});
