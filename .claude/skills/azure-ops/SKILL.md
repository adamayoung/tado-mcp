---
name: azure-ops
description: Azure operations for tado-mcp - re-run infra/setup.sh, rotate or read the sign-in passphrase and token key in Key Vault, change OAuth redirect URIs or ALLOWED_USERS, bind the custom domain, read logs.
---

# Azure operations

`docs/deploy.md` is the reference; this is the how-to for the common jobs. Everything here
changes production, so do it only when the person asked for it.

## Where to run it

These commands need the Azure CLI signed in as a subscription Owner and the GitHub CLI as a repo
admin, from a clone of the repo. A cloud coding session usually has neither: run them on the
person's own machine (a Remote Control session or their terminal), or give them the exact
commands. Resource names (resource group, web app, Key Vault, plan) are not in the repo: read
them from the Actions variables `AZURE_RESOURCE_GROUP` and `AZURE_APP_NAME`, or ask.

```sh
RG=$(gh variable get AZURE_RESOURCE_GROUP)
APP=$(gh variable get AZURE_APP_NAME)
VAULT=$(az keyvault list -g "$RG" --query '[0].name' -o tsv)
PLAN_ID=$(az webapp show -g "$RG" -n "$APP" --query appServicePlanId -o tsv)
```

`PLAN_ID` is the shared plan from `adamayoung/mcp-platform`. Change the plan's size or settings
there, never from this repo.

Never paste secrets into chat, commits, PRs, issues or memory, and don't echo them in shared
output.

## Re-run setup (after changing `infra/main.bicep`)

```sh
PLAN_ID=$PLAN_ID ./infra/setup.sh
```

Safe to re-run: it keeps the deployed image, `ALLOWED_USERS`, `OAUTH_REDIRECT_URIS` and
`CUSTOM_DOMAIN` unless they're set in the environment (an empty value clears one), and keeps the
existing secrets. If it can't read what's live, it stops before deploying. It waits for a running
Deploy to finish. Then check `/healthz` (`deploy-and-verify` skill).

## Sign-in passphrase

```sh
# read it (to tell the person how to sign in; they read it themselves)
az keyvault secret show --vault-name "$VAULT" --name signin-passphrase --query value -o tsv
# set a new one (12+ characters); setup.sh writes it, refreshes the app's
# Key Vault references and restarts it.
# read -s keeps it out of shell history and the screen.
read -rs SIGNIN_PASSPHRASE && export SIGNIN_PASSPHRASE
PLAN_ID=$PLAN_ID ./infra/setup.sh
unset SIGNIN_PASSPHRASE
```

Changing it only affects new sign-ins; existing tokens keep working.

## Token key

```sh
ROTATE=1 PLAN_ID=$PLAN_ID ./infra/setup.sh
```

Writes a new `oauth-token-key`, refreshes the app's Key Vault references (App Service caches them
for up to 24 hours) and restarts the app. Every client must sign in again. Do it if the
key may have leaked, not routinely.

## Who may sign in (`ALLOWED_USERS`)

Comma-separated tado account emails, an app setting only (never in the repo):

```sh
ALLOWED_USERS='user@example.com,other@example.com' PLAN_ID=$PLAN_ID ./infra/setup.sh
```

Removing an account ends its access at its next request (checked on every bearer use and refresh).

## OAuth redirect URIs (new MCP clients)

Claude's hosted callback and loopback URIs are built in. Other clients (ChatGPT, phone apps)
need their exact https redirect URI added. Find it in the client's docs, or in its failed registration:
the server answers `redirect_uri not allowed: <uri>`. Keep the
repo variable and the app setting in step:

```sh
URIS='https://client-one.example/callback,https://client-two.example/oauth/callback'
gh variable set OAUTH_REDIRECT_URIS --body "$URIS"
OAUTH_REDIRECT_URIS="$URIS" PLAN_ID=$PLAN_ID ./infra/setup.sh
```

Give the full list each time: it replaces the old one.

## Custom domain

`setup.sh` prints two DNS records (CNAME to `<app>.azurewebsites.net`, TXT `asuid.<name>` with the
verification id). They must be **DNS only** (not proxied) at the DNS provider so the managed
certificate can be issued and renewed. The person adds them; give them the exact records. Then:

```sh
./infra/custom-domain.sh mcp.example.com
CUSTOM_DOMAIN=mcp.example.com PLAN_ID=$PLAN_ID ./infra/setup.sh   # PUBLIC_URL + uptime test
```

## Logs

Log Analytics, `AppServiceConsoleLogs` (JSON lines; `msg: "audit"` for tool calls and sign-ins):

```kusto
AppServiceConsoleLogs
| where TimeGenerated > ago(1d)
| where ResultDescription has '"msg":"audit"'
| project TimeGenerated, ResultDescription
```

Or live: Azure portal → the web app → Log stream. Logs hold no tokens, emails, temperatures or
presence by design; if you ever see one, treat it as a bug.

## Restart

```sh
az webapp restart -g "$RG" -n "$APP"
```

Clears the in-memory cache, quota counts and refresh dedupe; clients stay signed in. It may not pick
up a changed Key Vault secret: use `setup.sh` for that.
