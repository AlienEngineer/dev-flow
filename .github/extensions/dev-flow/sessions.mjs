import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const HEARTBEAT_MS = 1000;
const STALE_MS = 30000;

export async function registerSession(directory, sessionId, onError) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, `${process.pid}-${randomUUID()}.json`);
  const temporary = `${file}.tmp`;
  let writing = Promise.resolve();
  let closed = false;
  let getRuns = () => [];

  function heartbeat() {
    writing = writing.then(async () => {
      if (closed) return;
      await writeFile(temporary, JSON.stringify({ sessionId, updatedAt: Date.now(), runs: getRuns() }), { mode: 0o600 });
      await rename(temporary, file);
    });
    return writing;
  }

  await heartbeat();
  const timer = setInterval(() => {
    heartbeat().catch((error) => {
      onError(error);
      writing = Promise.resolve();
    });
  }, HEARTBEAT_MS);
  timer.unref();

  async function entries() {
    const files = await readdir(directory);
    const entries = await Promise.all(files.filter((name) => name.endsWith('.json')).map(async (name) => {
      try {
        const value = JSON.parse(await readFile(join(directory, name), 'utf8'));
        if (typeof value.sessionId !== 'string' || typeof value.updatedAt !== 'number') {
          throw new Error(`Invalid session registry entry: ${name}`);
        }
        return { value, file: join(directory, name) };
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    }));
    const now = Date.now();
    const fresh = entries.filter((entry) => entry && now - entry.value.updatedAt < STALE_MS);
    const stale = entries.filter((entry) => entry && now - entry.value.updatedAt >= STALE_MS);
    await Promise.all(stale.map(async ({ file }) => {
      try {
        await unlink(file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }));
    return fresh.map(({ value }) => value);
  }

  return {
    setRunProvider(provider) { getRuns = provider; },
    async list() {
      return [...new Set((await entries()).map((entry) => entry.sessionId))].sort();
    },
    async listRuns() {
      return (await entries()).flatMap((entry) => Array.isArray(entry.runs) ? entry.runs : []);
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await writing;
      await unlink(file);
    },
  };
}
