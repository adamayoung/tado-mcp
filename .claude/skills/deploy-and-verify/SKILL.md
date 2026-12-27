---
name: deploy-and-verify
description: Ship a merged tado-mcp change to Azure (CI then Deploy workflow), confirm /healthz reports the new revision, and roll back if it doesn't.
---

# Deploy and verify

Deploys are automatic: merging to `main` runs **CI**; when CI passes on a push to `main`,
**Deploy** (`.github/workflows/deploy.yml`) builds `ghcr.io/<owner>/tado-mcp:<sha>`, points the web
app at it and waits until `/healthz` reports that revision. Infrastructure (`infra/`) is never
deployed by CI: see the `azure-ops` skill. Merges that only touch `swift/`, `parity/`, `test/`, docs,
`*.md`, `.claude/` or workflow files skip CI on `main`, so there is no deploy to wait for.

## Before merging

- `npm run check` passed locally, and the PR's CI checks (Node 22 and 24, Docker image build and
  start; `Infra` too if `infra/` changed) are green.
- Merging and deploying needs the person's approval, given per PR or as standing permission.

## After merging

Watch the runs with the REST API (the `gh run` porcelain may not be available):

```sh
REPO=<owner>/tado-mcp
SHA=$(gh api repos/$REPO/commits/main --jq .sha)
# CI on main, then Deploy, for that commit
gh api "repos/$REPO/actions/runs?head_sha=$SHA&per_page=20" \
  --jq '.workflow_runs[] | {name, status, conclusion, html_url}'
```

CI takes a few minutes; Deploy starts when it finishes and takes a few more (image build, push,
container swap). Wait between checks rather than polling in a tight loop.

Then check the server:

```sh
curl -fsS https://mcp.example.com/healthz
# {"status":"ok","version":"x.y.z","revision":"<sha>"}
```

`revision` must equal the merged commit's SHA. Deploy already waits for this (up to 10 minutes)
and fails the run if it doesn't happen.

Also worth a quick look:

```sh
curl -fsS https://mcp.example.com/.well-known/oauth-protected-resource/mcp   # resource metadata
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://mcp.example.com/mcp  # 401 without a token
```

Then live-test any new or changed tools (`live-test-tools` skill). The MCP client has to refresh
its connector to see new tools.

## When it fails

- **"is not public yet"** (first deploy only): the ghcr.io package starts private. Open the link in
  the error, Change visibility → Public, re-run the job.
- **Not healthy within 10 minutes**: look at the container logs (Azure portal → the web app → Log
  stream, or the `AppServiceConsoleLogs` query in `docs/deploy.md`). A config error (missing
  `PUBLIC_URL`, `OAUTH_TOKEN_KEY`, `SIGNIN_PASSPHRASE`, or a Key Vault reference that didn't
  resolve) stops the app at start-up with a message naming the variable.
- **Roll back**: re-run Deploy (Actions → Deploy → Run workflow) on an older commit of `main`;
  every commit's image stays on ghcr.io. Then fix forward with a new PR.
- **Azure login fails**: the federated credential trusts only the `production` environment on
  `main`. Don't widen it; check the Actions secrets `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`,
  `AZURE_SUBSCRIPTION_ID` are set (`infra/setup.sh` sets them).

Never trigger Deploy while `infra/setup.sh` is running: both write the web app, and the later
write can restore stale settings.
