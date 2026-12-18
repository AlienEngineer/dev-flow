import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const VERSION = 1;
const RECOVERY_STATES = new Set(['running', 'waiting', 'failed', 'stopped', 'completed']);

export async function createRecoveryStore(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const writes = new Map();

  async function save(run) {
    const file = join(directory, `${run.id}.json`);
    const snapshot = JSON.stringify({ version: VERSION, run });
    const previous = writes.get(run.id) ?? Promise.resolve();
    let writing;
    writing = previous.catch(() => {}).then(async () => {
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, snapshot, { mode: 0o600 });
        await rename(temporary, file);
      } finally {
        await unlink(temporary).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
    }).finally(() => {
      if (writes.get(run.id) === writing) writes.delete(run.id);
    });
    writes.set(run.id, writing);
    return writing;
  }

  async function load() {
    const names = (await readdir(directory)).filter((name) => name.endsWith('.json'));
    const runs = await Promise.all(names.map(async (name) => {
      const record = JSON.parse(await readFile(join(directory, name), 'utf8'));
      const run = record?.run;
      if (record?.version !== VERSION || !run || typeof run.id !== 'string' || name !== `${run.id}.json` ||
          !run.recovery || !RECOVERY_STATES.has(run.recovery.status) ||
          !(run.recovery.currentStepId === null || typeof run.recovery.currentStepId === 'string') ||
          !(run.recovery.lastCompletedStepId === null || typeof run.recovery.lastCompletedStepId === 'string')) {
        throw new Error(`Invalid recovery record: ${name}`);
      }
      return run;
    }));
    return runs;
  }

  async function remove(runId) {
    if (typeof runId !== 'string' || !runId || /[\/\\]/.test(runId)) {
      throw Object.assign(new Error('Invalid run ID.'), { statusCode: 400 });
    }
    await writes.get(runId);
    let release;
    try {
      release = await claim(runId, ['failed', 'stopped', 'completed'], 'Only inactive runs can be removed.');
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw Object.assign(new Error('Run not found.'), { statusCode: 404, cause: error });
      }
      throw error;
    }
    try {
      await unlink(join(directory, runId + '.json'));
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw Object.assign(new Error('Run not found.'), { statusCode: 404, cause: error });
      }
      throw Object.assign(new Error('Could not remove run: ' + error.message), { statusCode: 500, cause: error });
    } finally {
      await release();
    }
    return { id: runId };
  }

  async function claim(runId, expectedState, stateErrorMessage = 'Run state changed before recovery could start.') {
    if (typeof runId !== 'string' || /[\/\\]/.test(runId)) throw new Error('Invalid run ID.');
    const lock = join(directory, runId + '.lock');
    const token = randomUUID();
    let handle;
    for (;;) {
      let created = false;
      try {
        handle = await open(lock, 'wx', 0o600);
        created = true;
        await handle.writeFile(JSON.stringify({ pid: process.pid, token }));
        await handle.close();
        break;
      } catch (error) {
        await handle?.close();
        handle = undefined;
        if (created) await unlink(lock).catch((unlinkError) => {
          if (unlinkError.code !== 'ENOENT') throw unlinkError;
        });
        if (error.code !== 'EEXIST') throw error;
        let info;
        try {
          info = await stat(lock);
        } catch (statError) {
          if (statError.code === 'ENOENT') continue;
          throw statError;
        }
        let owner;
        try {
          owner = JSON.parse(await readFile(lock, 'utf8'));
        } catch (readError) {
          if (readError.code === 'ENOENT') continue;
          if (Date.now() - info.mtimeMs < 1000) {
            throw Object.assign(new Error('Recovery is already being claimed.'), { statusCode: 409 });
          }
        }
        if (owner && Number.isInteger(owner.pid)) {
          try {
            process.kill(owner.pid, 0);
            throw Object.assign(new Error('Recovery is already in progress.'), { statusCode: 409 });
          } catch (processError) {
            if (processError.statusCode === 409) throw processError;
            if (processError.code !== 'ESRCH' && processError.code !== 'ENOENT') throw processError;
          }
        } else if (Date.now() - info.mtimeMs < 1000) {
          throw Object.assign(new Error('Recovery is already being claimed.'), { statusCode: 409 });
        }
        await unlink(lock).catch((unlinkError) => {
          if (unlinkError.code !== 'ENOENT') throw unlinkError;
        });
      }
    }
    try {
      const record = JSON.parse(await readFile(join(directory, runId + '.json'), 'utf8'));
      const expectedStates = Array.isArray(expectedState) ? expectedState : [expectedState];
      if (record?.version !== VERSION || record.run?.id !== runId || !expectedStates.includes(record.run.recovery?.status)) {
        throw Object.assign(new Error(stateErrorMessage), { statusCode: 409 });
      }
    } catch (error) {
      await releaseClaim(lock, token);
      throw error;
    }
    return () => releaseClaim(lock, token);
  }

  async function releaseClaim(lock, token) {
    try {
      const owner = JSON.parse(await readFile(lock, 'utf8'));
      if (owner.token === token) await unlink(lock);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  return {
    load,
    save,
    claim,
    remove,
    async flush() {
      await Promise.all(writes.values());
    },
  };
}
