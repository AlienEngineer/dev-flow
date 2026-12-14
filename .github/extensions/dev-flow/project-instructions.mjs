import { spawn } from 'node:child_process';
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const instructionSteps = Object.freeze(['setup', 'planning', 'implementation', 'integration']);
const MAX_INSTRUCTION_LENGTH = 10000;

async function openInEditor(filePath, cwd) {
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'darwin' ? ['-t', filePath] : [filePath];
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new Error(`Dev Flow cannot open an instruction editor on ${process.platform}.`);
  }
  const child = spawn(command, args, { cwd, detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
}

export function createProjectInstructions({ getWorkingDirectory, openFile = openInEditor }) {
  async function fileForStep(step) {
    if (!instructionSteps.includes(step)) {
      const error = new Error('Unknown instruction step.');
      error.statusCode = 400;
      throw error;
    }
    const root = await realpath(await getWorkingDirectory());
    const relativePath = `.github/agent-instructions/dev-flow-${step}.md`;
    return { root, relativePath, filePath: join(root, relativePath) };
  }

  async function read() {
    const entries = await Promise.all(instructionSteps.map(async (step) => {
      const { filePath } = await fileForStep(step);
      try {
        const content = await readFile(filePath, 'utf8');
        if (content.length > MAX_INSTRUCTION_LENGTH) {
          throw new Error(`${filePath} exceeds the ${MAX_INSTRUCTION_LENGTH} character limit.`);
        }
        return [step, content];
      } catch (error) {
        if (error.code === 'ENOENT') return [step, ''];
        throw error;
      }
    }));
    return Object.fromEntries(entries);
  }

  async function open(step) {
    const { root, relativePath, filePath } = await fileForStep(step);
    const directory = join(root, '.github', 'agent-instructions');
    await mkdir(directory, { recursive: true });
    let existed = true;
    try {
      await access(filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      existed = false;
      try {
        await writeFile(filePath, '', { flag: 'wx' });
      } catch (createError) {
        if (createError.code !== 'EEXIST') throw createError;
        existed = true;
      }
    }
    await openFile(filePath, root);
    return { step, filePath, relativePath, existed };
  }

  return { read, open };
}
