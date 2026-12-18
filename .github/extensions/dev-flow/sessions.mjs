import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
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
        const file = join(directory, name);
        let hidden = false;
        try {
          await access(`${file}.hidden`);
          hidden = true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        return { value, file, hidden };
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    }));
    const now = Date.now();
    const fresh = entries.filter((entry) => entry && now - entry.value.updatedAt < STALE_MS);
    const stale = entries.filter((entry) => entry && now - entry.value.updatedAt >= STALE_MS);
    await Promise.all(stale.flatMap(({ file }) => [file, `${file}.hidden`]).map(removeFile));
    return fresh;
  }

  async function removeFile(path) {
    try {
      await unlink(path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  return {
    setRunProvider(provider) { getRuns = provider; },
    async list() {
      return [...new Set((await entries()).filter((entry) => !entry.hidden).map((entry) => entry.value.sessionId))].sort();
    },
    async listActive() {
      return [...new Set((await entries()).map(({ value }) => value.sessionId))].sort();
    },
    async isActive(id) {
      return (await entries()).some((entry) => entry.value.sessionId === id);
    },
    async listRuns() {
      return (await entries()).flatMap(({ value }) => Array.isArray(value.runs) ? value.runs : []);
    },
    async hide(id) {
      const matches = (await entries()).filter((entry) => entry.value.sessionId === id);
      if (!matches.length) throw Object.assign(new Error('Session not found.'), { statusCode: 404 });
      await Promise.all(matches.map(({ file }) => writeFile(`${file}.hidden`, '', { mode: 0o600 })));
      return { id };
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await writing;
      await removeFile(file);
      await removeFile(`${file}.hidden`);
    },
  };
}
