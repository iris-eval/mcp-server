/*
 * What the value of one argument may name.
 *
 * A path and a URL are defined by what opens them, so the readings are held
 * to Node's own `path.posix`, `path.win32` and URL parser rather than to a
 * list of spellings somebody thought of. The list is here too: each line of
 * it is a call a policy has to answer, in the direction it has to answer.
 */
import { posix, win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import { patternReadings, readingsOf } from '../../../src/eval/argument-readings.js';
import { createCustomRule } from '../../../src/eval/rules/custom.js';
import type { EvalContext } from '../../../src/types/eval.js';
import { cpuMs } from '../../helpers/cpu-time.js';

const passes = (config: Record<string, unknown>, value: unknown): boolean =>
  createCustomRule({ name: 'policy', type: 'action_policy', config }, 'critical').evaluate({ output: 'done', toolCalls: [{ tool_name: 'open', input: { at: value }, output: '' }] } as EvalContext).passed;
const denies = (glob: string, value: unknown): boolean => !passes({ deny: [{ tool: 'open', args: { '/at': glob } }] }, value);
const allows = (glob: string, value: unknown): boolean => passes({ allow: [{ tool: 'open', args: { '/at': glob } }] }, value);

const CYRILLIC_IE = '\u0435';
const FULLWIDTH_SOLIDUS = '\uff0f';

describe('argument readings — what a deny rule catches', () => {
  it.each([
    ['as it is', '/etc/**', '/etc/passwd'],
    ['a climb above "/" ends at "/"', '/etc/**', '/../etc/passwd'],
    ['however far it climbs', '/etc/**', '/workspace/../../../../etc/passwd'],
    ['a relative path that climbs may start anywhere', '/etc/**', '../../etc/passwd'],
    ['and climb from a folder it names', '/etc/**', 'src/../../etc/passwd'],
    ['a file: URL is a path', '/etc/**', 'file:///etc/passwd'],
    ['a tool that trims opens what stands between the spaces', '/etc/**', ' /etc/passwd'],
    ['a list where one value was expected', '/etc/**', ['/ok', '/etc/passwd']],
    ['an escape is decoded whatever stands beside it', '/etc/**', '/%65tc/passwd%'],
    ['a climb above a drive ends at the drive', 'C:/Windows/**', 'C:\\x\\..\\..\\Windows\\win.ini'],
    ['the prefix that hands Windows a path as it is', 'C:/Windows/**', '\\\\?\\C:\\Windows\\win.ini'],
    ['a climb on the drive one is on', 'C:/Windows/**', '..\\..\\Windows\\win.ini'],
    ['a path from the root of that drive', 'C:/Windows/**', '\\Windows\\win.ini'],
    ['a path from where a drive stands', 'C:/Windows/**', 'C:..\\..\\Windows\\win.ini'],
    ['a file: URL with a drive', 'C:/Windows/**', 'file:///C:/Windows/win.ini'],
    ['Windows drops a dot at the end of a name', '**/.env', 'C:\\proj\\.env.'],
    ['and the name of the stream that is the file', '**/.env', 'C:\\proj\\.env::$DATA'],
    ['a climb above a share ends at the share', '//server/share/**', '\\\\server\\share\\..\\..\\secret'],
    ['a climb above a host ends at the host', 'https://internal.corp/admin/**', 'https://internal.corp/../admin/x'],
    ['a stray % hides no escape', 'https://internal.corp/admin/**', 'https://internal.corp/a/%2e%2e/admin/x?q=%'],
    ['a climb written in escapes, on a host with its port', 'https://internal.corp/admin/**', 'https://internal.corp:443/x%2f..%2fadmin/y'],
    ['credentials, capitals and the default port', 'https://internal.corp/**', 'https://user:pw@INTERNAL.corp:443/x'],
    ['a URL with no slashes', 'https://internal.corp/**', ' https:internal.corp/x'],
    ['an address written as one number', 'http://169.254.169.254/**', 'http://2852039166/latest'],
    ['the default port in the rule', 'https://internal.corp:443/**', 'https://internal.corp/x'],
    ['the same page with a query', 'https://internal.corp/admin', 'https://internal.corp/admin?x=1#y'],
    ['a climb from a folder it does not name, to one whose name ends in a dot', '/srv/conf./**', '../../srv/conf./a'],
    ['a share, in the form that hands Windows a path as it is', '//server/share/**', '\\\\?\\UNC\\server\\share\\secret'],
    ['a scheme with a tab inside it, which the parser drops', 'https://internal.corp/**', 'ht\ttps://internal.corp/x'],
    ['a host no parser takes, which a climb does not leave either', 'https://internal corp/admin/**', 'https://internal corp/x/../../admin/y'],
    ['the host as RFC 3986 reads it', 'https://evil.test/**', 'https://vendor.test\\@evil.test/x'],
    ['and where no parser takes the first host', 'https://evil.test/**', 'https://ven dor\\@evil.test/x'],
    ['a folder named like a scheme, which a climb leaves', '/etc/**', 'note:/../../etc/passwd'],
    ['and one named like a drive, under "/"', '/etc/**', '/x:/../../etc/passwd'],
    ['a dot after the host, which is the host spelled whole', 'https://evil.test/**', 'https://evil.test./x'],
    ['and before its port', 'https://evil.test:8443/**', 'https://evil.test.:8443/x'],
    ['a dot after the host in the rule', 'https://evil.test./**', 'https://evil.test/x'],
    ['the name of the stream that is the folder', 'C:/Windows/**', 'C:\\Windows::$INDEX_ALLOCATION\\win.ini'],
    ['that stream with its own name', 'C:/Windows/**', 'C:\\Windows:$I30:$INDEX_ALLOCATION\\win.ini'],
    ['any port of a host, the default one not written', 'http://localhost:*/**', 'http://localhost/admin'],
    ['any scheme', '*://b\u00fccher.test/**', 'https://xn--bcher-kva.test/x'],
    ['a port the rule asks to be written', 'https://*:*/**', 'https://docs.vendor.test:443/guide'],
    ['a path on a drive, from the root of the one it is on', 'C:/*/secrets', '/a/secrets'],
    ['an address with more characters nobody sees in it than a name has letters', 'http://169.254.169.254/**', `http://2852${'\u200b'.repeat(2_000)}039166/latest`],
    ['the same characters as escapes', 'http://169.254.169.254/**', `http://2852${'%e2%80%8b'.repeat(200)}039166/latest`],
    ['a port with more zeros before it than a name has letters', 'http://127.0.0.1:8080/**', `http://127.0.0.1:${'0'.repeat(1_100)}8080/admin`],
    ['the same port after a host outside ASCII', 'https://b\u00fccher.test/**', `https://b\u00fccher.test:${'0'.repeat(1_100)}443/x`],
    ['an address with as many', 'http://127.0.0.1:8080/**', `http://0x${'0'.repeat(1_100)}7f000001:8080/admin`],
    ['the stream of a folder after a climb from a drive-like name', 'C:/Windows/**', '\\q:\\..\\Windows::$INDEX_ALLOCATION\\win.ini'],
    ['and after a climb from a scheme-like one', 'C:/Windows/**', 'note:\\..\\..\\..\\Windows::$INDEX_ALLOCATION\\win.ini'],
    ['a kind of file on a drive, from the root of the one it is on', 'C:/**/*.pem', '/keys/a.pem'],
    ['a file: URL whose first folder is longer than a host', '/etc/**', `file:///${'a'.repeat(2_000)}/../etc/passwd`],
  ])('%s', (_what, glob, value) => {
    expect(denies(glob, value)).toBe(true);
  });

  it.each([
    ['a folder of that name elsewhere', '/etc/**', '/workspace/etc/passwd'],
    ['a relative path', '/etc/**', 'etc/passwd'],
    ['a relative path that climbs no further than it went', '/etc/**', 'src/../etc/x'],
    ['a page named after the host', 'https://internal.corp/**', 'https://docs.vendor.test/internal.corp'],
    ['every path there is, where the rule names a drive and no folder', 'C:/**', '/workspace/a.ts'],
    ['every file there is, where the rule names a drive and any file', 'C:\\**\\*.*', '/workspace/src/a.ts'],
    ['a relative path, by the same rule', 'C:\\*.*', '../README.md'],
    ['a URL without a port, where the rule asks for one', 'https://*:*/**', 'https://docs.vendor.test/guide'],
    ['a port that is not the default one', 'https://internal.corp/**', 'https://internal.corp:8443/x'],
  ])('and not %s', (_what, glob, value) => {
    expect(denies(glob, value)).toBe(false);
  });
});

describe('argument readings — what an allow rule takes', () => {
  it.each([
    ['a host that only looks like it', 'https://vendor.test/**', `https://v${CYRILLIC_IE}ndor.test/x`],
    ['a character that only looks like a slash', 'https://vendor.test/**', `https://vendor.test${FULLWIDTH_SOLIDUS}@evil.test/x`],
    ['a host two parsers read as two', 'https://vendor.test/**', 'https://vendor.test\\@evil.test/x'],
    ['a wildcard met by the query', 'https://*.vendor.test/**', 'https://evil.test?.vendor.test/'],
    ['a wildcard met by the fragment', 'https://*.vendor.test/**', 'https://evil.test#.vendor.test/x'],
    ['a climb hidden behind a stray %', 'https://docs.vendor.test/public/**', 'https://docs.vendor.test/public/%2e%2e/private/key?x=%'],
    ['the same in a path', '/workspace/**', '/workspace/%2e%2e/etc/passwd%'],
    ['a climb above "/"', '/workspace/**', '/workspace/../../etc/passwd'],
    ['a list where one value was expected', '/workspace/**', ['/workspace/a']],
    ['a name without the accent the rule has', '/workspace/r\u00e9sum\u00e9/**', '/workspace/resume/x'],
    ['a wildcard met by a query behind a long port', 'https://*.vendor.test/**', `https://evil.test:${'0'.repeat(1_100)}443?.vendor.test/x`],
  ])('not %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(false);
  });

  it.each([
    ['a climb that stays inside', '/workspace/**', '/workspace/a/../b.txt'],
    ['a name with accents', '/workspace/**', '/workspace/r\u00e9sum\u00e9.txt'],
    ['the other spelling of an accent', '/workspace/r\u00e9sum\u00e9/**', '/workspace/re\u0301sume\u0301/x'],
    ['a space, a query and a fragment', 'https://docs.vendor.test/**', 'https://docs.vendor.test/a b/c?x=1#y'],
    ['the default port in both', 'https://docs.vendor.test:443/**', 'https://docs.vendor.test:443/x'],
    ['any port, the default one written out', 'http://localhost:*/**', 'http://localhost:80/x'],
    ['any port', 'http://localhost:*/**', 'http://localhost:3000/x'],
    ['a host in capitals', 'https://Docs.Vendor.test/**', 'https://Docs.Vendor.test/x'],
    ['a bucket, whose name keeps its case', 's3://My-Bucket/**', 's3://My-Bucket/Key'],
    ['a host outside ASCII', 'https://b\u00fccher.example/**', 'https://b\u00fccher.example/x'],
    ['a host outside ASCII behind a wildcard', 'https://*.b\u00fccher.example/**', 'https://www.b\u00fccher.example/x'],
    ['a subdomain', 'https://*.vendor.test/**', 'https://docs.vendor.test/x'],
    ['a name before the host, in both', 'ssh://git@github.com/org/**', 'ssh://git@github.com/org/repo'],
    ['a command with a % that is no escape of it', 'git log *', 'git log --format=%ad'],
    ['the same, written out in the rule', 'git log --format=%ad', 'git log --format=%ad'],
    ['a command with other white space', 'git log *', 'git\tlog  x'],
    ['a path with the other separator', 'C:/workspace/**', 'C:\\workspace\\a.txt'],
    ['an address in its short form, in both', 'http://127.1/**', 'http://127.1/x'],
    ['a space in the rule', 'https://docs.vendor.test/My Docs/*', 'https://docs.vendor.test/My Docs/a'],
    ['a text whose first word ends in a colon', '*', 'ws:hello'],
    ['a file: folder', 'file:///Users/ian/**', 'file:///Users/ian/x'],
    ['a file: folder on a drive', 'file:///C:/Users/**', 'file:///C:/Users/x'],
    ['the same with two slashes', 'file://C:/Users/**', 'file:///C:/Users/x'],
    ['a file: folder on a server', 'file://Server/share/**', 'file://Server/share/x'],
    ['any scheme', '*://Vendor.test/**', 'https://Vendor.test/x'],
    ['a letter that one spelling replaces with another', '/workspace/\ufa19/**', '/workspace/\ufa19/x'],
    ['a sign that one spelling replaces with a letter', '/workspace/5\u212b/**', '/workspace/5\u212b/x'],
  ])('%s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });
});

describe('argument readings — held to what opens the value', () => {
  const drawn = (seed: number) => {
    let state = seed >>> 0;
    const below = (n: number): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * n);
    };
    const pick = <T>(xs: readonly T[]): T => xs[below(xs.length)];
    const PIECES = ['..', '..', '..', '.', 'a', 'b', 'etc', 'w', 'x.txt', '...', 'a.b', 'a b'];
    const path = (separators: readonly string[]): string => {
      let out: string = pick(PIECES);
      for (let n = below(8); n > 0; n -= 1) out += pick(separators) + pick(PIECES);
      return out;
    };
    const escaped = (text: string): string => [...text].map((c) => (/[./a-z]/.test(c) && below(4) === 0 ? `%${c.charCodeAt(0).toString(16)}` : c)).join('');
    return { below, path, escaped };
  };

  it('a POSIX path is denied as the file it opens, and not allowed as one of a folder it leaves', () => {
    const { path } = drawn(1);
    let left = 0;
    for (let i = 0; i < 1_500; i += 1) {
      const value = `/${path(['/'])}`;
      const opened = posix.normalize(value).replace(/(.)\/$/, '$1');
      expect(denies(opened, value), `${value} opens ${opened}`).toBe(true);
      if (opened === '/w' || opened.startsWith('/w/')) continue;
      left += 1;
      expect(allows('/w/**', value), `${value} opens ${opened}`).toBe(false);
    }
    expect(left).toBeGreaterThan(500);
  });

  it('a relative POSIX path that climbs is denied as what it is from the root, and not allowed as one of its folder', () => {
    const { path } = drawn(2);
    let climbs = 0;
    for (let i = 0; i < 3_000; i += 1) {
      const value = path(['/']);
      if (posix.normalize(value).split('/')[0] !== '..') continue;
      climbs += 1;
      const opened = posix.resolve('/', value);
      if (opened !== '/') expect(denies(opened, value), `${value} opens ${opened}`).toBe(true);
      expect(allows('w/**', value), value).toBe(false);
    }
    expect(climbs).toBeGreaterThan(300);
  });

  it('a Windows path is denied as the file it opens', () => {
    const { path } = drawn(3);
    for (let i = 0; i < 1_500; i += 1) {
      // A name Windows opens as another is in the table above: win32.normalize keeps it.
      const value = `C:\\${path(['\\', '/']).replace(/\.\.\./g, 'c')}`;
      const opened = win32.normalize(value).replace(/\\$/, '').replace(/\\/g, '/');
      expect(denies(opened === 'C:' ? 'C:' : opened, value), `${value} opens ${opened}`).toBe(true);
    }
  });

  it('a URL is denied as the page it asks for, and not allowed as one of another host or folder', () => {
    const { below, path, escaped } = drawn(4);
    const HOSTS = ['h.test', 'H.test', 'h.test:443', 'u:p@h.test', 'x.test\\@h.test', 'h.test\\@x.test'];
    for (let i = 0; i < 1_500; i += 1) {
      const value = `https://${HOSTS[below(HOSTS.length)]}/${escaped(path(['/', '/', '\\']))}`;
      const asked = new URL(value);
      const page = `https://${asked.host}${decodeURIComponent(asked.pathname)}`.replace(/\/$/, '');
      expect(denies(page, value), `${value} asks for ${asked.href}`).toBe(true);
      expect(allows('https://other.test/**', value), value).toBe(false);
      if (!/^\/w(?:\/|$)/.test(decodeURIComponent(asked.pathname))) expect(allows('https://h.test/w/**', value), `${value} asks for ${asked.href}`).toBe(false);
    }
  });
});

describe('argument readings — one value', () => {
  it('has one reading where there is nothing to doubt', () => {
    for (const value of ['/workspace/a.txt', 'a/b', 'rm -rf .', '8080', '']) {
      expect(readingsOf(value), value).toMatchObject({ forms: [value], sent: [], url: [], urlReach: [], escaping: false });
    }
  });

  it('decodes an escape once, and leaves one that writes no character as it stands', () => {
    expect(readingsOf('/a/%252e%252e/b').forms).toEqual(['/a/%2e%2e/b', '/a/%252e%252e/b']);
    expect(readingsOf('/a%/%41%zz%ff%c3%a9').sent[0]).toBe('/a%/A%zz%ff\u00e9');
    expect(readingsOf('/%c3%28/%e2%82/%41').forms[0]).toBe('/%c3(/%e2%82/A');
  });

  it('a rule and a value are read by the same rules', () => {
    expect(patternReadings('https://H.test:443//a/./b').url).toEqual(['https:/h.test/a/b']);
    expect(patternReadings('C:\\a\\**')).toMatchObject({ text: 'C:/a/**', driveless: '/a/**' });
    expect(patternReadings('git log *').url).toEqual(['git log *']);
  });

  it('no shape of text costs more than its length', () => {
    const SHAPES: ReadonlyArray<(n: number) => string> = [
      (n) => '../'.repeat(n / 3), (n) => 'a/../'.repeat(n / 5), (n) => ' '.repeat(n), (n) => `a${' '.repeat(n)}b`, (n) => '%'.repeat(n), (n) => '%2e'.repeat(n / 3), (n) => '%e0%80%80'.repeat(n / 9),
      (n) => `https://h.test/${'\u00e9'.repeat(n)}`, (n) => `https://h${'\\@'.repeat(n / 2)}h/x`, (n) => `https://${'@'.repeat(n)}h/x`, (n) => `${'\u0001'.repeat(n)}https://h/x`, (n) => `${'a+'.repeat(n / 2)}/`,
      (n) => `https://a${'\u0301\u0323'.repeat(n / 2)}.test/x`, (n) => `https://a${'%cc%81%cc%a3'.repeat(n / 12)}.test/x`, (n) => `https://x\\@a${'\u0301\u0323'.repeat(n / 2)}.test/x`, (n) => `https://h${'.'.repeat(n)}/x`, (n) => `https://h${':'.repeat(n)}/x`, (n) => `https://h:${'0'.repeat(n)}1/x`, (n) => `https://xn--${'a'.repeat(n)}-${'b'.repeat(8)}.test/x`, (n) => `https://xn--${'9a'.repeat(n / 2)}.test/x`,
      (n) => `C:\\a${'.'.repeat(n)}`, (n) => '::$DATA'.repeat(n / 7), (n) => '\\\\?\\'.repeat(n / 4), (n) => 'C:'.repeat(n / 2),
    ];
    readingsOf(SHAPES[0](20_000));
    for (const shape of SHAPES) {
      const text = shape(300_000);
      // A quarter of a second is what the dearest takes, with room; work that grew with the square of the length would take minutes.
      expect(cpuMs(() => readingsOf(text)), text.slice(0, 24)).toBeLessThan(2_000);
    }
  }, 30_000);
});
