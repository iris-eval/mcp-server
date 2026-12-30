/*
 * A port for a server that a test starts as a process of its own, which is
 * told a number and binds it itself.
 *
 * A port asked of the system by listening on 0 comes from the range that it
 * takes the port of every outgoing connection from too: 32768 to 60999 on
 * Linux, 49152 to 65535 on Windows and macOS. Given back so that the server
 * can bind it a second later, it can be somebody else's by then. On a CI
 * runner it was: the server said that the port was in use, and ended.
 *
 * These come from below that range, where nothing is given a port that did not
 * ask for that one. Each is tried by binding it, and a test file is given
 * none twice.
 */
import { once } from 'node:events';
import { createServer } from 'node:net';

const FROM = 20_000;
const TO = 32_000;
const given = new Set<number>();

async function isFree(port: number): Promise<boolean> {
  const server = createServer();
  server.listen(port, '127.0.0.1');
  try {
    await once(server, 'listening');
  } catch {
    // In use, or set aside by the system.
    return false;
  }
  await new Promise<void>((done) => server.close(() => done()));
  return true;
}

export async function freePorts(count: number): Promise<number[]> {
  const ports: number[] = [];
  while (ports.length < count) {
    const port = FROM + Math.floor(Math.random() * (TO - FROM));
    if (given.has(port)) continue;
    given.add(port);
    if (await isFree(port)) ports.push(port);
  }
  return ports;
}

export async function freePort(): Promise<number> {
  return (await freePorts(1))[0];
}
