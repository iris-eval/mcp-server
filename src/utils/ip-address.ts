/*
 * An IP address, in the spellings it can be written in.
 *
 * Two readers need the same answer. The citation resolver refuses to fetch
 * from an address inside the machine or its network
 * (src/eval/citation-verify/resolve.ts), and a policy's deny rule reads a host
 * by the address it is (src/eval/argument-readings.ts). Both read an IPv6
 * address here, so a spelling one of them knows is not a stranger to the
 * other.
 */

/**
 * An IPv6 address as its eight groups, each four hexadecimal digits; null
 * when the text is not one. Read this way, an address is the same however it
 * was written (`::1`, `0:0:0:0:0:0:0:1`, `::ffff:a9fe:a9fe`), and a prefix is
 * found where it stands. A zone (`%eth0`) is dropped, and an IPv4 address at
 * the end (`::ffff:1.2.3.4`, `::1.2.3.4`) is read as the last two groups.
 */
export function expandIpv6(addr: string): string[] | null {
  let a = addr.toLowerCase();
  const zone = a.indexOf('%');
  if (zone !== -1) a = a.slice(0, zone); // drop scope/zone id
  // Fold a trailing embedded IPv4 (`::ffff:1.2.3.4`, `::1.2.3.4`) into two hextets.
  const v4 = a.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const octets = [v4[2], v4[3], v4[4], v4[5]].map(Number);
    if (octets.some((n) => n > 255)) return null;
    const hi = octets[0] * 256 + octets[1];
    const lo = octets[2] * 256 + octets[3];
    a = `${v4[1]}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 0) return null;
    groups = [...head, ...Array<string>(missing).fill('0'), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const out: string[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(g.padStart(4, '0'));
  }
  return out;
}

/** The IPv4 address two groups of an IPv6 address hold. */
export function ipv4FromHextets(h6: string, h7: string): string {
  const hi = parseInt(h6, 16);
  const lo = parseInt(h7, 16);
  return `${Math.floor(hi / 256)}.${hi % 256}.${Math.floor(lo / 256)}.${lo % 256}`;
}

/**
 * The IPv4 address an IPv4-mapped IPv6 address carries (`::ffff:a.b.c.d`,
 * RFC 4291), null for any other. A dual-stack host reaches the IPv4 address
 * through it: Node's fetch to `http://[::ffff:7f00:1]:8080/` is answered by a
 * server listening on 127.0.0.1 alone.
 */
export function mappedIpv4(groups: readonly string[]): string | null {
  return groups.slice(0, 5).every((h) => h === '0000') && groups[5] === 'ffff' ? ipv4FromHextets(groups[6], groups[7]) : null;
}

const LITERAL_NAME = '.ipv6-literal.net';

/**
 * The IPv6 address a Windows `ipv6-literal.net` name spells, null for any
 * other name. Windows reads such a name as the address itself, without
 * asking a name server, as a server's name in a file path and as a URL's
 * host: `-` for `:`, and an `s` before a zone, so `0--1.ipv6-literal.net` is
 * ::1 and `0--ffff-7f00-1.ipv6-literal.net` is ::ffff:127.0.0.1.
 */
export function ipv6LiteralName(name: string): string | null {
  if (name.length <= LITERAL_NAME.length || name.slice(-LITERAL_NAME.length).toLowerCase() !== LITERAL_NAME) return null;
  return name.slice(0, -LITERAL_NAME.length).replace(/-/g, ':').replace(/s/i, '%');
}
