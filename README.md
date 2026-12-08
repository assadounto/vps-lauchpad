# VPS Launchpad

VPS Launchpad is a terminal wizard for deploying GitHub projects to a Linux VPS. Set up a project once, map Git branches to environments, and deploy over SSH. Launchpad builds the application image on the VPS, runs Docker Compose, configures the web proxy, and checks the app over HTTPS.

The normal flow is **setup → env (if needed) → deploy → info or logs**. This guide covers the CLI through version **0.19.0**.

## Table of contents

1. [Requirements](#requirements)
2. [Install and update](#install-and-update)
3. [Command reference](#command-reference)
4. [Set up a project](#set-up-a-project)
5. [Configure DNS and HTTPS](#configure-dns-and-https)
6. [Deploy and redeploy](#deploy-and-redeploy)
7. [Application templates](#application-templates)
8. [Manage environment variables](#manage-environment-variables)
9. [PostgreSQL, Redis and Prisma](#postgresql-redis-and-prisma)
10. [Inspect deployments and logs](#inspect-deployments-and-logs)
11. [Enable GitHub Actions](#enable-github-actions)
12. [Files and credentials](#files-and-credentials)
13. [Troubleshooting](#troubleshooting)
14. [Current scope and verification](#current-scope-and-verification)
15. [Share project settings through the VPS](#share-project-settings-through-the-vps)
16. [Team access and migration](#team-access-and-migration)
17. [Archive, restore, or delete a VPS project](#archive-restore-or-delete-a-vps-project)
18. [Scale replicas on one VPS](#scale-replicas-on-one-vps)
19. [Monitor VPS resources](#monitor-vps-resources)
20. [Check VPS security](#check-vps-security)
21. [Configure Telegram alerts](#configure-telegram-alerts)
22. [Configure encrypted backups](#configure-encrypted-backups)
23. [Restore into a fresh environment](#restore-into-a-fresh-environment)

## Requirements

| Where         | Requirement                                                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Your computer | Node.js 22+, npm, Git, GitHub CLI (`gh`), OpenSSH (`ssh` and `ssh-keygen`)                                                                                       |
| GitHub        | Access to read the repository and branch. Push access if you need to upload application changes. Automatic deployment requires additional permissions.           |
| VPS           | An existing SSH administrator account with root or sudo access for enrollment. Supported automatic package setup uses Ubuntu or Debian repositories and systemd. |
| Docker        | A working Docker daemon and Compose v2. Use Compose **2.30 or newer** for runtime app variables and managed service URLs. The default Dockerfile uses BuildKit.  |
| Networking    | Reachable SSH port and an app hostname you control. Public ports 80 and 443 need to reach the compatible web proxy for HTTPS.                                    |
| Application   | A root Dockerfile or compatible npm or pnpm app, listening on `0.0.0.0` and the assigned `PORT`, with a successful `GET /health` response.                               |

## Install and update

First install:

```sh
git clone https://github.com/assadounto/vps-lauchpad.git
cd vps-lauchpad
npm install -g .
vps-launchpad --help
```

Update from the same folder:

```sh
git pull --ff-only
npm install -g .
```

Run `vps-launchpad login` to connect GitHub explicitly. Launchpad reuses your existing `gh` session and prompts if sign-in is needed. The commands can also run from the repo with `node launchpad.mjs`, for example `node launchpad.mjs setup`.

## Command reference

| Command                             | Purpose                                                                                         |
| ----------------------------------- | ----------------------------------------------------------------------------------------------- |
| `vps-launchpad login`               | Connect or reuse GitHub CLI authentication.                                                     |
| `vps-launchpad setup`               | Create, resume, or edit a saved deployment plan.                                                |
| `vps-launchpad restore`             | Restore an encrypted backup into a new project on a saved VPS.                                 |
| `vps-launchpad backup`              | Configure, enqueue, and inspect encrypted local and S3-compatible backups.                    |
| `vps-launchpad alerts`              | Set up Telegram alerts, approve chats, and manage background health checks.                    |
| `vps-launchpad monitor`             | Inspect a saved VPS or watch its resources refresh live.                                         |
| `vps-launchpad scale`               | Inspect app replicas and change their count on the current VPS.                                  |
| `vps-launchpad access`              | Set up a named owner, onboard teammates, edit access, and view the VPS audit log.                |
| `vps-launchpad env`                 | Manage runtime and Docker build variables for one environment.                                  |
| `vps-launchpad deploy`              | Deploy or update the selected environment from its saved branch.                                |
| `vps-launchpad doctor` | Run deployment readiness or a read-only VPS security check. |
| `vps-launchpad info`                | Show the saved plan and inspect the VPS when the helper is available.                           |
| `vps-launchpad logs`                | Read the selected Docker container’s latest logs or follow them live.                           |
| `vps-launchpad --show-files`        | Run the unsaved preview wizard and print example Compose, environment, and Caddy configuration. |
| `vps-launchpad --demo --show-files` | Print a sample plan without signing in or connecting to a VPS.                                  |
| `vps-launchpad --help`              | List commands and flags.                                                                        |

`--show-files` also works with `setup` and `deploy`. Previews are examples; the files generated by a live deployment depend on the actual VPS, proxy and enabled services.

## Set up a project

1. Run `vps-launchpad setup` and choose **Set up a new project**.
2. Select a GitHub repository. Search with `/text`, clear the filter with `!`, or enter `owner/repo` manually. Press Enter to accept the value in brackets.
3. Enter the VPS IP or hostname, a short app name, and the container port. The app name is used in deployment paths and Docker Compose project names.
4. Map a branch to production. Optionally map a different branch to development. Set a different public domain and VPS port for each environment.
5. Choose services and whether to request GitHub Actions. Select a saved owner connection, or create your personal Server Owner account using the existing administrator login. You can also keep legacy setup for an existing server. Launchpad prints the DNS records and offers a lookup.
6. Run `vps-launchpad env` if your app needs variables, then `vps-launchpad deploy`.

Example mappings for two environments on the same VPS:

| Environment | Git branch | Public hostname       | VPS loopback port | Container port |
| ----------- | ---------- | --------------------- | ----------------- | -------------- |
| Production  | `main`     | `api.example.com`     | `13000`           | `3000`         |
| Development | `dev`      | `dev-api.example.com` | `13001`           | `3000`         |

Projects can reuse a VPS and proxy. Give each environment a distinct app/project name where applicable, public hostname and VPS port. Containers in separate Compose projects can use the same internal port.

### Reopen or edit setup

Each completed answer is saved locally. To resume an unfinished setup, run `setup` again and choose the saved project. A completed project opens an edit menu for **Branch**, **Push-to-deploy**, **Services**, and **Ports**. The menu reuses the saved repo, SSH settings, and domains. Open **Ports** to change the VPS loopback port or the app's container port for just that environment. Run deploy to apply the new mapping and update the proxy route. Completed and unfinished projects can be removed from the setup menu. This only archives the local plan to `~/.vps-launchpad/deleted-projects/`; restore it by copying the file back to `projects/` under its original project UUID filename. Containers, data, and workflows stay in place. A branch with a Launchpad-installed workflow cannot be remapped through this menu.

## Configure DNS and HTTPS

| What the app hostname should point to    | DNS record              |
| ---------------------------------------- | ----------------------- |
| VPS public IPv4 address                  | `A`                     |
| VPS public IPv6 address                  | `AAAA`                  |
| An existing hostname pointing to the VPS | `CNAME` for a subdomain |

Enter only the hostname in Launchpad, for example `dev-api.example.com`. If your DNS provider appends the zone, use the relative name (`dev-api`) in its Name field. Use A or AAAA at the zone apex. An optional development CNAME can point to the production hostname while Caddy or Nginx continues to route the two hostnames to separate containers.

Setup checks every configured environment. For a saved project, open an environment and choose **DNS → Show records and verify**. The wizard prints the exact DNS instructions and gives you a retry option after you edit records with your DNS provider. Open **DNS → Change hostname** to save a correction, and redeploy to apply it. Development environments on an IP-based VPS can also switch between a direct record and a CNAME to production. A hostname managed by an installed GitHub Actions workflow requires a coordinated workflow change. Cached answers, DNS proxies, and flattened CNAMEs may differ from the underlying configuration. A DNS check alone does not verify HTTPS. Check for stale A and AAAA records that point to another server.

| VPS proxy                        | Launchpad behavior                                                                                                                                               |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host Nginx                       | Reuses the active systemd service if it includes `/etc/nginx/conf.d/*.conf`. Adds a separate route and validates Nginx before reload.                            |
| Host Caddy                       | Reuses compatible host Caddy and imports saved site fragments.                                                                                                   |
| Docker Caddy                     | Reuses a compatible container with a host-mounted Caddyfile and usable Docker networking. Saves a route per app and updates a managed block in the mounted file. |
| No web proxy                     | Can install and start host Caddy on supported Ubuntu or Debian systems if ports 80 and 443 are free.                                                             |
| Conflicting or unsupported proxy | Stops and reports the detected service or port conflict.                                                                                                         |

Caddy normally handles its own HTTPS certificate. If Nginx needs a certificate, Launchpad asks for contact email and consent to the Let’s Encrypt agreement during `deploy`, then continues in the same run. Certbot’s webroot challenge must be reachable over public HTTP. An existing certificate at `/etc/letsencrypt/live/APP_DOMAIN/` can skip the prompt. The CLI also accepts `--tls-email=EMAIL --accept-acme-terms` together when you want to supply those choices up front.

## Deploy and redeploy

```sh
vps-launchpad deploy
```

Select a saved project and environment. Launchpad checks the selected hostname against the saved VPS and DNS record settings before deployment. Missing DNS or resolver errors stop deployment until the check passes. With a proxy or flattened CNAME, you can proceed after explicitly confirming the origin yourself. Before the build, Launchpad checks whether the saved VPS loopback port is free or already assigned to this app. If another service owns it, you can choose and save a replacement in the deploy wizard or cancel. The selected branch determines the source. Launchpad resolves it to a commit, downloads that commit using your GitHub session, and sends its source archive to the VPS. **Push local changes first** if you want them included in a manual deploy.

With team access, Launchpad SSHs as your named user and the VPS verifies deployment permission before fetching the branch and building. A legacy project enrolls `launchpad-deploy` on first use and may need the original admin login when changing its helper. Both paths start the selected services, run configured migrations, check the app health endpoint, apply the proxy route, and check public HTTPS.

To release a later commit, run `deploy` again. If app health or proxy configuration fails, Launchpad attempts to restore the previous Compose release and route. The next deployment checks for interrupted work and attempts recovery. Public HTTPS failure after the VPS has accepted the release can leave it running with HTTPS marked unverified. Database migrations are outside application rollback.

## Application templates

### Express or Fastify

Use a root `package.json` with `npm start`. For TypeScript, define `build` and point `start` at the generated server:

```json
{
  "scripts": {
    "build": "tsc",
    "start": "node dist/server.js"
  }
}
```

Bind the server to `0.0.0.0`, read the `PORT` variable, and implement an unauthenticated `GET /health` endpoint. For a database-backed app, a readiness check can also confirm required dependencies are usable.

The default image uses Node.js 22 and selects npm or pnpm from `package.json`’s `packageManager` field. Without that field, a root `pnpm-lock.yaml` selects pnpm unless an npm lockfile also exists. Launchpad uses Corepack to install the declared pnpm version, or pnpm 10 when the version is unspecified. Commit `pnpm-lock.yaml` for frozen installs. The generated image installs development dependencies, generates Prisma Client when configured or available, runs an optional `build` script, and starts the app with the selected package manager. A root Dockerfile takes precedence. Use one for Yarn, Bun, an alternate runtime, or a custom build layout.

### Next.js

For a standard npm or pnpm project that runs as a Node server:

```json
{
  "scripts": {
    "build": "next build",
    "start": "next start --hostname 0.0.0.0"
  }
}
```

Add an App Router handler at `app/health/route.ts` (or `src/app/health/route.ts`):

```ts
export function GET() {
  return Response.json({ status: "ok" });
}
```

Select container port `3000` unless the project uses a different port. If the app generates pages by fetching data at build time, configure build variables and use data sources reachable from the build container. A service that Launchpad provisions in the same deploy starts **after** image build.

## Manage environment variables

Run `vps-launchpad env`, pick the project and environment, then choose a scope:

| Scope        | File on the VPS | When the values are available                                                                                                                                |
| ------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| App runtime  | `app.env`       | In the running app after deployment. `NEXT_PUBLIC_*` is also supplied to the default image build.                                                            |
| Docker build | `build.env`     | During the default Docker build. These values override corresponding build-time values from `app.env`. Set a value in both scopes if it is required in both. |

Choose **Paste and replace** or **Replace from a local .env file**. Paste with hidden input and type `:done` on its own line. File imports preserve the source bytes, including comments, blank lines, line endings and quote style. Terminal paste saves the lines entered. The source file is replaced only after confirmation. Launchpad keeps parsed deployment values separately, so the source is never rewritten by Docker formatting. `PORT` and `NODE_ENV` remain in the saved source if supplied, and Launchpad controls their effective values.

Changes apply on the next deploy. Launchpad sends build values through a BuildKit secret mount and bypasses the Docker build cache when build values are supplied. A custom Dockerfile must consume the secret ID `launchpad_build_env` in its build step. Treat all `NEXT_PUBLIC_*` variables as public because they can be embedded in browser JavaScript. Private build variables are visible to the build process, so avoid logging them or writing them into the build output.

## PostgreSQL, Redis and Prisma

Enable services in **Setup → saved project → environment → Services**, then deploy.

| Option            | What is created or run                                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL        | Private PostgreSQL 16 container with a persistent volume and autogenerated `DATABASE_URL`.                                                                                            |
| Redis             | Private, password-protected Redis 7 container with append-only persistence and autogenerated `REDIS_URL`.                                                                             |
| Prisma migrations | After managed PostgreSQL is ready, runs the repo’s `prisma:migrate:deploy` script, or detects the supported Prisma migration command in the release image before updating the app. Include the Prisma CLI, configuration or schema, and migration files. |

Credentials and volumes are separate for each environment and reused on subsequent deploys. Database and Redis ports are not published on the VPS. If `app.env` already defines the URL for a managed service, deployment stops so you can choose which service you intend to use. To use an external server, leave that managed service off and configure its URL in **App runtime**.

Turning a service off stops its container on the next deployment and preserves its credentials and data volume. Turning it back on reuses them. Launchpad does not copy data from an external server. Back up the volumes and their VPS credential files separately. Use backward-compatible migrations when the previous app release may need to be restored.

## Inspect deployments and logs

- **`vps-launchpad info`** shows saved repo, branch, ports, and last locally recorded release. When live SSH inspection is available, it also shows Compose and proxy paths, container status, VPS health, volume names, and variable names. It does not print values or rewrite the VPS helper. Actions deployments can advance the live container beyond the locally recorded commit.
- **`vps-launchpad logs`** can show the latest deployment attempt, including failure phase and rollback status. Choose Container output and a container for the latest 100 lines by default, or enter a count from 1 to 1000. Choose live follow and press Ctrl+C to stop. Logged values are whatever the app or service wrote.
- **`vps-launchpad env`** shows saved variables, which may include unapplied changes. It does not inspect the running container’s secret values.

Older server helpers can require an administrator login to enable a new management command.

## Enable GitHub Actions

1. Open the saved project in `setup`, select an environment, then enable **Push-to-deploy**. You can also choose it while creating the project.
2. If that environment is already recorded as live, setup offers to install the workflow. Otherwise, run one manual deploy and finish HTTPS first. Launchpad attempts setup after the deployment passes the HTTPS check.
3. Launchpad creates a GitHub deployment environment restricted to the mapped branch, registers a dedicated VPS key, adds environment secrets, and writes a workflow into the selected branch.
4. Future pushes to that branch deploy their exact commit. GitHub-hosted runners must be able to reach the VPS SSH port.

| GitHub item            | Example for Griotiq development                               |
| ---------------------- | ------------------------------------------------------------- |
| Deployment environment | `launchpad-griotiq-backend-development`                       |
| Allowed branch         | `dev`                                                         |
| Workflow               | `.github/workflows/launchpad-griotiq-backend-development.yml` |
| Environment secrets    | `LAUNCHPAD_SSH_KEY`, `LAUNCHPAD_KNOWN_HOSTS`, `LAUNCHPAD_VPS_HOST`, `LAUNCHPAD_SSH_PORT`, `LAUNCHPAD_SSH_USER`, `LAUNCHPAD_DEPLOY_TARGET`, `LAUNCHPAD_HEALTH_URL`                  |

A private personal repo needs owner access and a GitHub plan that supports private deployment environments. The account also needs permissions to write workflow files and configure branch rules and secrets. If you can push as a collaborator but GitHub returns `404` during setup, the owner may have to complete this part. A guided handoff between a repo owner and a separate VPS administrator is not currently implemented. Manual Deploy remains available.

For an existing Launchpad-generated workflow, open **Setup → Push-to-deploy** and choose to update it to use GitHub environment secrets. Launchpad preserves your existing deployment key and leaves customized workflow files alone. Older commits may still contain the previous connection settings. Use GitHub’s Actions settings to disable an installed workflow. Turning off a local preference does not remove the workflow or its secrets. If the workflow is already installed, deploy once from the CLI after changing services so the server helper receives the new settings.

## Files and credentials

| Path                                                         | What it contains                                                           |
| ------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `~/.vps-launchpad/projects/`                                 | Saved plans, setup answers and locally recorded deployment status.         |
| `~/.vps-launchpad/keys/`                                     | Local SSH keys. Each named account has a separate key per VPS host and port. |
| `~/.vps-launchpad/servers/`                                  | Saved named SSH connections and server host keys verified during joining. |
| `/var/lib/vps-launchpad/team/`                              | Server-owned member grants and deployment and access audit records.      |
| `/opt/apps/<app>/<environment>/compose.yml`                  | Active Compose configuration for that environment.                         |
| `/opt/apps/<app>/<environment>/app.env` and `build.env`      | Runtime and build settings, stored on the VPS with restricted permissions. |
| `/opt/apps/<app>/<environment>/postgres.env` and `redis.env` | Credentials for enabled managed services, if created.                      |
| `/etc/nginx/conf.d/vps-launchpad-<app>-<environment>.conf`   | Route for host Nginx.                                                      |
| `/etc/caddy/launchpad/` or `/etc/vps-launchpad/caddy/`       | Host Caddy or Docker Caddy route fragments, respectively.                  |
| `/usr/local/lib/vps-launchpad/`                              | Server helpers installed during enrollment.                                |

The first SSH connection uses your existing administrator login. OpenSSH may ask for a password or to verify an unfamiliar server fingerprint. Launchpad stores no administrator password. It installs the public deployment key on the VPS and reuses the local private key for later operations. The deploy account uses restricted server helpers and is not added to the Docker group.

## Troubleshooting

Start with `vps-launchpad doctor`, then select the project and environment. It checks the DNS target and uses the saved SSH key and VPS helper to read current server state. It does not enroll a helper, install software, or start containers. Older helpers may only support the port check until the next deploy refreshes them. A successful report does not replace the public HTTPS check after deployment.

| Symptom                                                   | What to check                                                                                                                                                                                          |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Setup asks for the VPS address again                      | Open the saved project rather than creating a new one. An unfinished first setup resumes at the missing answer. Update Launchpad if an older edit left a completed project looking unfinished.         |
| SSH keeps asking for a password or says permission denied | Test the administrator login with OpenSSH. Verify username, port and key. A helper update can require a fresh admin session even after the deploy key was enrolled.                                    |
| `Ports 80 or 443 are occupied`                            | Read the listed Docker bindings or host listeners. Launchpad can reuse supported Caddy or Nginx configurations. Identify other proxy owners before making changes.                                     |
| `VPS port ... is already in use`                          | Pick a different VPS loopback port in Setup → Ports and redeploy. You can also change the hostname in Setup → DNS.                                                    |
| Certbot fails or HTTPS is unverified                      | Check DNS, public port 80, the Nginx route and certificate logs. Validate the public endpoint with `curl -f https://YOUR_DOMAIN/health`.                                                               |
| Image builds but app health fails                         | Verify `npm start`, `0.0.0.0`, the container port and `/health`. Use `logs` and review any rollback output from the deployment.                                                                        |
| Next.js build cannot find a variable or fetch data        | Add the value in the appropriate build scope and confirm the data source is reachable during image build. A custom Dockerfile must mount the Launchpad build secret.                                   |
| `DATABASE_URL` or `REDIS_URL` already exists              | Decide whether to use the external URL in `app.env` or the built-in service, then rerun deploy.                                                                                                        |
| GitHub Actions setup returns `404`                        | Check `gh api user --jq .login`, the repository owner or admin permissions, and private-environment plan support. If the workflow write is denied, check branch protection and workflow authorization. |

## Current scope and verification

The guide describes the implemented code paths for managed services, Next.js build variables, rollback, and GitHub Actions. Those paths still need end-to-end verification against the intended project and VPS.

Launchpad currently assumes an existing VPS and a managed deployment per app and environment. It does not purchase servers, edit DNS records at the provider, manage offsite backups, or provide zero-downtime replacement. Deploy and inspect first on development when changing infrastructure, data services, or migrations.

## Share project settings through the VPS

The administrator-based flow below applies to legacy projects. Named users use [Team access and migration](#team-access-and-migration).

On the original machine, run `setup`, open the saved project, and choose **Publish shared settings to VPS**. Launchpad compares the plan with existing VPS hostname and ports before saving. After completing a new project, setup also offers to publish it. Publication uses SSH as root or as an administrator with noninteractive sudo. It does not build or restart the app.

On the second machine, run `setup` → **Connect to an existing Launchpad server**, connect using the VPS administrator, and select the published project. Launchpad saves the plan locally and enrolls that machine's own deploy key. Subsequent deploys refresh shared settings over that key and still use the operator's own GitHub login to fetch code. Importing a shared plan does not install or reconfigure GitHub Actions.

To share an edit, choose **Save shared changes to VPS**. Launchpad checks that the VPS copy hasn't changed since you last synced. If it has, reconnect through setup and review the current plan before publishing. Deployment is a separate operation. A published plan lives under `/var/lib/vps-launchpad/projects/`. Runtime and build secrets, credentials, private keys, and local release records are excluded.

The interactive terminal highlights headings, default choices, passed checks and failures. During deploy it marks DNS, VPS access, release startup and public HTTPS as separate steps. Set `NO_COLOR=1` for plain output. Build and container logs keep their original output wherever possible.


## Team access and migration

### Set up a server owner

Run `vps-launchpad access` and select **Set up or upgrade a team server**. Enter your VPS address, SSH port, your personal account name, and the existing administrator login. If you create your first project through `setup`, you can create the owner during the same setup.

Launchpad connects as root or an existing administrator with noninteractive sudo, installs the server helper, creates your named SSH account and verifies login using your device key. Team setup can install Python 3, sudo and Git on Debian or Ubuntu when they are missing. Named accounts use key-based access through Launchpad. Keep your original admin access for recovery and server-helper upgrades. Run this flow again when you need to install updated team helpers on the VPS. Routine deploys use your saved named account.

### Invite a teammate

1. Chris runs `vps-launchpad setup` → **Set up or join a team server** → **Request to join a team**. He enters the same VPS address and port you use and his chosen username. He sends you the request and confirms his SSH key fingerprint with you.
2. On your machine, open `vps-launchpad access` → **Open a saved team server** → **Approve a join request**. Paste the code, compare the fingerprint with Chris, and grant a role for a specific project environment. Send him the approval code and confirm your VPS fingerprint directly.
3. Chris selects **Finish joining with an approval code**. Launchpad verifies the host key, connects as `chris`, and offers the projects and environments you granted. Chris uses his own `gh` login for private GitHub repos.

| Role | Scope |
| --- | --- |
| Viewer | View settings and deployment status for one assigned environment. |
| Deployer | Viewer permissions and deploy the saved GitHub branch. |
| Maintainer | Deployer permissions and edit the domain, ports, managed services and health path. Branch changes are limited to the branches granted by the owner. |
| Server Owner | Manage all projects, roles, device keys and legacy access from the VPS. |

Logs, env file access and GitHub Actions can each be granted separately. Grant deploy access to people you trust to run the configured branch. Code deployed in an environment can access the variables provided to that application. GitHub repo access, branch protection, workflow permissions and GitHub Actions credentials are managed separately.

Named deployments use the user's current GitHub CLI token over SSH to fetch the configured branch on the VPS. Launchpad uses the token for the GitHub request and does not save it in the project or audit log. The VPS needs HTTPS access to GitHub's API and archive download service. Existing GitHub Actions workflows continue to use their own environment-scoped keys.

### Edit and revoke access

Open a named project in `setup` to change the settings your role allows. The VPS validates the new settings and rejects edits based on an older revision. Deploy to apply the saved settings to the app. An existing GitHub workflow must be reviewed separately before remapping its branch, hostname, or health check. Workflows generated by Launchpad currently use `/health`.

In `access`, use **Revoke environment access**, **Revoke a device key**, or **Remove member**. Removing access blocks subsequent requests and ends affected live log sessions. A deployment already in progress is allowed to finish so the app can complete its rollout or rollback. **View access audit** shows the last 100 entries, including deployment actor, target, commit and result, and settings changes by field name.

### Migrate an existing server

1. Update the CLI and use **Set up or upgrade a team server** to verify your named owner connection. Existing app containers, storage and env files stay in place.
2. Choose **Migrate a saved project**. If the project is already published, the VPS plan takes precedence. Otherwise the CLI publishes its saved settings. Review them before deploying. The migration keeps existing GitHub Actions credentials and switches an installed CI helper for that target to use the shared settings.
3. Run a named deployment and confirm that both manual access and GitHub Actions work for that environment.
4. **Retire this laptop’s legacy key** removes only the legacy public key generated on your machine. Once every registered target has migrated, **Retire legacy personal deploy keys** removes the remaining shared personal keys on the VPS. GitHub Actions keys are kept.

Run the server authorization regression checks with `python3 test-team-server.py`.


## Archive, restore, or delete a VPS project

Update the CLI, then run `vps-launchpad access` → **Set up or upgrade a team server** once to install the new VPS helper. Reopen the server as its Server Owner and choose **Archive, restore or delete a project**. Select development, production, or the entire project.

| Action | Effect |
| --- | --- |
| Archive | Blocks deploy access and CI for the selected target, removes the managed proxy route, and takes its Compose stack down. Keeps the plan, environment files, and PostgreSQL and Redis volumes. |
| Restore archived settings | Re-enables the saved plan and access after checking for hostname or port conflicts. Run `deploy` to bring the app back online. |
| Permanently delete | Removes the selected project's VPS files, managed volumes, launchpad release image tags, environment grants, and deploy keys. Type the displayed project or environment name to confirm. You can opt into an offline, root-only backup under `/var/lib/vps-launchpad/backups/`. The backup contains secrets and should be handled as sensitive data. |

If cleanup fails, the affected target stays blocked. Read the command output, resolve the VPS error, and retry the same operation. Other environments and projects keep their own routes and data. After deleting one environment, the owner can add it again from the remaining project's setup. After deleting the entire project, create a new project through setup. Configure fresh app variables and GitHub Actions credentials.

You can also choose to remove the generated workflow and its Launchpad environment secrets from GitHub during permanent deletion. Launchpad checks that the workflow matches its generated version before deleting it. The GitHub source repository and DNS records stay in place. Shared proxy services and their certificate storage stay available. Use **Delete a saved project** in setup when you only want to remove a local plan.


## Scale replicas on one VPS

1. Update the CLI and run `access` → **Set up or upgrade a team server** once to update the server helper. Migrate legacy projects to named access before scaling.
2. Deploy the environment once. Then run `vps-launchpad scale` and choose the project and environment. Launchpad lists each replica's health and loopback port.
3. As a Maintainer or Server Owner, select **Change replica count on this VPS** and enter 1–8. Launchpad uses free VPS loopback ports and the current release. New replicas must pass the configured health path before the existing Caddy or Nginx route is updated.

The public URL stays the same. Replicas use the same environment variables, PostgreSQL, and Redis as the original app. They also need shared sessions and storage if your application uses them. Scaling does not rerun migrations.

The Compose configuration holds the replica count and loopback ports. Later CLI and GitHub Actions deployments preserve those replicas. When the existing route and port mappings are compatible, Launchpad removes one replica from the route, updates it, checks its health, then puts it back before proceeding. A failed rollout stops and attempts to restore the previous Compose and proxy configuration. Treat Prisma migrations as a shared schema change and keep them compatible with both app versions during a rolling deployment. Changes to the proxy, hostname, or port mapping can require a full restart.

This command is for a single VPS. It uses the server's available CPU and memory and keeps the existing data services in place.


## Monitor VPS resources

Update the CLI and run `access` → **Set up or upgrade a team server** once on each VPS you want to monitor. Choose the same named owner account already saved for that VPS. Then run `vps-launchpad monitor`, select a saved VPS, and choose **Live monitor** or **Single snapshot**.

The monitor shows host CPU utilization, load averages, RAM and swap, available space on the system and Docker filesystems, and per-container Docker CPU and memory for Launchpad projects. It reports the on-disk space used by managed local PostgreSQL and Redis volumes. PostgreSQL volume usage includes WAL and other files in its data directory. Redis volume usage measures persisted files. External database storage and Redis in-memory key size are outside this readout. The storage section reports a measurement as unavailable if it cannot complete within the scan limit.

Live view fetches a new resource snapshot after a five-second pause. Volume sizes are sampled once a minute to limit disk scanning. Press Ctrl+C to exit. Only Server Owners can see the VPS-wide view.


## Check VPS security

Upgrade the VPS helper through `access` → **Set up or upgrade a team server**. Then run `vps-launchpad doctor` and choose **Server security check**, or run `vps-launchpad doctor --security`. Select a saved VPS as its Server Owner.

The report checks:

- Effective default OpenSSH configuration on disk for password, keyboard-interactive, public-key, and root login. SSH `Match` rules and process overrides can change these settings for a particular connection.
- Host TCP and UDP listeners and published IPv4 and IPv6 ports on running Docker containers. Non-private or wildcard bindings for services such as PostgreSQL, Redis, and the Docker API are high-priority findings.
- Local UFW, firewalld, nftables, and iptables evidence when available. Provider firewalls and actual internet reachability require separate verification.
- APT unattended-upgrade scheduling and the server's reboot-required marker when supported. The schedule does not verify which security patches were installed.

The check leaves SSH, firewall, update, and application settings untouched. It returns exit code 1 for high-priority findings. The existing **Deployment readiness** option remains available under `doctor`.


## Configure Telegram alerts

Update the CLI and upgrade the helper once per VPS using `access` → **Set up or upgrade a team server**. As the Server Owner, run `vps-launchpad alerts setup` and select a VPS. Create a dedicated bot with Telegram's @BotFather and enter the token at the hidden prompt. Launchpad verifies the bot, saves the token in a root-only VPS configuration file, and starts a systemd timer.

Choose an environment or **VPS disk usage** and give the recipient the pairing link. They tap **Start** in the bot. For a group, add the bot and send the exact pairing command shown. Verify the returned chat before approving it. Pairing codes expire after ten minutes. Pair one chat at a time if you share a bot across multiple VPSs, since Telegram has a single update queue for that bot.

Use `vps-launchpad alerts` to subscribe an approved chat to more scopes, remove subscriptions, pause checks, or add an external uptime watch. `vps-launchpad alerts test` sends a test message to a selected recipient, and `vps-launchpad alerts status` shows the timer, subscriptions, last check, and last delivery issue. Alert subscriptions are separate from a user's SSH grants.

| Watch | When it alerts |
| --- | --- |
| Public HTTPS health | After three consecutive failed checks. A successful check sends a recovery message. |
| VPS disk space | After usage reaches 85% and stays there for five minutes. The alert recovers once usage drops below 80%. |
| Deployments | On a recorded failed CLI or GitHub Actions deployment for a subscribed environment. A later successful deploy closes the alert. |

For uptime alerts when the app VPS goes completely offline, configure **Add external uptime watch** on a **different running VPS** and subscribe a chat to that watch. Enter the app's public HTTPS health URL. A watch on the app server itself needs that server to be online to notify you. No inbound Telegram webhook or port is required.


## Configure encrypted backups

Upgrade the VPS helper once under `access` → **Set up or upgrade a team server**. As the Server Owner, open a project environment in `setup` → **Backups**, or run `vps-launchpad backup configure`. Configure an existing private AWS S3 bucket or S3-compatible endpoint, or choose VPS-only storage. The tool can install `age` and, for uploads, the AWS CLI on supported Debian or Ubuntu VPSs after you approve it.

1. Choose the backup mode and destination. A daily schedule uses the selected IANA timezone, such as `Africa/Accra`.
2. Paste a public `age1…` recipient or generate an identity file on your laptop using the local `age-keygen` command. Keep the private recovery key in secure storage outside the VPS. Archives are encrypted before they are published locally or uploaded.
3. For S3, supply the bucket, prefix, signing region, optional HTTPS endpoint, and scoped access and secret keys. Launchpad accepts the keys through hidden prompts and keeps them in its root-only server settings. The credentials need permission to upload and read objects within the chosen prefix. The test puts a small encrypted object under `.checks/` in that prefix and checks its size and hash metadata. Use a bucket lifecycle rule to expire these test objects or set retention.
4. Run `vps-launchpad backup run` to queue a snapshot. The VPS worker processes manual and scheduled jobs in the background. Use `vps-launchpad backup status` to see captured data, local paths, S3 paths, and any errors.

Backups contain the deployed commit, a Launchpad project manifest, env files, a logical dump of managed PostgreSQL, and an RDB snapshot of managed Redis when those services are running. External databases and unrelated volumes are outside the snapshot. PostgreSQL and Redis are captured separately, so their data does not represent an atomic point in time across both services. The worker holds the deployment lock during snapshot capture and releases it before encryption and upload.

Encrypted local copies live under `/var/lib/vps-launchpad/backups/<app>-<environment>/`. With S3-only storage, the VPS keeps a temporary encrypted copy until upload verification succeeds. A failed upload keeps that copy and appears in `backup status`. Fix the destination and run `vps-launchpad backup retry` to upload the same archive. A subscribed Telegram environment can report backup failures and recovery. The existing backup-before-deletion option is separate.

Keep the original age identity and storage credentials available outside the VPS. Use the restore command to verify recovery before relying on a backup for disaster recovery.


## Restore into a fresh environment

Upgrade the Launchpad helper on the destination VPS and any source VPS you will download from, then run `vps-launchpad restore` as a Server Owner. Install `age` and sign in with the GitHub CLI on your laptop. For S3, also install the AWS CLI and configure access to the bucket locally.

1. Select the destination VPS and choose an encrypted Launchpad format-1 backup from a local file, a saved VPS, or S3-compatible storage. The older plaintext archives from permanent deletion use a separate format.
2. Select your original age recovery key. The CLI decrypts the archive on your laptop, verifies the downloaded checksum when the source provides it, and sends the decrypted archive over SSH. The private age key stays on your laptop. Allow temporary disk space for the downloads and decrypted files.
3. Choose a **new app name, hostname, and loopback port**. Launchpad creates a new development environment with fresh volumes and credentials. Backed-up app and build env files are opt-in. Copy them only if the credentials and integrations can be used safely in the recovery environment. External database and Redis URLs in those files are rejected.
4. Confirm the new target. Launchpad imports managed PostgreSQL and Redis data before starting the API, builds from the recorded GitHub commit, and checks its health before publishing the route. Schema migrations and push-to-deploy are skipped for the restore itself. The backup contains a commit, so the original GitHub repository and that commit must still be accessible.

A failed restore before the target is created can be retried with the same fresh name. If data has already been imported or staging files created, the new target stays blocked with its logs on the VPS. After reviewing it, remove the incomplete target from **Access → Archive, restore or delete a project**, or use a different fresh name. External databases, uploaded app files outside the captured data, and third-party services require their own recovery.
