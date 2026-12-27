import { randomInt } from 'node:crypto';
import path from 'node:path';
import request from 'supertest';
import { inject } from 'vitest';
import { docker, publishedUrl, waitFor } from './docker.js';
import { BASE, EXTRA_REDIRECT, PASSPHRASE, TEST_KEY } from './testKey.js';

let started = 0;

/** A server container under test, spoken to only over HTTP and read only through its logs. */
export class Server {
  readonly #name: string;
  readonly url: string;

  private constructor(name: string, url: string) {
    this.#name = name;
    this.url = url;
  }

  static async start(
    env: Record<string, string> = {},
    which: 'image' | 'peer' = 'image',
  ): Promise<Server> {
    started += 1;
    const network = inject('network');
    const name = `${network}-${process.pid}-${started}`;
    const settings: Record<string, string> = {
      HOST: '0.0.0.0',
      PORT: '3000',
      PUBLIC_URL: BASE,
      OAUTH_TOKEN_KEY: TEST_KEY,
      SIGNIN_PASSPHRASE: PASSPHRASE,
      OAUTH_REDIRECT_URIS: EXTRA_REDIRECT,
      LOG_LEVEL: 'debug',
      // Each test calls from its own address (see `ip`), so per-IP limits don't leak between them.
      TRUST_PROXY: '1',
      AUTH_FAILURE_LIMIT: '3',
      // Trust the suite's CA: Node adds it to its own list; others read the system's, replaced below.
      NODE_EXTRA_CA_CERTS: '/parity/ca.pem',
      SSL_CERT_FILE: '/parity/ca.pem',
      ...env,
    };
    const ca = path.join(inject('certs'), 'ca.pem');
    await docker(
      ...['run', '-d', '--name', name, '--network', network, '-p', '127.0.0.1::3000'],
      ...['-v', `${ca}:/parity/ca.pem:ro`, '-v', `${ca}:/etc/ssl/certs/ca-certificates.crt:ro`],
      ...Object.entries(settings).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
      inject(which === 'image' ? 'image' : 'peerImage'),
    );
    try {
      const url = await publishedUrl(name, 3000);
      await waitFor('the server to start', async () => (await fetch(`${url}/healthz`)).ok);
      return new Server(name, url);
    } catch (error) {
      const logs = await docker('logs', '--tail', '20', name).catch(() => '');
      await docker('rm', '-f', name).catch(() => undefined);
      throw new Error(`${String(error)}\n${logs}`, { cause: error });
    }
  }

  http() {
    return request(this.url);
  }

  /** Every line the server has written to stdout. */
  async logs(): Promise<string[]> {
    return (await docker('logs', this.#name)).split('\n').filter((line) => line !== '');
  }

  /**
   * The first `count` audit lines containing `text` (a client id or address, so other tests' lines
   * don't match). Waits briefly: the answer can arrive before its log line does.
   */
  async audits(text: string, count: number): Promise<Record<string, unknown>[]> {
    let found: Record<string, unknown>[] = [];
    await waitFor(`${count} audit lines`, async () => {
      found = (await this.logs())
        .filter((line) => line.includes(text))
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line.msg === 'audit');
      return found.length >= count;
    });
    return found;
  }

  /** Ask it to stop, as App Service does. Its exit code. */
  async stop(): Promise<number> {
    await docker('stop', '-t', '10', this.#name);
    return Number(await docker('inspect', '-f', '{{.State.ExitCode}}', this.#name));
  }

  async remove(): Promise<void> {
    await docker('rm', '-f', this.#name);
  }
}

/** A made-up client address for X-Forwarded-For. */
export const ip = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;
