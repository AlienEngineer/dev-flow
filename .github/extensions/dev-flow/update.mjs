import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const runCommand = promisify(execFile);

export async function updateDevFlow(run = runCommand) {
  const directory = await mkdtemp(join(tmpdir(), 'dev-flow-update-'));
  const script = join(directory, 'install.sh');
  try {
    await run('curl', ['-fsSL', 'https://raw.githubusercontent.com/AlienEngineer/dev-flow/main/install.sh', '-o', script]);
    await run('sh', [script]);
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
