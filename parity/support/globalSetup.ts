import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import type { TestProject } from 'vitest/node';
import { docker, publishedUrl, waitFor } from './docker.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Docker network where tado's host names lead to the fake. */
    network: string;
    /** Host folder with the throwaway CA certificate (ca.pem). */
    certs: string;
    /** Control address of the fake tado. */
    fakeUrl: string;
    image: string;
    peerImage: string;
  }
}

const ROOT = path.resolve(import.meta.dirname, '../..');
const TADO_HOSTS = ['login', 'my', 'hops', 'minder', 'energy-insights', 'ext.api'].map(
  (name) => `${name}.tado.com`,
);

/** Starts the network and the fake tado once for the whole run, and removes them afterwards. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const image = process.env.PARITY_IMAGE;
  if (image === undefined || image === '') {
    throw new Error(
      'Set PARITY_IMAGE to the image to test, e.g. tado-mcp:local (parity/README.md)',
    );
  }

  const name = `parity-${process.pid}`;
  const dir = mkdtempSync(path.join(tmpdir(), 'tado-parity-'));
  // Containers run as other users: let them read the (throwaway) files mounted from here.
  chmodSync(dir, 0o755);
  const teardown = async () => {
    await docker('rm', '-f', `${name}-fake`).catch(() => undefined);
    await docker('network', 'rm', name).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  };

  try {
    makeCertificates(dir);
    compileFake(dir);
    await docker('network', 'create', name);
    await docker(
      ...['run', '-d', '--name', `${name}-fake`, '--network', name],
      ...TADO_HOSTS.flatMap((host) => ['--network-alias', host]),
      ...['-p', '127.0.0.1::8080', '-v', `${dir}:/fake:ro`],
      ...['node:22-alpine', 'node', '/fake/parity/fake/server.js'],
      ...['/fake/certs/tado.pem', '/fake/certs/tado.key'],
    );
    const fakeUrl = await publishedUrl(`${name}-fake`, 8080);
    await waitFor('the fake tado to start', async () => (await fetch(fakeUrl)).ok);

    project.provide('network', name);
    project.provide('certs', path.join(dir, 'certs'));
    project.provide('fakeUrl', fakeUrl);
    project.provide('image', image);
    project.provide('peerImage', process.env.PARITY_PEER_IMAGE ?? image);
  } catch (error) {
    await teardown();
    throw error;
  }
  return teardown;
}

/** A CA made for this run and a certificate for tado's host names, signed by it. */
function makeCertificates(dir: string): void {
  const certs = path.join(dir, 'certs');
  mkdirSync(certs);
  const openssl = (...args: string[]) =>
    execFileSync('openssl', args, { cwd: certs, stdio: ['ignore', 'ignore', 'pipe'] });
  const newKey = ['-newkey', 'rsa:2048', '-nodes'];
  writeFileSync(
    path.join(certs, 'ca.cnf'),
    '[req]\ndistinguished_name=dn\nx509_extensions=ca\nprompt=no\n[dn]\nCN=tado-mcp parity CA\n' +
      '[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n' +
      'subjectKeyIdentifier=hash\n',
  );
  writeFileSync(
    path.join(certs, 'tado.ext'),
    'basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nauthorityKeyIdentifier=keyid\n' +
      `subjectAltName=${TADO_HOSTS.map((host) => `DNS:${host}`).join(',')}\n`,
  );
  openssl(
    ...['req', '-x509', ...newKey, '-config', 'ca.cnf', '-days', '2'],
    ...['-keyout', 'ca.key', '-out', 'ca.pem'],
  );
  openssl(
    ...['req', '-new', ...newKey, '-subj', '/CN=login.tado.com'],
    ...['-keyout', 'tado.key', '-out', 'tado.csr'],
  );
  openssl(
    ...['x509', '-req', '-in', 'tado.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key'],
    ...['-CAcreateserial', '-days', '2', '-extfile', 'tado.ext', '-out', 'tado.pem'],
  );
  // openssl keeps private keys to their owner.
  chmodSync(path.join(certs, 'tado.key'), 0o644);
}

/** The fake as plain JavaScript, so its container needs nothing but Node. */
function compileFake(dir: string): void {
  for (const file of ['test/fakeTado.ts', 'parity/fake/server.ts']) {
    const { outputText } = ts.transpileModule(readFileSync(path.join(ROOT, file), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    });
    const out = path.join(dir, file.replace(/\.ts$/, '.js'));
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, outputText);
  }
  writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
}
