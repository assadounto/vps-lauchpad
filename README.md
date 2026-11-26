# VPS Launchpad

Plan how a Node.js API will run on an Ubuntu VPS. Pick an existing GitHub repository and map its branches to production and, optionally, development. The preview shows Docker Compose services, Caddy routes, and the CI/CD steps for each environment.

## Run the demo

With Node.js 22 or newer, run these commands:

```sh
git clone https://github.com/assadounto/vps-lauchpad.git
cd vps-lauchpad
node launchpad.mjs --demo --show-files
```

The demo uses `main` for production and `dev` for development. Both environments get separate API, PostgreSQL, and Redis services, with distinct Compose projects, volumes, domains, and host ports.

## Preview one of your repositories

Install GitHub CLI and authorize it, then start the wizard:

```sh
gh auth login
node launchpad.mjs --show-files
```

The wizard reads repositories and branches using your existing `gh` login. Select the repository, enter the VPS address and app port, then choose a branch, domain, host port, and services for each environment. Omit `--show-files` to see the summary alone.

## What the preview assumes

- A release image supplied through `APP_IMAGE` would start your Node app. The app must listen on `0.0.0.0` on the container port you select.
- Caddy would run on the VPS host and route to a distinct loopback port for each environment. Check those ports and the domain DNS before applying the configuration.
- Each environment would get its own `app.env` and, when applicable, `db.env` on the VPS. Replace the example password values before use. For Prisma, the release image needs the Prisma CLI and migration files.

The CLI prints configuration and a proposed pipeline. VPS provisioning, deploy account setup, GitHub Actions workflow installation, and secret upload are outside this first version. A dedicated GitHub App is not required to try it.
