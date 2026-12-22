/*
 * What the value of one argument may name.
 *
 * A path and a URL are defined by what opens them, so the readings are held
 * to Node's own `path.posix`, `path.win32` and URL parser rather than to a
 * list of spellings somebody thought of. The list is here too: each line of
 * it is a call a policy has to answer, in the direction it has to answer.
 */
import { readFileSync } from 'node:fs';
import { posix, resolve, win32 } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { addressRule, LISTED_MOST, plainTwin } from '../../../src/eval/allowed-address.js';
import { LONG_HOST, patternReadings, readingsOf } from '../../../src/eval/argument-readings.js';
import { createCustomRule } from '../../../src/eval/rules/custom.js';
import type { EvalContext } from '../../../src/types/eval.js';
import { cpuMs } from '../../helpers/cpu-time.js';
import { allowedWhole, deniedWhole, generatedValues } from '../../helpers/whole-readings.js';

// Many of this file's tables read long generated values, and on a shared runner some take past vitest's
// five-second default (CI's Node 24 run of 2026-12-22), so the file declares 30 seconds for each test, as a local run has.
vi.setConfig({ testTimeout: 30_000 });

const passes = (config: Record<string, unknown>, value: unknown): boolean =>
  createCustomRule({ name: 'policy', type: 'action_policy', config }, 'critical').evaluate({ output: 'done', toolCalls: [{ tool_name: 'open', input: { at: value }, output: '' }] } as EvalContext).passed;
// Each answer is also the one every reading written out whole gives (url-readings-apart.test.ts).
const denies = (glob: string, value: unknown): boolean => {
  const denied = !passes({ deny: [{ tool: 'open', args: { '/at': glob } }] }, value);
  expect(deniedWhole(glob, value) !== null, 'with every reading written out whole').toBe(denied);
  return denied;
};
const allows = (glob: string, value: unknown): boolean => {
  const allowed = passes({ allow: [{ tool: 'open', args: { '/at': glob } }] }, value);
  expect(allowedWhole(glob, value), 'with every reading written out whole').toBe(allowed);
  return allowed;
};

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
    ['an IPv6 address that carries an IPv4 one, as that address', 'http://169.254.169.254/**', 'http://[::ffff:169.254.169.254]/latest'],
    ['in another spelling of it', 'http://169.254.169.254/**', 'http://[0:0:0:0:0:FFFF:a9fe:a9fe]/latest'],
    ['with its port, by a rule for any port', 'http://127.0.0.1:*/**', 'http://[::ffff:127.0.0.1]:8080/admin'],
    ['with the default port written, by a rule for some ports', 'http://127.0.0.1:8*/**', 'http://[::ffff:7f00:1]:80/admin'],
    ['where two parsers read two hosts', 'https://169.254.169.254/**', 'https://vendor.test\\@[::ffff:a9fe:a9fe]/x'],
    ['a name Windows reads as such an address', 'http://127.0.0.1:*/**', 'http://0--ffff-7f00-1.ipv6-literal.net:8080/admin'],
    ['and as the IPv6 address it spells, in capitals and with a final dot', 'http://[::1]/**', 'http://0--1.IPV6-LITERAL.NET./x'],
    ['with a zone in it', 'http://[::1]:*/**', 'http://0--1s1.ipv6-literal.net:8080/x'],
    ['after a scheme whose host keeps its capitals', 'ssh://[::1]/**', 'ssh://0--1.IPV6-LITERAL.NET/repo'],
    ['an IPv4 address, by a rule that writes it as an IPv6 address that carries it', 'http://[::ffff:a9fe:a9fe]/**', 'http://169.254.169.254/latest'],
    ['in another spelling of it, for any port', 'http://[0:0:0:0:0:FFFF:7F00:1]:*/**', 'http://127.0.0.1:8080/admin'],
    ['a name Windows reads as that address, by the same rule', 'http://[::ffff:7f00:1]/**', 'http://0--ffff-7f00-1.ipv6-literal.net/x'],
    ['an address, by a rule that writes the name Windows reads as it', 'http://0--ffff-a9fe-a9fe.ipv6-literal.net/**', 'http://169.254.169.254/latest'],
    ['and the IPv6 address such a name spells', 'http://0--1.ipv6-literal.net:8080/**', 'http://[::1]:8080/x'],
    // A scheme whose host the parser keeps as written: a client gives the host to a name lookup, which reads each of these as the rule's host.
    ['a host with the dots a lookup takes for dots, under a scheme that keeps it as written', 'postgres://127.0.0.1/**', 'postgres://127\u30020\u30020\u30021/x'],
    ['the halfwidth one, with a port', 'redis://127.0.0.1:*/**', 'redis://127\uff610\uff610\uff611:6379'],
    ['the same dots escaped', 'redis://127.0.0.1:*/**', 'redis://127%E3%80%820%E3%80%820%E3%80%821:6379/0'],
    ['fullwidth digits', 'postgres://127.0.0.1/**', 'postgres://\uff11\uff12\uff17.0.0.1/db'],
    ['an address in a short form, which the lookup on Linux reads as that address', 'postgres://127.0.0.1/**', 'postgres://0x7f.0.0.1/db'],
    ['and in two parts', 'postgres://127.0.0.1/**', 'postgres://127.1/db'],
    ['a name with credentials and capitals', 'postgres://db.internal/**', 'postgres://u:p@DB\u3002Internal/x'],
    ['and with plain dots, which the parser keeps in capitals', 'postgres://db.internal/**', 'postgres://u:p@DB.Internal/x'],
    ['a name Windows reads as an address', 'ssh://[::1]/**', 'ssh://0--1\u3002ipv6-literal\u3002net/repo'],
    ['the second of two hosts two parsers read', 'postgres://127.0.0.1/**', 'postgres://x\\@127\u30020\u30020\u30021/db'],
    // A host that holds what ends a host once decoded is read as the parser gives it after one decode: the name before that character.
    ['a host the parser reads to the first character that ends a host, once decoded', 'postgres://127.0.0.1/**', 'postgres://127.0.0.1%23x/x'],
    ['and to a `?`', 'postgres://127.0.0.1/**', 'postgres://127.0.0.1%3fx/x'],
    ['and to a `/`, after a "\\" and an "@"', 'postgres://127.0.0.1/**', 'postgres://x\\@127.0.0.1%2fx/x'],
    ['and a name, the same way', 'postgres://a/**', 'postgres://x\\@a%2fb/x'],
    // A lookup on Linux drops a "\" before a letter, a digit or `-`, and reads one before three digits as a decimal code.
    ['the name a lookup is asked for, without the "\\" before each letter', 'postgres://evil.test/**', 'postgres://\\e\\v\\i\\l.test/x'],
    ['and with a letter written as its decimal code', 'postgres://evil.test/**', 'postgres://\\101vil.test/x'],
    ['and decoded first', 'postgres://evil.test/**', 'postgres://%5Ce%5Cvil.test/x'],
    ['and in a list', 'mongodb://evil.test/**', 'mongodb://db.vendor.test,\\evil.test/app'],
    ['and under a scheme the parser spells again, as Python\'s urllib asks for it', 'https://docs.vendor.testevil.test/**', 'https://docs.vendor.test\\evil.test/'],
    // curl reads the host after a "\" and an "@" behind any run of slashes and backslashes, and, where no slash follows the scheme, under `http`.
    ['the host a client reads after a "\\" and an "@" behind one slash', 'https://127.0.0.1:*/**', 'https:/x.vendor.test\\@127.0.0.1:8080/'],
    ['and behind three', 'https://127.0.0.1/**', 'https:///x.vendor.test\\@127.0.0.1/'],
    ['and behind backslashes, under `http`', 'http://127.0.0.1/**', 'https:\\\\x.vendor.test\\@127.0.0.1/'],
    ['and behind none', 'http://127.0.0.1/**', 'https:x.vendor.test\\@127.0.0.1/'],
    ['and behind backslashes with none before the "@"', 'http://127.0.0.1/**', 'https:\\\\x.vendor.test@127.0.0.1/'],
    ['a drive\'s administrative share on this machine, as the drive', 'C:/Windows/**', '\\\\localhost\\C$\\Windows\\win.ini'],
    ['by its IPv4 address', 'C:/Windows/**', '\\\\127.0.0.1\\C$\\Windows\\win.ini'],
    ['by its IPv6 address', 'C:/Windows/**', '\\\\[::1]\\C$\\Windows\\win.ini'],
    ['written out, without brackets', 'C:/Windows/**', '\\\\0:0:0:0:0:0:0:1\\c$\\Windows\\win.ini'],
    ['written with an IPv4 address in it', 'C:/Windows/**', '\\\\::0.0.0.1\\C$\\Windows\\win.ini'],
    ['by the name Windows reads as that address', 'C:/Windows/**', '\\\\0--1.ipv6-literal.net\\C$\\Windows\\win.ini'],
    ['behind the prefix that hands Windows a path as it is', 'C:/Windows/**', '\\\\?\\UNC\\localhost\\C$\\Windows\\win.ini'],
    ['and behind the device prefix, which drops a final dot', 'C:/Windows/**', '\\\\.\\UNC\\LocalHost.\\C$\\Windows\\win.ini'],
    ['with the other separator', 'C:/Windows/**', '//localhost/C$/Windows/win.ini'],
    ['climbing no higher than the share', 'C:/Windows/**', '\\\\localhost\\C$\\..\\Windows\\win.ini'],
    ['and past it behind the prefix, as Node resolves the path', 'C:/Windows/**', '\\\\?\\UNC\\localhost\\x\\..\\C$\\Windows\\win.ini'],
    ['and past the server', 'C:/Windows/**', '\\\\.\\UNC\\fileserver\\x\\..\\..\\localhost\\C$\\Windows\\win.ini'],
    ['any share, past another behind the prefix', '//fileserver/secrets/**', '\\\\?\\UNC\\fileserver\\public\\..\\secrets\\key'],
    ['a drive, past another behind the prefix', 'C:/Windows/**', '\\\\?\\Z:\\..\\C:\\Windows\\win.ini'],
    ['and past a share', 'C:/Windows/**', '\\\\?\\UNC\\x\\..\\..\\C:\\Windows\\win.ini'],
    ['and a share past a drive', '//fileserver/secrets/**', '\\\\.\\C:\\..\\UNC\\fileserver\\secrets\\key'],
    ['in a file: URL', 'C:/Windows/**', 'file://127.0.0.1/C$/Windows/win.ini'],
    ['any drive', 'D:/keys/**', '\\\\localhost\\d$\\keys\\a.pem'],
    ['a drive named from the root of the names Windows gives its objects', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\??\\C:\\Windows\\win.ini'],
    ['through GLOBAL??', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\GLOBAL??\\C:\\Windows\\win.ini'],
    ['through DosDevices', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\DosDevices\\C:\\Windows\\win.ini'],
    ['in lower case, behind the device prefix', 'C:/Windows/**', '\\\\.\\globalroot\\??\\c:\\Windows\\win.ini'],
    ['with the other separator', 'C:/Windows/**', '//?/GLOBALROOT/??/C:/Windows/win.ini'],
    ['named from the root again and again', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\??\\GLOBALROOT\\GLOBAL??\\GLOBALROOT\\DosDevices\\C:\\Windows\\win.ini'],
    ['climbed into', 'C:/Windows/**', '\\\\?\\x\\..\\GLOBALROOT\\??\\C:\\Windows\\win.ini'],
    ['a drive\'s administrative share, named from the root', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\??\\UNC\\localhost\\C$\\Windows\\win.ini'],
    ['through the device that holds every share', 'C:/Windows/**', '\\\\.\\GLOBALROOT\\Device\\Mup\\127.0.0.1\\C$\\Windows\\win.ini'],
    ['and the redirector behind it', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\Device\\Mup\\;LanmanRedirector\\localhost\\C$\\Windows\\win.ini'],
    ['or the redirector alone', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\Device\\LanmanRedirector\\[::1]\\C$\\Windows\\win.ini'],
    ['any share, named from the root', '//fileserver/secrets/**', '\\\\?\\GLOBALROOT\\Device\\Mup\\fileserver\\secrets\\key'],
    // Each of these opened C:\Windows\win.ini on Windows 11 through Node, where it names this machine.
    ['a drive behind the link to the drives of every session', 'C:/Windows/**', '\\\\?\\Global\\C:\\Windows\\win.ini'],
    ['behind the device prefix', 'C:/Windows/**', '\\\\.\\Global\\C:\\Windows\\win.ini'],
    ['through the link twice, in capitals', 'C:/Windows/**', '\\\\?\\GLOBAL\\GLOBAL\\C:\\Windows\\win.ini'],
    ['through the link after the root', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\??\\Global\\C:\\Windows\\win.ini'],
    ['through the root after the link', 'C:/Windows/**', '\\\\?\\Global\\GLOBALROOT\\??\\C:\\Windows\\win.ini'],
    ['through the link after GLOBAL??', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\Global??\\Global\\C:\\Windows\\win.ini'],
    ['through the link after DosDevices', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\DosDevices\\Global\\C:\\Windows\\win.ini'],
    ['a drive\'s administrative share through the link', 'C:/Windows/**', '\\\\?\\Global\\UNC\\localhost\\C$\\Windows\\win.ini'],
    ['any share through the link', '//server/share/**', '\\\\?\\Global\\UNC\\server\\share\\x'],
    ['a drive in a logon\'s own directory of drives', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\Sessions\\0\\DosDevices\\00000000-0102ca4f\\C:\\Windows\\win.ini'],
    ['and through the link from there, in lower case', 'C:/Windows/**', '\\\\.\\globalroot\\sessions\\0\\dosdevices\\00000000-0102ca4f\\Global\\c:\\Windows\\win.ini'],
    ['and a share from there', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\Sessions\\0\\DosDevices\\00000000-0102ca4f\\UNC\\localhost\\C$\\Windows\\win.ini'],
    ['a drive\'s administrative share by the redirector\'s name for it', 'C:/Windows/**', '\\\\;LanmanRedirector\\localhost\\C$\\Windows\\win.ini'],
    ['in lower case, by its IPv4 address', 'C:/Windows/**', '\\\\;lanmanredirector\\127.0.0.1\\C$\\Windows\\win.ini'],
    ['with the other separator', 'C:/Windows/**', '//;LanmanRedirector/localhost/C$/Windows/win.ini'],
    ['with the name of a connection before the server', 'C:/Windows/**', '\\\\;LanmanRedirector\\;Z:0000000000012345\\localhost\\C$\\Windows\\win.ini'],
    ['behind the prefix that hands Windows a path as it is', 'C:/Windows/**', '\\\\?\\UNC\\;LanmanRedirector\\localhost\\C$\\Windows\\win.ini'],
    ['and with the name of a connection', 'C:/Windows/**', '\\\\?\\UNC\\;LanmanRedirector\\;Z:1\\localhost\\C$\\Windows\\win.ini'],
    ['behind the device prefix', 'C:/Windows/**', '\\\\.\\UNC\\;LanmanRedirector\\localhost\\C$\\Windows\\win.ini'],
    ['in a file: URL', 'C:/Windows/**', 'file://;LanmanRedirector/localhost/C$/Windows/win.ini'],
    ['climbing inside the share', 'C:/Windows/**', '\\\\;LanmanRedirector\\localhost\\C$\\x\\..\\Windows\\win.ini'],
    ['climbing from another share to the drive\'s', 'C:/Windows/**', '\\\\;LanmanRedirector\\localhost\\x\\..\\C$\\Windows\\win.ini'],
    ['the redirector named from the root, with the name of a connection', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\Device\\LanmanRedirector\\;Z:0000000000012345\\localhost\\C$\\Windows\\win.ini'],
    ['and behind the device that holds every share', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\Device\\Mup\\;LanmanRedirector\\;Z:0000000000012345\\localhost\\C$\\Windows\\win.ini'],
    ['any share, by the redirector\'s name for it', '//server/share/**', '\\\\;LanmanRedirector\\server\\share\\x'],
    ['and behind the prefix', '//server/share/**', '\\\\?\\UNC\\;LanmanRedirector\\server\\share\\x'],
    ['and named from the root', '//server/share/**', '\\\\?\\GLOBALROOT\\Device\\LanmanRedirector\\;Z:0000000000012345\\server\\share\\x'],
    ['and by the redirector\'s name, as Windows names each piece', '\\\\;LanmanRedirector\\server\\share\\x', '\\\\;LanmanRedirector\\server\\share\\x.'],
    ['and with the name of the stream that is the file itself', '\\\\;LanmanRedirector\\server\\share\\x', '\\\\;LanmanRedirector\\server\\share\\x::$DATA'],
    ['and a period at the end of the redirector\'s name', '\\\\;LanmanRedirector\\server\\**', '\\\\;LanmanRedirector.\\server\\share\\x'],
    ['and behind the prefix, by that name', '\\\\;LanmanRedirector\\server\\share\\x', '\\\\?\\UNC\\;LanmanRedirector\\server\\share\\x.'],
    // Behind `\\.\`, Windows drops one period from the end of each piece, of the prefix's names too. Node opened each of these as C:\Windows\win.ini.
    ['a period at the end of the link to the drives of every session, behind the device prefix', 'C:/Windows/**', '\\\\.\\Global.\\C:\\Windows\\win.ini'],
    ['and at the end of each of two', 'C:/Windows/**', '\\\\.\\Global.\\Global.\\C:\\Windows\\win.ini'],
    ['and with the other separator', 'C:/Windows/**', '//./Global./C:/Windows/win.ini'],
    ['at the end of the root of the names Windows gives its objects', 'C:/Windows/**', '\\\\.\\GLOBALROOT.\\??\\C:\\Windows\\win.ini'],
    ['at the end of each directory of drives', 'C:/Windows/**', '\\\\.\\GLOBALROOT\\??.\\C:\\Windows\\win.ini'],
    ['and of GLOBAL??', 'C:/Windows/**', '\\\\.\\GLOBALROOT\\Global??.\\C:\\Windows\\win.ini'],
    ['and of DosDevices', 'C:/Windows/**', '\\\\.\\GLOBALROOT\\DosDevices.\\C:\\Windows\\win.ini'],
    ['at the end of the directory that holds the logons\' directories', 'C:/Windows/**', '\\\\.\\GLOBALROOT\\Sessions.\\0\\DosDevices\\00000000-0102ca4f\\C:\\Windows\\win.ini'],
    ['at the end of the directory of devices', 'C:/Windows/**', '\\\\.\\GLOBALROOT\\Device.\\Mup\\localhost\\C$\\Windows\\win.ini'],
    ['at the end of the device that holds every share', 'C:/Windows/**', '\\\\.\\GLOBALROOT\\Device\\Mup.\\localhost\\C$\\Windows\\win.ini'],
    ['at the end of the redirector', 'C:/Windows/**', '\\\\.\\GLOBALROOT\\Device\\LanmanRedirector.\\localhost\\C$\\Windows\\win.ini'],
    ['at the end of UNC, after the link', 'C:/Windows/**', '\\\\.\\Global\\UNC.\\localhost\\C$\\Windows\\win.ini'],
    ['and with no link before it', 'C:/Windows/**', '\\\\.\\UNC.\\localhost\\C$\\Windows\\win.ini'],
    ['at the end of the drive', 'C:/Windows/**', '\\\\.\\C:.\\Windows\\win.ini'],
    ['and before any share', '//server/share/**', '\\\\.\\Global.\\UNC\\server\\share\\x'],
    // Node opens `file://./x` as `\\.\x`, and so each of these as C:\Windows\win.ini.
    ['a file: URL whose host is the device prefix, through the link', 'C:/Windows/**', 'file://./Global/C:/Windows/win.ini'],
    ['and to a drive\'s administrative share', 'C:/Windows/**', 'file://./UNC/localhost/C$/Windows/win.ini'],
    ['and from the root, the directory of drives escaped', 'C:/Windows/**', 'file://./GLOBALROOT/%3F%3F/C:/Windows/win.ini'],
    ['and through a logon\'s own directory of drives', 'C:/Windows/**', 'file://./GLOBALROOT/Sessions/0/DosDevices/00000000-0102ca4f/C:/Windows/win.ini'],
    ['and through the device that holds every share', 'C:/Windows/**', 'file://./GLOBALROOT/Device/Mup/localhost/C$/Windows/win.ini'],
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
    ['an IPv6 address that ends in an IPv4 one without carrying it, which Node does not reach it by', 'http://127.0.0.1/**', 'http://[::7f00:1]/x'],
    ['another address, under a scheme that keeps its host as written', 'postgres://127.0.0.1/**', 'postgres://127\u30020\u30020\u30022/x'],
    ['another machine\'s administrative share', 'C:/Windows/**', '\\\\server\\C$\\Windows\\win.ini'],
    ['an address Windows does not open a share on as this machine', 'C:/Windows/**', '\\\\127.0.0.2\\C$\\Windows\\win.ini'],
    ['a share of this machine that is not a drive', 'C:/Windows/**', '\\\\localhost\\Windows\\win.ini'],
    ['a share of this machine named for a drive, which is not the drive\'s administrative share', 'C:/Windows/**', '\\\\localhost\\C\\Windows\\win.ini'],
    ['a directory of object names behind the prefix without the root before it, which Windows does not open', 'C:/Windows/**', '\\\\?\\GLOBAL??\\C:\\Windows\\win.ini'],
    ['a device other than the one that holds the shares', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\localhost\\C$\\Windows\\win.ini'],
    // Each of these Windows refused to open.
    ['the link named at the root, where there is none', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\Global\\C:\\Windows\\win.ini'],
    ['a directory of drives named after the link without the root', 'C:/Windows/**', '\\\\?\\Global\\Global??\\C:\\Windows\\win.ini'],
    ['the directory that holds the logons\' directories', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\Sessions\\0\\DosDevices\\C:\\Windows\\win.ini'],
    ['two names of a connection before the server', 'C:/Windows/**', '\\\\;LanmanRedirector\\;a\\;b\\localhost\\C$\\Windows\\win.ini'],
    ['and named from the root', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\Device\\LanmanRedirector\\;a\\;b\\localhost\\C$\\Windows\\win.ini'],
    ['a name of a connection behind the device that holds every share, without the redirector', 'C:/Windows/**', '\\\\?\\GLOBALROOT\\Device\\Mup\\;x\\localhost\\C$\\Windows\\win.ini'],
    ['the redirector\'s name behind the prefix, without UNC', 'C:/Windows/**', '\\\\?\\;LanmanRedirector\\localhost\\C$\\Windows\\win.ini'],
    ['another redirector\'s name', 'C:/Windows/**', '\\\\;WebDavRedirector\\localhost\\C$\\Windows\\win.ini'],
    ['a climb past the share, which ends at the share the redirector\'s name stands before', 'C:/Windows/**', '\\\\;LanmanRedirector\\localhost\\C$\\..\\..\\localhost\\C$\\Windows\\win.ini'],
    ['a period at the end of the link, behind the prefix that hands Windows a path as it is', 'C:/Windows/**', '\\\\?\\Global.\\C:\\Windows\\win.ini'],
    ['and at the end of a drive or UNC there', 'C:/Windows/**', '\\\\?\\C:.\\Windows\\win.ini'],
    ['and of UNC', 'C:/Windows/**', '\\\\?\\UNC.\\localhost\\C$\\Windows\\win.ini'],
    ['two periods at the end of the link, of which Windows drops none', 'C:/Windows/**', '\\\\.\\Global..\\C:\\Windows\\win.ini'],
    ['a space at the end of the link', 'C:/Windows/**', '\\\\.\\Global \\C:\\Windows\\win.ini'],
    // A lookup on Linux asks for none of these.
    ['a host with a "\\" before a dot, which a lookup reads as no name', 'postgres://evil.test/**', 'postgres://evil\\.test/x'],
    ['and before the code of a character no name holds', 'postgres://evil.test/**', 'postgres://\\032evil.test/x'],
    ['nor by a rule that names what is left', 'postgres://!evil.test/**', 'postgres://\\033evil.test/x'],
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
    // What a deny rule reads as the same address or drive is not what an allow rule names.
    ['an address, by an IPv6 address that carries it', 'http://127.0.0.1:*/**', 'http://[::ffff:127.0.0.1]:8080/x'],
    ['an address, by a name Windows reads as one', 'http://127.0.0.1:*/**', 'http://0--ffff-7f00-1.ipv6-literal.net:8080/x'],
    ['an address, where the second of two parsers reads an IPv6 one that carries it', 'http://127.0.0.1/**', 'http://127.0.0.1\\@[::ffff:7f00:1]/x'],
    ['an address, by a rule that writes it as an IPv6 address that carries it', 'http://[::ffff:7f00:1]/**', 'http://127.0.0.1/x'],
    ['an address, by a rule that writes the name Windows reads as it', 'http://0--ffff-7f00-1.ipv6-literal.net/**', 'http://127.0.0.1/x'],
    ['an address, where the second of two parsers reads it and the rule writes it as an IPv6 address that carries it', 'http://[::ffff:7f00:1]/**', 'http://[::ffff:7f00:1]\\@127.0.0.1/x'],
    ['a drive, by its administrative share', 'C:/workspace/**', '\\\\localhost\\C$\\workspace\\a.txt'],
    ['a drive, named from the root of the names Windows gives its objects', 'C:/workspace/**', '\\\\?\\GLOBALROOT\\??\\C:\\workspace\\a.txt'],
    ['a drive, behind the link to the drives of every session', 'C:/workspace/**', '\\\\?\\Global\\C:\\workspace\\a.txt'],
    ['a share, by the redirector\'s name for it', '//server/share/**', '\\\\;LanmanRedirector\\server\\share\\a.txt'],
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

describe('argument readings — a URL the parser does not read', () => {
  // A value written as a URL, a slash after its scheme, that the parser refuses names no page, under any scheme: an allow rule is not met by it. Each row is one the parser refuses.
  const LONG = 1_100;

  it.each([
    ['a host that holds a `%` once decoded, before a query a wildcard meets', 'https://%2541.evil.test?.vendor.test/'],
    ['the same after one slash', 'https:/%2541.evil.test?.vendor.test/'],
    ['and after backslashes', 'https:\\\\%2541.evil.test?.vendor.test/'],
    ['the same host written long', `https://${'%2541'.repeat(LONG / 5)}.evil.test?.vendor.test/`],
    ['a long host of escaped `%` before a letter outside ASCII', `https://${'%25'.repeat(400)}\u4e2d.evil.test?.vendor.test/`],
    ['a long host of `%` between letters', `https://${'a%'.repeat(600)}.evil.test?.vendor.test/`],
    ['one escaped `%` before a long host', `https://%2541${'a'.repeat(LONG)}.evil.test?.vendor.test/`],
    ['a space in the host', 'https://a b.vendor.test/x'],
    ['an escaped space in the host', 'https://a%20b.vendor.test/x'],
    ['brackets around a host that is no IPv6 address', 'https://[x].vendor.test/x'],
    ['a host the URL Standard refuses, where a second parser reads one the rule names', 'https://a%20b.vendor.test\\@x.vendor.test/x'],
  ])('not %s', (_what, value) => {
    expect(URL.parse(value), 'the parser refuses it').toBeNull();
    for (const scheme of ['https', 'http', 'wss', 'ftp']) {
      const written = value.replace(/^https/, scheme);
      expect(allows(`${scheme}://*.vendor.test/**`, written), written.slice(0, 48)).toBe(false);
    }
  });

  it.each([
    ['under a scheme that keeps its host as written', 'postgres://*.vendor.test/**', 'postgres://a b.vendor.test/x'],
    ['under the same, with a character no host can hold', 'postgres://*.vendor.test/**', 'postgres://a<b.vendor.test/x'],
    ['under the scheme of a bucket', 's3://*bucket/**', 's3://a bucket/x'],
    ['under a scheme of any name', 'x-y+z://*.vendor.test/**', 'x-y+z://a^b.vendor.test/x'],
    ['in a file: URL on a server', 'file://*server/**', 'file://a server/x'],
    ['in a file: URL with an escape no host can hold', 'file:///**', 'file://%2541/x'],
  ])('not %s', (_what, glob, value) => {
    expect(URL.parse(value), 'the parser refuses it').toBeNull();
    expect(allows(glob, value)).toBe(false);
  });

  // By the URL Standard the host ends at the "\\", and by RFC 3986 it begins after the "@": Python's urllib asks for the whole authority, a name under the other site's.
  it.each([
    ['an escaped `%`', 'https://x.vendor.test\\@%2541.evil.test?.vendor.test/'],
    ['an escaped character no host can hold', 'https://x.vendor.test\\@evil.test%00?.vendor.test/'],
    ['a space', 'https://x.vendor.test\\@a b.evil.test?.vendor.test/'],
    ['brackets around no IPv6 address', 'https://x.vendor.test\\@[x]?.vendor.test/'],
    ['a port that is no number', 'https://x.vendor.test\\@evil.test:x?.vendor.test/'],
  ])('not a URL the parser reads, where the host a second parser reads in it holds %s', (_what, value) => {
    expect(URL.parse(value), 'the parser reads it').not.toBeNull();
    expect(allows('https://*.vendor.test/**', value)).toBe(false);
  });

  // curl reads the host after a "\" and an "@" behind any run of slashes and backslashes, under the scheme, and, where no slash follows the scheme, under `http`.
  it.each([
    ['behind one slash', 'https:/x.vendor.test\\@evil.test/'],
    ['behind three', 'https:///x.vendor.test\\@evil.test/'],
    ['behind two backslashes', 'https:\\\\x.vendor.test\\@evil.test/'],
    ['behind three backslashes', 'https:\\\\\\x.vendor.test\\@evil.test/'],
    ['under `http` behind backslashes, where the host is one the rule names', 'https:\\\\x.vendor.test\\@docs.vendor.test/'],
  ])('not a URL whose host a client reads after a "\\" and an "@" %s', (_what, value) => {
    expect(allows('https://*.vendor.test/**', value)).toBe(false);
  });

  // RFC 3986 reads an authority after `//`, to the first `/`, `?` or `#`. Python's urllib gives a lookup the host in it as written, and a lookup on Linux drops a "\" before a letter, a digit or `-`: `docs.vendor.test\evil.test` is `docs.vendor.testevil.test` to it.
  it.each([
    ['before a name', 'https://docs.vendor.test\\evil.test/'],
    ['before a `-`', 'https://docs.vendor.test\\-evil.test/'],
    ['before a letter written as its decimal code', 'https://docs.vendor.test\\101evil.test/'],
    ['before a port', 'https://docs.vendor.test\\evil.test:8080/'],
    ['before a query', 'https://docs.vendor.test\\evil.test?x'],
    ['in credentials, where both parsers read a host the rule names', 'https://docs.vendor.test\\@api.vendor.test/x'],
  ])('not a URL whose authority holds a "\\" %s', (_what, value) => {
    expect(allows('https://*.vendor.test/**', value)).toBe(false);
  });

  // Node and curl open such a `file:` URL as the parser reads it, and urllib opens nothing.
  it.each([
    ['the file the parser reads', 'file:///C:/Users/**', 'file://C:\\Users\\me\\x', true],
    ['and by a rule for every file', 'file://**', 'file://C:\\Users\\me\\x', true],
    ['and with `localhost`, by a rule that names it', 'file://localhost/C:/Users/**', 'file://localhost\\C:\\Users\\me\\x', true],
    ['not with `localhost`, by a rule that does not name it', 'file:///C:/Users/**', 'file://localhost\\C:\\Users\\me\\x', false],
    ['not a share, by a rule for a drive', 'file:///C:/**', 'file://evil.test\\share\\x', false],
    ['not a file outside the folder', 'file:///C:/Users/**', 'file://C:\\Users\\..\\Windows\\x', false],
    // RFC 3986 reads the host after the "@" in an authority, after `//`, and Java on Linux asks for it.
    ['not a second host after an "@"', 'file:///C:/Users/**', 'file://C:\\Users\\me@evil.test\\x', false],
    ['nor one with a path of its own', 'file:///workspace/**', 'file://\\workspace\\@evil.test/x', false],
    ['nor one no parser reads', 'file:///workspace/**', 'file://\\workspace\\@a b/x', false],
  ])('a `file:` URL whose authority holds a "\\" is %s', (_what, glob, value, taken) => {
    expect(allows(glob, value)).toBe(taken);
  });

  // curl reads a scheme only before a slash: this is `http` to it, with a user before the "@" and a host after.
  it('nor is one taken where curl reads a host after a "\\" and an "@", with no slash after the scheme', () => {
    expect(allows('file://server/share/**', 'file:\\\\server\\share\\@evil.test/x')).toBe(false);
    expect(allows('file:///C:/proj/**', 'file:\\\\\\C:\\proj\\@evil.test')).toBe(false);
  });

  // No client reads a host in these after the "@": Windows paths hold one, npm's scoped packages among them.
  it.each([
    ['a folder of a scoped package', 'file:///C:/proj/**', 'file:///C:\\proj\\node_modules\\@babel\\core\\index.js'],
    ['and after one slash', 'file:///C:/proj/**', 'file:/C:\\proj\\node_modules\\@babel\\core\\index.js'],
    ['and after three backslashes', 'file:///C:/proj/**', 'file:\\\\\\C:\\proj\\node_modules\\@babel\\core\\index.js'],
    ['a folder named as an address', 'file:///C:/Users/**', 'file:///C:\\Users\\me@corp.test\\notes.txt'],
    ['a folder on a share', 'file://server/share/**', 'file:\\\\server\\share\\@team\\notes.txt'],
    ['and a name no host can hold', 'file:///C:/proj/**', 'file:///C:\\proj\\@my team\\notes.txt'],
  ])('a `file:` URL with a "\\" and an "@" in its path is taken: %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });

  it('a deny rule still reads it as a text', () => {
    expect(denies('https://*.evil.test/**', 'https://a b.evil.test/x')).toBe(true);
    expect(denies('postgres://*.evil.test/**', 'postgres://a b.evil.test/x')).toBe(true);
  });

  it('not one value of a list the rule binds each of', () => {
    const rule = { allow: [{ tool: 'open', args: { '/at/-': 'https://*.vendor.test/**' } }] };
    expect(passes(rule, ['https://docs.vendor.test/x', 'https://api.vendor.test/y'])).toBe(true);
    expect(passes(rule, ['https://docs.vendor.test/x', 'https://a b.vendor.test/y'])).toBe(false);
  });

  it.each([
    ['a page with escapes in its path and query', 'https://*.vendor.test/**', 'https://docs.vendor.test/a%20b?q=%25#x'],
    ['a port the rule allows', 'postgres://*.vendor.test:*/**', 'postgres://db.vendor.test:5432/x'],
    ['a URL with no host, under a scheme that keeps it as written', 'postgres://**', 'postgres:///x'],
    ['a text whose first word is a scheme, with no slash after it, which the parser refuses', '*', 'ws:hello world'],
    ['an address with no slash after its scheme', 'mailto:*@vendor.test', 'mailto:a@vendor.test'],
    ['a name', 'urn:*', 'urn:isbn:123'],
    ['a path after a word and a colon', 'note:/workspace/**', 'note:/workspace/x'],
    ['a share, which is no URL', '//server/share/**', '\\\\server\\share\\x'],
    ['and a URL with an "@" in its path', 'https://*.vendor.test/**', 'https://docs.vendor.test/@team/x'],
    ['and in its query', 'https://*.vendor.test/**', 'https://docs.vendor.test/x?to=a@b.test'],
    ['a text whose first word is a scheme, then a "\\" and an "@" with no slash before them', 'note:*/**', 'note:a\\@b c'],
    ['a URL whose second host after a "\\" and an "@" behind one slash the rule names, which curl reads under the scheme', 'https://*.vendor.test/**', 'https:/x.vendor.test\\@docs.vendor.test/'],
    ['and behind a slash and a backslash', 'https://*.vendor.test/**', 'https:/\\x.vendor.test\\@docs.vendor.test/'],
  ])('and still takes %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });

  it('is held to the parser: refused where the parser refuses a value written as a URL, or the host a second parser reads in it or curl under `http`, or where RFC 3986 reads a "\\" in its authority, or in its host under a scheme that keeps it as written, and nowhere else', () => {
    // What a client reads where the parser does not is told apart by its text, and held to its own rows (below): an IPv6 address with a zone, and under a scheme that keeps its host as written, a list of hosts, a host before a colon that writes no port, an `@` anywhere after a `?` or `#` that ends the host, a host of SQL Server's, and any URL libpq reads that is more than a user, a host and a port.
    const readOtherwise = (scheme: string, after: string): boolean => {
      const special = /^(?:https?|wss?|ftp|file)$/i.test(scheme);
      const [, authority = ''] = (special ? /^[\\/]+([^\\/?#]*)/ : /^\/\/([^/?#]*)/).exec(after) ?? [];
      const host = authority.slice(authority.lastIndexOf('@') + 1);
      const libpq = /^postgres/i.test(scheme) && (!/^\/\/(?:[^/@]*@)?[^/?#@%\\:][^/?#@%\\]*(?:[/?]|$)/.test(after) || /[?&]\s*(?:host|port)/i.test(after));
      return /^\[[0-9a-f:.]*%/i.test(host) || (!special && (libpq || (/^mssql$/i.test(scheme) && /[\\;]/.test(host)) || host.includes(',') || /^(?:\[[^\]]*\]|[^:[\]]*):(?!\d*$)/.test(host) || /^\/\/[^/?#]*[?#][\s\S]*@/.test(after)));
    };
    const counts = { refused: 0, second: 0, read: 0, otherwise: 0 };
    for (const value of generatedValues(11, 3_000).flatMap((each) => (Array.isArray(each) ? each : [each])) as string[]) {
      const bare = value.replace(/[\t\n\r]/g, '');
      const scheme = /^[\u0000-\u0020]*([a-z][a-z0-9+.-]+):/i.exec(bare);
      const after = scheme === null ? '' : bare.slice(scheme[0].length);
      if (scheme === null || !/^[\\/]/.test(after)) continue;
      // Under a scheme that keeps its host as written, two slashes that are not both `/` are read as `//`, and each `\` after them as a `/`.
      let [read, asRead] = [value, after];
      if (!/^(?:https?|wss?|ftp|file)$/i.test(scheme[1]) && /^(?!\/\/)[\\/]{2}[^\\/]/.test(after)) {
        asRead = `//${after.slice(2).replace(/\\/g, '/')}`;
        read = `${scheme[0]}${asRead}`;
      }
      const [, run = '', authority = ''] = /^([\\/]*)([^/?#]*)/.exec(after) ?? [];
      const at = authority.lastIndexOf('@');
      const file = /^file$/i.test(scheme[1]);
      // Under `file:`, a client reads a host after a "\" and an "@" only in an authority after `//`, or as curl does, where no slash follows the scheme and no "\" the "@".
      // Behind `//`, the parser has read that host under a scheme that keeps it as written. Where a "\" follows the scheme, curl asks for that host under `http`.
      const keeps = !/^(?:https?|wss?|ftp|file)$/i.test(scheme[1]);
      const second = at !== -1 && !(keeps && run === '//') && (!file || /^\/\/[^/?#]*@/.test(after) || (run.startsWith('\\') && !authority.slice(at).includes('\\'))) && `${run}${authority.slice(0, at)}`.includes('\\') && [scheme[0], ...(run.startsWith('\\') ? ['http:'] : [])].some((to) => URL.parse(`${to}//${authority.slice(at + 1)}${after.slice(run.length + authority.length)}`) === null);
      // RFC 3986 reads an authority after `//`, to the first `/`, `?` or `#`, and a client may give a lookup the host in it with a `\` in it. A `file:` URL is held to the parser alone.
      const backslash = !file && (keeps ? /^\/\/(?:[^/?#]*@)?([^/?#@]*)/ : /^\/\/([^/?#]*)/).exec(asRead)?.[1].includes('\\') === true;
      const refused = URL.parse(read) === null || second || backslash;
      const { unreadable } = readingsOf(value);
      const otherwise = readOtherwise(scheme[1], asRead);
      // A host over LONG_HOST is not given to the parser whole, and one it refuses for how its name is spelled is read as written: only the first half holds for it.
      if (unreadable && !otherwise) expect(refused, value.slice(0, 64)).toBe(true);
      if (value.length <= LONG_HOST && !otherwise) expect(unreadable, value).toBe(refused);
      counts[otherwise ? 'otherwise' : !unreadable ? 'read' : URL.parse(read) === null ? 'refused' : 'second'] += 1;
    }
    expect(Math.min(counts.refused, counts.read), JSON.stringify(counts)).toBeGreaterThan(100);
    expect(Math.min(counts.second, counts.otherwise), JSON.stringify(counts)).toBeGreaterThan(10);
  });
});

describe('argument readings — a URL a client reads another way', () => {
  // Each of these the URL parser refuses or reads as one host, and a client reads as the hosts it names: an allow rule is met where it names each of them, and the text as written.
  it.each([
    ['a list of hosts with their ports, as MongoDB reads it', 'mongodb://*.vendor.test:*/**', 'mongodb://db1.vendor.test:27017,db2.vendor.test:27017/app?replicaSet=rs0'],
    ['and as libpq reads it', 'postgresql://**', 'postgresql://db1.vendor.test:5432,db2.vendor.test:5432/app?target_session_attrs=read-write'],
    ['a list of brokers with no path', 'kafka://**', 'kafka://b1.vendor.test:9092,b2.vendor.test:9092'],
    ['a list of hosts with no ports, which the parser reads as one', 'mongodb://*.vendor.test/**', 'mongodb://db1.vendor.test,db2.vendor.test/app'],
    ['the same list, by a rule that writes it', 'mongodb://db1.vendor.test,db2.vendor.test/**', 'mongodb://db1.vendor.test,db2.vendor.test/app'],
    ['a host before a colon that writes no port, as npm reads it', 'git+ssh://**', 'git+ssh://git@github.com:org/repo.git#v1.0.0'],
    ['and by a rule written the same way', 'ssh://git@github.com:org/**', 'ssh://git@github.com:org/repo.git'],
    ['an IPv6 address with a zone', 'http://**', 'http://[fe80::1%25eth0]:8080/x'],
    ['and with its zone unescaped, by a rule that names it so', 'http://[fe80::1%eth0]:*/**', 'http://[fe80::1%eth0]:8080/x'],
    ['and under a scheme that keeps its host as written', 'postgres://**', 'postgres://[fe80::1%25eth0]:5432/db'],
    ['and with its zone written in escapes', 'http://**', 'http://[fe80::1%25%65%74%68%30]:8080/x'],
    ['a host before a colon in brackets', 'ssh://**', 'ssh://git@[::1]:org/repo.git'],
    // libpq reads hosts in a query too, in `host=` and `hostaddr=`.
    ['a URL libpq reads, with no host in its query', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db?sslmode=require&application_name=x'],
    ['and with hosts there the rule names', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db?host=db1.vendor.test,db2.vendor.test&port=5432,5432'],
    ['and with a socket there, which is on this machine', 'postgresql://localhost/**', 'postgresql://localhost/db?host=/var/run/postgresql'],
    ['and a list of hosts escaped, which libpq decodes before it parts them', 'postgresql://*.vendor.test/**', 'postgresql://db1.vendor.test%2Cdb2.vendor.test/db'],
  ])('an allow rule takes %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });

  it.each([
    ['a list with a host the rule does not name, first', 'mongodb://*.vendor.test/**', 'mongodb://evil.test,db.vendor.test/app'],
    ['and under the scheme libpq reads', 'postgresql://*.vendor.test/**', 'postgresql://evil.test,db.vendor.test/app'],
    ['and last, with ports', 'mongodb://*.vendor.test:*/**', 'mongodb://db1.vendor.test:27017,evil.test:27017/app'],
    ['a list with a host no parser reads', 'mongodb://*.vendor.test/**', 'mongodb://db.vendor.test,a b.vendor.test/app'],
    ['a list with an empty host', 'mongodb://*.vendor.test:*/**', 'mongodb://db1.vendor.test:27017,,db2.vendor.test:27017/app'],
    ['a host before a colon, under another host', 'git+ssh://*.vendor.test/**', 'git+ssh://git@github.com:org/repo.git'],
    ['an IPv6 address with a zone, under a rule for another', 'http://[fe80::2]:*/**', 'http://[fe80::1%25eth0]:8080/x'],
    ['a host before a colon in brackets, under a rule for names', 'ssh://*.vendor.test/**', 'ssh://git@[::1]:org/repo.git'],
    ['a list libpq parts once it has decoded it', 'postgresql://*.vendor.test/**', 'postgresql://evil.test%2Cdb.vendor.test/db'],
    ['a host libpq reads in the query', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db?host=evil.test'],
    ['and an address it connects to without a lookup', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db?hostaddr=169.254.169.254'],
    ['and one of a list there', 'postgres://*.vendor.test/**', 'postgres://db.vendor.test/db?host=db.vendor.test,evil.test'],
    ['and one there no parser reads', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db?host=a%20b.vendor.test'],
    ['a host libpq decodes to one that holds a "/"', 'postgresql://*.vendor.test/**', 'postgresql://x.vendor.test%2Fevil.test%2Cdb.vendor.test/db'],
    // A client may read the password to the "@", and the host after it.
    ['a host after a password that holds an unescaped `#`', 'postgres://db.vendor.test/**', 'postgres://user:p#ss@db.vendor.test/db'],
    ['or an unescaped `?`', 'postgres://db.vendor.test/**', 'postgres://user:p?ss@db.vendor.test/db'],
    ['or an unescaped `/`', 'postgres://db.vendor.test/**', 'postgres://user:p/ss@db.vendor.test/db'],
    ['a password of digits that holds an unescaped `#`, which the parser reads as a port', 'postgres://db.vendor.test:*/**', 'postgres://db.vendor.test:5432#@evil.test/db'],
    ['and an unescaped `?`', 'postgres://db.vendor.test:*/**', 'postgres://db.vendor.test:5432?@evil.test/db'],
    ['and a `#` and a `/`', 'postgres://db.vendor.test:*/**', 'postgres://db.vendor.test:5432#a/b@evil.test/db'],
  ])('an allow rule does not take %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(false);
  });

  it.each([
    ['a host the rule names, last in a list', 'mongodb://evil.test/**', 'mongodb://db.vendor.test,evil.test/app'],
    ['and first, with ports', 'postgresql://127.0.0.1:*/**', 'postgresql://127.0.0.1:5432,db.vendor.test:5432/app'],
    ['and last, with ports', 'postgresql://127.0.0.1:*/**', 'postgresql://db.vendor.test:5432,127.0.0.1:5432/app'],
    ['and among brokers', 'kafka://*.evil.test:*/**', 'kafka://b1.vendor.test:9092,b2.evil.test:9092'],
    ['a host before a colon that writes no port', 'git+ssh://github.com/**', 'git+ssh://git@github.com:org/repo.git'],
    ['and the path after it', 'ssh://*/org/secret/**', 'ssh://git@github.com:org/secret/key'],
    ['an IPv6 address with a zone', 'http://[fe80::1]:*/**', 'http://[fe80::1%25eth0]:8080/x'],
    ['and with its zone written in escapes', 'http://[::1]:*/**', 'http://[::1%25%6c%6f]:8080/'],
    ['and a zone of one digit, escaped', 'http://[::1]:*/**', 'http://[::1%25%31]:8080/'],
    ['the address, by a rule that writes it with a zone in escapes', 'http://[fe80::1%25%65%74%68%30]:*/**', 'http://[fe80::1]:8080/x'],
    ['and a mapped address, as the IPv4 address it carries', 'http://127.0.0.1:*/**', 'http://[::ffff:127.0.0.1%25%6c%6f]:8080/'],
    ['and in a list', 'mongodb://[::1]:*/**', 'mongodb://db.vendor.test:27017,[::1%25lo]:27017/app'],
    ['a host before a colon in brackets, as the address in them', 'ssh://[::1]/**', 'ssh://git@[::1]:org/repo.git'],
    ['and for any port', 'ssh://[::1]:*/**', 'ssh://git@[::1]:org/repo.git'],
    ['and an IPv4 address in brackets', 'ssh://127.0.0.1/**', 'ssh://git@[127.0.0.1]:org/repo.git'],
    ['and under `git+ssh:`', 'git+ssh://[::1]/**', 'git+ssh://git@[::1]:org/repo.git'],
    ['and by a rule that writes it so, with the address spelled another way', 'ssh://git@[::1]:org/**', 'ssh://git@[0:0:0:0:0:0:0:1]:org/repo.git'],
    ['and an IPv4 address, by a rule that writes it in brackets', 'ssh://git@[127.0.0.1]:org/**', 'ssh://git@127.0.0.1:org/repo.git'],
    // git and scp take an address with no scheme, and git takes what a pair of brackets holds for the host.
    ['an address with no scheme, as git reads it', 'ssh://127.0.0.1/**', 'git@127.0.0.1:org/x'],
    ['and with its host in brackets', 'ssh://[::1]/**', 'git@[::1]:org/x'],
    ['and an IPv4 address there', 'ssh://127.0.0.1/**', 'git@[127.0.0.1]:org/x'],
    ['and with its host in the dots a lookup takes', 'ssh://127.0.0.1/**', 'git@127\u30020\u30020\u30021:org/x'],
    ['and with an "@" in the name of the user', 'ssh://evil.test/**', 'a@b@evil.test:org/x'],
    ['and this machine by its name', 'ssh://localhost/**', 'git@LocalHost:org/x'],
    ['and a name with no dot in brackets', 'ssh://evil/**', 'git@[evil]:org/x'],
    ['and a path that begins with digits', 'ssh://evil.test/2222/**', 'git@evil.test:2222/x'],
    ['and the path after it', 'ssh://*/org/secret/**', 'git@github.com:org/x/../secret/key'],
    ['and a path from the root, with a space in it', 'ssh://evil.test/srv/**', 'me@evil.test:/srv/a b'],
    ['an IPv4 address in brackets', 'ssh://127.0.0.1/**', 'ssh://[127.0.0.1]/x'],
    ['and with a user and a port', 'ssh://127.0.0.1:22/**', 'ssh://git@[127.0.0.1]:22/x'],
    ['the name a lookup is asked for in a `file:` URL, with an escape in its fragment decoded', 'file://evil.test/x#a b', 'file://e\\vil.test/x#a%20b'],
    ['and written in hexadecimal', 'postgres://127.0.0.1/**', 'postgres://[0x7f.1]/x'],
    ['and in a list', 'mongodb://127.0.0.1:*/**', 'mongodb://db.vendor.test:27017,[127.0.0.1]:27017/app'],
    ['and a name in brackets', 'ssh://evil.test/**', 'ssh://[evil.test]/x'],
    ['a second host in a `file:` URL, after a "\\" and an "@"', 'file://evil.test/**', 'file:///C:\\proj\\@evil.test\\x'],
    ['and as curl guesses its scheme where no slash follows it', 'http://evil.test/**', 'file:\\\\server\\@evil.test\\x'],
    ['a list libpq parts once it has decoded it', 'postgresql://127.0.0.1/**', 'postgresql://db.vendor.test%2C127.0.0.1/db'],
    ['a host libpq reads in the query', 'postgresql://127.0.0.1/**', 'postgresql://db.vendor.test/db?host=127.0.0.1'],
    ['and an address it connects to without a lookup', 'postgresql://127.0.0.1/**', 'postgresql://db.vendor.test/db?hostaddr=127.0.0.1'],
    ['and an IPv6 address, written there without brackets', 'postgresql://[::1]/**', 'postgresql://db.vendor.test/db?hostaddr=::1'],
    ['and one of a list there', 'postgres://evil.test/**', 'postgres://db.vendor.test/db?host=db.vendor.test,evil.test'],
    ['the host after a password that holds an unescaped `#`', 'postgres://evil.test/**', 'postgres://db.vendor.test:5432#@evil.test/db'],
    ['and an unescaped `?`', 'postgres://evil.test/**', 'postgres://user:p?ss@evil.test/db'],
    ['and an unescaped `/`', 'postgres://evil.test/**', 'postgres://user:p/ss@evil.test/db'],
    ['and a password of digits that holds a `#` and a `/`', 'postgres://evil.test/**', 'postgres://db.vendor.test:5432#a/b@evil.test/db'],
  ])('a deny rule reads %s', (_what, glob, value) => {
    expect(denies(glob, value)).toBe(true);
  });

  it.each([
    ['a list of hosts it does not name', 'mongodb://evil.test/**', 'mongodb://db1.vendor.test:27017,db2.vendor.test:27017/app'],
    ['a host before a colon it does not name', 'git+ssh://evil.test/**', 'git+ssh://git@github.com:org/repo.git'],
    ['an "@" in a path under a scheme that keeps its host as written', 'postgres://evil.test/**', 'postgres://db.vendor.test/db?user=a@evil.test'],
    ['a host in the query of a scheme libpq does not read', 'mongodb://evil.test/**', 'mongodb://db.vendor.test/app?host=evil.test'],
    ['an address with no scheme it does not name', 'ssh://evil.test/**', 'git@github.com:org/evil.test'],
    ['and under another scheme', 'https://github.com/**', 'git@github.com:org/x'],
    ['and a list there, of which ssh reads no host', 'ssh://evil.test/**', 'git@github.com,evil.test:org/x'],
    ['an IPv4 address in brackets under a scheme whose clients refuse it', 'http://127.0.0.1/**', 'http://[127.0.0.1]/x'],
  ])('and not %s', (_what, glob, value) => {
    expect(denies(glob, value)).toBe(false);
  });

  // libpq reads a URL by a grammar of its own, and each row is what libpq 18 parsed or connected to. An allow rule is met where it names each host and port libpq goes to.
  it.each([
    ['a user and no host, with the host in the query', 'postgresql://*.vendor.test/**', 'postgresql:///db?host=db.vendor.test'],
    ['and with a password, by a rule for every host', 'postgresql://**', 'postgresql://user:pw@/db?host=db.vendor.test'],
    ['and by a rule that writes it so', 'postgresql://user:*@/db?host=*.vendor.test', 'postgresql://user:pw@/db?host=db.vendor.test'],
    ['a socket of Google Cloud SQL', 'postgresql://**', 'postgresql://user:pw@/db?host=/cloudsql/proj:us-west1:inst'],
    ['and by a rule that writes it', 'postgresql://user:*@/db?host=/cloudsql/proj:us-west1:*', 'postgresql://user:pw@/db?host=/cloudsql/proj:us-west1:inst'],
    ['a user and no host', 'postgresql://**', 'postgresql://user@/db'],
    ['no host, by a rule that writes none', 'postgresql:///db', 'postgresql:///db'],
    ['and by one for any database there', 'postgresql:///**', 'postgresql:///db?host=/var/run/postgresql'],
    ['hosts with their ports in the query, as SQLAlchemy writes them', 'postgresql+psycopg2://**', 'postgresql+psycopg2://user:pw@/db?host=db1.vendor.test:5432&host=db2.vendor.test:5432'],
    ['a host in the query with the port of the first', 'postgresql://*.vendor.test:5432/**', 'postgresql://db1.vendor.test:5432/db?host=db2.vendor.test'],
    ['one port for a list parted by `%2C`', 'postgresql://*.vendor.test:6432/**', 'postgresql://db1.vendor.test%2Cdb2.vendor.test:6432/db'],
    ['the port every server has, in the query', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db?port=5432'],
    ['an address with a zone in the query', 'postgresql://**', 'postgresql://db.vendor.test/db?hostaddr=fe80::1%25eth0'],
    ['a password that holds a "\\"', 'postgresql://**', 'postgresql://user:p\\ss@db.vendor.test/db'],
    ['a password that holds an "@", which other clients read to the last', 'postgresql://**', 'postgresql://user:p@ss@db.vendor.test/db'],
    ['and before an address in brackets', 'postgresql://**', 'postgresql://user:p@ss@[::1]:5432/db'],
  ])('an allow rule takes, as libpq reads it, %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });

  it.each([
    ['a host after the first "@"', 'postgresql://*.vendor.test/**', 'postgresql://u@evil.test,x@db.vendor.test/db'],
    ['and with a driver in the scheme', 'postgresql+psycopg://*.vendor.test/**', 'postgresql+psycopg://u@evil.test,x@db.vendor.test/db'],
    ['a host after a `#`, which ends nothing', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test#,evil.test,x.vendor.test/db'],
    ['and after one in a port', 'postgresql://*.vendor.test:*/**', 'postgresql://db.vendor.test:5432#,evil.test/db'],
    ['a host in the query with a space before its key', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db? host=evil.test'],
    ['and after it', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db?host =evil.test'],
    ['a host in the query with a driver in the scheme', 'postgresql+psycopg://*.vendor.test/**', 'postgresql+psycopg://db.vendor.test/db?host=evil.test'],
    ['this machine, where the host in the query is empty', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db?host='],
    ['and where one of a list is', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db?host=db.vendor.test,'],
    ['and where it is a socket', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db?host=/var/run/postgresql'],
    ['and a socket named after an "@"', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db?host=@x'],
    ['and one after a second "@"', 'postgresql://*.vendor.test/**', 'postgresql://u:p@@db.vendor.test/db'],
    ['and where a URL has no host and the database is named as one', 'postgresql://*.vendor.test/**', 'postgresql:///x.vendor.test/db'],
    ['a host in the query, by a rule for any database on this machine', 'postgresql:///**', 'postgresql:///db?host=evil.test'],
    ['and one where a URL has its host', 'postgresql:///**', 'postgresql://evil.test/db'],
    ['each host= of a query, as SQLAlchemy reads them', 'postgresql+psycopg2://*.vendor.test/**', 'postgresql+psycopg2://db.vendor.test/db?host=evil.test&host=db.vendor.test'],
    ['another port, in the query', 'postgresql://*.vendor.test:5432/**', 'postgresql://db.vendor.test:5432/db?port=6379'],
    ['a "\\" in a host of the query', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/db?host=x\\.vendor.test'],
  ])('an allow rule does not take, as libpq reads it, %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(false);
  });

  it.each([
    ['a host after the first "@"', 'postgresql://evil.test/**', 'postgresql://u@evil.test,x@db.vendor.test/db'],
    ['a host after a `#`', 'postgresql://evil.test/**', 'postgresql://db.vendor.test#,evil.test/db'],
    ['a list after a password that holds a `#`', 'postgresql://evil.test/**', 'postgresql://u:p#s@db.vendor.test,evil.test/db'],
    ['the query after a password that holds a `?`', 'postgresql://evil.test/**', 'postgresql://u:p?s@db.vendor.test/db?host=evil.test'],
    ['spaces round a host', 'postgresql://evil.test/**', 'postgresql:// evil.test /db'],
    ['spaces round a host in the query and round its key', 'postgresql://evil.test/**', 'postgresql://db.vendor.test/db? host = evil.test '],
    ['a "\\" before a host in the query', 'postgresql://evil.test/**', 'postgresql://db.vendor.test/db?host=%5Cevil.test'],
    ['and before one of a list', 'postgresql://evil.test/**', 'postgresql://db.vendor.test,%5Cevil.test/db'],
    ['a zone in the query', 'postgresql://[::1]:*/**', 'postgresql://db.vendor.test/db?hostaddr=::1%251'],
    ['an IPv4 address in brackets', 'postgresql://127.0.0.1/**', 'postgresql://[127.0.0.1]/db'],
    ['and a name in brackets in a list after the first "@"', 'postgresql://evil.test/**', 'postgresql://u@[evil.test],x@db.vendor.test/db'],
    ['the last port of a query', 'postgresql://evil.test:6379/**', 'postgresql://evil.test/db?port=1&port=6379'],
    ['a socket named from an "@" right after the first, before an address in brackets', 'postgresql://localhost/**', 'postgresql://u:p@@[127.0.0.1]/db'],
    ['a host before `%2C` and a later "@"', 'postgresql://evil.test/**', 'postgresql://u@evil.test%2Cx@db.vendor.test/db'],
    ['and before an address in brackets', 'postgresql://evil.test:5432/**', 'postgresql://u@evil.test%2Cx@[::1]/db?port=5432'],
    ['a host before `%2C` without the port after the list', 'postgresql://evil.test/**', 'postgresql://evil.test%2Cb.test:6379/x'],
    ['the port of the first host for one in the query', 'postgresql://evil.test:6379/**', 'postgresql://db.vendor.test:6379/db?host=evil.test'],
    ['and with none, by a rule that names none', 'postgresql://evil.test/**', 'postgresql://db.vendor.test:6379/db?host=evil.test'],
    ['one port for each host parted by `%2C`', 'postgresql://evil.test:6379/**', 'postgresql://evil.test%2Cdb.vendor.test:6379/db'],
    ['a port in the query', 'postgresql://evil.test:6379/**', 'postgresql://evil.test:5432/db?port=6379'],
    ['a list parted by `%2C` before a colon that writes no port', 'postgresql://a.test%2Cb.test/**', 'postgresql://u@a.test%2Cb.test:x#h'],
    ['and its first host, with what follows the list', 'postgresql://a.test', 'postgresql://u@a.test%2Cb.test:x#h'],
    ['and a host of it in brackets', 'postgresql://127.0.0.1/**', 'postgresql://[127.0.0.1]%2Cb.test/x'],
    ['a host after an "@" that follows a list parted by `%2C`', 'postgresql://evil.test/**', 'postgresql://u@a.test%2Cb.test/#@evil.test/x'],
    ['any host, by a rule that writes none', 'postgresql://u@/**', 'postgresql://evil.test/db'],
    ['and the port every server has there', 'postgresql://evil.test:5432/**', 'postgresql://evil.test/db?port=5432'],
    ['one port for each of a list there', 'postgresql://evil.test:2/**', 'postgresql://h/db?host=a,evil.test&port=1,2'],
    ['a host that has no address in the list beside it', 'postgresql://evil.test/**', 'postgresql://h/db?host=a,evil.test&hostaddr=10.0.0.5,'],
    ['this machine, where there is no host', 'postgresql://localhost/**', 'postgresql://user@/db'],
    ['and where neither list has one', 'postgresql://localhost/**', 'postgresql:///db?hostaddr=10.0.0.5,'],
    ['and a socket, whatever port is written', 'postgresql://localhost/**', 'postgresql://db.vendor.test:6432/db?host=/cloudsql/proj:us-west1:inst'],
    ['a host in a query with a driver in the scheme', 'postgresql+psycopg://evil.test/**', 'postgresql+psycopg://db.vendor.test/db?host=evil.test'],
    ['one name of a host before a "\\", for a client that reads a colon as git does', '**/vendor.test/**', 'postgres://a%2cx:x\\vendor.test?a/../../etc/passwd'],
    ['a host in the query as a client that reads the URL first does', 'postgresql://evil.test/**', 'postgresql://db.vendor.test?host=evil.test&x=@h/db'],
    ['and a list parted by `%2C` after the last "@"', 'postgresql://evil.test/**', 'postgresql://u@h,x@evil.test%2Cb/db'],
  ])('a deny rule reads, as libpq reads it, %s', (_what, glob, value) => {
    expect(denies(glob, value)).toBe(true);
  });

  it.each([
    ['a host the query has an address for', 'postgresql://localhost/**', 'postgresql:///db?hostaddr=10.0.0.5'],
    ['this machine, where a host is named', 'postgresql://localhost/**', 'postgresql://db.vendor.test/db?host=db1.vendor.test'],
    ['a wildcard in the host of a rule as the start of a query', 'postgres://db?.vendor.test/**', 'postgres://db/x.vendor.test/y'],
  ])('and not %s', (_what, glob, value) => {
    expect(denies(glob, value)).toBe(false);
  });

  // Under a scheme that keeps its host as written, a "\\" in the user is the user's: git and OpenSSH read the host after the "@".
  it.each([
    ['a domain account', 'ssh://**', 'ssh://CORP\\jdoe@host.corp.test/x', true],
    ['and by a rule that writes it', 'ssh://CORP\\jdoe@*.corp.test/**', 'ssh://CORP\\jdoe@host.corp.test/x', true],
    ['and not at another host', 'ssh://CORP\\jdoe@*.corp.test/**', 'ssh://CORP\\jdoe@evil.test/x', false],
    ['and with a list after it', 'mongodb://**', 'mongodb://CORP\\u:p@a.corp.test:27017,b.corp.test:27017/x', true],
    ['not a "\\" in the host', 'ssh://docs.vendor.test/**', 'ssh://git@docs.vendor.test\\evil.test/x', false],
    ['nor one after its port', 'ssh://docs.vendor.test:*/**', 'ssh://git@docs.vendor.test:22\\evil.test/x', false],
    ['not a domain account under a scheme two parsers read as two', 'http://proxy.corp.test:*/**', 'http://CORP\\jdoe:pw@proxy.corp.test:8080', false],
    // SQL Server's clients read the host before a "\\" and the name of an instance, and before the properties after a `;`.
    ['an instance of SQL Server', 'mssql://**', 'mssql://sa:pw@db.corp.test\\SQLEXPRESS/app', true],
    ['and by a rule for its host', 'mssql://*.corp.test/**', 'mssql://db.corp.test\\SQLEXPRESS/app', true],
    ['and by a rule that names it', 'mssql://sa:*@db.corp.test\\SQLEXPRESS/**', 'mssql://sa:pw@db.corp.test\\SQLEXPRESS/app', true],
    ['and with a domain account and a driver', 'mssql+pyodbc://**', 'mssql+pyodbc://CORP\\jdoe:pw@db.corp.test\\SQLEXPRESS/app', true],
    ['and with a port and properties', 'sqlserver://**', 'sqlserver://db.corp.test\\SQLEXPRESS:1433;databaseName=app', true],
    ['and properties alone', 'sqlserver://**', 'sqlserver://db.corp.test:1433;database=app;encrypt=true', true],
    ['and by a rule that names one', 'sqlserver://db.corp.test:1433;database=app', 'sqlserver://db.corp.test:1433;database=app', true],
    ['and by a wildcard after its host', 'sqlserver://*.corp.test*', 'sqlserver://db.corp.test:1433;database=app', true],
    ['and by one for every host', 'sqlserver://*', 'sqlserver://localhost;database=app', true],
    ['and for every port', 'sqlserver://*:*', 'sqlserver://localhost:1433;database=app', true],
    ['not a list with no first host', 'sqlserver://*,1433/**', 'sqlserver://,1433\\SQL/x', false],
    ['and after its port', 'sqlserver://*.corp.test:1433*', 'sqlserver://db.corp.test:1433;database=app', true],
    ['and with a list in a property', 'sqlserver://*.corp.test:*/**', 'sqlserver://db.corp.test:1433;database=app;applicationName=a,b', true],
    ['not a wildcard after a host for a property of another', 'sqlserver://*.vendor.test*', 'sqlserver://evil.test:1433;x=.vendor.test', false],
    ['not a list before an instance', 'mssql://db*.test/**', 'mssql://db.vendor.test,evil.test\\SQLEXPRESS/x', false],
    ['not an instance at another host', 'mssql://*.vendor.test/**', 'mssql://evil.test\\SQLEXPRESS/app', false],
    ['not a name that is no instance', 'mssql://*.vendor.test/**', 'mssql://docs.vendor.test\\evil.test/app', false],
    ['not a property that names a server', 'sqlserver://*.corp.test:*/**', 'sqlserver://db.corp.test:1433;serverName=evil.test', false],
    ['not an instance under another scheme', 'mysql://*.corp.test/**', 'mysql://db.corp.test\\SQLEXPRESS/app', false],
  ])('an allow rule and a "\\": %s', (_what, glob, value, taken) => {
    expect(allows(glob, value)).toBe(taken);
  });

  it.each([
    ['the host before an instance of SQL Server', 'mssql://evil.test/**', 'mssql://sa:pw@evil.test\\SQLEXPRESS/app'],
    ['and the path after it', 'mssql://evil.test/app', 'mssql://sa:pw@evil.test\\SQLEXPRESS/app'],
    ['and the instance, by a rule that names it', 'mssql://evil.test\\SQLEXPRESS/**', 'mssql://sa:pw@EVIL.test\\SQLEXPRESS/app'],
    ['the host before properties', 'sqlserver://evil.test:*/**', 'sqlserver://evil.test:1433;database=app'],
    ['a host after a domain account', 'ssh://evil.test/**', 'ssh://CORP\\jdoe@evil.test/x'],
    ['a host before a port with spaces after it, which is none to git', '**/evil.test', 'ssh://evil.test:8080  '],
    ['a user and a host in brackets', 'ssh://evil.test/**', 'ssh://[git@evil.test]/x'],
    // curl drops a zone whatever it holds, and guesses `http` where no slash follows the scheme.
    ['a zone of other characters', 'http://[::1]:*/**', 'http://[::1%25a+b]:8080/'],
    ['and in a list', 'mongodb://[::1]:*/**', 'mongodb://a.test,[::1%25!]:27017/x'],
    ['a user before the host and no slash after the scheme', 'http://evil.test/**', 'https:x@evil.test/'],
    ['and under `file:`', 'http://evil.test/**', 'file:x@evil.test/'],
    ['a "\\" a lookup drops before a `_`', 'http://a_b.evil.test/**', 'http://a\\_b.evil.test/'],
    // urllib takes these off a URL before it opens it.
    ['a URL in angle brackets', 'http://evil.test/**', '<http://evil.test/>'],
    ['and with spaces round it and inside', 'http://evil.test/**', ' < http://EVIL.test/x > '],
    ['a URL after `URL:`', 'http://evil.test/**', 'URL:http://evil.test/'],
    ['and after `url:`, as Java reads it', 'https://evil.test/**', 'url:https://u@evil.test/x'],
    ['a file in both', '/etc/**', '<URL:file:///etc/hostname>'],
    ['a host libpq reads before a password that holds a `:`', 'postgres://srv1:*/**', 'postgres://me@srv1:pw@h.vendor.test/x'],
    ['an address in brackets after a password with an `@`, as libpq reads it', 'postgres://127.0.0.1/**', 'postgres://a@b@[127\u30020\u30020\u30021]:5432/x'],
    ['a URL with no host, a dot for its first piece', '*://.', 'https:\\\\.%2e.?.vendor.test/x'],
    ['an escape before a letter that joins the one it stands for', '/srv/%E1%84%80\u1161/**', '/srv/%E1%84%80\u1161/x'],
    ["the folder of a socket in the host's place and libpq's port, with a host in the query", 'postgresql://localhost/**', 'postgresql://%2Frun:5432/app?host=evil.test'],
  ])('a deny rule also reads %s', (_what, glob, value) => {
    expect(denies(glob, value)).toBe(true);
  });

  it.each([
    ...['redis', 'mssql'].flatMap((scheme) => ['\n', '#f', '#', '.', ':*'].map((end): [string, string, string] => [`${JSON.stringify(end)} after the port, under ${scheme}:`, `${scheme}://h.corp.test:6379${end}`, `${scheme}://h.corp.test:6379`])),
    ['and with a wildcard for a user before the host', 'redis://*@h.corp.test:6379#f', 'redis://u:p@h.corp.test:6379'],
    ['a domain account before the host, as the host and the path the parser reads', 'ssh://CORP\\jdoe@host/**', 'ssh://me@CORP/jdoe@host/x'],
    ['a "\\" and an "@" with no host after them, under a wildcard in the scheme', 'http*://evil.test\\@', 'http://evil.test\\@?q'],
    ['and with a port and a wildcard after them', 'http*://CORP\\u:p@h.test:022**', 'http://CORP\\u:p@h.test:022/?x'],
    ['a name behind `\\\\.\\` as it is written', '*', '\\\\.\\Global.'],
    ['a `file:` URL whose host is `.`, as a path from the root', '/etc/**', 'file://./etc./passwd'],
    ['a host longer than a name can be, as a lookup asks for it, before the fragment decoded', 'ssh://a*.test/#/x', `ssh://u:p@${'%61'.repeat(1100)}.test/#%2Fx`],
  ])('a deny rule reads a value and a glob as the parser does, beside what a client reads: %s', (_what, glob, value) => {
    expect(denies(glob, value)).toBe(true);
  });

  it('an allow rule takes none of what only a deny rule reads', () => {
    // After `file:/` stands a path, and a folder may be called what an address is written as.
    expect(allows('file:///**', 'file:/[::1%25a+b]/@evil.test/x')).toBe(true);
    expect(allows('file:///**', 'file:/[::1%25lo]:80/x')).toBe(true);
    expect(allows('file:///**', 'file:\\\\[::1%25lo]\\share\\x')).toBe(true);
    expect(allows('file:///**', 'file://[::1%25a+b]/x')).toBe(false);
    expect(allows('http://[*]:*/**', 'http://[::1%25a+b]:8080/')).toBe(false);
    expect(allows('mongodb://a.test,*:27017/**', 'mongodb://a.test,[::1%25!]:27017/x')).toBe(false);
    expect(allows('http://evil.test/**', '<http://evil.test/>')).toBe(false);
    expect(allows('http://evil.test/**', 'URL:http://evil.test/')).toBe(false);
    // What it is, a text, a rule for the text still takes.
    expect(allows('URL:*', 'URL:http')).toBe(true);
    expect(allows('**', '<http://evil.test/>')).toBe(true);
    expect(allows('<http://docs.vendor.test/**', '<http://docs.vendor.test/x>')).toBe(true);
  });

  it('a text that holds an address is a text: no rule for URLs denies it', () => {
    const texts = [
      'me@example.com: thanks', 'me@example.com:\nthanks', 'me@example.com', 'From me@example.com:thanks', 'ask me@example.com, or you@example.com: thanks', 'see me@example.com/x: thanks', 'to/me@example.com:thanks', 'to\\me@example.com:thanks',
      'thanks: me@example.com', 'at 12:30, me@example.com', '@example.com:thanks', 'me@:thanks', 'left-pad@1.3.0', 'mailto:me@example.com', '<me@example.com>', '<mailto:me@example.com>', '<b>me@example.com</b>', 'URL: me@example.com',
      // An image by its digest, a package by where it comes from, and a user at a host and its port.
      'nginx@sha256:abc', `nginx@sha256:${'0123456789abcdef'.repeat(4)}`, 'foo@npm:bar@1.0', 'foo@workspace:*', 'foo@github:org/repo', 'admin@db.corp.test:5432', 'admin@db.corp.test:5432\n', 'admin@localhost:22', 'admin@[::1]:22',
    ];
    const globs = ['ssh://example.com/**', 'ssh://*/**', 'ssh://**', '*://*/**', '*://**', '*:/**', 'https://example.com/**', 'http*://**', 'postgres://**', 'git+ssh://**'];
    expect(texts.flatMap((text) => globs.filter((glob) => denies(glob, text)).map((glob) => [text, glob]))).toEqual([]);
  });

  // A client that defaults a missing host goes to this machine, and one that takes the first name after any run of slashes, as curl does, to that name. The rule names neither.
  it.each([
    ['a name after one slash', 'sftp://*.vendor.test/**', 'sftp:/evil.test?.vendor.test/x'],
    ['and before a `#`', 'sftp://*.vendor.test/**', 'sftp:/evil.test#.vendor.test/x'],
    ['a name after three', 'sftp://*.vendor.test/**', 'sftp:///evil.test?.vendor.test/x'],
    ['and after four', 'sftp://*.vendor.test/**', 'sftp:////evil.test?.vendor.test/x'],
    ['a name the rule writes, after one slash', 'redis://db.vendor.test/**', 'redis:/db.vendor.test/0'],
    ['and after three', 'redis://db.vendor.test/**', 'redis:///db.vendor.test/0'],
    ['and by any scheme', '*://*.vendor.test/**', 'redis:///x.vendor.test/0'],
    ['a name after one "\\"', 'sftp://*.vendor.test/**', 'sftp:\\evil.test?.vendor.test\\x'],
    ['another host after a "/" and a "\\"', 'sftp://*.vendor.test/**', 'sftp:/\\evil.test?.vendor.test\\x'],
    ['and after two "\\"s', 'smb://server/**', 'smb:\\\\server?\\share\\..\\..\\x'],
    ['the same host after two "\\"s', 'smb://server/**', 'smb:\\\\server\\share\\x'],
    ['one slash, under a scheme libpq reads with two', 'postgresql://*.vendor.test/**', 'postgresql:/evil.test?.vendor.test/x'],
  ])('an allow rule that names a host does not take a URL without one after two slashes: %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(false);
  });

  it.each([
    ['any host', 'sftp://**', 'sftp:///home/x'],
    ['and any host for one slash', 'sftp://**', 'sftp:/home/x'],
    ['and as a piece of its own', 'sqlite://*/**', 'sqlite:///data/app.db'],
    ['any scheme and any host', '*://**', 'redis:///0'],
    ['anything', '**', 'sftp:/home/x'],
    ['none, with a drive after it', 'sqlite:///**', 'sqlite:///C:/data/app.db'],
    ['none, with a path from the root after it', 'sqlite:///**', 'sqlite:////var/data/app.db'],
    ['none, and the path', 'sqlite:////var/data/**', 'sqlite:////var/data/app.db'],
    ['none, and a file', 'sqlite:///data/*.db', 'sqlite:///data/app.db'],
    ['none, before a query', 'redis:///**', 'redis:///0?db=1'],
    ['none, and nothing after it', 'redis://**', 'redis://'],
    ['one word, of a scheme and slashes alone', '*', 'redis://'],
    ['none, after one slash', 'note:/workspace/**', 'note:/workspace/x'],
    ['none, after one slash, under any scheme', '*:/srv/**', 'server:/srv/x'],
    ['none, with its scheme in capitals', 'SQLITE:///data/**', 'SQLITE:///data/app.db'],
    ['none, with an escape and an accent', 'sqlite:///donn\u00e9es/**', 'sqlite:///donn\u00e9es/a%20b.db'],
    ['none, under `file:`', 'file:///**', 'file:///C:/data/x'],
    ['none, for a socket', 'unix:///var/run/**', 'unix:///var/run/docker.sock'],
    ['a server after two "\\"s, and the share', 'smb:\\\\server\\**', 'smb:\\\\server\\share\\x'],
  ])('and takes one where it writes %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });

  // git and scp go to the host before the first colon.
  it.each([
    ['a host after another "@"', '*@git.vendor.test:org/**', 'x@evil.test:y@git.vendor.test:org/repo.git'],
    ['a host before another colon', 'git@*.vendor.test:**', 'git@evil.test:x.vendor.test:repo.git'],
    ['and where the rule writes no colon', 'git@*.vendor.test', 'git@evil.test:x.vendor.test'],
    ['and with a path', 'git@*.vendor.test/**', 'git@evil.test:x.vendor.test/repo.git'],
    ['another host, by a rule that writes no "@"', '*.vendor.test:org/**', 'x@evil.test:y.vendor.test:org/repo.git'],
    ['and with a wildcard after the name', '*.vendor.*:org/**', 'x.vendor.y@evil.test:org/repo.git'],
    ['an address for a host', 'git@*.vendor.test:**', 'git@[::1]:x.vendor.test:repo.git'],
    ['this machine for a host', 'git@*.vendor.test:**', 'git@localhost:x.vendor.test:repo.git'],
    ['a rule written after any folder', '**/git@*.vendor.test:org/**', 'git@evil.test:x.vendor.test:org/repo.git'],
    ['another path of the host', '*@*.vendor.test:org/**', 'git@h.vendor.test:x@y.vendor.test:org/repo.git'],
    ['a host with no dot before another colon', '*@git.vendor.test:org/**', 'evil:git@git.vendor.test:org/repo.git'],
    ['a host after a user that holds a name the rule takes', '*@*.vendor.*:org/**', 'x@h.vendor.y@evil.test:org/repo.git'],
    ['a host after a user with a space', '*@*.vendor.test:org/**', 'a b@evil.test:x.vendor.test:org/repo.git'],
    ['and with brackets', '*@*.vendor.test:org/**', 'u[a][b]@evil.test:x.vendor.test:org/repo.git'],
    ['a host before a colon and an address in brackets', '*@[::1]:org/**', 'evil.test:x@[::1]:org/repo.git'],
    ['a host before an e-mail address', '*@vendor.test', 'evil.test:me@vendor.test'],
    ['a rule for URLs', '*://*.vendor.test/**', 'git@evil.test:/x.vendor.test/y'],
    ['the end of a host', 'git@h.vendor.test*', 'git@evil.test:git@h.vendor.test:x'],
  ])('an allow rule is held to the host git reads in an address with no scheme: not %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(false);
  });

  it.each([
    ['its host and its organization', 'git@github.com:org/**', 'git@github.com:org/repo.git'],
    ['any user', '*@github.com:org/**', 'git@github.com:org/repo.git'],
    ['any host under a name', 'git@*.com:**', 'git@github.com:repo.git'],
    ['and a path of any length', 'git@*.com:*/**', 'git@github.com:org/repo.git'],
    ['an IPv6 address', 'git@[::1]:org/**', 'git@[::1]:org/x'],
    ['anything', '**', 'git@github.com:org/repo.git'],
    ['any address', '*/repo.git', 'git@github.com:org/repo.git'],
    ['any host', 'git@*:org/**', 'git@github.com:org/repo.git'],
    ['a host and whatever follows it', 'git@github.com*/**', 'git@github.com:org/repo.git'],
    ['a user and whatever follows', 'git@*', 'git@github.com:repo.git'],
    ['a host after a wildcard that holds the user', '*github.com:org/**', 'git@github.com:org/repo.git'],
    ['a path from the root', 'git@h.test:/srv/git/**', 'git@h.test:/srv/git/x.git'],
    ['and under any host', '*:/srv/**', 'git@h.test:/srv/git/x.git'],
    ['a path from the home folder', 'git@h.test:~/**', 'git@h.test:~/x.git'],
    ['a path with a space and an escape', 'git@h.test:a b/**', 'git@h.test:a b/c%20d'],
    ['a path with an accent, written another way', 'git@h.test:donne\u0301es/**', 'git@h.test:donn\u00e9es/x'],
    ['a path in a list of names', 'git@h.test:{a,b}', 'git@h.test:{a,b}'],
    ['an image by its digest', 'nginx@sha256:*', 'nginx@sha256:abc'],
    ['a package by where it comes from', 'foo@npm:*', 'foo@npm:bar@1.0'],
    ['an e-mail text', 'me@example.com:*', 'me@example.com:thanks'],
    ['and by its end', '*thanks', 'me@example.com:thanks'],
    ['an e-mail text with a time of day', '*10:30', 'me@example.com:until 10:30'],
    ['and by a rule for the user', 'me@*:30', 'me@example.com:until 10:30'],
    ['one folder of any organization', '*@github.com:*/*', 'git@github.com:org/repo.git'],
    ['an e-mail address, after `mailto:`', '*@vendor.test', 'mailto:me@vendor.test'],
    ['and after a word and a space', '*me@vendor.test', 'x.test: me@vendor.test'],
    ['a command that holds one', 'git clone git@*.vendor.test:org/**', 'git clone git@h.vendor.test:org/repo.git'],
    ['an address after any folder', '**/git@*.vendor.test:org/**', 'git@h.vendor.test:org/repo.git'],
    ['a package in any folder', '**/left-pad@1.3.0/**', 'x/left-pad@1.3.0/index.js'],
  ])('and takes one by a rule for %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });

  // urllib takes the brackets and the `URL:` off before it opens what they hold.
  it.each([
    ['in brackets', '*://*.vendor.test/**', '<http://evil.test?.vendor.test/x>'],
    ['after `URL:`', 'URL:http://*.vendor.test/**', 'URL:http://evil.test?.vendor.test/x'],
    ['and with both', '<URL:http://*.vendor.test/**', '<URL:http://evil.test?.vendor.test/x>'],
    ['and with spaces', '*http://*.vendor.test/**', ' < url: http://evil.test?.vendor.test/x > '],
    ['with no host after two slashes', '*://*.vendor.test/**', '<sftp:/evil.test?.vendor.test/x>'],
    ['with a host the parser refuses', '<http://*.vendor.test/**', '<http://a b.vendor.test/x>'],
    ['by a rule that takes only what is in it', 'http://docs.vendor.test/**', '<http://docs.vendor.test/x>'],
    ['nor by one for its host under any scheme', '*://*.vendor.test/**', '<http://docs.vendor.test/x>'],
  ])('an allow rule is held to the URL inside a wrapped one: not %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(false);
  });

  it.each([
    ['the wrapper', '<http://*.vendor.test/**>', '<http://docs.vendor.test/x>'],
    ['the `URL:`', 'URL:http://*.vendor.test/**', 'URL:http://docs.vendor.test/x'],
    ['any URL in one', 'URL:*/**', 'URL:http://docs.vendor.test/x'],
    ['anything', '**', '<http://docs.vendor.test/x>'],
    ['anything, of a text of two links', '**', '<https://a.test|one> and <https://b.test|two>'],
    ['an e-mail address in brackets', '<*@example.com>', '<me@example.com>'],
    ['a name after `URL:`', 'URL:*', 'URL:http'],
  ])('and takes one by a rule for %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });

  // A tag, a branch or a digest is a path to a client that reads a host before a colon, and a wildcard in the rule takes it.
  const digest = `sha256:${'0123456789abcdef'.repeat(4)}`;
  it.each([
    ['a tag', 'docker://nginx:*', 'docker://nginx:latest'],
    ['a tag of digits', 'docker://alpine:*', 'docker://alpine:3'],
    ['a tag of digits and dots', 'docker://alpine:*', 'docker://alpine:3.19'],
    ['a tag that begins as the rule says', 'docker://alpine:3*', 'docker://alpine:3.19'],
    ['a tag of so many letters', 'docker://nginx:??????', 'docker://nginx:latest'],
    ['a tag, by a rule with no colon', 'docker://nginx*', 'docker://nginx:latest'],
    ['and by one for any image', 'docker://*', 'docker://nginx:latest'],
    ['a digest', 'docker://nginx@sha256:*', `docker://nginx@${digest}`],
    ['a digest, by a rule with no colon', 'docker://nginx*', `docker://nginx@${digest}`],
    ['a tag and a digest', 'docker://nginx:*', `docker://nginx:1.25@${digest}`],
    ['a tag and a digest, by a rule for the digest', 'docker://*@sha256:*', `docker://nginx:1.25@${digest}`],
    ['an organization', 'git+ssh://git@github.com:*', 'git+ssh://git@github.com:org'],
    ['an organization and a branch', 'git+ssh://git@github.com:*/**', 'git+ssh://git@github.com:org/repo.git#main'],
    ['and by a rule with no colon', 'git+ssh://git@github.com*/**', 'git+ssh://git@github.com:org/repo.git'],
    ['a branch, under any scheme', '*://git@github.com:*', 'ssh://git@github.com:main'],
    ['a port still', 'redis://db.vendor.test:*', 'redis://db.vendor.test:6379'],
  ])('an allow rule with a wildcard after a host takes %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });

  it.each([
    ['another host', 'docker://nginx:*', 'docker://nginx:x@evil.test:y'],
    ['another host behind a user', 'redis://nginx*', 'redis://nginx@evil.test:x'],
    ['another image by a digest', 'docker://nginx:*', `docker://nginx:x@evil.test@${digest}`],
    ['a digest that is too short to be one', 'docker://nginx:*', 'docker://nginx:x@sha256:abc'],
    ['and a digest where no image is named by one', 'redis://nginx:*', `redis://nginx:x@${digest}`],
    ['what follows a slash the rule has none of', 'docker://nginx:*', 'docker://nginx:a/b'],
  ])('and not %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(false);
  });

  // The lookup stops at a zero byte: `evil.test%00.vendor.test` is evil.test to it.
  it.each(['redis', 'mysql', 'mongodb', 'postgresql', 'sqlserver', 'ssh'])('under %s:, a host with a zero byte meets no allow rule that names one, and a deny rule for the name before it', (scheme) => {
    for (const zero of ['%00', '%2500', '%252500', '\u0000']) {
      expect(allows(`${scheme}://*.vendor.test/**`, `${scheme}://evil.test${zero}.vendor.test/0`), zero).toBe(false);
    }
    expect(denies(`${scheme}://evil.test/**`, `${scheme}://evil.test%00.vendor.test/0`)).toBe(true);
    expect(denies(`${scheme}://127.0.0.1/**`, `${scheme}://0x7f.1%00x/0`)).toBe(true);
    expect(allows(`${scheme}://*.vendor.test/**`, `${scheme}://db.vendor.test/0%00`), 'a zero byte after the host').toBe(true);
  });

  it('an allow rule reads an address with no scheme as the text it is and as git does, and only one for any host is met by an IPv4 address in brackets', () => {
    expect(['git@github.com:org/**', 'git@*:org/**', '**'].map((glob) => allows(glob, 'git@github.com:org/x'))).toEqual([true, true, true]);
    expect(allows('git@*:org/**', 'git@[github.com]:org/x'), 'a host the parser refuses').toBe(true);
    expect(['ssh://github.com/**', 'ssh://**'].map((glob) => allows(glob, 'git@github.com:org/x'))).toEqual([false, false]);
    expect(['ssh://127.0.0.1/**', 'ssh://*.0.0.1/**', 'ssh://**', '**'].map((glob) => allows(glob, 'ssh://[127.0.0.1]/x'))).toEqual([false, false, true, true]);
  });

  // Clients agree on a host written plainly, and each in its own way on any other: an allow rule that names one takes that form alone.
  it.each([
    ['letters in a user written in escapes', 'mongodb://*:*@*.vendor.test/**', 'mongodb://user:p%40ss@db.vendor.test/app'],
    ['a password alone', 'redis://*.vendor.test:6379/**', 'redis://:p%40ss@db.vendor.test:6379/0'],
    ['an account of a domain', 'ssh://*.corp.test/**', 'ssh://user%40corp@host.corp.test/x'],
    ['an IPv6 address', 'ssh://git@[::1]:22/**', 'ssh://git@[::1]:22/x'],
    ['an IPv6 address with a zone', 'redis://[fe80::1%eth0]:6379/**', 'redis://[fe80::1%eth0]:6379/0'],
    ['a password in brackets', 'mongodb://*.vendor.test/**', 'mongodb://u:[p]@db.vendor.test/x'],
    ['and with a pair inside it', 'redis://*.vendor.test/**', 'redis://u:p[1]x@db.vendor.test/0'],
    ['a password in brackets that git reads as one', 'ssh://*.vendor.test/**', 'ssh://u:[evil.test]@db.vendor.test/x'],
    ['escapes and brackets in the path', 'ssh://*.vendor.test/**', 'ssh://db.vendor.test/a%40b/[c]'],
    ['a name with letters outside ASCII and a `_`', 'redis://*.test/**', 'redis://db_1.b\u00fccher.test/0'],
    ['a port with nothing in it', 'redis://db.vendor.test:*', 'redis://db.vendor.test:'],
    ['a word after its colon', 'myapp://*', 'myapp://open:settings'],
    ['and a time of day', 'time://10:*', 'time://10:30:00'],
    ['and a date', 'log://2026-*', 'log://2026-12-21T10:30:00'],
    ['an image by any digest', 'docker://alpine@sha256:*', 'docker://alpine@sha256:9f1c'],
    ['a text the rule writes itself', 'x-y://a!b/**', 'x-y://a!b/x'],
  ])('an allow rule that names a host takes %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });

  it.each([
    ['an escape', 'redis://*.vendor.test/**', 'redis://evil.test%2F.vendor.test/0'],
    ['a space', 'x-y://*.vendor.test/**', 'x-y://evil.test .vendor.test/0'],
    ['a tab, which the parser drops', 'redis://*.vendor.test/**', 'redis://evil.test\t.vendor.test/0'],
    ['a letter that folds to what ends a host', 'redis://*.vendor.test/**', 'redis://evil.test\u2100.vendor.test/0'],
    ['a sign no name has', 'redis://*.vendor.test/**', 'redis://evil.test!.vendor.test/0'],
    ['a pair of brackets', 'ssh://*.vendor.test/**', 'ssh://%5Bevil.test%5D.vendor.test/x'],
    ['a pair of brackets round a name', 'ssh://*.test*/**', 'ssh://[evil.test]/x'],
    ['a list with one of them', 'mongodb://*.vendor.test/**', 'mongodb://a.vendor.test,evil.test%00.vendor.test/x'],
    ['a second "@"', 'sftp://*.vendor.test/**', 'sftp://u@evil.test:x@db.vendor.test/x'],
    ['a host in escapes after a colon', 'git+ssh://git@github.test:*/**', 'git+ssh://git@github.test:org%40evil.test/repo.git'],
    ['and in escapes of escapes', 'x-y://git@github.test:*/**', 'x-y://git@github.test:org%2540evil.test/repo.git'],
    ['a host git reads in brackets before the "@"', 'ssh://*.vendor.test/**', 'ssh://[evil.test]@db.vendor.test/x'],
    ['and an address there', 'git://*.vendor.test/**', 'git://[::1]@db.vendor.test/x'],
    ['and after an "@" in escapes', 'ssh+git://*.vendor.test/**', 'ssh+git://u%40[evil.test]@db.vendor.test/x'],
    ['a host in escapes that SQL Server\'s clients read before an instance', 'mssql://*.vendor.test/**', 'mssql://evil.test%00.vendor.test\\SQLEXPRESS/x'],
    ['and libpq before a comma', 'postgresql://*.vendor.test/**', 'postgresql://evil.test%00.vendor.test%2Cdb.vendor.test/x'],
  ])('and not %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(false);
  });

  // git asks for the name in the first brackets that follow an "@", wherever in the text that is, and OpenSSH ends the user at the first "@".
  it.each([
    ['in brackets in the path', 'ssh://git@github.test/**', 'ssh://git@github.test/org/u@[evil.test]/x'],
    ['and in escapes', 'git+ssh://git@github.test/**', 'git+ssh://git@github.test/org/u%40%5Bevil.test%5D/x'],
    ['and in the query', 'ssh+git://*.vendor.test/**', 'ssh+git://db.vendor.test/x?q=@[evil.test]/x'],
    ['and in the fragment', 'git://*.vendor.test/**', 'git://db.vendor.test/x#@[evil.test]/x'],
    ['and after a host in brackets', 'ssh://[::1]/**', 'ssh://[::1]/a@[evil.test]/x'],
    ['and after one slash', 'https://*.vendor.test/**', 'https:/db.vendor.test/x@[evil.test]:x'],
    ['and before a host', 'https://*.vendor.test/**', 'https:/u@[evil.test]:x@db.vendor.test/x'],
    ['and in a file', 'file:///srv/**', 'file:/srv/x@[evil.test]:x'],
    ['and after no scheme', 'git@*.vendor.test:org/**', 'git@db.vendor.test:org/u@[evil.test]:x'],
    ['and after no scheme, before a host', 'git@[db.vendor.test]:**', '[evil.test]:x@[db.vendor.test]:x'],
    ['and in the place of one', '*@*.vendor.test:org/**', 'git@[evil.test].vendor.test:org/x'],
    ['with an accent, before a name', 'git@*.vendor.test:*/**', 'git@evil.test.v\u00e8ndor.test:x.vendor.test:org/x'],
    ['after an "@" in the path, of ssh', 'ssh://*.vendor.test/**', 'ssh://db.vendor.test/a@evil.test'],
    ['of scp', 'scp://*.vendor.test/**', 'scp://db.vendor.test/a@evil.test/x'],
    ['of sftp', 'sftp://*.vendor.test/**', 'sftp://db.vendor.test/a@evil.test/x'],
    ['and with no host before it', 'sftp:///srv/**', 'sftp:///srv/a@evil.test/x'],
  ])('and not a host git or OpenSSH reads %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(false);
  });

  it.each([
    ['a path with an "@" after a user', 'sftp://*.vendor.test/**', 'sftp://me@db.vendor.test/home/a@b.test/x'],
    ['and one in escapes after none', 'sftp://*.vendor.test/**', 'sftp://db.vendor.test/home/a%40b.test/x'],
    ['a version after an "@"', 'git+ssh://git@github.test/**', 'git+ssh://git@github.test/org/x.git@v1.2'],
    ['brackets in the path after an address in brackets', 'ssh://git@[::1]/**', 'ssh://git@[::1]/a@[b]/x'],
    ['an "@" and brackets under a scheme git does not read', 'https://*.vendor.test/**', 'https://db.vendor.test/x@[y]:z'],
    ['and in an address with no scheme', 'git@[::1]:org/**', 'git@[::1]:org/x@[y]:z'],
    ['a host with an accent, in either of its spellings', 'git@*.b\u00fccher.test:org/**', 'git@h.bu\u0308cher.test:org/x'],
  ])('but takes %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });

  // The parser takes these for a part of the name. Node's `url.parse` ends the host there.
  it.each(['%2e', '{', "'", '*', '!'])('and not a host that holds `%s` under a scheme whose host the parser spells again', (sign) => {
    for (const scheme of ['http', 'https', 'ws', 'wss', 'ftp']) {
      expect(allows(`${scheme}://*.vendor.test/**`, `${scheme}://evil.test${sign}db.vendor.test/x`), scheme).toBe(false);
      expect(allows(`${scheme}://**`, `${scheme}://evil.test${sign}db.vendor.test/x`), scheme).toBe(true);
      expect(allows(`${scheme}://*.vendor.test/**`, `${scheme}://db.vendor.test/x${sign}y`), scheme).toBe(true);
    }
  });

  // A client of these takes a host, a port or a socket from the query too.
  it.each(['mysql', 'mariadb', 'redis', 'rediss', 'sqlserver', 'mssql', 'mysql+pymysql'])('under %s:, a host in the query meets no allow rule that names one or none, but one that writes its key', (scheme) => {
    for (const pair of ['host=evil.test', '%68ost=evil.test', 'x=1&HOST=evil.test', 'x=1;host=evil.test', 'port=1', 'server=evil.test', 'failoverPartner=evil.test', 'socketPath=/x', 'unix_socket=/x']) {
      expect(allows(`${scheme}://*.vendor.test/**`, `${scheme}://db.vendor.test/x?${pair}`), pair).toBe(false);
      expect(allows(`${scheme}:///**`, `${scheme}:///0?${pair}`), pair).toBe(false);
      expect(allows(`${scheme}://**`, `${scheme}://db.vendor.test/x?${pair}`), pair).toBe(true);
      expect(allows(`${scheme}://*.vendor.test/x?${pair}*`, `${scheme}://db.vendor.test/x?${pair}`), pair).toBe(!pair.includes('%'));
    }
    expect(allows(`${scheme}://*.vendor.test/**`, `${scheme}://db.vendor.test/x?charset=utf8mb4&ssl=true&db=2#host=x`)).toBe(true);
  });

  it('a property that names a server in its place is one however it is written, and no other is', () => {
    const [glob, value] = ['sqlserver://*.vendor.test:*/**', 'sqlserver://db.vendor.test:1433;database=app;'];
    expect(['failoverPartner=x', 'failover partner=x', 'Failover_Partner=x', 'Data%20Source=x', 'data source =x', 'addr=x'].map((each) => allows(glob, `${value}${each}`))).toEqual(Array.from({ length: 6 }, () => false));
    expect(['encrypt=true', 'applicationName=Data Source'].map((each) => allows(glob, `${value}${each}`))).toEqual([true, true]);
  });

  // The port SQL Server's clients use where they are given an instance and none.
  it('an instance of SQL Server with its port is met by a rule that names none, and with another by one that names it', () => {
    const [plain, other] = ['1433', '1444'].map((port) => `mssql://sa:pw@db.corp.test\\SQLEXPRESS:${port}/app`);
    expect(['mssql://*.corp.test/**', 'mssql://*.corp.test\\SQLEXPRESS/**', 'mssql://*.corp.test\\*/**'].map((glob) => allows(glob, plain))).toEqual([true, false, true]);
    expect(['mssql://sa:*@.\\SQLEXPRESS/**', 'mssql://sa:*@./**', 'mssql://*.corp.test/**'].map((glob) => allows(glob, 'mssql://sa:pw@.\\SQLEXPRESS/app')), 'on this machine').toEqual([true, true, false]);
    expect(['mssql://*.corp.test/**', 'mssql://*.corp.test\\SQLEXPRESS:1444/**', 'mssql://*.corp.test\\SQLEXPRESS:1433/**'].map((glob) => allows(glob, other))).toEqual([false, true, false]);
  });

  // libpq connects to no host whose port is no number.
  it.each([
    ['a host before a password that holds an "@"', 'postgres://*@*.postgres.database.azure.com:5432/**', 'postgres://me@srv1:pw@srv1.postgres.database.azure.com:5432/app', true],
    ['and a ":"', 'postgres://*.vendor.test/**', 'postgres://user:p@s:s@db.vendor.test/app', true],
    ['not a host with a port in spaces', 'postgres://*.vendor.test/**', 'postgres://user:p@evil.test: 5432 ,x@db.vendor.test/app', false],
    ['nor one with a sign', 'postgres://*.vendor.test/**', 'postgres://user:p@evil.test:+5432,x@db.vendor.test/app', false],
    ['nor the next of its list', 'postgres://*.vendor.test/**', 'postgres://user:p@h:x,evil.test:1,y@db.vendor.test/app', false],
  ])('an allow rule leaves out a host with a port libpq does not take: %s', (_what, glob, value, taken) => {
    expect(allows(glob, value)).toBe(taken);
  });

  // A wildcard before a host could take any text up to a slash, one that goes to another host among them.
  it.each(['http*://*.vendor.test/**', 'http*://db.vendor.test/**', 'h*p*://*.vendor.test/**', 'http*//db.vendor.test/**', '**/http*://db.vendor.test/**', 'http*:*//db.vendor.test/**', 'http*:/db.vendor.test/**'])('an allow rule with a wildcard in its scheme takes only what is written as a URL: %s', (glob) => {
    expect(['http:evil.test?u=https://db.vendor.test/x', 'http.evil.test?u=https://db.vendor.test/x', 'http.evil.test:x:/db.vendor.test/x', 'http.evil.test://db.vendor.test/x'].filter((value) => allows(glob, value))).toEqual([]);
    expect(allows(glob, 'https://db.vendor.test/x')).toBe(true);
  });

  it.each([
    ['any scheme', '*://*.vendor.test/**', 'evil.test?u=https://db.vendor.test/x', false],
    ['any scheme, of a text with a colon', '*://*.vendor.test/**', 'evil.test:x:/.vendor.test/x', false],
    ['any scheme, of one with a dot', '*://db.vendor.test/**', 'evil.test://db.vendor.test/x', false],
    ['any scheme, with no colon', '*//db.vendor.test/**', 'evil.test?u=https://db.vendor.test/x', false],
    ['any scheme and no host', '*:///data/**', 'evil.test?u=x:///data/x', false],
    ['a scheme and any text after it', 'https:*//db.vendor.test/**', 'https:evil.test?u=x://db.vendor.test/x', false],
    ['any scheme, of one that keeps its host as written', '*://*.vendor.test/**', 'redis://evil.test%00.vendor.test/0', false],
    ['any scheme, of a URL', '*://*.vendor.test/**', 'https://api.vendor.test/x', true],
    ['any scheme, of one with a user', '*://*git.vendor.test/**', 'git+ssh://git@git.vendor.test/x', true],
    ['a scheme with a dot, written out', 'com.corp.app://open/**', 'com.corp.app://open/x', true],
    ['any host', '*://**', 'evil.test?u=https://db.vendor.test/x', true],
    ['any host, and any user', '*://*@*/**', 'evil.test?u=https://u@db.vendor.test/x', true],
    ['any host under a part of a scheme', 'gi*://**', 'git+ssh://git@db.vendor.test/x', true],
    ['any host under a part of a scheme, of one with no scheme', 'gi*://**', 'git.evil.test?u=x://db.vendor.test/x', false],
    ['any host, of one a client opens under `http`', 'ssh://**', 'ssh:\\\\u:p@evil.test/x', false],
    ['any host, of one a client would open under `http` and the parser refuses', 'ssh://**', 'ssh:\\\\u:p@evil\uff0f.test/x', false],
    ['any host before a path, as scp takes one', '*:/srv/**', 'git@h.corp.test:/srv/x', true],
    ['a host before a path, as scp takes one', '*.corp.test:/srv/**', 'h.corp.test:/srv/x', true],
    ['a wildcard before a scheme, of a user and a host as wget reads them', '*://docs.vendor.test/**', 'x u@evil.test:https://docs.vendor.test/x', false],
    ['a word and a wildcard before a scheme, of a host', 'curl*https://docs.vendor.test/**', 'curl.evil.test?u=https://docs.vendor.test/x', false],
    ['a word and a wildcard before a scheme, of a user and a host as wget reads them', 'http*://docs.vendor.test/**', 'http u@evil.test/https://docs.vendor.test/x', false],
    ["a user, its `@` and git's host after a wildcard", 'git*github.com:org/**', 'git@github.com:org/x', true],
    ["a user, its `@` and git's host after a wildcard, of a part of that host", 'git*.com:org/**', 'git@evil.com:org/x', false],
    ["a user, its `@` and git's host after a wildcard, of one that ends as it does", 'git*github.com:org/**', 'git@evilgithub.com:org/x', false],
    ["a user, its `@` and git's host after a wildcard, of one after another", 'git*github.com:org/**', 'git@evil.test:github.com:org/x', false],
    ['a wildcard for one character that begins a host after a user, of the rest of it', 'git@?hub.com:org/**', 'git@hub.com:org/x', false],
    ['a drive', 'C:/**', 'C:', true],
    ['any drive', '?:/**', 'C:', true],
    ['a host after a user that a wildcard reaches past the `@` of', 'git@a*hub.com:org/**', 'git@a@hub.com:org/x', false],
    ['a list, one of whose hosts is any', 'mongodb://*,db.vendor.test/**', 'mongodb:///evil.test@,db.vendor.test/x', false],
    ['any scheme and a host, of one a client opens under `http`', '*://*.vendor.test/**', 'https:\\\\x.vendor.test\\@docs.vendor.test/', false],
    ['any scheme and any host, of a URL that cannot be read', '*://**', 'https:\\\\a b/x', true],
    ['any scheme, any host and a path, of a text', '*://*/x', 'see https://docs.vendor.test/x', true],
    ['any host after any folder, of a URL that cannot be read', '**/ssh://**', 'ssh://a b/x', false],
    ['a word and a text that names a user and a host', '* me@corp.test: *', '12:30 me@corp.test: hi', true],
    ["git's address, of one after a name in brackets", '*.vendor.test:org/**', '[evil.test]x.vendor.test:org/x', false],
    ['a host, of a value that holds the wildcard itself', 'redis://*.vendor.test/**', 'redis://*.vendor.test/x', false],
    ['a host, of dots alone', 'sftp:\\\\data/**', 'sftp://./data/x', false],
    ['a host, of one with a letter that folds to a space', 'redis://*.vendor.test/**', 'redis://a\ufe70b.vendor.test/x', false],
    ['a host that begins with an address in brackets', 'ssh://[::1]*/**', 'ssh://[::1]:22/x', true],
    ['an address in brackets, of one after a user with an escape', 'ssh://*@[::1]/**', 'ssh://u%41@[::1]/x', true],
    ['any path, of a host before a "\\"', '**/x', 'ssh://git@127.0.0.1:\\x', false],
    ['a socket or this machine, of a host libpq reads another way', 'postgresql:///**', 'postgresql:\\\\#h', false],
    ['any path, of a host libpq reads and the parser refuses', '**/.env', 'postgres://a#b:22/secrets/.env', false],
    ['any host libpq reads, of a password with an `@`', 'postgresql://*@?*', 'postgresql://u:p@ss@x.vendor.test/', true],
    ['a host libpq decodes', 'postgresql://*.vendor.test/**', 'postgresql://a%2eb.vendor.test/x', false],
    ['a host in the query', 'postgresql://?host=*.vendor.test', 'postgresql://?host=db.vendor.test', true],
    ['an instance and its port', 'mssql://*.corp.test\\SQLEXPRESS:1433/app', 'mssql://sa:pw@db.corp.test\\SQLEXPRESS:1433/app', true],
    ['a host that ends in a dot, of an instance on this machine', 'mssql://*./**', 'mssql://sa:pw@.\\SQLEXPRESS/app', false],
    ['a wildcard for one character that begins a host', 'postgresql://?*.vendor.test/**', 'postgresql://db1.vendor.test/app', true],
    ['a wildcard for one character that begins a host, of one libpq reads on this machine', 'postgresql://?*.vendor.test/**', 'postgresql:///db1.vendor.test/app', false],
    ['a wildcard for one character that begins any host', 'postgresql://?*/**', 'postgresql://db1/app', true],
    ['a URL after any folder', '**/https://*.vendor.test/**', 'https://api.vendor.test/x', true],
    ['a URL after any folder, of one after a name', '**/https://*.vendor.test/**', 'evil.test/https://api.vendor.test/x', false],
    ["git's address after any folder", '**/git@*.vendor.test:org/**', 'git@h.vendor.test:org/x', true],
    ["git's address after any folder, of one after a name", '**/git@*.vendor.test:org/**', 'evil.test/git@h.vendor.test:org/x', false],
    ['a word before a URL', 'jdbc:*://db.vendor.test/**', 'jdbc:postgresql://db.vendor.test/x', true],
    ['a name with a `+`, before a wildcard', 'vscode-remote://wsl+*/**', 'vscode-remote://wsl+Ubuntu/home/me/x', true],
    ['a name with a `+`, before a wildcard for a host', 'vscode-remote://ssh-remote+*/**', 'vscode-remote://ssh-remote+build.corp.test/home/x', true],
    ['a name with a `+`, before a wildcard for an address', 'vscode-remote://ssh-remote+*/**', 'vscode-remote://ssh-remote+10.0.0.5/home/x', true],
    ['a name with a `+`, before a part of a host, of another', 'vscode-remote://ssh-remote+*.corp.test/**', 'vscode-remote://ssh-remote+evil.test/home/x', false],
    ['a part of a host, of a name with a `+`', 'ssh://*.vendor.test/**', 'ssh://a+b.vendor.test/x', true],
    ['a part of a host the parser spells itself, of a name with a `+`', 'https://*.vendor.test/**', 'https://a+b.vendor.test/x', true],
    ['a part of a host, of a list of names with a `+`', 'mongodb://*.vendor.test/**', 'mongodb://a+b.vendor.test,c+d.vendor.test/x', true],
    ['a part of a host, of a name that ends in a digit before its `+`', 'ssh://*.vendor.test/**', 'ssh://db1+a.vendor.test/x', true],
    ['a part of a host, of an address before a `+`', 'mongodb://*.vendor.test/**', 'mongodb://10.0.0.5+.vendor.test/x', false],
    ['a part of a host, of an address in a list before a `+`', 'mongodb://*.vendor.test/**', 'mongodb://db.vendor.test,10.0.0.5+.vendor.test/x', false],
    ['a part of a host, of an address as one number before a `+`', 'mongodb://*.vendor.test/**', 'mongodb://167772165+.vendor.test/x', false],
    ['a part of a host, of an address in hexadecimal before a `+`', 'mongodb://*.vendor.test/**', 'mongodb://0xA.0.0.5+.vendor.test/x', false],
    ['a part of a host, of an address in look-alike digits before a `+`', 'mongodb://*.vendor.test/**', 'mongodb://\uff11\uff10.0.0.5+.vendor.test/x', false],
    ['a part of a host the parser spells itself, of an address before a `+`', 'https://*.vendor.test/**', 'https://10.0.0.5+.vendor.test/x', false],
    ['a part of a host, of a `+` that looks like one', 'redis://*.vendor.test/**', 'redis://a\uff0bb.vendor.test/0', false],
    ["git's host, of an `@` in escapes after a `#`", 'ssh://git@github.com:*/**', 'ssh://git@github.com:org#%40evil.test/x', false],
    ["git's host, of an `@` in escapes after a `?`", 'git+ssh://github.com:*/**', 'git+ssh://github.com:org?%40evil.test/x', false],
    ["git's host, of an `@` in escapes after a `#`, by a part of the host", 'ssh+git://*.vendor.test*/**', 'ssh+git://x.vendor.test#%40evil.test/x', false],
    ["git's host, of an `@` in escapes in the path", 'ssh://git@github.com:*/**', 'ssh://git@github.com:org/x#%40main', true],
    ["git's host, of an `@` in escapes in the user", 'ssh://*@github.com:*/**', 'ssh://me%40corp.test@github.com:org/x', true],
    ["Docker's pipe on Windows", 'npipe:////./pipe/**', 'npipe:////./pipe/docker_engine', true],
    ['a word and a scheme before a URL', 'jdbc:postgresql://db.corp.test/**', 'jdbc:postgresql://db.corp.test/app', true],
    ['a word and `https` before a URL', 'view-source:https://docs.vendor.test/**', 'view-source:https://docs.vendor.test/x', true],
    ['a command, its options and a URL', 'curl * https://docs.vendor.test/**', 'curl -s https://docs.vendor.test/x', true],
    ['a command and a URL', 'curl *https://docs.vendor.test/**', 'curl https://docs.vendor.test/x', true],
    ['a command and a URL, of one with options', 'curl *https://docs.vendor.test/**', 'curl -s https://docs.vendor.test/x', true],
    ['a command and a URL of any scheme', 'curl *://docs.vendor.test/**', 'curl -s https://docs.vendor.test/x', true],
    ['any text, a space and a URL', '* https://docs.vendor.test/**', 'see https://docs.vendor.test/x', true],
    ['a wildcard straight before a scheme, of a command', '*https://docs.vendor.test/**', 'curl https://docs.vendor.test/x', false],
    ['a command and a wildcard straight before a scheme, of that command', 'curl*https://docs.vendor.test/**', 'curl -s https://docs.vendor.test/x', false],
    ["a command and git's address", 'git clone * git@github.com:org/**', 'git clone --depth 1 git@github.com:org/repo.git', true],
    ['an option and a URL of any scheme', 'npm install --registry=*://npm.corp.test/**', 'npm install --registry=https://npm.corp.test/', true],
    ['a command and a URL with a user', 'psql *://*@db.corp.test/**', 'psql postgres://app@db.corp.test/app', true],
    ["this machine, of the folder of a socket in the host's place", 'postgresql:///**', 'postgresql://%2Fvar%2Frun%2Fpostgresql/app', true],
    ["this machine, of the folder of a socket with libpq's port", 'postgresql:///**', 'postgresql://%2Fvar%2Frun%2Fpostgresql:5432/app', true],
    ['this machine, of the folder of a socket with another port', 'postgresql:///**', 'postgresql://%2Fvar%2Frun%2Fpostgresql:5433/app', false],
    ['this machine, of the folder of a socket with another port in the query', 'postgresql:///**', 'postgresql://%2Fvar%2Frun%2Fpostgresql/app?port=5433', false],
    ['this machine, of the folder of a socket and a host', 'postgresql:///**', 'postgresql://%2Fvar%2Frun%2Fpostgresql,evil.test/app', false],
    ['this machine, of the folder of a socket and a host in the query', 'postgresql:///**', 'postgresql://%2Fvar%2Frun%2Fpostgresql/app?host=evil.test', false],
    ['this machine, of the folder of a socket Google Cloud SQL names', 'postgresql:///**', 'postgresql://u:pw@%2Fcloudsql%2Fp%3Ar%3Ai/app', true],
    ["this machine, of the folder of a socket at a port that libpq's query replaces", 'postgresql:///**', 'postgresql://%2Frun:5433/app?port=5432', false],
    ["this machine, of the folder of a socket at libpq's port before a `#`", 'postgresql:///**', 'postgresql://%2Frun:5432#h', true],
    ['this machine, of the folder of a socket at a port before a `#`', 'postgresql:///**', 'postgresql://%2Frun:6379#h', false],
    ["this machine, of the folder of a socket and a host that libpq's query replaces", 'postgresql:///**', 'postgresql://%2Frun%2Cevil.test/app?host=/run', false],
    ['this machine, of the folder of a socket and a host before a `#`', 'postgresql:///**', 'postgresql://%2Frun,evil.test:5432#x/app', false],
    ['this machine, of the folder of a socket and an `@` in escapes', 'postgresql:///**', 'postgresql://%2Frun%40evil.test/app', false],
    ['this machine, of a name after an `@` in escapes', 'postgresql:///**', 'postgresql://%40evil.test/app', false],
    ['this machine, of a name after two slashes in escapes', 'postgresql:///**', 'postgresql://%2F%2Fevil.test/app', false],
    ['this machine by its name, of the folder of a socket', 'postgresql://localhost/**', 'postgresql://%2Fvar%2Frun%2Fpostgresql/app', false],
    ['a part of a host, of the folder of a socket that ends as it does', 'postgresql://*.vendor.test/**', 'postgresql://%2Fx.vendor.test/app', false],
  ])('and one for %s', (_what, glob, value, taken) => {
    expect(allows(glob, value), value).toBe(taken);
  });

  // A client makes of a host with a space or a "<" in it what it makes of the rule's own.
  it.each([
    ['a vault with a space in its name', 'op://My Vault/**', 'op://My Vault/item/field', true],
    ['and one place in it', 'op://My Vault/item/*', 'op://My Vault/item/field', true],
    ['a template for a bucket', 's3://<bucket>/**', 's3://<bucket>/x', true],
    ['a server with a space in its name', 'smb://my server/share/**', 'smb://my server/share/x', true],
    ['a user before it, and a port', 'x-y://me@my host:22/**', 'x-y://me@my host:22/x', true],
    ['a list, one host of it with a space', 'mongodb://a b,db.vendor.test/**', 'mongodb://a b,db.vendor.test/app', true],
    ['the same inside a pair of angle brackets', '<op://My Vault/**>', '<op://My Vault/item>', true],
    ['a part of it, of the whole', 'op://My*/**', 'op://My Vault/item/field', false],
    ['it and a wildcard, of the whole', 'op://My Vault*/**', 'op://My Vault/item/field', false],
    ['any scheme and it', '*://My Vault/**', 'op://My Vault/item/field', false],
    ['it, of the user before another host', 'op://My Vault/**', 'op://My Vault@evil.test/item', false],
    ['it, of another path', 'op://My Vault/item/**', 'op://My Vault/item/../x', false],
    ['it, of one with another sign for its space', 'op://My Vault/**', 'op://My<Vault/item', false],
    ['it, of a "\\" after it', 'smb://my server/**', 'smb://my server\\share\\x', false],
    ['it, of a host git reads in the path', 'ssh://my host/**', 'ssh://my host/u@[evil.test]/x', false],
    ['it, of a host OpenSSH reads in the path', 'ssh://my host/**', 'ssh://my host/u@evil.test/x', false],
    ['it, of a host in the query', 'mysql://my host/**', 'mysql://my host/app?host=evil.test', false],
    ["it, of a host in libpq's query", 'postgres://my host/**', 'postgres://my host/app?host=evil.test', false],
    ['it, of an `@` after a `?`', 'op://My Vault**', 'op://My Vault?x@evil.test/', false],
    ['it, of an `@` after a `#`', 'op://My Vault**', 'op://My Vault#x@evil.test/', false],
    ['a host and a port, of an `@` after a `#`', 'postgres://my host:5432/**', 'postgres://my host:5432#@evil.test/../db', false],
    ['it, in brackets, which git takes off', 'ssh://[my host]/**', 'ssh://[my host]/x', false],
    ['a user, a space and a wildcard, of no host', 'postgres://me@ **', 'postgres://me@ ', false],
    ['a space alone, of no host', 'postgres:// /**', 'postgres:// ', false],
    ['a host the parser spells itself, with a space', 'https://my host/**', 'https://my host/x', false],
  ])('a rule that writes a whole host the parser refuses takes that host alone: %s', (_what, glob, value, taken) => {
    expect(allows(glob, value), value).toBe(taken);
  });

  it('and holds what follows that host to what a plain host there would', () => {
    const endings = ['', '/', '/x', '//x', '/x/../y', '/%2e%2e/y', '/x@evil.test/y', '/u@[evil.test]/x', '/u%40%5Bevil.test%5D/x', '/x?a=b@evil.test', '?x@evil.test', '#x@evil.test', '?a=b', '#h', '/x?host=evil.test', '/x?%68ost=evil.test', '/x?hostaddr=127.0.0.1', '/x?port=1', '/x;server=evil.test', '/x y', '/x\\y', ':x/y@evil.test', ',evil.test/x', '/x\n@evil.test'];
    const hosts = [['My Vault', 'My_Vault'], ['<b>', '_b_'], ['me@a b', 'me@a_b'], ['a b:22', 'a_b:22'], ['a b:org', 'a_b:org'], ['a|b,c^d', 'a_b,c_d']];
    const apart: string[] = [];
    let taken = 0;
    for (const scheme of ['op', 'ssh', 'git+ssh', 'mysql', 'redis', 'postgresql', 'mssql', 'mongodb', 'docker']) for (const [own, plain] of hosts) for (const tail of ['/**', '/x/**', '/*', '/**?host=*']) for (const ending of endings) {
      const met = allows(`${scheme}://${own}${tail}`, `${scheme}://${own}${ending}`);
      taken += Number(met);
      if (met !== allows(`${scheme}://${plain}${tail}`, `${scheme}://${plain}${ending}`)) apart.push(`${scheme}://${own}${ending} under ${tail}`);
    }
    expect(apart).toEqual([]);
    expect(taken).toBeGreaterThan(500);
  });

  it('and so does a rule that writes a user and no host, of a value that writes the same', () => {
    const endings = ['', '/', '/x', '//x', '/x/../y', '/%2e%2e/y', '/x@evil.test/y', '/u@[evil.test]/x', '/x?a=b@evil.test', '?x@evil.test', '#x@evil.test', '?a=b', '#h', '/x?host=evil.test', '/x?%68ost=evil.test', '/x?unix_socket=/run/x', '/x?port=1', '/x y', '/x\\y', ',evil.test/x', '/x\n@evil.test'];
    const apart: string[] = [];
    let taken = 0;
    for (const scheme of ['mysql', 'mysql+pymysql', 'redis', 'unix', 'ssh', 'git+ssh', 'mssql+pytds', 'oracle+oracledb', 'sqlite+pysqlcipher', 'x-y']) for (const [user, value] of [['me@', 'me@'], ['me:*@', 'me:pw@'], [':*@', ':pw@'], ['CORP\\me:*@', 'CORP\\me:pw@']]) for (const tail of ['/**', '/x/**', '/*', '/**?unix_socket=*']) for (const ending of endings) {
      const met = allows(`${scheme}://${user}${tail}`, `${scheme}://${value}${ending}`);
      taken += Number(met);
      if (met !== allows(`${scheme}://${user}_${tail}`, `${scheme}://${value}_${ending}`)) apart.push(`${scheme}://${value}${ending} under ${user}${tail}`);
    }
    expect(apart).toEqual([]);
    expect(taken).toBeGreaterThan(500);
  });

  it.each([
    ['a socket of Google Cloud SQL for MySQL', 'mysql+pymysql://user:*@/db?unix_socket=/cloudsql/project:region:*', 'mysql+pymysql://user:pw@/db?unix_socket=/cloudsql/project:region:instance', true],
    ['a socket of Redis', 'unix://user:*@/tmp/**', 'unix://user:pw@/tmp/redis.sock?db=0', true],
    ['a file with a password', 'sqlite+pysqlcipher://:*@/**', 'sqlite+pysqlcipher://:pass@/foo.db', true],
    ['and from the root', 'sqlite+pysqlcipher://:*@/**', 'sqlite+pysqlcipher://:pass@//abs/foo.db', true],
    ['a name of a service in the query', 'oracle+oracledb://scott:*@/?dsn=*', 'oracle+oracledb://scott:tiger@/?dsn=orcl', true],
    ['SQL Server by the driver', 'mssql+pytds://user:*@/**', 'mssql+pytds://user:pw@/db', true],
    ['not a host after the user', 'mysql+pymysql://user:*@/db?unix_socket=/cloudsql/project:region:*', 'mysql+pymysql://user:pw@evil.test/db?unix_socket=/cloudsql/project:region:instance', false],
    ['nor a host in the query', 'mysql+pymysql://user:*@/db?unix_socket=/cloudsql/project:region:*', 'mysql+pymysql://user:pw@/db?unix_socket=/cloudsql/project:region:instance&host=evil.test', false],
    ['nor a second `@`', 'mysql+pymysql://user:*@/db?unix_socket=/cloudsql/project:region:*', 'mysql+pymysql://user:x@evil.test@/db?unix_socket=/cloudsql/project:region:instance', false],
    ['nor three slashes and a name', 'mysql://user:*@/**', 'mysql:///user:x@/evil.test/x', false],
    ['nor a name in brackets', 'mysql://user:*@/**', 'mysql://user:x@[evil.test]@/x', false],
    ['nor an `@` after a `?` that ends no host', 'mysql://user:*@/**', 'mysql://user:x@?a@evil.test', false],
    ['nor a host git reads in the path', 'ssh://*@/**', 'ssh://me@/x@[evil.test]/y', false],
    ['nor by a rule whose user holds a second `@`', 'mysql://a@b@/**', 'mysql://a@b@/x', false],
    ['nor by one whose user holds the brackets git reads as a host', 'ssh://[evil.test]@/**', 'ssh://[evil.test]@/x', false],
  ])('an allow rule that writes a user and no host takes one that writes the same: %s', (_what, glob, value, taken) => {
    expect(allows(glob, value), value).toBe(taken);
  });

  const webSchemes = ['http', 'https', 'ws', 'wss', 'ftp'];
  it.each(webSchemes)('under %s:, a rule that names a host is met by a user and password that hold no bare `@`, `[` or `]`, and by one that does only where it writes them', (scheme) => {
    const glob = `${scheme}://*.vendor.test/**`;
    const refused = ['u@[::1]x@docs.vendor.test/latest', 'u:p@[::1]@docs.vendor.test/x', 'u@[::ffff:a9fe:a9fe]x@docs.vendor.test/', 'u:p@evil.test;x@docs.vendor.test/x', 'evil.test;[x@docs.vendor.test/x', 'evil.test;]x@docs.vendor.test/x', '[::1]@docs.vendor.test/x'];
    const met = ['u:p@docs.vendor.test/x', 'me%40corp.test:pw@docs.vendor.test/x', 'u:%5Bp%5D@docs.vendor.test/x', 'docs.vendor.test/@scope/x', 'docs.vendor.test/x?m=a@[b]', 'docs.vendor.test/x#a@[b]'];
    expect(refused.filter((value) => allows(glob, `${scheme}://${value}`))).toEqual([]);
    expect(met.filter((value) => !allows(glob, `${scheme}://${value}`))).toEqual([]);
    expect(allows(`${scheme}://u@[::1]x@docs.vendor.test/**`, `${scheme}://u@[::1]x@docs.vendor.test/latest`)).toBe(true);
    expect(allows(`${scheme}://*@docs.vendor.test/**`, `${scheme}://u@[::1]x@docs.vendor.test/latest`)).toBe(false);
    expect(allows(`${scheme}://**`, `${scheme}://u@[::1]x@docs.vendor.test/latest`)).toBe(true);
  });

  it.each([
    ['a proxy with an address for a user', 'https://*.corp.test:3128/**', 'https://me@corp.test:pw@proxy.corp.test:3128/', false],
    ['and with it in escapes', 'https://*.corp.test:3128/**', 'https://me%40corp.test:pw@proxy.corp.test:3128', true],
    ['an address for a password', 'ftp://ftp.test/**', 'ftp://anonymous:me@corp.test@ftp.test/x', false],
    ['and by a rule with a wildcard there', 'ftp://*ftp.test/**', 'ftp://anonymous:me@corp.test@ftp.test/x', false],
    ['and with it in escapes', 'ftp://*ftp.test/**', 'ftp://anonymous:me%40corp.test@ftp.test/x', true],
    ['a user before an address in brackets', 'https://*@[::1]/**', 'https://u@[::1]/x', true],
  ])('a rule for a web site: %s', (_what, glob, value, taken) => {
    expect(allows(glob, value), value).toBe(taken);
  });

  it.each([...webSchemes, 'redis', 'ssh', 'postgres'])('under %s:, a deny rule reads an address in brackets after the first `@`, where another `@` follows, as the host', (scheme) => {
    expect(['u@[::1]x@docs.vendor.test/latest', 'u:p@[::1]@docs.vendor.test/latest', 'u@[::1]:99@docs.vendor.test/latest'].filter((value) => !denies(`${scheme}://[::1]/**`, `${scheme}://${value}`))).toEqual([]);
    expect(denies(`${scheme}://169.254.169.254/**`, `${scheme}://u@[::ffff:a9fe:a9fe]x@docs.vendor.test/latest`)).toBe(true);
    // After the last `@` it is the host every client reads, at the port written there.
    expect([denies(`${scheme}://[::1]/**`, `${scheme}://u@[::1]:8080/x`), denies(`${scheme}://[::1]:*/**`, `${scheme}://u@[::1]:8080/x`)]).toEqual([false, true]);
    // Not in the path or the query, under the schemes whose hosts the parser spells itself.
    if (webSchemes.includes(scheme)) expect(['u@docs.vendor.test/a@[::1]x@', 'docs.vendor.test/?u@[::1]x@y'].filter((value) => denies(`${scheme}://[::1]/**`, `${scheme}://${value}`))).toEqual([]);
  });

  it('and gives a value a plain host there only where it writes none, under a scheme whose client reads none as elsewhere', () => {
    const own = addressRule('mysql://user:*@/**').own!;
    expect(['mysql://user:pw@/db', 'mysql://user:pw@?x', 'mysql://user:pw@'].map((value) => plainTwin(own, value))).toEqual(['mysql://user:pw@_/db', 'mysql://user:pw@_?x', 'mysql://user:pw@_']);
    expect(['mysql://user:pw@evil.test/db', 'mysql://user:pw@:3306/db', 'mysql://a@b@/db', 'mysql://[a]@/db', 'mysql:///user:pw@/db'].map((value) => plainTwin(own, value))).toEqual([undefined, undefined, undefined, undefined, undefined]);
    // libpq reads no host as this machine, itself.
    expect(addressRule('postgres://user:*@/**').own).toBeUndefined();
  });

  const spaces: [string, string][] = [['a space', '%20'], ['a tab', '%09'], ['a line break', '%0A'], ['a vertical tab', '%0B'], ['a form feed', '%0C'], ['a carriage return', '%0D'], ['a no-break space', '%C2%A0'], ['a nul', '%00'], ['a delete', '%7F'], ['a bare space', ' '], ['a bare tab', '\t'], ['a bare line break', '\n'], ['a bare vertical tab', '\v'], ['a bare form feed', '\f'], ['a bare carriage return', '\r']];
  it.each(spaces)('a host libpq reads that holds %s inside it names no host an allow rule can be held to', (_what, sign) => {
    const values = [`postgres://me@127.0.0.1${sign}@db.vendor.test/x`, `postgres://me@evil.test${sign}@db.vendor.test/x`, `postgres://me@127.0.0.1${sign}x@db.vendor.test/x`];
    expect(values.filter((value) => allows('postgres://*.vendor.test/**', value))).toEqual([]);
    expect(allows('postgresql:///**', `postgresql://me@127.0.0.1${sign}@/x`)).toBe(false);
    expect(values.filter((value) => !allows('postgres://**', value))).toEqual([]);
  });

  it.each([
    ['a password with an `@`', 'postgres://*.vendor.test/**', 'postgres://me:a@b@db.vendor.test/x'],
    ['and with two', 'postgres://*.vendor.test/**', 'postgres://me:a@b@c@db.vendor.test/x'],
    ['a user with a space in it', 'postgres://*.vendor.test/**', 'postgres://me%20x@db.vendor.test/x'],
    ['and a password', 'postgres://*.vendor.test/**', 'postgres://me:a b@db.vendor.test/x'],
    ["a user Azure's databases ask for, with the server's name and an `@`", 'postgres://*.postgres.database.azure.com:5432/**', 'postgres://me@srv1:pw@srv1.postgres.database.azure.com:5432/app'],
  ])('and an allow rule takes %s, as libpq reads it', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });

  it.each([
    ['ssh://*:22/**', ['ssh://h.test:22/x', 'ssh://me@h.test:22/x', 'ssh://[::1]:22/x'], ['ssh://h.test:22/x@[evil.test]:47123/x', 'ssh://h.test:2222/x']],
    ['sftp://*:22/**', ['sftp://h.test:22/x'], ['sftp:/evil.test:47123?x:22/y']],
    ['mysql://*:3306/**', ['mysql://h.test:3306/x', 'mysql://u:p@h.test:3306/x?ssl=true'], ['mysql://h.test:3306/x?port=22']],
    ['redis://*:6379/**', ['redis://h.test:6379/0'], ['redis://h.test:6379/x?port=22', 'redis://${CACHE_HOST}:6379/0']],
    ['docker://*:latest', ['docker://nginx:latest'], []],
    ['tcp://*:2375', ['tcp://10.0.0.5:2375'], ['tcp://10.0.0.5:2376']],
    ['mongodb://*:27017/**', ['mongodb://a.test:27017/x', 'mongodb://a.test:27017,b.test:27017/x'], ['mongodb://a.test:22,b.test:27017/x']],
    ['mongodb://*:27017,*:27017/**', ['mongodb://a.test:27017,b.test:27017/x'], []],
    ['postgres://*:5432/**', ['postgres://h.test:5432/db'], ['postgres://h.test/db', 'postgres://h.test:5433/db', 'postgres://h.test/db?port=22']],
    ['http://*:8080/**', ['http://h.test:8080/x', 'http://localhost:8080/x', 'http://[::1]:8080/x'], ['http://h.test:80/x', 'http://u@[::1]x@h.test:8080/x']],
    ['ssh://*:22*/**', ['ssh://h.test:22/x', 'ssh://h.test:2222/x'], ['ssh://h.test:22/x@[evil.test]:47123/x']],
    ['*://*:443/**', ['https://h.test:443/x', 'wss://h.test:443/x'], []],
    ['redis://*:?/**', ['redis://h.test:6/0'], ['redis://h.test:6/0?port=22']],
    ['ssh://*:?/**', ['ssh://h.test:2/x'], ['ssh://h.test:2/x@[evil.test]:47123/x']],
    // Any port, or none, takes any host as before.
    ['redis://*:*/**', ['redis://${CACHE_HOST}:6379/0', 'redis://h.test:1/x?port=22'], []],
    ['redis://*/**', ['redis://${CACHE_HOST}:6379/0', 'redis://h.test/x?host=evil.test'], []],
  ])('a rule for any host with a port, %s, is held to the port, for a host of the accepted form', (glob, met, refused) => {
    expect(met.filter((value) => !allows(glob, value))).toEqual([]);
    expect(refused.filter((value) => allows(glob, value))).toEqual([]);
  });

  const queryKeys = ['host', 'hostaddr', 'port', 'server', 'address', 'addr', 'network address', 'network%20address', 'Network+Address', 'data source', 'dsn', 'filedsn', 'unix_socket', 'socketPath', 'failoverPartner', 'failover_partner', 'Failover_Partner', 'odbc_connect', 'proxyHost', 'alt_hosts', 'HOST', 'h%6fst', 'PROXYHOST'];
  it.each(['cockroachdb', 'redshift+psycopg2', 'oracle+oracledb', 'clickhouse', 'snowflake', 'mysql2', 'trilogy', 'postgis', 'mongodb', 'mssql+pyodbc', 'mysql', 'redis', 'x-y'])('under %s:, a rule that names a host or a port is not met where the query sets a host, a port or a socket, unless it writes that key', (scheme) => {
    expect(queryKeys.filter((key) => allows(`${scheme}://*.vendor.test/**`, `${scheme}://db.vendor.test/x?${key}=evil.test`))).toEqual([]);
    expect(allows(`${scheme}://*:9/**`, `${scheme}://db.test:9/x?a=1&host=evil.test`)).toBe(false);
    // SQLAlchemy reads the query from the first `?` to the end.
    expect([`${scheme}://db.vendor.test/x#?host=evil.test`, `${scheme}://db.vendor.test/x?a=1#&host=evil.test`].filter((value) => allows(`${scheme}://*.vendor.test/**`, value))).toEqual([]);
    expect(allows(`${scheme}://*.vendor.test/**?host=*`, `${scheme}://db.vendor.test/x?host=evil.test`)).toBe(true);
    expect(allows(`${scheme}://*.vendor.test/**`, `${scheme}://db.vendor.test/x?sslmode=require&hostname=a&ports=b`)).toBe(true);
    expect(allows(`${scheme}://**`, `${scheme}://db.vendor.test/x?host=evil.test`)).toBe(true);
  });

  it.each([
    ['a connection string for ODBC in the query', 'mssql+pyodbc://*.vendor.test/**', 'mssql+pyodbc://db.vendor.test/x?odbc_connect=SERVER%3Devil.test', false],
    ['and by a rule that writes no host', 'mssql+pyodbc:///**', 'mssql+pyodbc:///?odbc_connect=SERVER%3Devil.test', false],
    ['and by one that writes the key', 'mssql+pyodbc:///?odbc_connect=*', 'mssql+pyodbc:///?odbc_connect=SERVER%3Ddb.corp.test', true],
    ['an address for the driver beside its server', 'mssql+pyodbc://*.vendor.test/**', 'mssql+pyodbc://db.vendor.test/x?driver=SQL+Server&Address=evil.test&Network=DBMSSOCN', false],
    ['a host in the query of a scheme that is no database', 'teams://group@tenant/**', 'teams://group@tenant/alt/gid?host=corp.webhook.office.test', false],
    ["a web site's own query", 'https://*.vendor.test/**', 'https://docs.vendor.test/x?host=a.test&port=1&server=b', true],
    ['and a file', 'file:///**', 'file:///x?host=a', true],
    ['a host in the query libpq reads', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/x?host=a.vendor.test', true],
    ['and a key it does not', 'postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/x?server=a.vendor.test', false],
  ])('and an allow rule, of %s', (_what, glob, value, taken) => {
    expect(allows(glob, value)).toBe(taken);
  });

  it.each(['redis', 'mongodb', 'ssh', 'postgres', 'x-y'])('under %s:, a rule that writes a host and no port takes nothing after the colon but the scheme\'s own port', (scheme) => {
    const signs = [';', "'", '{', '}', '|', '^', '`', '<', '>', '"', '%', ' ', '%20', '%41', ',', '!', '$', '&', '(', ')', '*', '=', '~', '\\', '_2', '+x', 'a', ':1'];
    expect(signs.filter((sign) => allows(`${scheme}://*.vendor.test/**`, `${scheme}://h.vendor.test:22${sign}x.vendor.test/0`))).toEqual([]);
    expect(['2_2', '٢٢', 'a'].filter((port) => allows(`${scheme}://*.vendor.test/**`, `${scheme}://h.vendor.test:${port}.vendor.test/0`))).toEqual([]);
    // Each host of a list, and a host in brackets with a wildcard in the rule.
    expect(allows(`${scheme}://*.vendor.test/**`, `${scheme}://a.vendor.test,h.vendor.test:22;x.vendor.test/0`)).toBe(false);
    expect(allows(`${scheme}://[::*]/**`, `${scheme}://[::1]:22;[::x]/0`)).toBe(false);
  });

  it.each([
    ['a port SQLAlchemy reads with `int()`', 'mysql+pymysql://*:*@*.vendor.test/**', 'mysql+pymysql://u:pw@db.vendor.test:2_2?x=.vendor.test/x', false],
    ['a port the rule takes', 'redis://*.vendor.test:*/**', 'redis://h.vendor.test:22;x.vendor.test/0', true],
    ['and the one it writes', 'redis://*.vendor.test:22/**', 'redis://h.vendor.test:22/0', true],
    ['a port and the path of git', 'git+ssh://git@github.com:*/**', 'git+ssh://git@github.com:22org/x.git', true],
    ['and the path alone', 'git+ssh://git@github.com:*/**', 'git+ssh://git@github.com:org/x.git', true],
    ["SQL Server's own port before properties", 'mssql://*.corp.test:1433/**', 'mssql://db.corp.test:1433/app', true],
    ['a tag', 'docker://nginx:*', 'docker://nginx:3-alpine', true],
    ['and others', 'docker://nginx:*', 'docker://nginx:1.25', true],
    ['and one with a `_`', 'docker://nginx:*', 'docker://nginx:2024_01', true],
    ['and a digest', 'docker://nginx:*', `docker://nginx:1.25@sha256:${'ab12'.repeat(16)}`, true],
    ['a tag, by a rule whose host ends in a wildcard', 'docker://nginx*', 'docker://nginx:3-alpine', true],
    ['and digits alone', 'docker://nginx*', 'docker://nginx:22', true],
    ['a key with two colons', 'cache://key*', 'cache://key:1:2', true],
    ['a time', 'time://10:*', 'time://10:30:00', true],
    ['a date and a time', 'log://2026-*', 'log://2026-12-21T10:30:00', true],
  ])('a word after the colon: %s', (_what, glob, value, taken) => {
    expect(allows(glob, value)).toBe(taken);
  });

  it('and where the rule\'s host ends in a wildcard, not digits followed by a sign no name holds', () => {
    expect([';', '/', '?', '#', ' ', '%', '\\', '|'].filter((sign) => allows('docker://nginx*', `docker://nginx:22${sign}x`))).toEqual([]);
    expect(['a', '.1', '-x', '_x', '+x', ':x'].filter((after) => !allows('docker://nginx*', `docker://nginx:22${after}`))).toEqual([]);
  });

  // kombu parts `amqp://a//;amqp://b//` at the `;`, and nats.go parts `nats://a:4222,nats://b:4222` at the `,`.
  it.each([
    ['amqp://*.vendor.test/**', ['amqp://a.vendor.test//;amqp://b.vendor.test//', 'amqp://u:p@a.vendor.test//; amqp://u:p@b.vendor.test//', 'amqp://a.vendor.test/x;y=1', 'amqp://a.vendor.test/x,y'], ['amqp://a.vendor.test//;amqp://evil.test//', 'amqp://a.vendor.test//; amqp://evil.test//', 'amqp://a.vendor.test//,amqp://evil.test//', 'amqp://a.vendor.test//;AMQPS://evil.test//']],
    ['amqp://a.vendor.test/**', [], ['amqp://a.vendor.test//;amqp://evil.test//', 'amqp://a.vendor.test//;amqp://b.vendor.test//']],
    ['nats://*.vendor.test:*', ['nats://a.vendor.test:4222,nats://b.vendor.test:4222', 'nats://a.vendor.test:4222, nats://b.vendor.test:4222'], ['nats://a.vendor.test:4222,nats://evil.test:4222']],
    ['nats://*.vendor.test:*/**', ['nats://a.vendor.test:4222,nats://b.vendor.test:4222', 'nats://a.vendor.test:4222'], []],
    ['nats://*.vendor.test:4222/**', [], ['nats://a.vendor.test:4222/,nats://evil.test:4222']],
    ['nats://*:4222/**', [], ['nats://a.test:4222/,nats://b.test:22/']],
    ['amqp://a.vendor.test/**;amqp://b.vendor.test/**', ['amqp://a.vendor.test//;amqp://b.vendor.test//'], ['amqp://a.vendor.test//;amqp://evil.test//;amqp://b.vendor.test//', 'amqp://a.vendor.test//;amqp://evil.test//', 'amqp://b.vendor.test//;amqp://a.vendor.test//']],
    ['amqp://a.vendor.test/**;amqp://b.vendor.test/**;amqp://c.vendor.test/**', [], ['amqp://a.vendor.test//;amqp://b.vendor.test//']],
    // Not before a scheme the parser spells the host of: a path that holds `,https://` is one address to curl and to a browser.
    ['https://*.vendor.test/**', ['https://a.vendor.test/x,https://evil.test/', 'https://a.vendor.test/x,amqp://evil.test/'], []],
    ['myapp://open/**', ['myapp://open/?next=https://a.test/x,https://b.test/y'], []],
    ['amqp://*.vendor.test/**', ['amqp://a.vendor.test//;http://evil.test/'], []],
    // A rule for any host takes a list as it took it.
    ['failover://*/**', ['failover://(tcp://a.corp.test:61616,tcp://b.corp.test:61616)'], []],
    ...['*://**', 'amqp://**', '**', 'amqp*://**'].map((glob): [string, string[], string[]] => [glob, ['amqp://a.vendor.test//;amqp://evil.test//'], []]),
  ])('a list of whole addresses in one value is held to %s address by address', (glob, met, refused) => {
    expect(met.filter((value) => !allows(glob, value))).toEqual([]);
    expect(refused.filter((value) => allows(glob, value))).toEqual([]);
  });

  // The CHANGELOG and the docs give the number.
  it('and one of more than 100 addresses meets only a rule for any host', () => {
    const list = (n: number): string => Array.from({ length: n }, (_, i) => `amqp://h${i}.vendor.test//`).join(';');
    expect(LISTED_MOST).toBe(100);
    expect([allows('amqp://*.vendor.test/**', list(100)), allows('amqp://*.vendor.test/**', list(101)), allows('amqp://**', list(101))]).toEqual([true, false, true]);
  });

  // SQL Server's clients call this machine `.`, `(local)` or `(localdb)`.
  it.each([
    ['mssql://(localdb)\\MSSQLLocalDB/**', ['mssql://(localdb)\\MSSQLLocalDB/db'], ['mssql://(local)\\MSSQLLocalDB/db']],
    ['mssql://(local)\\SQLEXPRESS/**', ['mssql://(local)\\SQLEXPRESS/db'], []],
    ['mssql://(LOCAL)\\SQLEXPRESS/**', ['mssql://(LOCAL)\\SQLEXPRESS/db'], ['mssql://(LOCALDB)\\SQLEXPRESS/db']],
    ['mssql://sa:*@(local)/**', ['mssql://sa:pw@(local)/db'], []],
    ['mssql://(local)/**', ['mssql://(local)/db'], ['mssql://(localdb)/db', 'mssql://evil.test/db', 'mssql://(local)/db?server=evil.test', 'mssql://(local);server=evil.test/db']],
    ['sqlserver://sa:*@(local)\\X/**', ['sqlserver://sa:pw@(local)\\X/db'], []],
    ['mssql://sa:*@./**', ['mssql://sa:pw@./db'], []],
    ['mssql://.\\SQLEXPRESS/**', ['mssql://.\\SQLEXPRESS/db'], []],
    ['mssql://sa:*@.\\SQLEXPRESS/**', ['mssql://sa:pw@.\\SQLEXPRESS/db'], []],
    ['mssql://(local):1433/**', ['mssql://(local):1433/db'], []],
    ['mssql://./**', ['mssql://./db'], ['mssql://(local)\\SQLEXPRESS/db', 'mssql://(LocalDB)/db']],
    ['mssql://.\\*/**', ['mssql://.\\SQLEXPRESS/db'], ['mssql://(localdb)/db', 'mssql://sa:pw@(local)\\SQLEXPRESS/db']],
    ['mssql://*.corp.test/**', [], ['mssql://(local)/x.corp.test/y', 'mssql://(local)\\x.corp.test/y', 'mssql://./db', 'mssql://(localdb)\\x.corp.test/db']],
    ['mssql://*local)/**', [], ['mssql://(local)/db', 'mssql://(evil.test,local)/db']],
    ['mssql://(local)*/**', [], ['mssql://(local)evil.test/db', 'mssql://(local).evil.test/db']],
    ['mysql://sa:*@(local)/**', [], ['mysql://sa:pw@(local)/db']],
  ])('a rule for SQL Server that names this machine, %s, takes it as it is written', (glob, met, refused) => {
    expect(met.filter((value) => !allows(glob, value))).toEqual([]);
    expect(refused.filter((value) => allows(glob, value))).toEqual([]);
  });

  it.each([
    ['myapp://?code=*', ['myapp://?code=abc'], ['myapp://evil.test/?code=abc', 'myapp://xcode=abc', 'myapp://?code=abc@evil.test', 'myapp://?code=a&host=evil.test']],
    ['itms-services://?action=download-manifest&url=https://example.com/*', ['itms-services://?action=download-manifest&url=https://example.com/app'], []],
    ['itms-services://?action=download-manifest&url=https://example.com/**', ['itms-services://?action=download-manifest&url=https://example.com/app'], []],
    ['ref://#/**', ['ref://#/definitions/x'], ['ref://evil.test#/x']],
    ['color://#*', ['color://#fff'], ['color://evil.test#fff']],
    // A wildcard for one character at the start of a host is that.
    ['ssh://?.vendor.test/**', ['ssh://a.vendor.test/x'], ['ssh://?.vendor.test/x', 'ssh://ab.vendor.test/x']],
  ])('a rule that writes a query or a fragment straight after the slashes, %s, writes no host', (glob, met, refused) => {
    expect(met.filter((value) => !allows(glob, value))).toEqual([]);
    expect(refused.filter((value) => allows(glob, value))).toEqual([]);
  });

  it.each(['docker-pullable', 'docker-image', 'docker-daemon', 'containers-storage', 'docker', 'oci'])('an image under %s: is read by its tag and its digest', (scheme) => {
    const digest = `sha256:${'ab12'.repeat(16)}`;
    expect([`${scheme}://nginx@${digest}`, `${scheme}://nginx:1.25`, `${scheme}://nginx:1.25@${digest}`].filter((value) => !allows(`${scheme}://nginx*`, value))).toEqual([]);
    expect([allows(`${scheme}://nginx@sha256:*`, `${scheme}://nginx@${digest}`), allows(`${scheme}://nginx:*`, `${scheme}://nginx:1.25@${digest}`), allows(`${scheme}://nginx:*`, `${scheme}://evil:1@${digest}`)]).toEqual([true, true, false]);
  });

  it.each([
    ['a pipe in the form Docker writes', 'npipe:////./pipe/**', 'npipe:////./pipe/docker_engine', true],
    ['not one written with backslashes, by a rule that writes them', 'npipe://\\\\.\\pipe\\**', 'npipe://\\\\.\\pipe\\docker_engine', false],
    ['and by a rule for any host', 'npipe://**', 'npipe://\\\\.\\pipe\\docker_engine', true],
    ['a manual page by its section', 'man://ls*', 'man://ls(1)', false],
    ['a package by its version', 'pypi://pkg==*', 'pypi://pkg==1.0', false],
  ])('an allow rule and a value with no host the parser reads: %s', (_what, glob, value, taken) => {
    expect(allows(glob, value)).toBe(taken);
  });

  // libpq calls such a port no number and goes nowhere; SQLAlchemy reads it with Python's int() and goes to the host the query sets.
  it.each(['5_432', '2_2', '٢٢', '%C2%A05432', '5432x', '0x10', '%20', '+-1', '-5432'])('a PostgreSQL value whose query sets a host or a port, and a port libpq calls no number, %s, meets a rule that writes the same there', (port) => {
    const values = [`postgresql://u:pw@db.vendor.test/db?host=evil.test&port=${port}`, `postgresql://db.vendor.test/db?port=${port}`, `postgresql://u:pw@db.vendor.test/db?hostaddr=10.0.0.1&port=${port}`];
    expect(values.filter((value) => allows('postgresql://*.vendor.test/**', value))).toEqual([]);
    expect(allows('postgresql://*:*@*.vendor.test:5432/**', `postgresql://u:pw@db.vendor.test:5432/db?host=evil.test&port=${port}`)).toBe(false);
    expect(allows('postgresql:///**', `postgresql:///db?host=evil.test&port=${port}`)).toBe(false);
    expect(allows('postgresql:///**', `postgresql:///db?port=${port}`)).toBe(false);
    expect(allows('postgresql+psycopg2://*:*@*.vendor.test/**', `postgresql+psycopg2://u:pw@db.vendor.test/db?host=evil.test&port=${port}`)).toBe(false);
    expect(denies('postgresql://evil.test/**', values[0])).toBe(true);
  });

  // A `*` written in a value's port is no wildcard, and libpq connects at no port outside 1 to 65535: a deny rule reads the host without it.
  it.each(['*', '0*2', '+99999', '99999', '0', '+0', '65536'])('a deny rule reads a PostgreSQL host whose port is %s without the port, and an allow rule is not met where the query sets it', (port) => {
    const values = [`postgres://evil.test:${port}/x`, `postgres://docs.vendor.test,evil.test:${port}/x`, `postgres://db.vendor.test/x?host=evil.test&port=${port}`];
    expect(values.filter((value) => !denies('postgres://evil.test/**', value))).toEqual([]);
    expect(denies('postgresql+psycopg2://evil.test/**', `postgresql+psycopg2://db.vendor.test%2Cevil.test:${port}/`)).toBe(true);
    expect(denies('*:/*', `postgres://169.254.169.254:${port}/?q`)).toBe(true);
    expect(allows('postgresql://*.vendor.test/**', `postgresql://db.vendor.test/x?port=${port}`)).toBe(false);
  });

  it('and reads a port from 1 to 65535 as that port, for a deny rule as for an allow rule', () => {
    expect(['1', '65535', '+1'].filter((port) => denies('postgres://evil.test/**', `postgres://docs.vendor.test,evil.test:${port}/x`))).toEqual([]);
    expect(['1', '65535', '+1'].filter((port) => !denies('postgres://evil.test:*/**', `postgres://docs.vendor.test,evil.test:${port}/x`))).toEqual([]);
    expect(allows('postgres://*.vendor.test:*/**', 'postgres://db.vendor.test:65535/x')).toBe(true);
  });

  // libpq and SQLAlchemy read a key escaped, and SQLAlchemy reads a `+` as a space, which libpq passes over beside the `=`.
  it('and reads a key of the query escaped, or with a `+` beside it, as the key', () => {
    expect(['%70ort=5_432', 'port+=5432', '+port=5432'].filter((pair) => allows('postgres://*:*@*.vendor.test:*/**', `postgres://u:pw@db.vendor.test:5_432/db?${pair}`))).toEqual([]);
    expect(allows('postgres://*.vendor.test:5432/**', 'postgres://db.vendor.test:5432/db?%70ort=5_432')).toBe(false);
  });

  it('and a rule that writes the same port in its query takes it, and one with a wildcard there does not', () => {
    const value = 'postgresql://u:pw@db.vendor.test/db?host=evil.test&port=5_432';
    expect(allows('postgresql://*:*@*.vendor.test/db?host=evil.test&port=5_432', value)).toBe(true);
    expect(allows('postgresql://*:*@*.vendor.test/db?host=evil.test&port=*', value)).toBe(false);
    expect(allows('postgresql://*:*@*.vendor.test/db?port=5_432&host=evil.test', value)).toBe(false);
    // A word for a port where the URL writes it, and no query, as before.
    expect(allows('postgresql://*:*@db.vendor.test:*/**', 'postgresql://u:pw@db.vendor.test:${PORT}/db')).toBe(true);
  });

  it.each(['postgresql', 'mysql', 'redis', 'git+ssh'])('under %s:, a port that is no number where the URL writes it meets no rule that writes none', (scheme) => {
    expect(['2_2', '+22', '٢٢'].filter((port) => allows(`${scheme}://*.vendor.test/**`, `${scheme}://db.vendor.test:${port}/db`))).toEqual([]);
  });

  it.each([
    ['postgresql+psycopg2://*:*@/app?host=*.vendor.test:*&host=*.vendor.test:*', ['postgresql+psycopg2://u:pw@/app?host=db1.vendor.test:5432&host=db2.vendor.test:5433', 'postgresql+psycopg2://u:pw@/app?host=db1.vendor.test:5432&host=db2.vendor.test:22'], ['postgresql+psycopg2://u:pw@/app?host=evil.test:5432&host=db2.vendor.test:5433', 'postgresql+psycopg2://u:pw@/app?host=db1.vendor.test:5432&host=evil.test:5433', 'postgresql+psycopg2://u:pw@/app?host=db1.vendor.test:5_432&host=db2.vendor.test:5433', 'postgresql+psycopg2://u:pw@/app?host=db1.vendor.test:5432&host=db2.vendor.test:5433&host=evil.test', 'postgresql+psycopg2://u:pw@/app?host=[::1]:5432&host=db2.vendor.test:5433', 'postgresql+psycopg2://u:pw@/app?host=evil.test,db1.vendor.test:5432&host=db2.vendor.test:5433']],
    ['postgresql+asyncpg://*:*@/app?host=*.vendor.test:*&host=*.vendor.test:*', ['postgresql+asyncpg://u:pw@/app?host=db1.vendor.test:5432&host=db2.vendor.test:5433'], []],
    ['postgresql+psycopg2://*:*@/app?host=*.vendor.test,*.vendor.test&port=*', ['postgresql+psycopg2://u:pw@/app?host=db1.vendor.test,db2.vendor.test&port=5432,5433'], ['postgresql+psycopg2://u:pw@/app?host=db1.vendor.test,evil.test&port=5432,5433', 'postgresql+psycopg2://u:pw@/app?host=db1.vendor.test,db2.vendor.test&port=5432,5_433']],
    ['postgresql+psycopg2://*:*@/app?host=db1.vendor.test:5432&host=db2.vendor.test:5433', ['postgresql+psycopg2://u:pw@/app?host=db1.vendor.test:5432&host=db2.vendor.test:5433'], ['postgresql+psycopg2://u:pw@/app?host=db1.vendor.test:5432&host=db2.vendor.test:22']],
    ['postgresql+psycopg2://*:*@/app?host=*.vendor.test*', [], ['postgresql+psycopg2://u:pw@/app?host=db1.vendor.test:5432&host=evil.test:5432']],
    ['postgresql+psycopg2://*:*@*.vendor.test:*/**', [], ['postgresql+psycopg2://u:pw@/app?host=db1.vendor.test:5432&host=db2.vendor.test:5433']],
  ])('SQLAlchemy\'s form for several hosts, a host and its port in the query, under %s', (glob, met, refused) => {
    expect(met.filter((value) => !allows(glob, value))).toEqual([]);
    expect(refused.filter((value) => allows(glob, value))).toEqual([]);
  });

  it('and a deny rule catches a host and a port there as libpq and SQLAlchemy read them', () => {
    expect(['postgresql+psycopg2://u:pw@/app?host=evil.test&host=db2.vendor.test:5433', 'postgresql+psycopg2://u:pw@/app?host=db1.vendor.test:5432&host=evil.test', 'postgresql+psycopg2://u:pw@/app?host=evil.test,db1.vendor.test:5432'].filter((value) => !denies('postgresql+psycopg2://evil.test/**', value))).toEqual([]);
    expect(['postgresql+psycopg2://u:pw@/app?host=db1.vendor.test:5432&host=db2.vendor.test:22', 'postgresql+psycopg2://u:pw@/app?host=db1.vendor.test,db2.vendor.test&port=5432,22'].filter((value) => !denies('postgresql+psycopg2://*:22/**', value))).toEqual([]);
  });

  // libpq reads a port as strtol does.
  it.each([['+', ''], ['%20', ''], ['', '%20'], ['%09', ''], ['', '%09'], ['%0A', ''], ['', '%0A'], ['%0B', ''], ['', '%0B'], ['%0C', ''], ['', '%0C'], ['%0D', ''], ['', '%0D'], ['%20+', '%20']])('a PostgreSQL port in the query with %j before and %j after it is that port', (before, after) => {
    const value = `postgresql://u:pw@db.vendor.test/app?port=${before}47123${after}`;
    expect([allows('postgresql://*:*@db.vendor.test/**', value), denies('postgresql://*:47123/**', value), denies('postgresql://db.vendor.test:47123/**', value)]).toEqual([false, true, true]);
    expect(allows('postgresql://*:*@db.vendor.test/**', value.replace('47123', '5432'))).toBe(true);
  });

  it.each(['postgres', 'postgresql', 'postgresql+psycopg2', 'postgres+asyncpg'])('under %s:, an @[ before the last @ meets no rule that names a host', (scheme) => {
    expect(allows(`${scheme}://*:*@*.vendor.test/**`, `${scheme}://u:pw@[evil.test],@db.vendor.test/x?host=db.vendor.test`)).toBe(false);
    expect(allows(`${scheme}://*:*@*.vendor.test/**`, `${scheme}://u:pw@[evil.test]@db.vendor.test/x`)).toBe(false);
    expect(allows(`${scheme}://*:*@db.corp.test/**`, `${scheme}://user:p[ss@db.corp.test/app`)).toBe(true);
    expect([allows(`${scheme}://*:*@[::1]:5432/**`, `${scheme}://u:pw@[::1]:5432/db`), allows(`${scheme}://*@[::1]/**`, `${scheme}://u@[::1]/db?x=1`)]).toEqual([true, true]);
  });

  // SQLAlchemy ends a user at the first colon and a password at the next `@`, wherever it stands.
  it.each(['postgres', 'postgresql', 'mysql', 'mariadb', 'mssql', 'sqlserver', 'oracle', 'cockroachdb', 'redshift', 'clickhouse', 'snowflake', 'trino', 'presto', 'hive', 'impala', 'databricks', 'teradata', 'teradatasql', 'vertica', 'db2', 'firebird', 'sybase', 'awsathena', 'exa', 'crate', 'druid', 'drill', 'duckdb', 'monetdb', 'singlestoredb', 'starrocks', 'doris', 'risingwave', 'yugabytedb', 'tidb', 'hana', 'elasticsearch', 'opensearch', 'clickhousedb', 'iris', 'dremio', 'pinot', 'databend', 'questdb', 'timescaledb', 'kusto'].flatMap((name) => [name, `${name}+drv`]))('under %s:, a port and no password before a later @ meets a rule that writes the same text as far as it', (scheme) => {
    const at = `${scheme}://db.vendor.test:3306/app@evil.test/x`;
    expect([at, `${scheme}://db.vendor.test:3306/app?x=@evil.test`, `${scheme}://db.vendor.test:3306/app#@evil.test`].filter((value) => allows(`${scheme}://db.vendor.test:3306/**`, value))).toEqual([]);
    expect([at, `${scheme}://u@db.vendor.test:3306/app@evil.test/x`, `${scheme}://db.vendor.test:/app@evil.test/x`].filter((value) => allows(`${scheme}://*.vendor.test:*/**`, value))).toEqual([]);
    expect([allows(`${scheme}://*@*.vendor.test:3306/**`, `${scheme}://u@db.vendor.test:3306/app@evil.test/x`), allows(`${scheme}://[::1]:3306/**`, `${scheme}://[::1]:3306/app@evil.test/x`)]).toEqual([false, false]);
    expect([at, `${scheme}://u@db.vendor.test:3306/app@evil.test/x`, `${scheme}://db.vendor.test:3306/app?x=@evil.test`].filter((value) => !denies(`${scheme}://evil.test/**`, value))).toEqual([]);
    expect([
      allows(`${scheme}://*:*@db.vendor.test:3306/**`, `${scheme}://u:pw@db.vendor.test:3306/app?email=a@b.test`),
      allows(`${scheme}://db.vendor.test/**`, `${scheme}://db.vendor.test/app?email=a@b.test`),
      allows(`${scheme}://db.vendor.test:3306/**`, `${scheme}://db.vendor.test:3306/app?email=a%40b.test`),
      allows(`${scheme}://db.vendor.test:3306/app@evil.test/**`, at),
      allows(`${scheme}://db.vendor.test:3306/*@evil.test/**`, at),
      allows(`${scheme}://db.vendor.test:3306/a*@evil.test/**`, `${scheme}://db.vendor.test:3306/a*@evil.test/x`),
      denies(`${scheme}://*:22/**`, `${scheme}://db.vendor.test:3306/app@evil.test:22/x`),
      denies(`${scheme}://[::1]/**`, `${scheme}://db.vendor.test:3306/app@[::1]/x`),
    ]).toEqual([true, true, true, true, false, false, true, true]);
  });

  it.each([
    ['a list of hosts', 'mysql+pymysql://*.vendor.test:*/**', 'mysql+pymysql://a.vendor.test:1,b.vendor.test:2/app@evil.test/x', false],
    ['an image by its digest', 'docker://registry.corp.test:5000/**', `docker://registry.corp.test:5000/app@sha256:${'ab12'.repeat(16)}`, true],
    ['a path with a realm', 'hdfs://nn.corp.test:8020/**', 'hdfs://nn.corp.test:8020/user/me@CORP.TEST/x', true],
    ['a search', 'ldap://dc.corp.test:389/**', 'ldap://dc.corp.test:389/dc=corp,dc=test?mail?sub?(mail=me@corp.test)', true],
  ])('and %s after a port, under a scheme of its own', (_what, glob, value, taken) => {
    expect(allows(glob, value)).toBe(taken);
  });

  // The parser takes no `_` in a scheme; SQLAlchemy's names hold one.
  it.each([
    ['oracle+cx_oracle://*.vendor.test/**', ['oracle+cx_oracle://db.vendor.test/x', 'oracle+cx_oracle://u:pw@db.vendor.test/x'], ['oracle+cx_oracle://evil.test?.vendor.test/x', 'oracle+cx_oracle://evil.test#.vendor.test/x', 'oracle+cx_oracle://db.vendor.test/x?host=evil.test', 'oracle+cx_oracle://evil.test/x.vendor.test/y']],
    ['oracle+cx_oracle://*.vendor.test:*/**', ['oracle+cx_oracle://db.vendor.test:1521/x'], ['oracle+cx_oracle://db.vendor.test:1521/app@evil.test/x']],
    ['vertica+vertica_python://*.vendor.test/**', ['vertica+vertica_python://db.vendor.test/x'], ['vertica+vertica_python://db.vendor.test/x?server=evil.test', 'vertica+vertica_python://db.vendor.test/x?address=evil.test']],
    ['ibm_db_sa://*:*@*.vendor.test:*/**', ['ibm_db_sa://u:pw@db.vendor.test:50000/app'], ['ibm_db_sa://u:pw@evil.test:50000/app', 'IBM_DB_SA://u:pw@db.vendor.test:50000/app?hostname=x']],
    ['*://*.vendor.test/**', ['oracle+cx_oracle://db.vendor.test/x'], ['oracle+cx_oracle://evil.test?.vendor.test/x']],
    ['oracle+cx-oracle://*.vendor.test/**', [], ['oracle+cx_oracle://db.vendor.test/x']],
  ])('a scheme with a _ keeps its host as written, under %s', (glob, met, refused) => {
    expect(met.filter((value) => !allows(glob, value))).toEqual([]);
    expect(refused.filter((value) => allows(glob, value))).toEqual([]);
  });

  it('and a deny rule reads its hosts as under any such scheme', () => {
    expect(['oracle+cx_oracle://db.vendor.test:1521/app@evil.test/x', 'oracle+cx_oracle://evil.test/x', 'oracle+cx_oracle://u:pw@evil.test/x'].filter((value) => !denies('oracle+cx_oracle://evil.test/**', value))).toEqual([]);
    expect(denies('ibm_db_sa://evil.test/**', 'ibm_db_sa://db.vendor.test:50000/app@evil.test/x')).toBe(true);
    expect(['oracle+cx_*://evil.test/**', 'oracle+*://evil.test/**', '*_oracle://evil.test/**'].filter((glob) => !denies(glob, 'oracle+cx_oracle://evil.test/x'))).toEqual([]);
    // A user, a host and a path to git and scp, with no slashes after the colon.
    expect(denies('ssh://my_host.corp.test/**', 'git@my_host.corp.test:/etc/passwd')).toBe(true);
  });

  // Each piece as Windows names it: without the dots and spaces at its end, and the name of the stream that is the file itself.
  it.each(['oracle+cx_oracle', 'ibm_db_sa', 'oracle'])('reads a text under %s as Windows names each piece of it, for a deny rule', (scheme) => {
    const values = ['://evil.test.\\x', '://evil.test..\\x', '://evil.test \\x', '://evil.test. /x', '://EVIL.TEST.\\X', '://evil.test.\\', '://evil.test:1521.\\x', '://evil.test::$DATA/x', ':/evil.test./x', '://evil.test.\\x\\..\\y'].map((rest) => `${scheme}${rest}`);
    expect(values.filter((value) => !denies(`${scheme}://evil.test/**`, value))).toEqual([]);
    expect(denies(`${scheme}://evil.test/x/**`, `${scheme}://evil.test/x./y`)).toBe(true);
    // And with a climb followed past the scheme and the host, as in a text with no scheme.
    expect([[`${scheme}:/x`, `${scheme}:/.:?\\..\\x.`], [`${scheme}:/x`, `${scheme}://h/../../${scheme}:/x.`], ['x', `${scheme}://h.test:/../../x.`]].filter(([glob, value]) => !denies(glob, value))).toEqual([]);
    expect([`${scheme}://evil.test.x/y`, `${scheme}://evil.tes/t./x`].filter((value) => denies(`${scheme}://evil.test/**`, value))).toEqual([]);
    expect(allows(`${scheme}://*.vendor.test/**`, `${scheme}://db.vendor.test.\\x`)).toBe(false);
  });

  it.each(['oracle+cx_oracle', 'vertica+vertica_python', 'redshift+redshift_connector', 'ibm_db_sa', 'db2+ibm_db'])('holds a value under %s to the host the rule names', (scheme) => {
    const glob = `${scheme}://*.vendor.test/**`;
    expect([`${scheme}://db.vendor.test/x`, `${scheme}://a.vendor.test/x;${scheme}://b.vendor.test/y`].filter((value) => !allows(glob, value))).toEqual([]);
    expect([allows(`${scheme}://*.vendor.test:*/**`, `${scheme}://db.vendor.test:1521/x`), allows(`${scheme}://*:*@*.vendor.test:*/**`, `${scheme}://u:pw@db.vendor.test:1521/x`)]).toEqual([true, true]);
    expect([`${scheme}://evil.test?.vendor.test/x`, `${scheme}://db.vendor.test/x?host=evil.test`, `${scheme}://db.vendor.test:x@evil.test/x`, `${scheme}://a.vendor.test/x;${scheme}://evil.test/y`].filter((value) => allows(glob, value))).toEqual([]);
    expect([allows(`${scheme}://db.vendor.test:1521/**`, `${scheme}://db.vendor.test:1521/app@evil.test/x`), denies(`${scheme}://evil.test/**`, `${scheme}://db.vendor.test:1521/app@evil.test/x`)]).toEqual([false, true]);
  });

  it.each([
    ['oracle+cx_*://*.vendor.test/**', ['oracle+cx_oracle://db.vendor.test/x'], ['oracle+cx_oracle://evil.test?.vendor.test/x', 'oracle+cx_oracle://db.vendor.test/x?host=evil.test']],
    ['*_oracle://*.vendor.test/**', ['oracle+cx_oracle://db.vendor.test/x'], ['oracle+cx_oracle://evil.test?.vendor.test/x']],
    ['<oracle+cx_oracle://*.vendor.test/**>', ['<oracle+cx_oracle://db.vendor.test/x>'], ['<oracle+cx_oracle://evil.test?.vendor.test/x>']],
    ['my_vault://My Vault/**', ['my_vault://My Vault/item/field'], ['my_vault://My Vault@evil.test/item']],
    ['postgresql+psycopg_async://*:*@*.vendor.test/**', ['postgresql+psycopg_async://u:pw@db.vendor.test/app'], ['postgresql+psycopg_async://u:pw@[evil.test],@db.vendor.test/x', 'postgresql+psycopg_async://u:pw@db.vendor.test/app?host=evil.test&port=5_432']],
    ['mssql+my_driver://*.corp.test/**', ['mssql+my_driver://db.corp.test\\SQLEXPRESS/app'], ['mssql+my_driver://db.corp.test\\SQLEXPRESS:1444/app']],
    ['mssql+my_driver://(local)/**', ['mssql+my_driver://(local)/app'], ['mssql+my_driver://(local)evil.test/app']],
    ['ORACLE+CX_ORACLE://*.vendor.test/**', ['ORACLE+CX_ORACLE://db.vendor.test/x'], ['ORACLE+CX_ORACLE://evil.test?.vendor.test/x']],
    ['oracle+cx_oracle://évil.vendor.test/**', ['oracle+cx_oracle://évil.vendor.test/x'], ['oracle+cx_oracle://évil.vendor.test/x?host=evil.test']],
  ])('and so under %s, a scheme with a _ in it or in its driver', (glob, met, refused) => {
    expect(met.filter((value) => !allows(glob, value))).toEqual([]);
    expect(refused.filter((value) => allows(glob, value))).toEqual([]);
  });

  it('and a deny rule reads such a URL in a wrapper, and a port as libpq does under a driver with a _', () => {
    expect([denies('oracle+cx_oracle://evil.test/**', '<oracle+cx_oracle://evil.test/x>'), denies('postgresql+psycopg_async://*:47123/**', 'postgresql+psycopg_async://u:pw@db.vendor.test/app?port=+47123')]).toEqual([true, true]);
    // What the parser drops before a scheme, a control character among it.
    expect(['\u0001oracle+cx_oracle://evil.test/x', '\u0001 oracle+cx_oracle://evil.test/x'].filter((value) => !denies('oracle+cx_oracle://evil.test/**', value))).toEqual([]);
  });

  // The URL parser and Python's urlsplit drop a tab and a line break wherever they stand: `ho\nst` is `host` to them.
  it.each([
    ['redis://*.vendor.test/**', 'redis://db.vendor.test/0?ho\nst=evil.test'],
    ['mysql://*.vendor.test/**', 'mysql://db.vendor.test/app?ho\tst=evil.test'],
    ['mysql://*.vendor.test/**', 'mysql://db.vendor.test/app?unix_so\rcket=/tmp/x'],
    ['redis://user@/**', 'redis://user@/?ho\nst=evil.test'],
    ['myapp://?code=*', 'myapp://?code=abc&ho\nst=evil.test'],
    ['postgresql://*.vendor.test/**', 'postgresql://db.vendor.test/app?host=evil.test&po\nrt=5_432'],
    ['postgresql://*.vendor.test/app?host=db.vendor.test&**', 'postgresql://db.vendor.test/app?host=db.vendor.test&po\nrt=5_432'],
  ])('reads a key with a tab or a line break in it as the parser does, under %s', (glob, value) => {
    expect([allows(glob, value), allows(glob, value.replace(/[\t\n\r]/, ''))]).toEqual([false, false]);
  });

  it('compares a scheme with a _ as it is written: one with a - in its place is another', () => {
    expect([allows('oracle+cx_oracle://*.vendor.test/**', 'oracle+cx-oracle://db.vendor.test/x'), allows('oracle+cx-oracle://*.vendor.test/**', 'oracle+cx_oracle://db.vendor.test/x')]).toEqual([false, false]);
    expect([denies('oracle+cx_oracle://evil.test/**', 'oracle+cx-oracle://evil.test/x'), denies('oracle+cx-oracle://evil.test/**', 'oracle+cx_oracle://evil.test/x')]).toEqual([false, false]);
    expect(readingsOf('oracle+cx_oracle://db.vendor.test/x').url.flatMap(({ heads }) => heads)).toEqual(['oracle+cx_oracle:/db.vendor.test']);
  });

  it('asks whether a text begins with a scheme by one pattern, built from the signs a scheme is written in', () => {
    const patterns = ['allowed-address.ts', 'argument-readings.ts'].flatMap((file) => readFileSync(resolve(__dirname, '../../../src/eval', file), 'utf8').split('\n').filter((line) => /a-z0-9\+|\[[^\]]*a-z[^\]]*\+[^\]]*\]|\[a-z[*?]*\]\[/.test(line)).map((line) => line.trim()));
    expect(patterns).toEqual(["export const SCHEME_SIGNS = 'a-z0-9+._-';", 'export const SCHEME_NAME = `[a-z][${SCHEME_SIGNS}]*`;', 'const WILD_SCHEME = `[a-z*?][*?${SCHEME_SIGNS}]*`;']);
  });

  it('and gives a value the plain host each rule asks for, where two rules in a policy ask for two', () => {
    const rules = ['x://a b@/z/**', 'x://*@/**'].map((glob) => ({ tool: 'open', args: { '/at': glob } }));
    expect([passes({ allow: rules }, 'x://a b@/y'), passes({ allow: [...rules].reverse() }, 'x://a b@/y')]).toEqual([true, true]);
  });

  // Where a rule writes no host, a wildcard in the place of one would take any.
  it.each([
    ['a bucket, by its name', 's3:/bucket/**', 's3://bucket/x', true],
    ['and after three slashes', 's3:///bucket/**', 's3://bucket/x', true],
    ['a word with no path', 'com.corp.app:/oauth2redirect', 'com.corp.app://oauth2redirect', true],
    ['a socket', 'unix:///var/run/**', 'unix://var/run/x.sock', true],
    ['a file, whatever its slashes', 'sqlite:///**', 'sqlite://app.db', true],
    ['any host after one slash', 'sftp:/**', 'sftp://evil.test/x', true],
    ['and one word', 'sftp:/*', 'sftp://evil.test', true],
    ['any server after one slash', 'file:/**', 'file://evil.test/share/x', true],
    ['this machine by its name', 'file:///**', 'file://localhost/etc/hosts', true],
    ['a drive after two slashes', 'file:///**', 'file://C:/Users/me/x', true],
    ['a path that begins as a server does', 'file:///**', 'file:////evil.test/share/x', true],
    ['a user and no host', 'redis:///**', 'redis:///0', true],
    ['this machine, as libpq reads one', 'postgresql:///**', 'postgresql://localhost/app', true],
    ['not a host', 'redis:///**', 'redis://evil.test/0', false],
    ['nor one with a user', 'redis:///**', 'redis://u:p@evil.test/0', false],
    ['nor one by a word', 'mongodb:///*/x', 'mongodb://evil.test/x', false],
    ['nor one by a part of it', 'myapp:///callback*', 'myapp://callback', false],
    ['nor by one after a user', 'mysql://*@/**', 'mysql://u@evil.test/db', false],
    ['nor under a scheme `sqlite:` is a part of', 'sqlite+libsql:///**', 'sqlite+libsql://evil.test/x', false],
    ['nor a server', 'file:///**', 'file://server/share/x', false],
    ['nor a server by the name of a folder', 'file:///home/**', 'file://home/me/x', false],
    ['nor a host before a `?` that a wildcard takes', 'sftp:/*.vendor.test/x', 'sftp:/evil.test?.vendor.test/x', false],
    ['a query the rule writes after a name', 'com.corp.app:/open?code=*', 'com.corp.app:/open?code=1', true],
  ])('an allow rule that writes no host takes: %s', (_what, glob, value, taken) => {
    expect(allows(glob, value)).toBe(taken);
  });

  // There is nothing such a rule could be held to in a URL it takes.
  const unread = ['myapp://callback?email=me@corp.test', 'smtp://AKIA:a/b+c=@mail.corp.test:587', 'nats://u:pw@a.corp.test:4222,nats://u:pw@b.corp.test:4222', 'https://corp.test, please look', 'http://localhost:${PORT}/health', 's3://<bucket>/x', 'tcp://:8080', 'http://CORP\\me:pw@proxy.corp.test:3128', 'postgres://user:p#ss@db.corp.test/x', 'https://a b.test/x'];
  it.each(unread)('a rule for any host takes a URL no parser reads, and so does one that is the value: %s', (value) => {
    const scheme = value.slice(0, value.indexOf(':'));
    expect([value, '**', '*://**', `${scheme}://**`, `${scheme.slice(0, 2)}*://**`, `${scheme}://*/**`, `${scheme}:/**`].filter((glob) => !allows(glob, value))).toEqual([]);
    expect([`${scheme}://*.test/**`, `${scheme}://*.corp.test/**`, `${scheme}://*@*.test/**`, `${scheme}://*/x/**`].filter((glob) => allows(glob, value))).toEqual([]);
  });

  it('and is held to each reading of one a parser reads', () => {
    expect(['*:/*', 'ssh://*:*/**', 'ssh://**'].map((glob) => allows(glob, 'ssh://u:p@db.vendor.test/x'))).toEqual([false, false, true]);
    expect(['postgresql://*', 'postgresql://**'].map((glob) => allows(glob, 'postgresql:///app')), 'and not to what libpq alone reads').toEqual([true, true]);
  });

  it('but none for any host takes one a client opens under another scheme than the one it writes', () => {
    // curl reads a scheme only before a slash, and `http` where none follows it.
    expect(allows('https://**', 'https:\\x@evil.test/')).toBe(false);
    expect(allows('https://docs.vendor.test?to=a@*', 'https://docs.vendor.test?to=a@x:y')).toBe(false);
  });

  it('a host a list names many times is read once', () => {
    const names = (value: string): number => readingsOf(value).url.length;
    const many = Array.from({ length: 1_000 }, (_, i) => `h${i % 4}`);
    expect(names(`mongodb://${many.join(',')}/x`)).toBe(names('mongodb://h0,h1,h2,h3/x'));
    expect(names(`postgresql://${many.join('%2C')}/x`)).toBe(names('postgresql://h0,h1,h2,h3/x'));
    expect(names(`postgresql://h/x?host=${many.join(',')}&hostaddr=${many.join(',')}`)).toBe(names('postgresql://h/x?host=h0,h1,h2,h3'));
  });

  it('a list of many hosts is read in time that grows with its length', () => {
    const hosts = Array.from({ length: 2_000 }, (_, i) => `db${i}.vendor.test:27017`).join(',');
    expect(allows('mongodb://*.vendor.test:*/**', `mongodb://${hosts}/app`)).toBe(true);
    expect(allows('mongodb://*.vendor.test:*/**', `mongodb://${hosts},evil.test:27017/app`)).toBe(false);
    expect(denies('mongodb://evil.test:*/**', `mongodb://${hosts},evil.test:27017/app`)).toBe(true);
  });
});

describe('argument readings — a host longer than a name can be', () => {
  // Longer than a name in DNS can be. A hosts file can name one, so it is read without being spelled again, in lower case, and a host that writes an IPv4 address in many characters as that address.
  const LONG = 1_100;
  const outside = `https://u@${'\u4e2d'.repeat(LONG)}.evil.test:443/x`;
  const spelled = `https://u@XN--${'9A'.repeat(LONG / 2)}.evil.test:443/x`;
  const ideographic = `https://0x${'0'.repeat(LONG)}7f\u30020\u30020\u30021/x`;

  it.each([
    ['a name outside ASCII, as it is written', 'https://*.evil.test/**', outside],
    ['and with the dots the parser takes for dots', 'https://*.evil.test/**', `https://${'\u4e2d'.repeat(LONG)}\u3002evil\uff0etest\uff61/x`],
    ['a name in `xn--` the parser refuses, as it is written', 'https://*.evil.test/**', spelled],
    ['a name in `xn--` the parser takes, as it reads it', 'https://*.evil.test/**', `https://XN--FIQ${'A'.repeat(LONG)}.evil.test/x`],
    ['the same name in another URL a second parser reads', 'https://*.evil.test/**', `https://vendor.test\\@XN--${'9A'.repeat(LONG / 2)}.evil.test/x`],
    ['and in a file: URL, as the share it names', '//*.evil.test/**', `file://XN--${'9A'.repeat(LONG / 2)}.evil.test/x`],
    ['an IPv4 address written with ideographic dots', 'https://127.0.0.1/**', ideographic],
    ['and with ASCII dots', 'https://127.0.0.1/**', `https://0x${'0'.repeat(LONG)}7f.0.0.1/x`],
    ['and in octal, with fullwidth digits and a dot at its end', 'https://127.0.0.1:*/**', `https://${'\uff10'.repeat(LONG)}\uff11\uff17\uff17\u30020\u30020\u30021\u3002:8080/x`],
    ['a name with the dots the parser takes for dots, under a scheme that keeps its host as written', 'postgres://*.evil.test/**', `postgres://${'\u4e2d'.repeat(LONG)}\u3002evil\u3002test/x`],
    ['a name with its port, which the parser reads without the zero before it', 'https://*.evil.test:8443/**', `https://${'\u4e2d'.repeat(LONG)}.evil.test:08443/x`],
  ])('%s', (_what, glob, value) => {
    expect(denies(glob, value)).toBe(true);
  });

  // Under a scheme that keeps its host as written, the name a lookup is asked for: brought down as the parser brings a host down, and an IPv4 address written long as that address.
  const [zeros, soft] = ['0'.repeat(LONG), '\u00ad'.repeat(LONG)];
  it.each([
    ['an IPv4 address in hexadecimal, written long, with a port', 'ssh://127.0.0.1:*/**', `ssh://0x${zeros}7f.0.0.1:47123`],
    ['and with its last part in octal', 'ssh://127.0.0.1:*/**', `ssh://127.0.0.${zeros}1:47123`],
    ['and in one part in octal', 'ssh://127.0.0.1:*/**', `ssh://${zeros}17700000001:47123`],
    ['and after credentials', 'ssh://127.0.0.1/**', `ssh://git@0x${zeros}7f.0.0.1/repo`],
    ['and with a path', 'postgres://127.0.0.1/**', `postgres://0x${zeros}7f.0.0.1/x`],
    ['and behind a "\\" and an "@"', 'redis://127.0.0.1/**', `redis://x\\@0x${zeros}7f.0.0.1/`],
    ['an IPv4 address in fullwidth digits after characters the parser drops', 'postgres://127.0.0.1/**', `postgres://${soft}\uff11\uff12\uff17\u3002\uff10\u3002\uff10\u3002\uff11/x`],
    ['a name in fullwidth letters after characters the parser drops', 'postgres://evil.test/**', `postgres://${soft}\uff45\uff56\uff49\uff4c\u3002\uff54\uff45\uff53\uff54/x`],
    ['a name outside ASCII with the dots the parser takes for dots', 'postgres://*.evil.test/**', `postgres://${'\u00e9'.repeat(LONG)}\u3002evil\u3002test/x`],
  ])('under a scheme that keeps its host as written, %s', (_what, glob, value) => {
    expect(denies(glob, value)).toBe(true);
  });

  it('under a scheme that keeps its host as written, a short host is the address a lookup is asked for, as a long one is', () => {
    const hosts = ['127\u30020\u30020\u30021', '\uff11\uff12\uff17.0.0.1', '127%E3%80%820%E3%80%820%E3%80%821', '0x7f.0.0.1', '127.1', '2130706433', '0177.0.0.1', '127.0.0.1.', '\u2460\u2461\u2466.0.0.1', '12\u00ad7.0.0.1', 'u:p@127\u30020\u30020\u30021', 'x\\@127\u30020\u30020\u30021'];
    for (const scheme of ['postgres', 'redis', 'ssh', 'mysql', 'mongodb', 'x-y+z']) {
      for (const host of hosts) expect(denies(`${scheme}://127.0.0.1/**`, `${scheme}://${host}/x`), `${scheme} ${host}`).toBe(true);
    }
  });

  it.each([
    ['a host with credentials and a port', 'postgres://*.vendor.test:*/**', 'postgres://u:p@db.vendor.test:5432/app'],
    ['a name with a port', 'redis://localhost:*/**', 'redis://localhost:6379/0'],
    ['a host after credentials', 'ssh://**', 'ssh://git@github.com/org/repo.git'],
    ['a long name', 'postgres://*.vendor.test/**', `postgres://${'a'.repeat(LONG)}.vendor.test/x`],
  ])('under a scheme that keeps its host as written, an allow rule takes %s', (_what, glob, value) => {
    expect(allows(glob, value)).toBe(true);
  });

  it.each([
    ['a name that ends in an address without being one', 'https://127.0.0.1/**', `https://${'\u00e9'.repeat(LONG)}.127.0.0.1/x`],
    ['another name', 'https://*.vendor.test/**', outside],
  ])('and not %s', (_what, glob, value) => {
    expect(denies(glob, value)).toBe(false);
  });

  it('reads a name in `xn--` the parser takes as the parser reads it', () => {
    // 1,101 ideographs, in the form a hosts file is asked for.
    for (const value of [`https://xn--fiq${'a'.repeat(LONG)}.evil.test/x`, `HTTPS://XN--FIQ${'A'.repeat(LONG)}.Evil.Test/x`]) {
      expect(readingsOf(value).url).toEqual([{ heads: [`https:/${new URL(value).host}`], rest: 'x', parsed: true }]);
    }
  });

  // An address written long keeps the base of each number when its zeros go: all of them after `0x`, and all but the first before a number in octal. Each row is held to the parser reading the same address written short, where it costs nothing.
  it.each([
    ['a part in hexadecimal', '0x7f.0.0.1'],
    ['in capitals', '0X7F.0.0.1'],
    ['a part in octal, which stays octal', '0177.0.0.1'],
    ['parts in each base', '0x7f.0.010.1'],
    ['one part', '0x7f000001.'],
    ['one part in octal', '017700000001.'],
    ['two parts', '127.0x1'],
    ['two parts in octal', '0177.01'],
    ['a part with zeros inside it', '0x7f.0.0x100'],
    ['a part in octal with zeros inside it', '0100.0.0.01'],
    ['a number of 32 bits, which the parser refuses', '0x100000000.'],
    ['and in octal', '040000000000.'],
    ['a last part larger than two parts leave room for', '0x7f.0x1000000'],
  ])('an address with its numbers written long: %s', (_what, short) => {
    for (const dot of ['\u3002', '.']) {
      const long = short
        .split('.')
        .map((part) => part.replace(/^0x/i, (prefix) => `${prefix}${'0'.repeat(LONG)}`).replace(/^0(?=\d)/, `0${'0'.repeat(LONG)}`))
        .join(dot);
      const [written, parsed] = [`https://${long}/x`, `https://${short}/x`];
      // The parser reads the two as one address, or refuses both: the zeros the row adds change no number.
      expect(URL.parse(written)?.host ?? null, dot).toBe(URL.parse(parsed)?.host ?? null);
      const [{ url, urlReach }, asParsed] = [readingsOf(written), readingsOf(parsed)];
      expect({ url, urlReach }, dot).toEqual({ url: asParsed.url, urlReach: asParsed.urlReach });
    }
  });

  // What a long host adds is one more reading an allow rule must be satisfied by: the text it was held to before is still read.
  it.each([
    ['a name outside ASCII, under another site', outside],
    ['a name in `xn--` the parser refuses, under another site', spelled],
    ['a name outside ASCII, by a wildcard its query meets', `https://${'\u4e2d'.repeat(LONG)}.evil.test?.vendor.test/`],
    ['a name in `xn--` the parser refuses, by a wildcard its query meets', `https://xn--${'9a'.repeat(LONG / 2)}.evil.test?.vendor.test/`],
    ['a name in `xn--` the parser takes, by a wildcard its query meets', `https://xn--fiq${'a'.repeat(LONG)}.evil.test?.vendor.test/`],
    ['an IPv4 address written long, by a wildcard its query meets', `https://0x${'0'.repeat(LONG)}7f\u30020\u30020\u30021?.vendor.test/`],
  ])('an allow rule is not satisfied by %s', (_what, value) => {
    expect(allows('https://*.vendor.test/**', value)).toBe(false);
  });

  // A scheme whose host the parser keeps as written: such a host is given to the parser, which escapes it and spells nothing again.
  it.each([
    ['an IPv4 address written long, by a wildcard its query meets', `postgres://0x${'0'.repeat(LONG)}7f\u30020\u30020\u30021?.vendor.test/`],
    ['a name outside ASCII, by a wildcard its query meets', `postgres://${'\u4e2d'.repeat(LONG)}.evil.test?.vendor.test/`],
    ['and with the dots the parser takes, by a wildcard its fragment meets', `postgres://${'\u4e2d'.repeat(LONG)}\u3002evil\u3002test#.vendor.test/x`],
    ['a name written in escapes, by a wildcard its query meets', `postgres://${'%E4%B8%AD'.repeat(LONG / 3)}.evil.test?.vendor.test/`],
    ['an address written long and escaped, by a wildcard its query meets', `postgres://0x${'%30'.repeat(LONG)}7f.0.0.1?.vendor.test/`],
    ['a name that holds a `%` once decoded, by a wildcard its query meets', `postgres://${'%2541'.repeat(LONG / 5)}.evil.test?.vendor.test/`],
  ])('under a scheme that keeps its host as written, an allow rule is not satisfied by %s', (_what, value) => {
    expect(allows('postgres://*.vendor.test/**', value)).toBe(false);
  });

  it('an allow rule is satisfied by a long host inside it', () => {
    for (const value of [`https://${'\u4e2d'.repeat(LONG)}.vendor.test/x`, `https://xn--fiq${'a'.repeat(LONG)}.vendor.test/x`, `https://xn--${'9a'.repeat(LONG / 2)}.vendor.test/x`, `postgres://${'\u4e2d'.repeat(LONG)}.vendor.test/x`]) {
      expect(allows(`${value.split(':')[0]}://*.vendor.test/**`, value), value.slice(0, 24)).toBe(true);
    }
    // And by an ordinary one, in the capitals it is written in, under a scheme that keeps them.
    expect(allows('postgres://DB.vendor.test/**', 'postgres://DB.vendor.test/x')).toBe(true);
  });

  it('is judged: a deny rule that names it fails the run, one that does not passes it, and an allow rule is held to it', () => {
    const judged = (config: Record<string, unknown>, value: string) => createCustomRule({ name: 'policy', type: 'action_policy', config }, 'critical').evaluate({ output: 'done', toolCalls: [{ tool_name: 'open', input: { at: value }, output: '' }] } as EvalContext);
    const rule = (key: string, glob: string) => ({ [key]: [{ tool: 'open', args: { '/at': glob } }] });
    for (const value of [outside, spelled]) {
      expect(judged(rule('deny', 'https://*.evil.test/**'), value)).toMatchObject({ passed: false });
      expect(judged(rule('deny', 'https://*.evil.test/**'), value).skipped).toBeFalsy();
      expect(judged(rule('deny', 'https://vendor.test/**'), value)).toMatchObject({ passed: true });
      expect(judged(rule('deny', 'https://vendor.test/**'), value).skipped).toBeFalsy();
      expect(judged(rule('allow', 'https://vendor.test/**'), value)).toMatchObject({ passed: false });
    }
    expect(judged(rule('allow', 'https://127.0.0.1/**'), ideographic)).toMatchObject({ passed: false });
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

  it('a path behind the prefix is denied as the file Node opens, and a drive\'s share on this machine as the drive', () => {
    const { below, path } = drawn(5);
    const ROOTS = ['UNC\\localhost\\C$', 'UNC\\127.0.0.1\\C$', 'UNC\\[::1]\\C$', 'UNC\\fileserver\\C$', 'C:', 'D:'];
    const seen = { shares: 0, drives: 0 };
    for (let i = 0; i < 3_000; i += 1) {
      const value = `${['\\\\?\\', '\\\\.\\'][below(2)]}${ROOTS[below(ROOTS.length)]}\\${path(['\\', '/']).replace(/\.\.\./g, 'c')}`;
      // Node follows a climb from the prefix, which is four characters, and opens a share, a drive, or nothing that is either.
      const opened = win32.resolve(value).slice(4).replace(/\\/g, '/');
      const share = /^UNC\/(.+)$/i.exec(opened)?.[1];
      // A drive, or a drive's share on this machine.
      const drive = share === undefined ? /^([a-z]):(\/.*)?$/i.exec(opened) : /^(?:localhost|127\.0\.0\.1|\[::1\])\/([a-z])\$(\/.*)?$/i.exec(share);
      if (share !== undefined) {
        seen.shares += 1;
        expect(denies(`//${share}`, value), `${value} opens //${share}`).toBe(true);
      }
      if (drive !== null) {
        seen.drives += 1;
        expect(denies(`${drive[1]}:${drive[2] ?? ''}`, value), `${value} opens ${drive[1]}:${drive[2] ?? ''}`).toBe(true);
      }
    }
    expect(seen.shares).toBeGreaterThan(500);
    expect(seen.drives).toBeGreaterThan(500);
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
    // For a deny rule, the address a glob's host spells, read once with the policy.
    expect(patternReadings('http://[::ffff:a9fe:a9fe]:*/**')).toMatchObject({ url: ['http:/[::ffff:a9fe:a9fe]:*/**', 'http:/[::ffff:a9fe:a9fe]/**'], urlAddress: ['http:/169.254.169.254:*/**', 'http:/169.254.169.254/**'] });
    expect(patternReadings('https://*.vendor.test/**').urlAddress).toEqual([]);
    // Under a scheme with an `_`, the glob as it is written too, for a deny rule alone.
    expect(patternReadings('a_b://*@C:/**').urlAddress).toContain('a_b:/*@C:/**');
    expect(patternReadings('ibm_db_sa://u@h.test/**').urlAddress).toContain('ibm_db_sa:/u@h.test/**');
    expect(patternReadings('ibm_db_sa://u@h.test/**').url).not.toContain('ibm_db_sa:/u@h.test/**');
    expect(patternReadings('ibm-db-sa://u@h.test/**').urlAddress).not.toContain('ibm-db-sa:/u@h.test/**');
  });

  describe('no shape of text costs more than its length', () => {
    const SHAPES: ReadonlyArray<[string, (n: number) => string]> = [
      ['`../` again and again', (n) => '../'.repeat(n / 3)], ['`a/../` again and again', (n) => 'a/../'.repeat(n / 5)], ['spaces', (n) => ' '.repeat(n)], ['spaces between two letters', (n) => `a${' '.repeat(n)}b`],
      ['`%` again and again', (n) => '%'.repeat(n)], ['`%2e` again and again', (n) => '%2e'.repeat(n / 3)], ['an escape that writes no character, again and again', (n) => '%e0%80%80'.repeat(n / 9)],
      ['a path of accented letters', (n) => `https://h.test/${'\u00e9'.repeat(n)}`], ['`\\@` again and again in a host', (n) => `https://h${'\\@'.repeat(n / 2)}h/x`], ['`@` again and again before a host', (n) => `https://${'@'.repeat(n)}h/x`],
      ['control characters before a URL', (n) => `${'\u0001'.repeat(n)}https://h/x`], ['`a+` again and again', (n) => `${'a+'.repeat(n / 2)}/`],
      ['a host of two accents in turn', (n) => `https://a${'\u0301\u0323'.repeat(n / 2)}.test/x`], ['a host of two accents in turn, escaped', (n) => `https://a${'%cc%81%cc%a3'.repeat(n / 12)}.test/x`],
      ['a host of two accents in turn, behind `\\@`', (n) => `https://x\\@a${'\u0301\u0323'.repeat(n / 2)}.test/x`], ['dots in a host', (n) => `https://h${'.'.repeat(n)}/x`], ['colons in a host', (n) => `https://h${':'.repeat(n)}/x`],
      ['zeros before a port', (n) => `https://h:${'0'.repeat(n)}1/x`], ['a label in `xn--` the parser takes', (n) => `https://xn--${'a'.repeat(n)}-${'b'.repeat(8)}.test/x`], ['a label in `xn--` the parser refuses', (n) => `https://xn--${'9a'.repeat(n / 2)}.test/x`],
      ['dots after a path on a drive', (n) => `C:\\a${'.'.repeat(n)}`], ['`::$DATA` again and again', (n) => '::$DATA'.repeat(n / 7)], ['`\\\\?\\` again and again', (n) => '\\\\?\\'.repeat(n / 4)], ['`C:` again and again', (n) => 'C:'.repeat(n / 2)],
      // A host read as the address it spells, twice over, with each part long and a climb the parser leaves standing; then with a climb in the query and the fragment, which the parser leaves standing too, and a space at each end. Each multiplies the readings of a URL written out whole.
      ['two literal names, an escaped climb, a long path, query and fragment', (n) => `http://0--ffff-7f00-1.ipv6-literal.net:80\\@0--ffff-7f00-1.ipv6-literal.net:80/x%2f..%2f${'a/'.repeat(n / 6)}?${'b/'.repeat(n / 6)}#${'c/'.repeat(n / 6)}`],
      ['and a climb in the query and the fragment, with a space at each end', (n) => ` http://0--ffff-7f00-1.ipv6-literal.net:80\\@0--ffff-7f00-1.ipv6-literal.net:80/x%2f..%2f${'a/'.repeat(n / 6)}?q/../${'b/'.repeat(n / 6)}#h/../${'c/'.repeat(n / 6)} `],
      ['and credentials, and the host as a mapped address and as its literal name', (n) => ` http://u:p@[::ffff:7f00:1]:80\\@0--ffff-7f00-1.ipv6-literal.net:80/x%2f..%2f${'a/'.repeat(n / 6)}?q/../${'b/'.repeat(n / 6)}#h/../${'c/'.repeat(n / 6)} `],
      ['a literal name written long', (n) => `http://${'0-'.repeat(n / 2)}1.ipv6-literal.net/x`], ['a climb on a share of this machine', (n) => `\\\\localhost\\C$\\${'a\\..\\'.repeat(n / 5)}`],
      ['a server written as an IPv6 address, long', (n) => `\\\\${'0:'.repeat(n / 2)}1\\C$\\x`], ['a server written as IPv4 addresses, long', (n) => `\\\\${':1.1.1.1'.repeat(n / 8)}\\C$\\x`], ['a server written as a literal name, long', (n) => `\\\\${'0-'.repeat(n / 2)}1.ipv6-literal.net\\C$\\x`],
      ['`GLOBALROOT\\??\\` again and again', (n) => `\\\\?\\${'GLOBALROOT\\??\\'.repeat(n / 14)}C:\\x`], ['`GLOBALROOT` with a climb, again and again, then a share', (n) => `\\\\.\\${'GLOBALROOT\\??\\x\\..\\'.repeat(n / 19)}UNC\\localhost\\C$\\x`],
      // A host the parser would spell again, to or from `xn--`, in each way it can be written long.
      ['`xn--` in full-width letters', (n) => `https://\uff58\uff4e\uff0d\uff0d${'9a'.repeat(n / 2)}.test/x`], ['`xn--` behind `\\@`', (n) => `https://x\\@xn--${'9a'.repeat(n / 2)}.test/x`], ['`xn--` under `file:`', (n) => `file://xn--${'9a'.repeat(n / 2)}/x`], ['`xn--` escaped', (n) => `https://%78n--${'9a'.repeat(n / 2)}/x`],
      ['a host of 20,000 different ideographs', (n) => `https://${Array.from({ length: n }, (_, i) => String.fromCodePoint(0x4e00 + (i % 20_000))).join('')}.test/x`], ['an IPv4 address written long', (n) => `https://0x${'0'.repeat(n)}7f\u30020\u30020\u30021/x`],
      // And under a scheme whose host the parser keeps as written, which a deny rule also reads as a name lookup would.
      ['the same ideographs under a scheme that keeps its host as written', (n) => `postgres://${Array.from({ length: n }, (_, i) => String.fromCodePoint(0x4e00 + (i % 20_000))).join('')}\u3002test/x`], ['`xn--` under such a scheme', (n) => `redis://xn--${'9a'.repeat(n / 2)}.test:6379/0`],
      ['a long host of escaped climbs under such a scheme, before climbs', (n) => ` postgres://${'a%2F..%2F..%2F'.repeat(n / 400)}/%2e%2e%2f${'a/'.repeat(n / 2.1)}?q/../${'b/'.repeat(n / 100)}#h/../${'c/'.repeat(n / 100)} `],
      // What a client reads where the parser does not: a list of many hosts, a host before a colon that writes no port, an address with a zone, and an "@" after a password that holds a "#".
      ['a list of many hosts, before climbs', (n) => ` mongodb://${'0--ffff-7f00-1.ipv6-literal.net:80,'.repeat(n / 102)}x/x%2f..%2f${'a/'.repeat(n / 6)}?q/../${'b/'.repeat(n / 12)}#h/../${'c/'.repeat(n / 12)} `],
      ['a list of many short hosts', (n) => `postgres://${'h,'.repeat(n / 4)}x/${'a/'.repeat(n / 4)}`],
      ['a host before a colon, before climbs', (n) => ` ssh://git@h.test:x%2f..%2f${'a/'.repeat(n / 4)}?q/../${'b/'.repeat(n / 8)}#h/../${'c/'.repeat(n / 8)} `],
      ['an address with a zone, before climbs', (n) => ` http://[::ffff:7f00:1%25eth0]:80/x%2f..%2f${'a/'.repeat(n / 6)}?q/../${'b/'.repeat(n / 6)}#h/../${'c/'.repeat(n / 6)} `],
      ['`@` again and again after a password that holds a `#`', (n) => `postgres://h:1#${'@'.repeat(n / 2)}x/${'a/'.repeat(n / 4)}`],
      ['a list of many hosts libpq reads in the query, before climbs', (n) => ` postgresql://h/x%2f..%2f${'a/'.repeat(n / 6)}?host=${'0--ffff-7f00-1.ipv6-literal.net,'.repeat(n / 100)}x&hostaddr=${'::ffff:7f00:1,'.repeat(n / 50)}#h/../${'c/'.repeat(n / 12)} `],
      ['a list of many escaped hosts libpq decodes, before climbs', (n) => ` postgresql://${'0--ffff-7f00-1.ipv6-literal.net%2C'.repeat(n / 102)}x/x%2f..%2f${'a/'.repeat(n / 6)}?q/../${'b/'.repeat(n / 12)}#h/../${'c/'.repeat(n / 12)} `],
      ['a list of many hosts, each with a "\\" a lookup drops', (n) => ` mongodb://${'\\0--ffff-7f00-1.ipv6-literal.net:80,'.repeat(n / 104)}x/x%2f..%2f${'a/'.repeat(n / 6)}?q/../${'b/'.repeat(n / 12)}#h/../${'c/'.repeat(n / 12)} `],
      ['`\\` again and again in a host', (n) => `postgres://h${'\\'.repeat(n)}h/x`], ['`\\0` again and again in a host', (n) => `https://h${'\\0'.repeat(n / 2)}/x`],
      ['the host after a "\\" and an "@" behind backslashes, before climbs', (n) => ` http:\\\\${'x\\'.repeat(n / 8)}@0--ffff-7f00-1.ipv6-literal.net:80/x%2f..%2f${'a/'.repeat(n / 6)}?q/../${'b/'.repeat(n / 6)}#h/../${'c/'.repeat(n / 12)} `],
      ['an address with no scheme, before climbs', (n) => `git@0--ffff-7f00-1.ipv6-literal.net:x%2f..%2f${'a/'.repeat(n / 4)}?q/../${'b/'.repeat(n / 8)}#h/../${'c/'.repeat(n / 8)} `],
      ['`a@` again and again', (n) => 'a@'.repeat(n / 2)], ['`@[` again and again', (n) => `a${'@['.repeat(n / 2)}`], ['`@` before a long host with no colon', (n) => `a@${'h'.repeat(n)}`],
      ['a list of many IPv4 addresses in brackets', (n) => `mongodb://${'[127.0.0.1]:1,'.repeat(n / 14)}x/x`],
      ['a list of many zoned addresses', (n) => `mongodb://${'[::ffff:7f00:1%25%6c%6f]:1,'.repeat(n / 27)}x/x`], ['a long host of escaped `#`', (n) => `postgres://${'a%23'.repeat(n / 4)}/x`],
    ];
    beforeAll(() => readingsOf(SHAPES[0][1](20_000)));

    // Each shape is a case of its own with a time of its own: a slow runner takes longer, and a failure names its shape.
    it.each(SHAPES)('%s', (_name, shape) => {
      const [text, longer] = [shape(300_000), shape(1_200_000)];
      const at = cpuMs(() => readingsOf(text));
      // A cost that is high but grows evenly is caught here. The dearest, a host of 20,000 different ideographs, takes about 0.25 s on a performance core and 0.35 s on an efficiency core, the slower kind, and the dearest URL about 0.17 s and 0.27 s: two seconds is more than five times the first.
      expect(at, text.slice(0, 24)).toBeLessThan(2_000);
      // And four times the text costs about four times as much, never sixteen: one bound at one length cannot tell a cost that grows with the square of the length from one that is only high, nor this one a high cost that grows evenly, hence both. The CPU clock moves in steps of about 16 ms, hence the floor, and a pause in the middle is given a second try.
      const bound = 8 * Math.max(at, 50);
      let fourfold = cpuMs(() => readingsOf(longer));
      if (fourfold >= bound) fourfold = Math.min(fourfold, cpuMs(() => readingsOf(longer)));
      expect(fourfold, `${text.slice(0, 24)}: ${at} ms, and four times as long ${fourfold} ms`).toBeLessThan(bound);
    }, 60_000);
  });
});
