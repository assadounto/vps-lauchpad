#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

operation=$1
app=$2
environment=$3
repository=$4
domain=$5
host_port=$6
app_port=$7
backup=$8
plan=$9
project="$app-$environment"
directory="/opt/apps/$app/$environment"
compose="$directory/compose.yml"
owner="$directory/.launchpad-owner"

[[ $operation =~ ^(archive|delete)$ && $app =~ ^[a-z0-9][a-z0-9-]{0,39}$ &&
   $environment =~ ^(development|production)$ ]] || exit 1

# __LAUNCHPAD_SERVER_HELPERS__

if [[ -e $directory || -L $directory ]]; then
  [[ ! -L $directory && ! -L $(dirname "$directory") && ! -L /opt/apps &&
     -f $owner && ! -L $owner && $(head -n 1 "$owner") == "$repository" ]] ||
    { echo "The deployment directory does not match this project." >&2; exit 1; }
  [[ ! -e $directory/.pending ]] ||
    { echo "Finish deployment recovery before removing this environment." >&2; exit 1; }
  domain=$(sed -n '2p' "$owner")
fi

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# Find the actual fragment even if the current plan specifies a new domain.
shopt -s nullglob
fragments=()
for fragment in "/etc/nginx/conf.d/vps-launchpad-$project.conf" \
                "/etc/caddy/launchpad/$project.caddy" \
                /etc/vps-launchpad/caddy/*/"$project.caddy"; do
  if [[ -e $fragment || -L $fragment || -e $fragment.launchpad-disabled ]]; then
    fragments+=("$fragment")
  fi
done
if (( ${#fragments[@]} )); then
  [[ ${#fragments[@]} == 1 ]] || { echo "Multiple proxy fragments match this environment." >&2; exit 1; }
  proxy_existing_only=1
  tls_email=''
  if ! command -v docker >/dev/null && [[ ${fragments[0]} == /etc/nginx/conf.d/* ]]; then
    prepare_nginx
  else
    prepare_proxy
  fi
  [[ $site == "${fragments[0]}" ]] || { echo "The active proxy no longer owns this route." >&2; exit 1; }
  disabled="$site.launchpad-disabled"
  [[ ! -L $site && ! -L $disabled ]] || exit 1
  if [[ -f $site ]]; then mv -T -- "$site" "$disabled"; fi
  if ! write_proxy_config; then
    mv -T -- "$disabled" "$site"
    write_proxy_config || true
    echo "The proxy rejected route removal. The fragment was restored." >&2
    exit 1
  fi
  rm -f -- "$disabled"
fi

volumes=()
mounts=()
if command -v docker >/dev/null; then
  docker info >/dev/null
  [[ ! -L $compose ]] || exit 1
  if [[ -f $compose ]]; then
    docker compose --project-name "$project" -f "$compose" down --remove-orphans >&2
  elif [[ -n $(docker ps -aq --filter "label=com.docker.compose.project=$project") ]]; then
    echo "Project containers exist without a managed Compose file. Restore the file and retry." >&2
    exit 1
  fi

  listed=$(docker volume ls --filter "label=com.docker.compose.project=$project" --format '{{.Name}}')
  for volume in "${project}_pgdata" "${project}_redisdata"; do
    if grep -Fxq "$volume" <<< "$listed"; then
      volumes+=("$volume")
      if [[ -n $backup ]]; then
        details=$(docker volume inspect --format '{{.Driver}}|{{len .Options}}|{{.Mountpoint}}' "$volume")
        IFS='|' read -r driver options mount <<< "$details"
        [[ $driver == local && $options == 0 && $mount == /* && -d $mount && ! -L $mount ]] ||
          { echo "Cannot back up $volume automatically. Back it up separately and retry." >&2; exit 1; }
        mounts+=("$mount")
      fi
    elif docker volume inspect "$volume" >/dev/null 2>&1; then
      echo "$volume exists without this Compose project's ownership label. Review it before retrying." >&2
      exit 1
    fi
  done
elif [[ -e $directory ]]; then
  echo "Docker is unavailable. Restore Docker before removing a deployed environment." >&2
  exit 1
fi

if [[ -n $backup && ! -f $backup ]]; then
  install -d -m 0700 "$(dirname "$backup")"
  printf '%s\n' "$plan" > "$work/plan.json"
  staging="$backup.tmp"
  rm -f -- "$staging"
  tar_args=(-C "$work" plan.json)
  if [[ -d $directory ]]; then tar_args+=(-C / "${directory#/}"); fi
  for mount in "${mounts[@]}"; do tar_args+=(-C / "${mount#/}"); done
  tar --numeric-owner --xattrs --acls -czf "$staging" "${tar_args[@]}"
  mv -T -- "$staging" "$backup"
fi

if [[ $operation == delete ]]; then
  if (( ${#volumes[@]} )); then docker volume rm "${volumes[@]}" >&2; fi
  if command -v docker >/dev/null; then
    images=$(docker image ls --format '{{.Repository}}:{{.Tag}}' "$project")
    while IFS= read -r image; do
      if [[ $image == "$project:"* && ${image#*:} =~ ^[a-f0-9]{40}-[a-zA-Z0-9]+$ ]]; then
        docker image rm "$image" >&2
      fi
    done <<< "$images"
  fi
  rm -rf -- "$directory"
  rmdir -- "$(dirname "$directory")" 2>/dev/null || true
fi
