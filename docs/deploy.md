# Deploying to Azure App Service

The server runs as a Linux container on Azure App Service, on the Linux App Service plan that
all the MCP servers share. That plan, its size and its resource group belong to the
[`adamayoung/mcp-platform`](https://github.com/adamayoung/mcp-platform) repo: change them there,
never here. Everything else lives in this app's own resource group. App Service does the public HTTPS (with a free managed certificate for a custom
domain), restarts the container if `/healthz` fails, and keeps it warm with Always On.

```
Claude / MCP client ──HTTPS──▶ App Service front end ──HTTP──▶ container :3000
                               https://tado.example.com/mcp
```

Nothing secret is stored in the repo, the workflows or app settings:

- **tado tokens** stay with the caller, sealed inside our OAuth tokens that only the client holds.
  tado passwords never reach the server: sign-in is tado's device-code flow.
- **The OAuth token key and sign-in passphrase**, the server's two secrets, live in Key Vault. The app setting is a Key
  Vault reference that App Service resolves with the app's own managed identity.
- **GitHub → Azure** uses OpenID Connect. The Deploy job runs in the `production` environment
  (limited to `main`), and the Azure app registration trusts only that environment's
  immutable-ID subject, `repo:<owner>@<owner id>/tado-mcp@<repo id>:environment:production`.
  Its only role is **Website Contributor on the web app**: it can swap the image and restart,
  nothing else.
- **App Service → ghcr.io** pulls a **public** image, so it needs no registry credentials.

## What gets created

| Resource                                                                   | Created by                     |
| -------------------------------------------------------------------------- | ------------------------------ |
| Resource group `rg-tado-mcp`                                               | `infra/setup.sh`               |
| App registration + service principal + federated credential (GitHub)       | `infra/setup.sh`               |
| Web app on the shared plan, HTTPS only, TLS 1.2+, FTP/SCM basic auth off   | `infra/main.bicep`             |
| User-assigned identity; Key Vault + `oauth-token-key`, `signin-passphrase` | `infra/main.bicep`, `setup.sh` |
| Website Contributor for the GitHub principal, scoped to the web app        | `infra/main.bicep`             |
| Log Analytics (console + platform logs, 30 days, 0.15 GB/day cap)          | `infra/main.bicep`             |
| Application Insights availability test on `/healthz`, 3 regions, 15 min    | `infra/main.bicep`             |
| Action group + "server down" email alert (2+ regions failing)              | `infra/main.bicep`             |
| GitHub `production` environment, Actions secrets and variables             | `infra/setup.sh`               |
| Custom domain binding + managed certificate                                | `infra/custom-domain.sh`       |

The audit log is the app's JSON stdout, so it lands in the `AppServiceConsoleLogs` table.

## Deploys

`.github/workflows/deploy.yml` runs after **CI passes on `main`**, or by hand (**Actions → Deploy
→ Run workflow**). It builds the image, pushes `ghcr.io/<owner>/tado-mcp:<sha>` and
`:latest`, checks the image is public, signs in to Azure with OIDC, sets the web app's image, and
waits until `/healthz` reports the new revision.

CI skips pushes to `main` that only touch `swift/`, `parity/`, `test/`, docs, `*.md`, `.claude/` or
workflow files, so those merges don't deploy. Run Deploy by hand if you want one anyway.

Rolling back means re-running Deploy on an older commit. Every commit's image stays on ghcr.io.

Infrastructure changes (`infra/main.bicep`) are not deployed by CI. Re-run `infra/setup.sh`;
it keeps the image CI last deployed, and the settings marked "kept on re-runs" below unless you
set them (an empty value clears one). If it can't read the live values, it stops before deploying.
Don't run it while Deploy is running (both write the web app, and the later write can restore stale
settings); the script waits for a running Deploy to finish.

## One-time setup

Signed in to the Azure CLI as a subscription Owner and the GitHub CLI as a repo admin, from a
clone of the repo:

```bash
PLAN_ID=$(az appservice plan show -g <shared plan rg> -n <shared plan> --query id -o tsv) \
ALERT_EMAIL=you@example.com \
ALLOWED_USERS=you@example.com \
CUSTOM_DOMAIN=tado.example.com \
  ./infra/setup.sh
```

| Setting                 | Where                   | Notes                                      |
| ----------------------- | ----------------------- | ------------------------------------------ |
| `AZURE_CLIENT_ID`       | Actions secret          | the GitHub app registration                |
| `AZURE_TENANT_ID`       | Actions secret          |                                            |
| `AZURE_SUBSCRIPTION_ID` | Actions secret          |                                            |
| `AZURE_RESOURCE_GROUP`  | Actions variable        | `rg-tado-mcp`                              |
| `AZURE_APP_NAME`        | Actions variable        | `tado-mcp-<hash>`                          |
| `ALLOWED_USERS`         | web app setting (setup) | tado account emails; kept on re-runs       |
| `OAUTH_REDIRECT_URIS`   | web app setting (setup) | extra OAuth redirect URIs; kept on re-runs |
| `CUSTOM_DOMAIN`         | `ALLOWED_HOSTS` (setup) | public domain; kept on re-runs             |

A first install stops unless `ALLOWED_USERS` is set. Setting it to an empty string lets any tado
account that knows the passphrase sign in.

The uptime alert is only created once the app exists (a re-run of `setup.sh`), so a fresh setup
doesn't email about a container that hasn't been pushed yet.

### First deploy and making the image public

Merge to `main` (or run Deploy by hand). New ghcr.io packages start private, so the first run
stops at **Check the image is public**. Once: open the package settings link in the error,
**Change visibility → Public**, and re-run the job.

### Custom domain

`setup.sh` prints the two DNS records. At the DNS provider add, **not proxied** (Cloudflare "DNS
only", grey cloud), so the managed certificate can be issued and renewed:

| Type  | Name         | Content                                |
| ----- | ------------ | -------------------------------------- |
| CNAME | `tado`       | `<app>.azurewebsites.net`              |
| TXT   | `asuid.tado` | the app's `customDomainVerificationId` |

Then:

```bash
./infra/custom-domain.sh tado.example.com
CUSTOM_DOMAIN=tado.example.com PLAN_ID=... ./infra/setup.sh   # switches PUBLIC_URL and the uptime test
```

### Changing or moving the plan

Resize or reconfigure the plan in `mcp-platform` (a resize restarts every app on it). Deploy here
never touches the plan: it's set only when `setup.sh` runs with `PLAN_ID`. An app can only move
between plans in the same resource group and region, so moving to a plan elsewhere means deleting
and recreating the web app. Follow the `mcp-platform` README: save `ALLOWED_USERS`,
`OAUTH_REDIRECT_URIS` and the image tag first, delete with `az webapp delete --keep-empty-plan`,
then re-run `setup.sh` with the new `PLAN_ID` and rebind the custom domain.

## Secrets

- Token key: `ROTATE=1 PLAN_ID=... ./infra/setup.sh` writes a new key, refreshes the app's
  Key Vault references and restarts it. Every OAuth client has to sign in again. The refresh matters:
  App Service [caches references for up to 24 hours](https://learn.microsoft.com/en-us/azure/app-service/app-service-key-vault-references#understand-rotation),
  so after changing a secret by hand, a restart alone may leave the old one in use.
- Sign-in passphrase: the first run writes a random one. Read it with
  `az keyvault secret show --vault-name <vault> --name signin-passphrase --query value -o tsv`,
  or set your own with `SIGNIN_PASSPHRASE=... PLAN_ID=... ./infra/setup.sh`.

The app runs as a single instance (`numberOfWorkers: 1`): it keeps tado quota counts and a
short-lived record of recent token refreshes in memory.

## Logs

```kusto
AppServiceConsoleLogs
| where TimeGenerated > ago(1d)
| project TimeGenerated, ResultDescription
```
