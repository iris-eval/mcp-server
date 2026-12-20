import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  resolveSource,
  resolveAndCheckHost,
  isSafeHost,
  CitationResolveError,
  __clearCitationCacheForTests,
  __setDnsLookupForTests,
} from '../../../../src/eval/citation-verify/resolve.js';

const originalFetch = global.fetch;

// Default permissive DNS mock so the resolveSource tests below don't hit
// real DNS for `example.com` / `doi.org` / etc. via the new pre-resolve
// guard. Tests that need DNS-rebinding behavior override per-case.
beforeEach(() => {
  __setDnsLookupForTests(async () => [{ address: '8.8.8.8', family: 4 }]);
});

afterEach(() => {
  global.fetch = originalFetch;
  __clearCitationCacheForTests();
  __setDnsLookupForTests(null);
});

function textResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    ...init,
  });
}

describe('isSafeHost (SSRF guard)', () => {
  it('blocks localhost variants', () => {
    expect(isSafeHost('localhost')).toBe(false);
    expect(isSafeHost('LOCALHOST')).toBe(false);
    expect(isSafeHost('127.0.0.1')).toBe(false);
    expect(isSafeHost('127.5.5.5')).toBe(false);
    expect(isSafeHost('::1')).toBe(false);
  });

  it('blocks private RFC 1918 ranges', () => {
    expect(isSafeHost('10.0.0.1')).toBe(false);
    expect(isSafeHost('192.168.1.1')).toBe(false);
    expect(isSafeHost('172.16.0.1')).toBe(false);
    expect(isSafeHost('172.31.255.255')).toBe(false);
  });

  it('blocks link-local 169.254.x.x (AWS IMDS)', () => {
    expect(isSafeHost('169.254.169.254')).toBe(false);
    expect(isSafeHost('169.254.1.1')).toBe(false);
  });

  it('blocks .local and .internal', () => {
    expect(isSafeHost('foo.local')).toBe(false);
    expect(isSafeHost('service.internal')).toBe(false);
  });

  it('blocks cloud metadata hostnames', () => {
    expect(isSafeHost('metadata.google.internal')).toBe(false);
  });

  it('allows public-looking hosts', () => {
    expect(isSafeHost('example.com')).toBe(true);
    expect(isSafeHost('doi.org')).toBe(true);
    expect(isSafeHost('arxiv.org')).toBe(true);
    // IPv4 public ranges
    expect(isSafeHost('8.8.8.8')).toBe(true);
    expect(isSafeHost('104.20.1.1')).toBe(true);
  });

  it('allows 172.15.x (just outside RFC 1918)', () => {
    expect(isSafeHost('172.15.0.1')).toBe(true);
    expect(isSafeHost('172.32.0.1')).toBe(true);
  });

  // Regression: WHATWG URL parsing yields IPv6 literals WITH brackets
  // (`new URL('http://[::1]/').hostname === '[::1]'`), which the resolver
  // passes straight to isSafeHost. The previous ^-anchored regexes never
  // matched the bracketed form, so every IPv6 private/loopback/metadata
  // target passed as "safe" and (being an IP literal) also skipped the DNS
  // re-check. These assert the guard works on the ACTUAL runtime input.
  it('blocks bracketed IPv6 literals as passed by URL.hostname', () => {
    expect(isSafeHost('[::1]')).toBe(false); // loopback
    expect(isSafeHost('[fe80::1]')).toBe(false); // link-local
    expect(isSafeHost('[fd00::1]')).toBe(false); // unique-local
    expect(isSafeHost('[fc00::abcd]')).toBe(false); // unique-local
    expect(isSafeHost('[::]')).toBe(false); // unspecified
  });

  it('blocks IPv4-mapped IPv6 reaching private / metadata endpoints', () => {
    // Both bare and bracketed; both dotted and WHATWG-hex serializations.
    expect(isSafeHost('::ffff:127.0.0.1')).toBe(false);
    expect(isSafeHost('[::ffff:169.254.169.254]')).toBe(false); // AWS IMDS
    expect(isSafeHost('[::ffff:a9fe:a9fe]')).toBe(false); // same, hex form
    expect(isSafeHost('[::ffff:10.0.0.1]')).toBe(false);
    expect(isSafeHost('[::ffff:192.168.1.1]')).toBe(false);
  });

  it('still allows public IPv6 (bracketed or bare)', () => {
    expect(isSafeHost('[2606:4700::1111]')).toBe(true);
    expect(isSafeHost('2606:4700::1111')).toBe(true);
    expect(isSafeHost('[::ffff:8.8.8.8]')).toBe(true); // public IPv4-mapped
  });

  it('fails closed on malformed IPv6-shaped hosts', () => {
    expect(isSafeHost('[:::1]')).toBe(false);
    expect(isSafeHost('[gggg::1]')).toBe(false);
  });

  it('blocks carrier-grade NAT (RFC 6598) — the Tailscale/ISP overlay range', () => {
    expect(isSafeHost('100.64.0.1')).toBe(false);
    expect(isSafeHost('100.100.100.100')).toBe(false);
    expect(isSafeHost('100.127.255.255')).toBe(false);
    // Boundaries: 100.63.x and 100.128.x are ordinary public space.
    expect(isSafeHost('100.63.255.255')).toBe(true);
    expect(isSafeHost('100.128.0.1')).toBe(true);
  });

  it('blocks IETF-assigned, benchmarking, multicast and reserved v4 space', () => {
    expect(isSafeHost('192.0.0.1')).toBe(false); // RFC 6890
    expect(isSafeHost('198.18.0.1')).toBe(false); // RFC 2544 benchmarking
    expect(isSafeHost('198.19.255.1')).toBe(false);
    expect(isSafeHost('224.0.0.1')).toBe(false); // multicast
    expect(isSafeHost('239.255.255.250')).toBe(false); // SSDP
    expect(isSafeHost('240.0.0.1')).toBe(false); // reserved
    // 192.0.1.x and 198.20.x sit just outside those blocks.
    expect(isSafeHost('192.0.1.1')).toBe(true);
    expect(isSafeHost('198.20.0.1')).toBe(true);
  });

  /*
   * Transition mechanisms re-encode an IPv4 destination inside an IPv6
   * literal. Without embedded-address classification, every v4 rule above
   * is bypassable by rewriting the target in one of these forms.
   */
  it('blocks 6to4 (2002::/16) wrapping a private IPv4 destination', () => {
    expect(isSafeHost('[2002:7f00:0001::]')).toBe(false); // 127.0.0.1
    expect(isSafeHost('[2002:a9fe:a9fe::]')).toBe(false); // 169.254.169.254 IMDS
    expect(isSafeHost('[2002:c0a8:0101::]')).toBe(false); // 192.168.1.1
    expect(isSafeHost('[2002:6440:0001::]')).toBe(false); // 100.64.0.1 CGNAT
    expect(isSafeHost('[2002:0808:0808::]')).toBe(true); // 8.8.8.8 — public
  });

  it('blocks Teredo (2001:0::/32) whose de-obfuscated client IPv4 is private', () => {
    // Client v4 lives in the last two hextets, one's-complemented:
    // 192.168.1.1 -> ~c0a8:0101 -> 3f57:fefe.
    expect(isSafeHost('[2001:0:4136:e378:8000:63bf:3f57:fefe]')).toBe(false);
    // ~7f00:0001 -> 80ff:fffe  == 127.0.0.1
    expect(isSafeHost('[2001:0:4136:e378:8000:63bf:80ff:fffe]')).toBe(false);
    // Server field is checked too: 2001:0:7f00:0001:... == server 127.0.0.1
    expect(isSafeHost('[2001:0:7f00:0001:8000:63bf:1234:5678]')).toBe(false);
    // ~0808:0808 -> f7f7:f7f7 == public 8.8.8.8 client, public server
    expect(isSafeHost('[2001:0:4136:e378:8000:63bf:f7f7:f7f7]')).toBe(true);
  });

  it('blocks NAT64: the well-known prefix wrapping a private IPv4, and the whole local-use /48', () => {
    // 64:ff9b::/96 (RFC 6052): the IPv4 destination is the last two hextets.
    expect(isSafeHost('[64:ff9b::7f00:1]')).toBe(false); // 127.0.0.1
    expect(isSafeHost('[64:ff9b::a9fe:a9fe]')).toBe(false); // 169.254.169.254 IMDS
    expect(isSafeHost('[64:ff9b::c0a8:101]')).toBe(false); // 192.168.1.1
    expect(isSafeHost('[64:ff9b::808:808]')).toBe(true); // 8.8.8.8, public
    // 64:ff9b:1::/48 (RFC 8215), local use: refused whatever it embeds.
    // The first two are the examples in GHSA-2vr4-cq9g-pvrc (127.0.0.1 and 169.254.169.254).
    expect(isSafeHost('[64:ff9b:1:7f00:0:100::]')).toBe(false);
    expect(isSafeHost('[64:ff9b:1:a9fe:a9:fe00::]')).toBe(false);
    expect(isSafeHost('[64:ff9b:1::808:808]')).toBe(false);
    // Neighbouring space is not NAT64.
    expect(isSafeHost('[64:ff9b:2::1]')).toBe(true);
    expect(isSafeHost('[64:ff9a::7f00:1]')).toBe(true);
  });

  it('refuses every link-local address in fe80::/10, not only fe80::/64 (the gap GHSA-rpw4-54j3-4h4q reported in ip-address)', () => {
    for (const host of ['[fe80::1]', '[fe81::1]', '[fe90::1]', '[febf:ffff::1]', '[fe80:1::1]']) expect(isSafeHost(host), host).toBe(false);
    expect(isSafeHost('[fec0::1]')).toBe(true); // site-local, deprecated, not link-local
  });

  it('does not over-block ordinary 2001: production addresses', () => {
    // Only 2001:0000::/32 is Teredo — 2001:db8, 2001:4860 etc. are normal.
    expect(isSafeHost('[2001:4860:4860::8888]')).toBe(true); // Google DNS
    expect(isSafeHost('[2001:db8::1]')).toBe(true);
  });
});

describe('resolveAndCheckHost (DNS rebinding guard)', () => {
  it('passes when DNS returns only public IPs', async () => {
    __setDnsLookupForTests(async () => [
      { address: '8.8.8.8', family: 4 },
      { address: '2606:4700::1111', family: 6 },
    ]);
    await expect(resolveAndCheckHost('example.com')).resolves.toBeUndefined();
  });

  it('rejects when DNS resolves to loopback (classic rebinding via *.localtest.me)', async () => {
    __setDnsLookupForTests(async () => [{ address: '127.0.0.1', family: 4 }]);
    await expect(resolveAndCheckHost('attacker.localtest.me')).rejects.toMatchObject({
      kind: 'ssrf',
    });
  });

  it('rejects when ANY of multiple resolved IPs is private (mixed-record bypass)', async () => {
    __setDnsLookupForTests(async () => [
      { address: '8.8.8.8', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ]);
    await expect(resolveAndCheckHost('attacker.example.com')).rejects.toMatchObject({
      kind: 'ssrf',
    });
  });

  it('rejects when DNS returns no addresses', async () => {
    __setDnsLookupForTests(async () => []);
    await expect(resolveAndCheckHost('void.example.com')).rejects.toMatchObject({
      kind: 'ssrf',
    });
  });

  it('rejects when DNS lookup throws (resolution failure)', async () => {
    __setDnsLookupForTests(async () => {
      throw new Error('ENOTFOUND');
    });
    await expect(resolveAndCheckHost('nxdomain.example.com')).rejects.toMatchObject({
      kind: 'ssrf',
    });
  });

  it('rejects loopback IPv6 from DNS', async () => {
    __setDnsLookupForTests(async () => [{ address: '::1', family: 6 }]);
    await expect(resolveAndCheckHost('attacker.example.com')).rejects.toMatchObject({
      kind: 'ssrf',
    });
  });

  it('skips DNS for IP literals already validated by isSafeHost', async () => {
    let lookups = 0;
    __setDnsLookupForTests(async () => {
      lookups++;
      return [{ address: '127.0.0.1', family: 4 }];
    });
    await expect(resolveAndCheckHost('8.8.8.8')).resolves.toBeUndefined();
    expect(lookups).toBe(0);
  });

  it('rejects bad hostname before DNS call', async () => {
    let lookups = 0;
    __setDnsLookupForTests(async () => {
      lookups++;
      return [{ address: '8.8.8.8', family: 4 }];
    });
    await expect(resolveAndCheckHost('localhost')).rejects.toMatchObject({ kind: 'ssrf' });
    expect(lookups).toBe(0);
  });
});

describe('resolveSource', () => {
  it('refuses to fetch when allowFetch=false', async () => {
    global.fetch = vi.fn(async () => new Response()) as typeof fetch;
    await expect(
      resolveSource('https://example.com', { allowFetch: false }),
    ).rejects.toMatchObject({ kind: 'fetch_disabled' });
    expect((global.fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });

  it('refuses file:// scheme', async () => {
    global.fetch = vi.fn(async () => textResponse('x')) as typeof fetch;
    await expect(
      resolveSource('file:///etc/passwd', { allowFetch: true }),
    ).rejects.toMatchObject({ kind: 'bad_scheme' });
  });

  it('refuses localhost SSRF target', async () => {
    global.fetch = vi.fn(async () => textResponse('x')) as typeof fetch;
    await expect(
      resolveSource('http://localhost:8080/secret', { allowFetch: true }),
    ).rejects.toMatchObject({ kind: 'ssrf' });
  });

  it('refuses AWS IMDS target', async () => {
    global.fetch = vi.fn(async () => textResponse('x')) as typeof fetch;
    await expect(
      resolveSource('http://169.254.169.254/latest/meta-data', { allowFetch: true }),
    ).rejects.toMatchObject({ kind: 'ssrf' });
  });

  it('refuses IPv6 literal SSRF targets before fetching', async () => {
    const fetchSpy = vi.fn(async () => textResponse('secret')) as typeof fetch;
    global.fetch = fetchSpy;
    for (const url of [
      'http://[::1]/secret', // IPv6 loopback
      'http://[fd00::1]/secret', // IPv6 unique-local
      'http://[::ffff:169.254.169.254]/latest/meta-data', // IPv4-mapped IMDS
    ]) {
      await expect(resolveSource(url, { allowFetch: true })).rejects.toMatchObject({
        kind: 'ssrf',
      });
    }
    expect((fetchSpy as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });

  it('refuses fetch when public hostname DNS-rebinds to a private IP', async () => {
    // Simulates the *.localtest.me / DNS-rebinding pattern where a
    // public hostname resolves to 127.0.0.1. Without the DNS pre-resolve,
    // isSafeHost(hostname) would pass (the name isn't in the substring
    // blocklist) and fetch would happily connect to localhost.
    let fetchCalls = 0;
    global.fetch = vi.fn(async () => {
      fetchCalls++;
      return textResponse('would-be-leaked-secret');
    }) as typeof fetch;
    __setDnsLookupForTests(async () => [{ address: '127.0.0.1', family: 4 }]);

    await expect(
      resolveSource('https://attacker.example.com/probe', { allowFetch: true }),
    ).rejects.toMatchObject({ kind: 'ssrf' });
    expect(fetchCalls).toBe(0);
  });

  it('refuses domain outside allowlist', async () => {
    global.fetch = vi.fn(async () => textResponse('x')) as typeof fetch;
    await expect(
      resolveSource('https://not-allowed.com/x', {
        allowFetch: true,
        domainAllowlist: ['doi.org', 'arxiv.org'],
      }),
    ).rejects.toMatchObject({ kind: 'not_allowed_domain' });
  });

  it('does not resolve a host the allowlist refuses', async () => {
    // The hostname comes from the output being judged. A lookup for a host
    // outside the operator's list would carry that name off the machine.
    global.fetch = vi.fn(async () => textResponse('x')) as typeof fetch;
    let lookups = 0;
    __setDnsLookupForTests(async () => {
      lookups++;
      return [{ address: '8.8.8.8', family: 4 }];
    });
    await expect(
      resolveSource('https://a-name-chosen-by-the-output.not-allowed.com/x', {
        allowFetch: true,
        domainAllowlist: ['doi.org'],
      }),
    ).rejects.toMatchObject({ kind: 'not_allowed_domain' });
    expect(lookups).toBe(0);
    expect((global.fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });

  it('still resolves and checks a host that is on the allowlist', async () => {
    global.fetch = vi.fn(async () => textResponse('x')) as typeof fetch;
    let lookups = 0;
    __setDnsLookupForTests(async () => {
      lookups++;
      return [{ address: '127.0.0.1', family: 4 }];
    });
    await expect(
      resolveSource('https://rebinds.doi.org/x', { allowFetch: true, domainAllowlist: ['doi.org'] }),
    ).rejects.toMatchObject({ kind: 'ssrf' });
    expect(lookups).toBe(1);
  });

  it('allows domain when on allowlist (suffix match)', async () => {
    global.fetch = vi.fn(async () => textResponse('doi content')) as typeof fetch;
    const res = await resolveSource('https://papers.doi.org/10.1/x', {
      allowFetch: true,
      domainAllowlist: ['doi.org'],
    });
    expect(res.text).toBe('doi content');
  });

  it('reads body + records status + content type', async () => {
    global.fetch = vi.fn(async () =>
      new Response('Hello world', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
    ) as typeof fetch;

    const res = await resolveSource('https://example.com/x', { allowFetch: true });
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('text/plain');
    expect(res.text).toBe('Hello world');
    expect(res.bytesFetched).toBe(11);
    expect(res.truncated).toBe(false);
    expect(res.fromCache).toBe(false);
  });

  it('truncates body beyond maxBytes', async () => {
    const body = 'A'.repeat(10_000);
    global.fetch = vi.fn(async () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/html' } }),
    ) as typeof fetch;

    const res = await resolveSource('https://example.com/big', {
      allowFetch: true,
      maxBytes: 100,
    });
    expect(res.truncated).toBe(true);
    expect(res.text.length).toBeLessThanOrEqual(100);
  });

  it('throws bad_status on 4xx + 5xx', async () => {
    global.fetch = vi.fn(async () => new Response('not found', { status: 404 })) as typeof fetch;
    await expect(
      resolveSource('https://example.com/gone', { allowFetch: true }),
    ).rejects.toMatchObject({ kind: 'bad_status' });
  });

  it('refuses non-text content-types', async () => {
    global.fetch = vi.fn(async () =>
      new Response('binary', {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      }),
    ) as typeof fetch;
    await expect(
      resolveSource('https://example.com/binary', { allowFetch: true }),
    ).rejects.toMatchObject({ kind: 'not_text' });
  });

  it('caches repeat fetches in one session', async () => {
    let calls = 0;
    global.fetch = vi.fn(async () => {
      calls++;
      return textResponse('cached content');
    }) as typeof fetch;

    const first = await resolveSource('https://example.com/a', { allowFetch: true });
    const second = await resolveSource('https://example.com/a', { allowFetch: true });

    expect(calls).toBe(1);
    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(true);
    expect(second.text).toBe(first.text);
  });

  it('normalizes a bare DOI to doi.org URL', async () => {
    let requestedUrl = '';
    global.fetch = vi.fn(async (url: string) => {
      requestedUrl = url;
      return textResponse('paper content');
    }) as typeof fetch;

    const res = await resolveSource('10.1234/foo.bar', { allowFetch: true });
    expect(requestedUrl).toBe('https://doi.org/10.1234/foo.bar');
    expect(res.status).toBe(200);
  });

  it('follows redirects with SSRF re-check each hop', async () => {
    const targets: string[] = [];
    global.fetch = vi.fn(async (url: string) => {
      targets.push(url);
      if (targets.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://final.example.com/dest' },
        });
      }
      return textResponse('redirected content');
    }) as typeof fetch;

    const res = await resolveSource('https://start.example.com/begin', { allowFetch: true });
    expect(targets).toEqual([
      'https://start.example.com/begin',
      'https://final.example.com/dest',
    ]);
    expect(res.text).toBe('redirected content');
  });

  it('refuses redirects into SSRF-blocked hosts', async () => {
    global.fetch = vi.fn(async (url: string) => {
      if (url.includes('start')) {
        return new Response(null, {
          status: 301,
          headers: { location: 'http://localhost:3000/secret' },
        });
      }
      return textResponse('x');
    }) as typeof fetch;

    await expect(
      resolveSource('https://start.example.com/x', { allowFetch: true }),
    ).rejects.toMatchObject({ kind: 'ssrf' });
  });

  it('caps redirect chains', async () => {
    global.fetch = vi.fn(async (url: string) =>
      new Response(null, {
        status: 302,
        headers: { location: url + '/next' },
      }),
    ) as typeof fetch;

    await expect(
      resolveSource('https://example.com/loop', { allowFetch: true, maxRedirects: 2 }),
    ).rejects.toMatchObject({ kind: 'redirect_loop' });
  });
});

describe('CitationResolveError', () => {
  it('is instanceof Error', () => {
    const e = new CitationResolveError('msg', 'ssrf', '127.0.0.1');
    expect(e).toBeInstanceOf(Error);
    expect(e.kind).toBe('ssrf');
    expect(e.details).toBe('127.0.0.1');
  });
});

describe('the timeout is the whole reading of a source', () => {
  const asked = { allowFetch: true, timeoutMs: 80 } as const;
  const late = { kind: 'timeout', message: 'Fetch timed out after 80ms' };

  it('a page that answers at once and never ends its body is given up on, and its connection with it', async () => {
    let cancelled = false;
    global.fetch = vi.fn(async (_url, init) => {
      const body = new ReadableStream<Uint8Array>({
        start: (stream) => {
          stream.enqueue(new TextEncoder().encode('<p>one'));
          init?.signal?.addEventListener('abort', () => {
            cancelled = true;
            stream.error(new DOMException('This operation was aborted', 'AbortError'));
          });
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
    }) as typeof fetch;
    await expect(resolveSource('https://example.com/slow-body', asked)).rejects.toMatchObject(late);
    expect(cancelled).toBe(true);
  });

  it('a source refused before its body is read is not left arriving', async () => {
    let signal: AbortSignal | null | undefined;
    global.fetch = vi.fn(async (_url, init) => {
      signal = init?.signal;
      return new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), { status: 200, headers: { 'content-type': 'image/png' } });
    }) as typeof fetch;
    await expect(resolveSource('https://example.com/picture', { allowFetch: true })).rejects.toMatchObject({ kind: 'not_text' });
    expect(signal?.aborted).toBe(true);
  });

  it('a name that is never looked up, and redirects that each take a part of it, end there too', async () => {
    __setDnsLookupForTests(() => new Promise(() => undefined));
    global.fetch = vi.fn(async () => textResponse('x')) as typeof fetch;
    await expect(resolveSource('https://example.com/no-name', asked)).rejects.toMatchObject(late);
    expect(global.fetch).not.toHaveBeenCalled();

    __setDnsLookupForTests(async () => [{ address: '8.8.8.8', family: 4 }]);
    let asks = 0;
    global.fetch = vi.fn(async () => {
      asks += 1;
      await new Promise((done) => setTimeout(done, 50));
      return new Response(null, { status: 302, headers: { location: `https://example.com/hop-${asks}` } });
    }) as typeof fetch;
    await expect(resolveSource('https://example.com/hops', { ...asked, maxRedirects: 20 })).rejects.toMatchObject(late);
    expect(asks).toBeLessThan(20);
  });
});
