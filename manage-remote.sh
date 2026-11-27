#!/usr/bin/env bash
set -Eeuo pipefail

app=$1
environment=$2
domain=$3
host_port=$4
repository=$6
operation=$7
project="$app-$environment"
directory="/opt/apps/$app/$environment"
file="$directory/app.env"
owner="$directory/.launchpad-owner"

[[ $app =~ ^[a-z0-9][a-z0-9-]{0,39}$ && $environment =~ ^(production|development)$ ]] || exit 1
expected=$(printf '%s\n' "$repository" "$domain" "$host_port")
if [[ -e $directory || -L $directory ]]; then
  if [[ -L $directory || ! -f $owner || -L $owner || $(cat "$owner") != "$expected" ]]; then
    echo "VPS deployment settings do not match this saved plan." >&2
    exit 1
  fi
fi

list_names() {
  if [[ -f $file && ! -L $file ]]; then
    awk -F '=' '/^[A-Za-z_][A-Za-z0-9_]*=/{print $1}' "$file" | sort -u
  fi
}

if [[ $operation == info ]]; then
  printf 'VPS directory     %s\n' "$directory"
  if [[ -f $directory/compose.yml ]]; then
    printf 'Compose file      %s/compose.yml\n' "$directory"
  else
    echo 'Compose file      Not deployed'
  fi
  if [[ -d $directory/.pending ]]; then echo 'Recovery          Deployment pending or interrupted'; fi

  if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
    containers=$(docker ps -a --filter "label=com.docker.compose.project=$project" \
      --format '{{.Label "com.docker.compose.service"}} · {{.Names}} · {{.Status}} · {{.Image}}')
    if [[ -z $containers ]]; then
      echo 'Containers        None'
    else
      printf 'Containers\n%s\n' "$containers"
      volumes=$(docker volume ls --filter "label=com.docker.compose.project=$project" --format '{{.Name}}')
      [[ -z $volumes ]] || printf 'Persistent volumes\n%s\n' "$volumes"
    fi
    if [[ -f $directory/compose.yml ]]; then
      if grep -Fxq '  db:' "$directory/compose.yml"; then
        printf 'Managed variable   DATABASE_URL (hidden) · credentials: %s/postgres.env\n' "$directory"
      fi
      if grep -Fxq '  redis:' "$directory/compose.yml"; then
        printf 'Managed variable   REDIS_URL (hidden) · credentials: %s/redis.env\n' "$directory"
      fi
    fi
  else
    echo 'Containers        Docker status unavailable'
  fi

  if [[ -f $directory/compose.yml ]] && command -v curl >/dev/null; then
    response=$(curl --silent --max-time 3 --output /dev/null --write-out '%{http_code}' \
      "http://127.0.0.1:$host_port/health") || response=unreachable
    printf 'VPS health        %s\n' "$response"
  fi
  shopt -s nullglob
  for route in "/etc/nginx/conf.d/vps-launchpad-$project.conf" \
               "/etc/caddy/launchpad/$project.caddy" \
               /etc/vps-launchpad/caddy/*/"$project.caddy"; do
    [[ -f $route ]] || continue
    printf 'Proxy route file  %s\n' "$route"
    awk '
      /^[[:space:]]*(reverse_proxy|proxy_pass)[[:space:]]+/ {
        target = $2
        sub(/;$/, "", target)
        if (target ~ /^(https?:\/\/)?[a-zA-Z0-9_.:\[\]-]+$/) print "Proxy upstream    " target
      }
    ' "$route"
  done
  if [[ -f $file && ! -L $file ]]; then
    printf 'App env file      %s\n' "$file"
    names=$(list_names)
    if [[ -n $names ]]; then
      printf 'Variable names (values hidden)\n%s\n' "$names"
    fi
  else
    echo 'App env file      None'
  fi
  exit 0
fi

if [[ $operation == env-view ]]; then
  if [[ -e $file || -L $file ]]; then
    [[ -f $file && ! -L $file ]] || { echo "Expected a regular app.env file." >&2; exit 1; }
    cat -- "$file"
  fi
  exit 0
fi

if [[ $operation == env-list ]]; then
  list_names
  exit 0
fi

[[ $operation == env-merge || $operation == env-remove ]] || exit 1
exec 9>/run/lock/vps-launchpad.lock
flock -n 9 || { echo "A Launchpad operation is running on the VPS. Try again when it finishes." >&2; exit 1; }

# Recheck after taking the same lock as deploy.
if [[ -e $directory || -L $directory ]]; then
  [[ ! -L $directory && -f $owner && ! -L $owner && $(cat "$owner") == "$expected" ]] || exit 1
else
  install -d -o root -g root -m 0755 "$(dirname "$directory")"
  staging=$(mktemp -d "$(dirname "$directory")/.launchpad.XXXXXX")
  printf '%s\n' "$expected" > "$staging/.launchpad-owner"
  mv -T -- "$staging" "$directory"
fi
if [[ -e $file || -L $file ]]; then
  [[ -f $file && ! -L $file ]] || { echo "Expected a regular app.env file." >&2; exit 1; }
fi

umask 077
next=$(mktemp "$directory/.app-env.XXXXXX")
incoming=$(mktemp "$directory/.app-env-input.XXXXXX")
trap 'rm -f -- "$next" "$incoming"' EXIT

while IFS= read -r line; do
  if [[ $operation == env-remove ]]; then
    name=$line
    [[ $line != *=* ]] || exit 1
  else
    name=${line%%=*}
    [[ $line == *=* ]] || exit 1
  fi
  if [[ ! $name =~ ^[A-Za-z_][A-Za-z0-9_]*$ || $name == PORT || $name == NODE_ENV ]]; then
    echo "Invalid or reserved variable name. PORT and NODE_ENV are managed by Launchpad." >&2
    exit 1
  fi
  printf '%s\n' "$line" >> "$incoming"
done

if [[ ! -s $incoming ]]; then exit 1; fi
if [[ -f $file ]]; then
  awk -F '=' 'NR == FNR { keys[$1]=1; next } !($1 in keys)' "$incoming" "$file" > "$next"
fi
if [[ $operation == env-merge ]]; then cat "$incoming" >> "$next"; fi
mv -fT -- "$next" "$file"
printf 'Saved %s. Run vps-launchpad deploy to apply the changes.\n' "$file"
