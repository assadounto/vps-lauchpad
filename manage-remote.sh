#!/usr/bin/env bash
set -Eeuo pipefail

app=$1
environment=$2
domain=$3
host_port=$4
repository=$6
operation=$7
project="$app-$environment"
health_path=${LAUNCHPAD_HEALTH_PATH:-/health}
directory="/opt/apps/$app/$environment"
# __LAUNCHPAD_ENV_SOURCE__
file="$directory/app.env"
owner="$directory/.launchpad-owner"
case "$operation" in
  build-env-list|build-env-view|build-env-merge|build-env-remove|build-env-replace|build-env-source)
    file="$directory/build.env"
    operation=${operation#build-}
    ;;
esac

[[ $app =~ ^[a-z0-9][a-z0-9-]{0,39}$ && $environment =~ ^(production|development)$ ]] || exit 1
if [[ $operation == plan-read ]]; then
  shared="/var/lib/vps-launchpad/projects/$app.json"
  [[ -f $shared && ! -L $shared ]] || exit 1
  cat -- "$shared"
  exit 0
fi
expected=$(printf '%s\n' "$repository" "$domain")
if [[ -e $directory || -L $directory ]]; then
  if [[ -L $directory || ! -f $owner || -L $owner || $(head -n 1 "$owner") != "$repository" ]] ||
     { [[ $operation != port-check && $operation != info && $operation != deploy-log && $operation != doctor ]] &&
       [[ $(head -n 2 "$owner") != "$expected" ]]; }; then
    echo "VPS deployment settings do not match this saved plan." >&2
    exit 1
  fi
fi

list_names() {
  if [[ -f $file && ! -L $file ]]; then
    env_records "$file" | awk -F '[:=]' '/^[A-Za-z_][A-Za-z0-9_]*[:=]/{print $1}' | sort -u
  fi
}

# __LAUNCHPAD_PORT_CHECK__

if [[ $operation == doctor ]]; then
  IFS= read -r candidate
  [[ $candidate =~ ^[1-9][0-9]{3,4}$ && $candidate -ge 1024 && $candidate -le 65535 ]] || exit 1
  if check_vps_port "$candidate"; then
    printf 'PASS VPS port %s is available or assigned to this app.\n' "$candidate"
  elif [[ $? == 1 ]]; then
    printf 'FAIL VPS port %s is busy. Pick a different port in Setup or Deploy.\n' "$candidate"
  else
    printf 'FAIL Could not inspect VPS port %s. Check that ss and Docker are usable.\n' "$candidate"
  fi

  if ! command -v docker >/dev/null; then
    echo 'WARN Docker is not installed. Deploy can install it on a supported, fresh VPS.'
  elif ! docker info >/dev/null 2>&1; then
    echo 'WARN Docker is installed but unavailable. Check its system service before deploying.'
  elif ! docker compose version >/dev/null 2>&1; then
    echo 'WARN Docker Compose is not available. Deploy may install it from configured repositories.'
  else
    version=$(docker compose version --short 2>/dev/null || true)
    printf 'PASS Docker is running. Compose version: %s.\n' "${version:-unknown}"
  fi

  if systemctl is-active --quiet nginx; then
    if [[ -f /etc/nginx/nginx.conf && -d /etc/nginx/conf.d ]]; then
      echo 'PASS Host Nginx is active and has a conf.d directory. Deploy validates the route before reloading.'
    else
      echo 'WARN Nginx is active, but its standard configuration paths are missing.'
    fi
  elif systemctl is-active --quiet caddy; then
    echo 'PASS Host Caddy is active. Deploy validates the route before reloading.'
  elif listeners=$(ss -Hltnp '( sport = :80 or sport = :443 )'); then
    published=''
    if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
      published=$(docker ps --format '{{.Names}} {{.Image}} {{.Ports}}' || true)
    fi
    web_bindings=$(grep -E ':(80|443)->[0-9]+/tcp' <<< "$published" || true)
    if [[ -n $web_bindings ]] && grep -qi caddy <<< "$web_bindings"; then
      echo 'WARN Docker Caddy appears to publish a web port. Deploy checks its bind mount and network.'
    elif [[ -n $listeners || -n $web_bindings ]]; then
      echo 'FAIL Port 80 or 443 is occupied without a recognized web proxy. Run sudo ss -ltnp on the VPS to identify the listener.'
    else
      echo 'INFO Web ports appear free. Deploy can install Caddy on a supported VPS.'
    fi
  else
    echo 'WARN Could not inspect HTTP and HTTPS listeners.'
  fi

  for source in "$directory/app.env" "$directory/build.env"; do
    name=$(basename "$source")
    if [[ -e $source || -L $source || -e $(env_index "$source") ]]; then
      if env_records "$source" >/dev/null 2>&1; then
        printf 'PASS %s is readable and its saved records are consistent.\n' "$name"
      else
        printf 'FAIL %s cannot be read or its saved records differ. Replace it with vps-launchpad env.\n' "$name"
      fi
    else
      printf 'INFO %s is not configured. Add it with vps-launchpad env if the app requires it.\n' "$name"
    fi
  done
  if [[ -d $directory/.pending ]]; then
    echo 'WARN A previous deployment ended mid-flight. Deploy will try to recover it before starting a release.'
  fi
  exit 0
fi

if [[ $operation == port-check ]]; then
  IFS= read -r candidate
  [[ $candidate =~ ^[1-9][0-9]{3,4}$ && $candidate -ge 1024 && $candidate -le 65535 ]] || exit 1
  if check_vps_port "$candidate"; then
    echo available
  elif [[ $? == 1 ]]; then
    echo occupied
  else
    echo "Could not inspect VPS port bindings." >&2
    exit 1
  fi
  exit 0
fi

if [[ $operation == info ]]; then
  printf 'VPS directory     %s\n' "$directory"
  if [[ -f $owner && -f $directory/compose.yml ]]; then
    printf 'Deployed hostname  %s\n' "$(sed -n '2p' "$owner")"
  fi
  if [[ -f $directory/compose.yml ]]; then
    printf 'Compose file      %s/compose.yml\n' "$directory"
    live_ports=$(sed -nE 's/^[[:space:]]*-[[:space:]]*"127\.0\.0\.1:([0-9]+):([0-9]+)"[[:space:]]*$/\1:\2/p' "$directory/compose.yml")
    if [[ $live_ports =~ ^[0-9]+:[0-9]+$ ]]; then
      printf 'VPS mapping       %s (VPS:container)\n' "$live_ports"
      host_port=${live_ports%%:*}
    fi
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
      "http://127.0.0.1:$host_port$health_path") || response=unreachable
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
  if [[ -f $directory/build.env && ! -L $directory/build.env ]]; then
    printf 'Build env file    %s/build.env\n' "$directory"
    env_records "$directory/build.env" | awk -F '[:=]' '/^[A-Za-z_][A-Za-z0-9_]*[:=]/{print "  " $1 " (hidden)"}'
  fi
  exit 0
fi

if [[ $operation == deploy-log ]]; then
  if [[ -f $owner && ! -L $owner && -f $directory/deploy.log && ! -L $directory/deploy.log ]]; then
    tail -n 200 -- "$directory/deploy.log" | tail -c 131072
  fi
  exit 0
fi

if [[ $operation == logs-list || $operation == logs-read ]]; then
  # Only inspect containers for an existing, verified Launchpad environment.
  [[ -f $owner && ! -L $owner ]] || exit 0
  if [[ $operation == logs-list ]]; then
    docker ps -a --no-trunc --filter "label=com.docker.compose.project=$project" \
      --format '{{printf "%s\t%s\t%s\t%s" .ID (.Label "com.docker.compose.service") .Names .Status}}'
    exit 0
  fi

  IFS= read -r container
  IFS= read -r lines
  IFS= read -r follow
  if [[ ! $container =~ ^[a-f0-9]{12,64}$ || ! $lines =~ ^[1-9][0-9]{0,3}$ ||
        $lines -gt 1000 || ! $follow =~ ^[01]$ ]]; then
    echo 'Invalid log request.' >&2
    exit 1
  fi
  metadata=$(docker inspect --type container \
    --format '{{.Id}} {{index .Config.Labels "com.docker.compose.project"}}' "$container") || exit 1
  read -r full_id container_project <<< "$metadata"
  if [[ $container_project != "$project" ]]; then
    echo 'That container is outside the selected deployment.' >&2
    exit 1
  fi
  if [[ $follow == 1 ]]; then
    exec docker logs --tail "$lines" --follow "$full_id"
  fi
  exec docker logs --tail "$lines" "$full_id"
fi

if [[ $operation == env-view ]]; then
  if [[ -e $file || -L $file ]]; then
    [[ -f $file && ! -L $file ]] || { echo "Expected a regular environment file." >&2; exit 1; }
    cat -- "$file"
  fi
  exit 0
fi

if [[ $operation == env-format ]]; then
  printf '3\n'
  exit 0
fi

if [[ $operation == env-list ]]; then
  list_names
  exit 0
fi

[[ $operation == env-merge || $operation == env-remove || $operation == env-replace || $operation == env-source ]] || exit 1
exec 9>/run/lock/vps-launchpad.lock
flock -n 9 || { echo "A Launchpad operation is running on the VPS. Try again when it finishes." >&2; exit 1; }

# Recheck after taking the same lock as deploy.
if [[ -e $directory || -L $directory ]]; then
  [[ ! -L $directory && -f $owner && ! -L $owner && $(head -n 2 "$owner") == "$expected" ]] || exit 1
else
  install -d -o root -g root -m 0755 "$(dirname "$directory")"
  staging=$(mktemp -d "$(dirname "$directory")/.launchpad.XXXXXX")
  printf '%s\n' "$expected" "$host_port" > "$staging/.launchpad-owner"
  mv -T -- "$staging" "$directory"
fi
if [[ -e $file || -L $file ]]; then
  [[ -f $file && ! -L $file ]] || { echo "Expected a regular environment file." >&2; exit 1; }
fi

umask 077
if [[ $operation == env-source ]]; then
  source_tmp=$(mktemp "$directory/.env-source.XXXXXX")
  index_tmp=$(mktemp "$directory/.env-index.XXXXXX")
  incoming=$(mktemp "$directory/.env-assignments.XXXXXX")
  trap 'rm -f -- "$source_tmp" "$index_tmp" "$incoming"' EXIT
  IFS= read -r encoded
  append=0
  if [[ $encoded == append:* ]]; then
    append=1
    encoded=${encoded#append:}
    if [[ -s $file ]]; then
      cat -- "$file" > "$source_tmp"
      printf '\n' >> "$source_tmp"
    fi
  fi
  printf '%s' "$encoded" | base64 -d >> "$source_tmp"
  [[ $(wc -c < "$source_tmp") -le 262144 ]] || exit 1
  checksum=$(sha256sum < "$source_tmp")
  printf '%s\n' "${checksum%% *}" > "$index_tmp"
  while IFS= read -r record; do
    name=${record%%[:=]*}
    [[ $name =~ ^[A-Za-z_][A-Za-z0-9_]*$ && $name != PORT && $name != NODE_ENV ]] || exit 1
    case "$record" in
      "$name="*) ;;
      "$name:"*) printf '%s' "${record#*:}" | base64 -d >/dev/null || exit 1 ;;
      *) exit 1 ;;
    esac
    printf '%s\n' "$record" >> "$incoming"
  done
  if (( append )); then
    [[ -s $incoming ]] || exit 1
    env_records "$file" | awk -F '[:=]' 'NR == FNR { keys[$1]=1; next } !($1 in keys)' "$incoming" - >> "$index_tmp"
  fi
  cat "$incoming" >> "$index_tmp"
  mv -fT -- "$index_tmp" "$(env_index "$file")"
  mv -fT -- "$source_tmp" "$file"
  printf 'Saved %s. Run vps-launchpad deploy to apply the changes.\n' "$file"
  exit 0
fi
if [[ -e $(env_index "$file") ]]; then
  echo "This source file is managed by full replacement. Use the current vps-launchpad env command." >&2
  exit 1
fi
next=$(mktemp "$directory/.app-env.XXXXXX")
incoming=$(mktemp "$directory/.app-env-input.XXXXXX")
trap 'rm -f -- "$next" "$incoming"' EXIT

while IFS= read -r line; do
  if [[ $operation == env-remove ]]; then
    name=$line
    [[ $line != *=* ]] || exit 1
  else
    name=${line%%[:=]*}
    if [[ "$line" == "$name:"* ]]; then
      data=${line#*:}
      [[ $data =~ ^[A-Za-z0-9+/]+={0,2}$ ]] &&
        printf '%s' "$data" | base64 -d >/dev/null || exit 1
    elif [[ "$line" != "$name="* ]]; then
      exit 1
    fi
  fi
  if [[ ! $name =~ ^[A-Za-z_][A-Za-z0-9_]*$ || $name == PORT || $name == NODE_ENV ]]; then
    echo "Invalid or reserved variable name. PORT and NODE_ENV are managed by Launchpad." >&2
    exit 1
  fi
  printf '%s\n' "$line" >> "$incoming"
done

if [[ ! -s $incoming ]]; then exit 1; fi
if [[ $operation != env-replace && -f $file ]]; then
  awk -F '[:=]' 'NR == FNR { keys[$1]=1; next } !($1 in keys)' "$incoming" "$file" > "$next"
fi
if [[ $operation != env-remove ]]; then cat "$incoming" >> "$next"; fi
mv -fT -- "$next" "$file"
printf 'Saved %s. Run vps-launchpad deploy to apply the changes.\n' "$file"
