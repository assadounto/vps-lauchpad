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

## What the preview assumes

- A release image supplied through `APP_IMAGE` would start your Node app. The app must listen on `0.0.0.0` on the container port you select.
- Caddy would run on the VPS host and route to a distinct loopback port for each environment. Check those ports and the domain DNS before applying the configuration.
- Each environment would get its own `app.env` and, when applicable, `db.env` on the VPS. Replace the example password values before use. For Prisma, the release image needs the Prisma CLI and migration files.

The CLI prints configuration and a proposed pipeline. VPS provisioning, deploy account setup, GitHub Actions workflow installation, and secret upload are outside this first version. A dedicated GitHub App is not required to try it.
