import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function openDevFlow(server, launch = execFileAsync, platform = process.platform) {
  const url = await server.open();
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new Error(`Dev Flow cannot open a browser on ${platform}; open ${url} manually.`);
  }
  const command = platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    await launch(command, [url]);
  } catch (error) {
    throw new Error(`Could not open Dev Flow in the browser: ${error.message}. Open ${url} manually.`, { cause: error });
  }
  return url;
}
