# VPS Launchpad

Plan how a Node.js API will run on an Ubuntu VPS. Pick an existing GitHub repository and map its branches to production and, optionally, development. The preview shows Docker Compose services, Caddy routes, and the CI/CD steps for each environment.

## Install and connect GitHub

Install Node.js 22 or newer and [GitHub CLI](https://cli.github.com/). From your local clone, update and install the command:

```sh
git pull --ff-only
npm install -g .
vps-launchpad login
vps-launchpad --show-files
```

For a fresh copy, run `git clone https://github.com/assadounto/vps-lauchpad.git` and `cd vps-lauchpad` first. If you prefer to run directly from the clone, use `node launchpad.mjs login` and `node launchpad.mjs --show-files`.

The login command reuses your existing GitHub CLI connection or opens GitHub's browser authorization flow. The wizard also starts login when needed.

## Preview one of your repositories

The wizard reads repositories and branches using your existing `gh` login. Select the repository, enter the VPS address and app port, then choose a branch, domain, host port, and services for each environment. Omit `--show-files` to see the summary and DNS guidance without the deployment file previews.

## Set up DNS during the wizard

Enter the VPS public address and the domain for each environment. Launchpad prints the exact DNS records to enter at your DNS provider:

| VPS address | Record |
| --- | --- |
| IPv4 address | A |
| IPv6 address | AAAA |
| Existing VPS hostname | CNAME for a subdomain |

When you supply an IP, you can optionally use a CNAME from a development subdomain to the production hostname. Use A or AAAA at the zone apex. After saving your records, ask Launchpad to check DNS, retry later, or continue to the preview. Checks use your machine’s configured DNS resolver. DNS proxies, flattened CNAMEs, and cached answers can produce different results. DNS success does not verify HTTPS or change VPS settings.

## Run the demo

```sh
vps-launchpad --demo --show-files
```

The demo shows the DNS records without making lookups and runs without GitHub login. It maps `main` to production and `dev` to development, with separate services, volumes, domains, and host ports.

## Save a project and deploy it

```sh
vps-launchpad setup
vps-launchpad deploy
```

The wizard shows examples for project, domain, and SSH settings. Press Enter to accept a value in brackets. In a selection menu, type `/text` to search, `!` to clear the search, and `>` or `<` to move between pages when available. Enter only the hostname for an app domain, for example `dev-api.example.com`.

Setup saves after each completed answer in `~/.vps-launchpad/projects`. Run setup again and pick the existing project to resume or edit it. Launchpad stores project settings and deployment status, while your GitHub login and SSH credentials remain with GitHub CLI and OpenSSH. Plain `vps-launchpad --show-files` is a preview without local project storage.

### Deploy a standalone Node.js API

```sh
vps-launchpad deploy
```

Choose a saved project and one environment to deploy. Launchpad resolves the selected branch to a commit before downloading the source. Point its domain to the VPS before deploying. Launchpad downloads the selected branch using your local GitHub CLI session and sends the source over SSH. It builds the root Dockerfile if present or generates one for an npm app with a root `package.json` and `npm start`. The fallback Dockerfile installs npm dependencies (including dev dependencies), generates Prisma Client when the CLI is installed or a `prisma:generate` script exists, then runs `npm run build` if defined. It starts the image with `npm start`. The build uses a placeholder `DATABASE_URL` unless you explicitly provide a build URL. Runtime credentials are injected separately. Use a project Dockerfile for other package managers or custom builds. The app must listen on `0.0.0.0` and answer `GET /health` with a successful HTTP status.

Provide an existing SSH administrator with root or sudo access. On the first deployment of an environment, Launchpad creates or reuses its dedicated `launchpad-deploy` account, registers that environment, and tests the deploy key. Subsequent deployments use key-only SSH. Enrollment may run again for new environments, configuration changes, or deployment helper updates. Your admin password is never saved. During deploy, Launchpad checks Docker and Compose and installs missing packages from the server's configured repositories on Ubuntu or Debian. Package availability depends on the distribution and the existing Docker installation.

Launchpad reuses a compatible host Caddy service, or a detected Caddy container using a host bind mount for its Caddyfile and host networking or an unambiguous user-defined bridge network. If there is no proxy and ports 80 and 443 are free, Launchpad installs and starts host Caddy. If a different proxy occupies those ports, it stops with a message.

Host Caddy imports routes from `/etc/caddy/launchpad/`. For Docker Caddy, each managed route lives under `/etc/vps-launchpad/caddy/`, and Launchpad keeps a marked section in the bind-mounted Caddyfile in sync with those files. Launchpad preserves the rest of the Caddyfile, validates configuration before reloading, and checks public HTTPS from your computer.

Run deploy again to update a managed environment. Launchpad restores its previous Compose release if the new one fails its server health check or Caddy validation. After an interrupted deployment it checks for unfinished work and restores the previous state before retrying. Older deployments created before saved-plan management are left alone. A deployed project’s repository, domain and host port identify its VPS deployment. Use a new environment or handle those routing changes manually. 

## What the preview assumes

- A release image supplied through `APP_IMAGE` would start your Node app. The app must listen on `0.0.0.0` on the container port you select.
- Caddy would run on the VPS host and route to a distinct loopback port for each environment. Check those ports and the domain DNS before applying the configuration.
- Each environment would get its own `app.env` and, when applicable, `db.env` on the VPS. Replace the example password values before use. For Prisma, the release image needs the Prisma CLI and migration files.

The CLI prints configuration and a proposed pipeline. VPS provisioning, deploy account setup, GitHub Actions workflow installation, and secret upload are pending. A dedicated GitHub App is not required to try it.

## Deployment credentials

Launchpad stores one dedicated SSH key per VPS address and port under `~/.vps-launchpad/keys`, with private key permissions restricted to your account. It installs only the public key on the VPS. The key is restricted to the Launchpad dispatcher, and the deploy user can run only the root-owned deployment helper for each environment registered by an administrator. The deploy account is not added to the Docker group. Keep the Mac and its Launchpad keys protected. The same saved VPS key is reused when enrolling another environment.

## Deploy to a VPS that already runs Nginx

Launchpad can reuse the host's active `nginx` systemd service when its configuration includes `/etc/nginx/conf.d/*.conf`. It puts each route in its own file and checks the complete Nginx configuration before reloading. Existing server blocks are preserved. IPv4 and IPv6 HTTP and HTTPS listeners are configured for the new hostname.

Run `vps-launchpad deploy`. If the hostname needs a certificate, the wizard shows the Let's Encrypt subscriber agreement and asks for your consent and contact email, then continues the deployment. An existing certificate at `/etc/letsencrypt/live/APP_DOMAIN` needs neither prompt. The flags below are also available for pre-supplying your choice:

```sh
vps-launchpad deploy --tls-email=you@example.com --accept-acme-terms
```

Point the hostname to the VPS first and ensure the public HTTP challenge path on port 80 reaches Nginx. Launchpad installs Certbot when needed and uses its webroot challenge. The email is saved for that environment so a retry does not require flags again. Existing Caddy deployments continue to use Caddy.

## Inspect deployments and manage app variables

```sh
vps-launchpad info
vps-launchpad env
```

Select a saved project and environment. Info prints the saved plan and uses the saved SSH key to inspect server status, container names, and proxy route paths when the current server helper is installed. It never prints environment values. If live inspection is unavailable, the saved plan remains visible.

Use env to add, import, or remove variables. **View full app.env** shows all saved names and values for the selected environment after you confirm. The values remain visible in terminal scrollback. This view shows the saved file, which can include changes waiting for the next deploy. Typed values are hidden. Values are stored on the VPS in the selected environment's root-only `app.env` file. Imports support single-line values. `PORT` and `NODE_ENV` are managed by Launchpad. Changes apply on the next deploy. Docker Compose 2.30 or newer is required for raw env files. Each deploy uses a snapshot of the saved values so a failed release can restore the previous configuration.

On the first use, env can refresh the server helper with the existing administrator login. Info is read-only and will not upgrade the helper.

## Enable GitHub Actions in setup

Run `vps-launchpad setup` and answer Yes to GitHub Actions for the environment you want. Launchpad installs the workflow after a successful manual deployment, or offers to install it during setup if the environment is already live. Future pushes to the mapped branch deploy the exact pushed commit. The VPS must accept SSH connections from GitHub-hosted runners.

The GitHub account needs permission to create environments and their secrets, write workflow files on the selected branch, and restrict each environment to that branch. GitHub plan and branch protection rules can affect availability, especially for private repositories. The VPS administrator may need to sign in once to register a dedicated Actions key. The local SSH host fingerprint already recorded by OpenSSH is used by the runner.

Workflow setup failures leave the live release in place. Open the saved project with setup to retry. To disable an installed workflow or change its branch mapping, disable the previous workflow and review its environment in GitHub first. Turning off the preference in setup does not remove an installed workflow.

### Edit a saved project

Open `vps-launchpad setup`, choose your saved project, and pick Production or Development. You can change the branch, enable push-to-deploy, or update PostgreSQL, Redis, and Prisma preview settings without answering the original setup questions again. If push-to-deploy is already installed, manage that workflow in GitHub. Service selections are saved for the selected environment. The choices take effect on the next deploy.

## PostgreSQL, Redis and Prisma

Open `vps-launchpad setup`, select a project and environment, then choose **Services**. Enable PostgreSQL for an isolated PostgreSQL 16 instance, or Redis for an authenticated Redis 7 instance. The next deploy starts each selected service with a persistent Docker volume. No database or Redis port is published on the VPS.

Launchpad creates credentials on the VPS and injects `DATABASE_URL` and `REDIS_URL` into the new app release. The credentials are reused for subsequent deployments and are separate for each environment. If an app already uses an external URL configured in `app.env`, Launchpad stops and asks you to choose between the external service and the built-in one. Enabling a service does not copy data from an external server. Turning a service off stops its container on the next deploy and keeps its data volume.

Enable Prisma migrations only if your release image includes a working `./node_modules/.bin/prisma` CLI, its schema/configuration and migration files. Launchpad runs `prisma migrate deploy` after the services are healthy and before starting the new app. Restoring the previous app release does not undo database migrations. Use migrations compatible with the previous release when deploying to a live environment.

Managed service URLs require Docker Compose 2.30 or newer. If GitHub Actions is already installed, deploy once from the CLI after editing services so the server helper reflects the new settings. Preserve the VPS credential files alongside your database backups.

## View container logs

Run `vps-launchpad logs`, pick a saved project and environment, then select one of its Docker containers. View the last 100 lines by default, or enter a number from 1 to 1000. Choose live follow to stream new output until you press Ctrl+C. Stopped containers are listed too if Docker still retains them. The first use on an older VPS can offer to refresh its helper. Logs are read-only and may include values printed by the application.

For a TypeScript API, define `build` (for example `tsc`) and `start` (for example `node dist/server.js`) in `package.json`. Add `prisma:generate` if Prisma needs a custom schema argument. Include the Prisma CLI in your npm dependencies or dev dependencies. The default image retains it for deploy-time migrations.

## Build-time variables for Next.js

Run `vps-launchpad env`, pick the project and environment, then choose **App runtime** or **Docker build**. The default Dockerfile receives `NEXT_PUBLIC_*` values from app.env automatically. Values in build.env override them during the build and are not automatically injected into the running app. Choose Docker build for explicit build-only values such as an API URL required to generate static pages. If a build needs a database or API, use an endpoint reachable during Docker build. The managed database and Redis are prepared later in deployment.

Launchpad passes build variables through a BuildKit secret mount and rebuilds without Docker cache when values are supplied. A custom Dockerfile must consume the `launchpad_build_env` secret in its build step. The file contains single-line KEY=value entries. Next.js may embed public variables and any data fetched at build time into the generated site. Treat `NEXT_PUBLIC_*` as public.
