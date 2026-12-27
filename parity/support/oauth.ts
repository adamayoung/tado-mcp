import { createHash, randomBytes } from 'node:crypto';
import { ip, type Server } from './server.js';
import { fake } from './fake.js';
import { PASSPHRASE, RESOURCE } from './testKey.js';

export const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';

export function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/** The value of a hidden form field. */
export function hidden(html: string, name: string): string {
  const value = new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];
  if (value === undefined) throw new Error(`no ${name} field in the page`);
  return value;
}

export const codeIn = (redirect: string) => new URL(redirect).searchParams.get('code') ?? '';

/** An OAuth client app and the browser it opens, both calling from one address. */
export class OAuthClient {
  readonly server: Server;
  readonly address = ip();

  constructor(server: Server) {
    this.server = server;
  }

  get(path: string, query: Record<string, string> = {}) {
    return this.server.http().get(path).query(query).set('X-Forwarded-For', this.address);
  }

  form(path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
    return this.server
      .http()
      .post(path)
      .set({ 'X-Forwarded-For': this.address, ...headers })
      .type('form')
      .send(fields);
  }

  register(body: Record<string, unknown> = {}) {
    return this.server
      .http()
      .post('/register')
      .set('X-Forwarded-For', this.address)
      .send({
        redirect_uris: [CLAUDE],
        client_name: 'Claude',
        token_endpoint_auth_method: 'none',
        ...body,
      });
  }

  async clientId(): Promise<string> {
    const res = await this.register();
    if (res.status !== 201) throw new Error(`register answered ${res.status}`);
    return res.body.client_id as string;
  }

  authorize(clientId: string, challenge: string, overrides: Record<string, string> = {}) {
    return this.get('/authorize', {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: CLAUDE,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      resource: RESOURCE,
      ...overrides,
    });
  }

  /** Register, authorize and enter the passphrase: the page asking to approve in tado. */
  async start(passphrase = PASSPHRASE) {
    const clientId = await this.clientId();
    const { verifier, challenge } = pkce();
    const page = await this.authorize(clientId, challenge);
    const login = await this.form('/login', { request: hidden(page.text, 'request'), passphrase });
    return { clientId, verifier, challenge, page, login };
  }

  poll(device: string) {
    return this.form('/login/poll', { device });
  }

  /** The whole sign-in, approved in tado. `poll.body.redirect` goes back to the client. */
  async signIn() {
    const started = await this.start();
    await fake.set({ device: 'approved' });
    const device = hidden(started.login.text, 'device');
    return { ...started, device, poll: await this.poll(device) };
  }

  exchange(clientId: string, code: string, verifier: string, extra: Record<string, string> = {}) {
    return this.form('/token', {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: CLAUDE,
      resource: RESOURCE,
      ...extra,
    });
  }

  refresh(clientId: string, refreshToken: string) {
    return this.form('/token', {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken,
    });
  }

  /** Sign in and exchange the code. */
  async tokens() {
    const signedIn = await this.signIn();
    const code = codeIn(signedIn.poll.body.redirect as string);
    const res = await this.exchange(signedIn.clientId, code, signedIn.verifier);
    return {
      ...signedIn,
      code,
      res,
      accessToken: res.body.access_token as string,
      refreshToken: res.body.refresh_token as string,
    };
  }
}
