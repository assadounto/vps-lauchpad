#!/usr/bin/env bash
set -Eeuo pipefail

app=$1
environment=$2
domain=$3
host_port=$4
app_port=$5
repository=$6
commit=$7
project="$app-$environment"
directory="/opt/apps/$app/$environment"
active="$directory/compose.yml"
pending="$directory/.pending"
site_dir=/etc/caddy/launchpad
site="$site_dir/$project.caddy"
config=/etc/caddy/Caddyfile
import='import /etc/caddy/launchpad/*.caddy'

if [[ ! $app =~ ^[a-z0-9][a-z0-9-]{0,39}$ ||
      ! $environment =~ ^(production|development)$ ||
      ! $domain =~ ^[a-z0-9][a-z0-9.-]+$ ||
      ! $host_port =~ ^[0-9]{1,5}$ || ! $app_port =~ ^[0-9]{1,5}$ ||
      ! $repository =~ ^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$ ||
      ! $commit =~ ^[0-9a-f]{40}$ ]]; then
  echo "Invalid deployment settings." >&2
  exit 1
fi

for command in docker caddy curl flock ss systemctl; do
  command -v "$command" >/dev/null || { echo "Required command missing: $command" >&2; exit 1; }
done
docker compose version >/dev/null
docker info >/dev/null
systemctl is-active --quiet caddy || { echo "Start the host Caddy service first." >&2; exit 1; }

exec 9>/run/lock/vps-launchpad.lock
flock -n 9 || { echo "Another Launchpad deployment is running. Retry after it finishes." >&2; exit 1; }

work=$(mktemp -d)
image="$project:$commit-${work##*.}"
transaction=0

compose() {
  docker compose --project-name "$project" -f "$1" "\${@:2}"
}

clear_pending() {
  local finished
  finished=$(mktemp -d "$directory/.completed.XXXXXX") &&
    mv -T -- "$pending" "$finished" &&
    rm -rf -- "$finished"
}

rollback() {
  echo "Recovering the previous state for $project."
  if [[ -f $pending/previous.yml ]]; then
    cp -- "$pending/previous.yml" "$directory/compose.restore" &&
      mv -f -- "$directory/compose.restore" "$active" &&
      compose "$active" up -d || return 1
  elif [[ -f $active ]]; then
    compose "$active" down && rm -f -- "$active" || return 1
  fi
  if [[ -f $pending/previous.caddy ]]; then
    cp -- "$pending/previous.caddy" "$site" || return 1
  elif [[ -f $site ]]; then
    rm -f -- "$site" || return 1
  fi
  caddy validate --config "$config" --adapter caddyfile && systemctl reload caddy || return 1
  clear_pending || return 1
}

cleanup() {
  status=$?
  if (( status != 0 && transaction )) && [[ -d $pending ]]; then
    rollback || echo "Automatic recovery did not finish. The next deployment will retry recovery." >&2
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

install -d -m 0755 -- "$(dirname "$directory")" "$site_dir"
printf '%s\n' "$repository" "$domain" "$host_port" > "$work/owner"
if [[ -e $directory || -L $directory ]]; then
  if [[ -L $directory || ! -f $directory/.launchpad-owner ]]; then
    echo "Existing deployment is outside saved-plan management: $directory." >&2
    exit 1
  fi
  if ! cmp -s -- "$work/owner" "$directory/.launchpad-owner"; then
    echo "The saved repository, domain, or VPS port differs from the registered deployment." >&2
    exit 1
  fi
else
  if [[ -e $site || -L $site ]] || [[ -n $(docker ps -aq --filter "label=com.docker.compose.project=$project") ]]; then
    echo "The Caddy site or Docker project is already in use." >&2
    exit 1
  fi
  if [[ -n $(ss -H -ltn "sport = :$host_port") ]]; then
    echo "VPS port $host_port is already in use. Edit the port in setup." >&2
    exit 1
  fi
  owner_staging=$(mktemp -d "$(dirname "$directory")/.launchpad.XXXXXX")
  install -m 0644 "$work/owner" "$owner_staging/.launchpad-owner"
  mv -T -- "$owner_staging" "$directory"
fi

if [[ -d $pending ]]; then rollback; fi
if [[ ! -f $active && -n $(ss -H -ltn "sport = :$host_port") ]]; then
  echo "VPS port $host_port is already in use." >&2
  exit 1
fi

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
  docker build -f "$work/Dockerfile" -t "$image" .
else
  docker build -t "$image" .
fi


mkdir -- "$work/transaction"
if [[ -f $active ]]; then cp -- "$active" "$work/transaction/previous.yml"; fi
if [[ -f $site ]]; then cp -- "$site" "$work/transaction/previous.caddy"; fi
cat > "$work/compose.yml" <<COMPOSE
services:
  app:
    image: $image
    restart: unless-stopped
    environment:
      NODE_ENV: production
      PORT: "$app_port"
    ports:
      - "127.0.0.1:$host_port:$app_port"
COMPOSE

transaction=1
# Publish the recovery marker on the same filesystem as the deployment.
staging=$(mktemp -d "$directory/.pending.XXXXXX")
cp -a -- "$work/transaction/." "$staging/"
mv -T -- "$staging" "$pending"
install -m 0644 "$work/compose.yml" "$directory/compose.next"
mv -f -- "$directory/compose.next" "$active"

compose "$active" up -d
healthy=0
for ((attempt=1; attempt<=15; attempt++)); do
  if curl --fail --silent --max-time 3 "http://127.0.0.1:$host_port/health" >/dev/null; then
    healthy=1
    break
  fi
  sleep 2
done
if (( ! healthy )); then
  compose "$active" logs --tail 30
  echo "App did not respond successfully at /health." >&2
  exit 1
fi

printf '%s {\n  reverse_proxy 127.0.0.1:%s\n}\n' "$domain" "$host_port" > "$work/site"
install -m 0644 "$work/site" "$site.next"
mv -f -- "$site.next" "$site"
if ! grep -Fxq "$import" "$config"; then
  caddy_tmp=$(mktemp /etc/caddy/.launchpad-Caddyfile.XXXXXX)
  cp -p -- "$config" "$caddy_tmp"
  printf '\n%s\n' "$import" >> "$caddy_tmp"
  caddy validate --config "$caddy_tmp" --adapter caddyfile
  mv -f -- "$caddy_tmp" "$config"
fi
caddy validate --config "$config" --adapter caddyfile
systemctl reload caddy

# Rename before deleting so a terminated cleanup cannot leave half a backup.
clear_pending
transaction=0
printf 'Deployed %s (%s) at https://%s\n' "$project" "$commit" "$domain"
