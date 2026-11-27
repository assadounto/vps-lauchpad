#!/usr/bin/env bash
set -Eeuo pipefail

app=$1
environment=$2
domain=$3
host_port=$4
app_port=$5
project="$app-$environment"
directory="/opt/apps/$app/$environment"
site_dir=/etc/caddy/launchpad
site="$site_dir/$project.caddy"
config=/etc/caddy/Caddyfile

if [[ ! $app =~ ^[a-z0-9][a-z0-9-]{0,39}$ ||
      ! $environment =~ ^(production|development)$ ||
      ! $domain =~ ^[a-z0-9][a-z0-9.-]+$ ||
      ! $host_port =~ ^[0-9]{1,5}$ || ! $app_port =~ ^[0-9]{1,5}$ ]]; then
  echo "Invalid deployment settings." >&2
  exit 1
fi

for command in docker caddy curl flock ss systemctl; do
  command -v "$command" >/dev/null || { echo "Required command missing: $command" >&2; exit 1; }
done
docker compose version >/dev/null
docker info >/dev/null
systemctl is-active --quiet caddy || { echo "Start the host Caddy service first." >&2; exit 1; }
caddy validate --config "$config" --adapter caddyfile

exec 9>/run/lock/vps-launchpad.lock
flock -n 9 || { echo "Another Launchpad deployment is running." >&2; exit 1; }

if [[ -e $directory || -L $directory || -e $site || -L $site ]]; then
  echo "This environment already has files on the VPS: $directory or $site." >&2
  exit 1
fi
if [[ -n $(docker ps -aq --filter "label=com.docker.compose.project=$project") ]]; then
  echo "A Docker Compose project named $project already exists." >&2
  exit 1
fi
if [[ -n $(ss -H -ltn "sport = :$host_port") ]]; then
  echo "VPS port $host_port is already in use. Choose a different port in the wizard." >&2
  exit 1
fi

work=$(mktemp -d)
config_changed=0
site_created=0
compose_created=0
app_started=0

cleanup() {
  status=$?
  if (( status != 0 )); then
    if (( site_created )); then rm -f -- "$site"; fi
    if (( config_changed )); then cp -p -- "$work/Caddyfile" "$config"; fi
    if (( site_created || config_changed )); then
      systemctl reload caddy || echo "Caddy rollback reload failed. Inspect the service on the VPS." >&2
    fi
    if (( app_started )); then
      if ! docker compose --project-name "$project" -f "$directory/compose.yml" down; then
        echo "Container cleanup failed. Inspect $directory before retrying." >&2
        compose_created=0
      fi
    fi
    if (( compose_created )); then
      rm -f -- "$directory/compose.yml"
      rmdir -- "$directory" || true
    fi
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir "$work/source"
tar -xzf - -C "$work/source" --strip-components=1 --no-same-owner --no-same-permissions
cd "$work/source"

if [[ ! -f Dockerfile ]]; then
  [[ -f package.json ]] || { echo "A root package.json or Dockerfile is required." >&2; exit 1; }
  cat > "$work/Dockerfile" <<'DOCKERFILE'
FROM node:22-bookworm-slim
WORKDIR /app
COPY . .
RUN if [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; then \
      npm ci; \
    else \
      npm install; \
    fi
ENV NODE_ENV=production
USER node
CMD ["npm", "start"]
DOCKERFILE
  if [[ ! -f .dockerignore ]]; then
    printf '%s\n' 'node_modules' '.git' '.env' '.env.*' > .dockerignore
  fi
  docker build -f "$work/Dockerfile" -t "$project:launchpad" .
else
  docker build -t "$project:launchpad" .
fi

install -d -m 0755 -- "$(dirname "$directory")" "$site_dir"
mkdir -- "$directory"
compose_created=1
cat > "$directory/compose.yml" <<COMPOSE
services:
  app:
    image: $project:launchpad
    restart: unless-stopped
    environment:
      NODE_ENV: production
      PORT: "$app_port"
    ports:
      - "127.0.0.1:$host_port:$app_port"
COMPOSE

app_started=1
docker compose --project-name "$project" -f "$directory/compose.yml" up -d
healthy=0
for ((attempt=1; attempt<=15; attempt++)); do
  if curl --fail --silent --max-time 3 "http://127.0.0.1:$host_port/health" >/dev/null; then
    healthy=1
    break
  fi
  sleep 2
done
if (( ! healthy )); then
  docker compose --project-name "$project" -f "$directory/compose.yml" logs --tail 30
  echo "App did not respond successfully at /health." >&2
  exit 1
fi

cp -p -- "$config" "$work/Caddyfile"
site_created=1
printf '%s {\n  reverse_proxy 127.0.0.1:%s\n}\n' "$domain" "$host_port" > "$site"
import='import /etc/caddy/launchpad/*.caddy'
if ! grep -Fxq "$import" "$config"; then
  config_changed=1
  printf '\n%s\n' "$import" >> "$config"
fi
caddy validate --config "$config" --adapter caddyfile
systemctl reload caddy
printf 'Deployed %s at https://%s\n' "$project" "$domain"
