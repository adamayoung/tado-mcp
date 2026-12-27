import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Run a docker command and return its stdout. Fails with docker's own message. */
export async function docker(...args: string[]): Promise<string> {
  const { stdout } = await run('docker', args, { maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

/** The 127.0.0.1 address docker published a container's port on. */
export async function publishedUrl(container: string, port: number): Promise<string> {
  const address = (await docker('port', container, `${port}/tcp`)).split('\n')[0] ?? '';
  return `http://${address}`;
}

export async function waitFor(what: string, ready: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (await ready().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Gave up after 15 seconds waiting for: ${what}`);
}
