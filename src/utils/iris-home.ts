import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { homedir } from 'node:os';

/*
 * Single resolver for the iris home directory (default: ~/.iris).
 *
 * Every per-user file iris touches lives under this directory — the
 * SQLite DB default, config.json, custom-rules.json, audit.log,
 * preferences.json. Before this helper each module joined
 * homedir() + '.iris' itself, which meant there was no way to point a
 * spawned server at a scratch directory: the E2E suite isolated the DB
 * via IRIS_DB_PATH but still wiped the real audit.log, deployed test
 * rules into the real custom-rules.json, and overwrote the real
 * preferences.json on every run.
 *
 * IRIS_HOME redirects all of them at once. Read at call time — not
 * module load — so a test harness that sets the env var before
 * spawning (or between in-process calls) always wins.
 */
export function irisHome(): string {
  return process.env.IRIS_HOME ?? join(homedir(), '.iris');
}

/*
 * Where a per-user file is, in a form safe to show in a browser.
 *
 * Two constraints pull against each other. A page that hardcodes
 * `~/.iris/preferences.json` or `~/.iris/audit.log` is wrong whenever
 * IRIS_HOME points elsewhere, and always wrong in --demo mode, which keeps
 * its own files (#377 item 2). But the absolute path must NOT go over the
 * wire: it embeds the OS username (install-path disclosure, CWE-209 — #334, the
 * reason store.path was removed from these responses in the first place).
 *
 * So the response carries a DISPLAY path: the real file name under the
 * real home, with the home spelled the way the user configured it —
 * `$IRIS_HOME/…` when the env var is set, `~/.iris/…` otherwise. A store
 * pointed outside the iris home (embedders, tests) shows the bare file
 * name rather than any directory.
 */
export function displayPathOf(absolutePath: string): string {
  const home = irisHome();
  const rel = relative(home, absolutePath);
  const insideHome = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  if (!insideHome) return basename(absolutePath);
  const prefix = process.env.IRIS_HOME ? '$IRIS_HOME' : '~/.iris';
  return `${prefix}/${rel.split(sep).join('/')}`;
}
