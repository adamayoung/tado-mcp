import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * Runs infra/setup.sh against stub `az` and `gh` commands, so nothing here can reach Azure or
 * GitHub. The stubs log every call; a call containing FAIL_ON exits 1 like a failed request.
 */
const AZ_STUB = `#!/usr/bin/env bash
echo "az $*" >>"$CALLS"
if [[ -n "\${FAIL_ON:-}" && "$*" == *"$FAIL_ON"* ]]; then echo "stub: service unavailable" >&2; exit 1; fi
case "$*" in
  *"resource show"*) echo "UK South" ;;
  *"ad app list"*) echo client-id ;;
  *"ad sp show"*) echo sp-id ;;
  *"federated-credential list"*) echo github-production ;;
  *"webapp list"*) echo "$LIVE_APP" ;;
  *"webapp config show"*) echo "DOCKER|ghcr.io/owner/tado-mcp:live" ;;
  *"appsettings list"*ALLOWED_USERS*) echo user@example.com ;;
  *"appsettings list"*OAUTH_REDIRECT_URIS*) echo https://client.example/callback ;;
  *"appsettings list"*ALLOWED_HOSTS*) echo "$LIVE_HOSTS" ;;
  *"hostname list"*"name=='mcp.example.com'"*) echo mcp.example.com ;;
  *"deployment group create"*)
    echo '{"appName":{"value":"app"},"keyVaultName":{"value":"vault"},"defaultHostName":{"value":"app.azurewebsites.net"},"mcpUrl":{"value":"https://mcp.example.com/mcp"},"appId":{"value":"/subscriptions/s/app"},"customDomainVerificationId":{"value":"v"}}' ;;
  *"secret list"*oauth-token-key*) [[ -z "$LIVE_APP" ]] || echo oauth-token-key ;;
  *"secret list"*signin-passphrase*) [[ -z "$LIVE_APP" ]] || echo signin-passphrase ;;
  *"secret show"*) [[ -n "$LIVE_APP" ]] ;;
esac
`;
const GH_STUB = `#!/usr/bin/env bash
echo "gh $*" >>"$CALLS"
case "$*" in
  *deployment-branch-policies*) echo main ;;
  *environments*) cat >/dev/null ;;
  "api repos/"*) echo "1 2" ;;
esac
`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'setup-sh-'));
  const stubs = { az: AZ_STUB, gh: GH_STUB, sleep: '#!/usr/bin/env bash\n' };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), 0o755);
  }
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function setup(env: Record<string, string> = {}) {
  writeFileSync(join(dir, 'calls'), '');
  const result = spawnSync('bash', [resolve('infra/setup.sh')], {
    encoding: 'utf8',
    // Only these variables: the developer's own ALLOWED_USERS or ROTATE must not leak in.
    env: {
      PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`,
      CALLS: join(dir, 'calls'),
      PLAN_ID: '/subscriptions/s/plan',
      REPO: 'owner/tado-mcp',
      LIVE_APP: 'app',
      LIVE_HOSTS: 'app.azurewebsites.net,mcp.example.com',
      ...env,
    },
  });
  const calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
  const index = (text: string) => calls.findIndex((call) => call.includes(text));
  return {
    status: result.status,
    stderr: result.stderr,
    index,
    deploy: calls.find((call) => call.includes('deployment group create')),
  };
}

const REFRESH = '/subscriptions/s/app/config/configreferences/appsettings/refresh';

describe('infra/setup.sh', () => {
  it('keeps the live image, settings, domain and secrets on a re-run', () => {
    const run = setup();
    expect(run.status, run.stderr).toBe(0);
    expect(run.deploy).toContain('image=ghcr.io/owner/tado-mcp:live');
    expect(run.deploy).toContain('allowedUsers=user@example.com');
    expect(run.deploy).toContain('oauthRedirectUris=https://client.example/callback');
    expect(run.deploy).toContain('customDomain=mcp.example.com');
    expect(run.deploy).toContain('customDomainBound=true');
    expect(run.index('keyvault secret set')).toBe(-1);
    expect(run.index('webapp restart')).toBe(-1);
  });

  it.each([
    'webapp list',
    'webapp config show',
    "name=='ALLOWED_USERS'",
    "name=='OAUTH_REDIRECT_URIS'",
    "name=='ALLOWED_HOSTS'",
    'hostname list',
  ])('stops before deploying when "%s" fails', (FAIL_ON) => {
    const run = setup({ FAIL_ON });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('service unavailable');
    expect(run.deploy).toBeUndefined();
  });

  it('does not replace secrets when Key Vault cannot be read', () => {
    const run = setup({ FAIL_ON: 'keyvault secret list' });
    expect(run.status).not.toBe(0);
    expect(run.index('keyvault secret set')).toBe(-1);

    const show = setup({ FAIL_ON: 'keyvault secret show' });
    expect(show.index('keyvault secret set')).toBe(-1);
  });

  it('works without a custom domain', () => {
    const run = setup({ LIVE_HOSTS: 'app.azurewebsites.net' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.deploy).toMatch(/customDomain= /);
    expect(run.deploy).toContain('customDomainBound=false');
  });

  it('lets the environment replace or clear live settings', () => {
    const run = setup({ CUSTOM_DOMAIN: '', ALLOWED_USERS: 'other@example.com' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.deploy).toMatch(/customDomain= /);
    expect(run.deploy).toContain('customDomainBound=false');
    expect(run.deploy).toContain('allowedUsers=other@example.com');
  });

  it('needs an explicit ALLOWED_USERS for a first install', () => {
    const missing = setup({ LIVE_APP: '' });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('ALLOWED_USERS');
    expect(missing.deploy).toBeUndefined();

    const run = setup({ LIVE_APP: '', ALLOWED_USERS: 'user@example.com' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.deploy).toContain('image=ghcr.io/owner/tado-mcp:latest');
    expect(run.deploy).toContain('allowedUsers=user@example.com');
    expect(run.index('--name oauth-token-key --file')).toBeGreaterThan(-1);
    expect(run.index('--name signin-passphrase --file')).toBeGreaterThan(-1);
  });

  it.each([
    ['token key', { ROTATE: '1' }],
    ['passphrase', { SIGNIN_PASSPHRASE: 'a-new-test-passphrase' }],
  ])('refreshes Key Vault references before restarting for a new %s', (_name, env) => {
    const run = setup(env);
    expect(run.status, run.stderr).toBe(0);
    expect(run.index('keyvault secret set')).toBeGreaterThan(-1);
    expect(run.index(REFRESH)).toBeGreaterThan(run.index('keyvault secret set'));
    expect(run.index('webapp restart')).toBeGreaterThan(run.index(REFRESH));
  });

  it('says the old secret may still work when the refresh fails', () => {
    const run = setup({ ROTATE: '1', FAIL_ON: 'configreferences' });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('may still be using the old one');
    expect(run.stderr).toContain(REFRESH);
  });
});
