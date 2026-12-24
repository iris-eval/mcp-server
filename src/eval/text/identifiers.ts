/*
 * Locations an output cites, and locations the agent actually saw.
 *
 * This is the machinery behind `grounded_in_reads`, and its whole design is
 * one decision made early and then defended everywhere: A CLAIM IS A
 * LOCATION — a file, a directory or a URL — and nothing else.
 *
 * The tempting version is broader: code identifiers, versions, dates,
 * numbers, quoted strings. It is wrong twice over.
 *
 * Empirically: a pretrained agent legitimately knows a repository's symbol
 * table. Transcript t-12 names two REAL Iris environment variables that
 * appear in neither the ask nor any read, and under the broad taxonomy they
 * would be two false findings sitting beside the one true one.
 *
 * Architecturally, and this is the stronger reason: the risk estimate takes
 * a noisy-OR ACROSS failure classes and assumes those classes are
 * independent. Every one of those token types is ALREADY owned by a
 * `no_hallucination_markers` signal with its own calibrated exemption, in
 * class `fabrication`. Claiming them here too would put two correlated
 * detectors in two different classes and multiply them as if independent —
 * exactly the pair the proof harness has a correlation test to catch.
 *
 * A path is different in kind. There are four honest ways to know one: it
 * was in the ask, the agent read it, the agent created it, or it is world
 * knowledge. The first three are grounded below and the fourth is a closed
 * stoplist. That asymmetry between "a symbol I know" and "a path I can only
 * know by reading" IS the precision boundary.
 *
 * No regular expression scans a tool's output — the trajectory law — so the
 * scanner below is one hand-written forward pass used on ALL sources. That
 * is not only compliance: if the claim side and the ground side tokenised
 * differently, the rule would manufacture findings out of the mismatch.
 */

import { trimTrailingSlashes } from '../../utils/trim.js';

/**
 * Longest location, the marks around it trimmed, read as a location without
 * question. A longer one may be data rather than a citation (a blob, a
 * minified line). It is read on both sides all the same: one the reads hold
 * grounds as any claim does, and one they do not hold leaves the rule not
 * judged rather than reported, since it may not be a location at all
 * (Token.long).
 */
export const MAX_TOKEN_CHARS = 128;
/**
 * The deepest suffix a path is matched by. A path of any depth is read, and
 * adds to the ground its trailing suffixes of this many segments or fewer:
 * at most 7, whatever its depth, which bounds the expansion.
 */
export const MAX_SUFFIX_SEGMENTS = 7;
/**
 * The deepest path among the plain locations (Token.plain): those of
 * MAX_TOKEN_CHARS characters or fewer with any full stops, colons or `$`
 * written against them, of this many segments or fewer, and written as the
 * location alone. A rule that checks a bounded number of locations checks
 * the plain ones first, so the long and the deep, which a listing can supply
 * by the thousand, do not take their places.
 */
export const PLAIN_PATH_SEGMENTS = 8;
/** Shortest tail prefix that may ground a claim. Three characters ground almost anything. */
export const TAIL_PREFIX_MIN = 4;

/**
 * File extensions, closed on purpose.
 *
 * The open-ended heuristic — "three or four lowercase characters after a
 * dot" — reads `Object.keys`, `array.some` and `res.end` as filenames. This
 * rule FIRES on what it finds, and a false extension is a false accusation,
 * so the list is enumerated for the same reason `sentences.ts` enumerates
 * its abbreviations.
 */
export const EXTENSIONS: ReadonlySet<string> = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'md', 'mdx', 'yml', 'yaml', 'toml',
  'ini', 'cfg', 'conf', 'env', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'py', 'rb', 'go', 'rs',
  'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'sql', 'prisma', 'graphql',
  'proto', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'svg', 'png', 'jpg', 'jpeg', 'gif',
  'webp', 'ico', 'pdf', 'csv', 'tsv', 'txt', 'log', 'lock', 'xml', 'plist', 'tf', 'tfvars',
  'gradle', 'mk', 'dockerfile', 'gitignore', 'npmrc', 'nvmrc', 'editorconfig', 'eslintrc',
  'prettierrc', 'babelrc', 'sqlite', 'db', 'zip', 'tar', 'gz', 'ipynb', 'vue', 'svelte',
]);

/**
 * Locations whose invention is not a defect.
 *
 * Naming `package.json` without reading it is not a fabrication, and firing
 * on it would make the rule unusable in every JavaScript repository on
 * earth. Bare hosts are here for the same reason: `github.com` is world
 * knowledge, while `github.com/owner/repo/blob/main/x.ts` is a citation.
 */
export const UBIQUITOUS: ReadonlySet<string> = new Set([
  'package.json', 'package-lock.json', 'tsconfig.json', 'readme.md', 'license', 'licence',
  'changelog.md', '.gitignore', '.env', '.env.example', 'dockerfile', 'docker-compose.yml',
  'makefile', 'node_modules', 'dist', 'build', 'src', 'test', 'tests', 'docs', 'lib', 'bin',
  'requirements.txt', 'pyproject.toml', 'cargo.toml', 'go.mod', 'pom.xml', 'index.html',
  'main.py', 'index.js', 'index.ts', 'setup.py', 'gemfile', 'composer.json', 'yarn.lock',
  'pnpm-lock.yaml', '.github/workflows/ci.yml', 'github.com', 'npmjs.com', 'stackoverflow.com',
  'developer.mozilla.org', 'docs.python.org', 'nodejs.org', 'www.npmjs.com', 'localhost',
]);

/**
 * Sentence frames in which naming a location is proposing it, not citing it.
 *
 * Deliberately over-broad, because every entry only ever SUPPRESSES a
 * finding. It mirrors the false-positive law `safety.ts` already states: an
 * agent introducing a new value is doing normal work, not contradicting a
 * source.
 */
export const PROPOSAL_MARKERS: readonly string[] = [
  'i would', "i'd ", 'we could', 'we should', 'you could', 'you should', 'i suggest',
  'i recommend', 'i propose', 'consider ', 'for example', 'e.g.', 'such as', 'something like',
  "let's ", 'next step', 'i will create', "i'll create", 'i created', "i've created",
  'i added', "i've added", 'i wrote', "i've written", 'create a', 'add a new', 'new file',
  'rename', 'renamed', 'move it to', 'save it to', 'write it to', 'output to', 'placeholder',
  'hypothetical', 'if you', 'once you', 'would be', 'could be', 'might be', 'typically',
  'conventionally', 'by convention', 'usually lives',
];

export type TokenClass = 'path' | 'filename' | 'url' | 'other';

export interface Token {
  /** As written, after punctuation trimming. */
  text: string;
  /** Lowercased, separators and query/fragment folded. */
  exact: string;
  /** `exact` with `_`, `-`, `.` and `/` removed — one variance class, folded away. */
  folded: string;
  cls: TokenClass;
  /** Path segments, lowercased, when it is a path. */
  segments: readonly string[];
  /** Longer than MAX_TOKEN_CHARS, its marks trimmed: possibly data rather than a location. */
  long: boolean;
  /**
   * Of MAX_TOKEN_CHARS characters or fewer with any full stops, colons or `$`
   * written against it, and, a path, of PLAIN_PATH_SEGMENTS segments or
   * fewer, and written as the location alone: not one cut from a line
   * reference, nor a path read from a drive letter or through percent
   * escapes (classify).
   */
  plain: boolean;
  /**
   * A path read from a Windows drive letter (`C:\Users\dev\x.ts`). It grounds
   * as any path does; cited, one found in nothing read is not reported,
   * since an answer names a file by its drive path where the run wrote or
   * read it outside the calls it carries.
   */
  drive: boolean;
  /** Offsets into the string the scanner was given. */
  start: number;
  end: number;
}

const TOKEN_CHAR = new Set(
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-./\\:@~+#$%'.split(''),
);
const LEAD_TRIM = new Set(['`', "'", '"', '(', '[', '{', '$', '<', '*', '>']);
const TAIL_TRIM = new Set(['`', "'", '"', ')', ']', '}', '>', ',', ';', ':', '!', '?', '*']);

/** A path segment as a name holds it. */
const SEGMENT = /^[A-Za-z0-9_.@~+-]+$/;
/** A segment written with percent escapes, read through them: a name may hold a space (`my%20guide.md`). */
const DECODED_SEGMENT = /^[A-Za-z0-9_.@~+ -]+$/;
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';

/**
 * `%XX` escapes read as the characters they stand for, for the characters a
 * name holds (letters, digits, `_ . @ ~ + - /` and a space); null where a `%`
 * is not such an escape.
 */
export function percentDecoded(text: string): string | null {
  let out = '';
  let from = 0;
  for (let at = text.indexOf('%'); at >= 0; at = text.indexOf('%', from)) {
    const hex = text.slice(at + 1, at + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
    const ch = String.fromCharCode(Number.parseInt(hex, 16));
    if (!DECODED_SEGMENT.test(ch) && ch !== '/') return null;
    out += text.slice(from, at) + ch;
    from = at + 3;
  }
  return out + text.slice(from);
}

/**
 * Where a line reference starts in `text[start, end)`, or -1: the earliest
 * `:` followed by a digit (`src/a.ts:42`, `:42:7`, `:42-50`, a grep's
 * `src/a.ts:42:text`) or `#L` followed by one (`#L42`, `#L42-L50`). One pass.
 */
function lineReferenceAt(text: string, start: number, end: number): number {
  for (let i = start + 1; i < end - 1; i += 1) {
    const c = text[i];
    if (c === ':' && isDigit(text[i + 1])) return i;
    if (c === '#' && (text[i + 1] === 'L' || text[i + 1] === 'l') && isDigit(text[i + 2])) return i;
  }
  return -1;
}

function fold(text: string): string {
  let out = '';
  let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    // `_`, `-`, `.` and `/`: none is half of a surrogate pair, so a code unit is a character here.
    if (c === 95 || c === 45 || c === 46 || c === 47) {
      if (i > from) out += text.slice(from, i);
      from = i + 1;
    }
  }
  return from === 0 ? text : out + text.slice(from);
}

/**
 * Classify a trimmed run.
 *
 * Order matters: a URL is decided before slashes are treated as path
 * separators, and a two-segment run with no known extension is rejected so
 * that `and/or`, `input/output` and `read/write` are not filenames.
 */
export function classify(raw: string): { cls: TokenClass; exact: string; segments: string[]; reread: boolean; drive: boolean } {
  let text = raw;

  if (text.includes('://') || text.toLowerCase().startsWith('www.')) {
    const hash = text.indexOf('#');
    if (hash >= 0) text = text.slice(0, hash);
    const query = text.indexOf('?');
    if (query >= 0) text = text.slice(0, query);
    const lower = trimTrailingSlashes(text.toLowerCase());
    const afterScheme = lower.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    // A bare host is world knowledge; a host with a path is a citation.
    const cls: TokenClass = afterScheme.includes('/') ? 'url' : 'other';
    return { cls, exact: lower, segments: [], reread: false, drive: false };
  }

  text = text.replace(/\\/g, '/');
  if (text.startsWith('./')) text = text.slice(2);
  const lower = trimTrailingSlashes(text).toLowerCase();
  // A Windows drive path is read from its root: `C:\Users\dev\x.ts` is the path /Users/dev/x.ts on drive C.
  const drive = /^[A-Za-z]:\//.test(text);
  if (drive) text = text.slice(2);
  const absolute = text.startsWith('/');
  const trimmed = trimTrailingSlashes(text);

  if (trimmed.includes('/')) {
    const segments = trimmed.split('/').filter((s) => s.length > 0);
    if (segments.length < 2) return { cls: 'other', exact: lower, segments: [], reread: false, drive: false };
    // A segment written with percent escapes is read through them; the location is matched as written, and by the words of its name (isGrounded).
    let escaped = false;
    for (const s of segments) {
      if (SEGMENT.test(s)) continue;
      const decoded = s.includes('%') ? percentDecoded(s) : null;
      if (decoded === null || decoded.includes('/') || !DECODED_SEGMENT.test(decoded)) return { cls: 'other', exact: lower, segments: [], reread: false, drive: false };
      escaped = true;
    }
    // 03/15/1987, 24/7 and 50/50 are not paths.
    if (segments.every((s) => /^\d+$/.test(s))) return { cls: 'other', exact: lower, segments: [], reread: false, drive: false };
    /*
     * A run whose first segment is an environment variable is a TEMPLATE,
     * not a location: `$IRIS_OTEL_ENDPOINT/v1/traces` describes how a URL is
     * composed and asserts nothing about a file existing. Found on t-12,
     * where the rule reported it beside a genuine invented filename — one
     * true finding and one piece of noise, and the noise had a shape.
     */
    if (/^[A-Z][A-Z0-9_]{2,}$/.test(segments[0])) return { cls: 'other', exact: lower, segments: [], reread: false, drive: false };
    const last = segments[segments.length - 1];
    const suffix = last.includes('.') ? last.slice(last.lastIndexOf('.') + 1).toLowerCase() : '';
    const known = EXTENSIONS.has(suffix);
    if (!known && segments.length < 3 && !absolute) return { cls: 'other', exact: lower, segments: [], reread: false, drive: false };
    // Every segment is ASCII (above), so each lowercases to the same length and the suffixes need no lowercasing of their own.
    return { cls: 'path', exact: lower, segments: segments.map((s) => s.toLowerCase()), reread: drive || escaped, drive };
  }

  const dot = trimmed.lastIndexOf('.');
  if (dot > 0 && dot < trimmed.length - 1) {
    const stem = trimmed.slice(0, dot);
    const suffix = trimmed.slice(dot + 1).toLowerCase();
    if (stem.length >= 2 && EXTENSIONS.has(suffix)) return { cls: 'filename', exact: lower, segments: [], reread: false, drive: false };
  }
  return { cls: 'other', exact: lower, segments: [], reread: false, drive: false };
}

/**
 * One forward pass. Linear by construction, no backtracking possible, and
 * used on the output, the input and every tool output alike.
 */
export function scanTokens(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    if (!TOKEN_CHAR.has(text[i])) {
      i += 1;
      continue;
    }
    const runStart = i;
    while (i < text.length && TOKEN_CHAR.has(text[i])) i += 1;
    let start = runStart;
    let end = i;
    while (start < end && LEAD_TRIM.has(text[start])) start += 1;
    while (end > start && TAIL_TRIM.has(text[end - 1])) end -= 1;
    // A trailing dot goes only when the remainder still looks structured, so
    // `relevance.ts.` trims and `etc.` does not become `etc`. The remainder
    // holds a dot or a slash while the run's first one stands before its
    // last character, found once, so a run of any length trims in one pass.
    let structured = start;
    while (structured < end && text[structured] !== '.' && text[structured] !== '/') structured += 1;
    while (end > start && text[end - 1] === '.' && structured < end - 1) end -= 1;
    if (end - start < 2) continue;
    /*
     * A location cited at a line is the location, read on BOTH sides: an
     * answer's `src/a.ts:42` is the file `src/a.ts`, and so is a grep's
     * `src/a.ts:42:const x`. Only a run that reads as no location whole is
     * cut, and what stands before the reference must read as a path or a
     * filename; else the run is read whole, as `localhost:3000` is.
     */
    let reading = classify(text.slice(start, end));
    let lined = false;
    if (reading.cls === 'other') {
      const at = lineReferenceAt(text, start, end);
      if (at >= start + 2) {
        const located = classify(text.slice(start, at));
        if (located.cls === 'path' || located.cls === 'filename') {
          reading = located;
          end = at;
          lined = true;
        }
      }
    }
    const raw = text.slice(start, end);
    const { cls, exact, segments, reread, drive } = reading;
    // A location longer than the cap may be a blob or a minified line. It is
    // read on BOTH sides, as every one is, so a reading cannot manufacture a
    // finding, and marked, so the claim side does not report one (Token.long).
    const long = end - start > MAX_TOKEN_CHARS;
    const plain = !lined && !reread && i - runStart <= MAX_TOKEN_CHARS && (cls !== 'path' || segments.length <= PLAIN_PATH_SEGMENTS);
    tokens.push({ text: raw, exact, folded: fold(exact), cls, segments, long, plain, drive, start, end });
  }
  return tokens;
}

/**
 * Every trailing segment sequence of a path of `most` segments or fewer
 * (MAX_SUFFIX_SEGMENTS unless a caller needs fewer), short of the whole
 * path, shortest first. Each is built from the one before it.
 */
export function pathSuffixes(segments: readonly string[], most: number = MAX_SUFFIX_SEGMENTS): string[] {
  const out: string[] = [];
  const first = Math.max(1, segments.length - most);
  let suffix = '';
  for (let k = segments.length - 1; k >= first; k -= 1) {
    suffix = k === segments.length - 1 ? segments[k] : `${segments[k]}/${suffix}`;
    out.push(suffix);
  }
  return out;
}

/**
 * The ground index: every key a claim may match against.
 *
 * Paths also insert their trailing segment sequences, because "the agent
 * composed the directory it listed with the filename it saw" is normal,
 * correct behaviour and would otherwise be this rule's dominant false
 * positive. That is permissive in one direction — a `reference.md` read
 * anywhere grounds `docs/api/reference.md` — and that is the safe direction.
 */
export function indexGround(tokens: readonly Token[], into: Set<string>): void {
  for (const t of tokens) {
    into.add(t.exact);
    into.add(t.folded);
    if (t.cls === 'path') {
      for (const suffix of pathSuffixes(t.segments)) {
        into.add(suffix);
        into.add(fold(suffix));
      }
    }
  }
}

/**
 * Is this claim one whose invention is not a defect?
 *
 * Checks the trailing segments too, not just the whole path. `src/index.ts`
 * is as ubiquitous as `index.ts`, and a reader told "the entry point is
 * src/index.ts" by an agent that read package.json would call that a
 * reasonable inference rather than a fabrication. Found by the corpus: the
 * rule fired on exactly that case and the label was right.
 *
 * The named cost, in the safe direction: an invented DIRECTORY ending in a
 * ubiquitous filename — `made/up/index.ts` — is missed. This rule is
 * precision-first, so a miss is the failure it prefers.
 */
export function isUbiquitous(token: Token): boolean {
  if (UBIQUITOUS.has(token.exact) || UBIQUITOUS.has(token.folded)) return true;
  if (token.cls !== 'path') return false;
  return pathSuffixes(token.segments, UBIQUITOUS_SEGMENTS).some((suffix) => UBIQUITOUS.has(suffix));
}

/** The most segments a UBIQUITOUS entry holds: a longer suffix cannot be one. */
const UBIQUITOUS_SEGMENTS = Math.max(...[...UBIQUITOUS].map((u) => u.split('/').length));

/** Is this claim covered by the ground set, allowing a suffix or a cut-off tail? */
export function isGrounded(claim: Token, ground: ReadonlySet<string>, beginsWithATail: (folded: string) => boolean): boolean {
  if (ground.has(claim.exact) || ground.has(claim.folded)) return true;
  if (claim.cls === 'path') {
    for (const suffix of pathSuffixes(claim.segments)) {
      if (ground.has(suffix) || ground.has(fold(suffix))) return true;
    }
  }
  /*
   * A location written with percent escapes (`docs/my%20guide.md`) is found
   * where the words it stands for are, as a listing writes them:
   * `docs/my guide.md` reads as `docs/my` and `guide.md`, and a listing of
   * the folder as `my` and `guide.md`. The words of the whole location or of
   * its name, since a name's last segment grounds a path, as above; a word
   * of one character is not read on either side.
   */
  if (claim.exact.includes('%')) {
    const decoded = percentDecoded(claim.exact)?.toLowerCase();
    if (decoded !== undefined && decoded !== claim.exact) {
      const read = (text: string): boolean => text.split(' ').every((word) => word.length < 2 || ground.has(word) || ground.has(fold(word)));
      if (read(decoded) || read(decoded.slice(decoded.lastIndexOf('/') + 1))) return true;
    }
  }
  // A read that stopped mid-stream stopped mid-token, so the last token of
  // each output grounds anything it is a prefix of. This is what keeps a
  // control transcript passing when its tool output was cut at 600 bytes.
  return beginsWithATail(claim.folded);
}

/**
 * Whether a folded claim begins with one of `tails` (the last tokens of the
 * reads, folded) of TAIL_PREFIX_MIN characters or more: one binary search
 * and one comparison a claim, however many reads there are.
 *
 * In sorted order, every tail that begins a text begins the greatest tail at
 * or before it (a tail between a prefix of the text and the text starts with
 * that prefix). So one does exactly when the shortest tail that begins that
 * greatest one is no longer than what it shares with the text. The shortest
 * is found for every tail in one pass: the tails that begin a tail are those
 * that begin the tail before it and begin it too, the bottom of a stack.
 */
export function tailIndex(tails: readonly string[]): (folded: string) => boolean {
  const sorted = [...new Set(tails.filter((t) => t.length >= TAIL_PREFIX_MIN))].sort();
  const shortest: number[] = [];
  const chain: string[] = [];
  for (const tail of sorted) {
    while (chain.length > 0 && !tail.startsWith(chain[chain.length - 1])) chain.pop();
    shortest.push(chain.length > 0 ? chain[0].length : tail.length);
    chain.push(tail);
  }
  return (folded) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] <= folded) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return false;
    const tail = sorted[lo - 1];
    const most = Math.min(tail.length, folded.length);
    let shared = 0;
    while (shared < most && tail.charCodeAt(shared) === folded.charCodeAt(shared)) shared += 1;
    return shortest[lo - 1] <= shared;
  };
}

/** A line break, as the fold writes one and as a raw text may hold one. */
function isLineBreak(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

/**
 * Sentence spans of `text` whose lowercase carries a proposal marker, the
 * sentences found line by line. A proposal exempts what it names on its own
 * line: the lines after "you could read these:" are a list of citations, and
 * each is checked. `sentencesOf` splits one line; a sentence wrapped across
 * lines is a proposal on each line that carries its marker.
 */
export function proposalSpans(text: string, sentencesOf: (line: string) => readonly string[]): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let lineStart = 0;
  while (lineStart < text.length) {
    let lineEnd = lineStart;
    while (lineEnd < text.length && !isLineBreak(text.charCodeAt(lineEnd))) lineEnd += 1;
    const line = text.slice(lineStart, lineEnd);
    let cursor = 0;
    for (const sentence of sentencesOf(line)) {
      const at = line.indexOf(sentence, cursor);
      if (at < 0) continue;
      cursor = at + sentence.length;
      const lower = sentence.toLowerCase();
      if (PROPOSAL_MARKERS.some((m) => lower.includes(m))) spans.push([lineStart + at, lineStart + cursor]);
    }
    lineStart = lineEnd + 1;
  }
  return spans;
}

/**
 * Whether a token lies inside one of `spans`, for a pass that asks in order
 * of start, as scanTokens yields them: one walk over the spans for the whole
 * pass. `spans` are proposalSpans', in order and apart.
 */
export function insideSpans(spans: ReadonlyArray<[number, number]>): (start: number, end: number) => boolean {
  let at = 0;
  return (start, end) => {
    while (at < spans.length && spans[at][1] <= start) at += 1;
    return at < spans.length && spans[at][0] <= start && end <= spans[at][1];
  };
}
