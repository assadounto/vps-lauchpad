#!/usr/bin/env bash
set -Eeuo pipefail
operation=$1
app=${2:-}
registry=/var/lib/vps-launchpad/projects
if [[ $operation == list ]]; then
  shopt -s nullglob
  for file in "$registry"/*.json; do
    [[ -f $file && ! -L $file ]] || continue
    base64 -w 0 -- "$file"
    printf '\n'
  done
  exit 0
fi
[[ $app =~ ^[a-z0-9][a-z0-9-]{0,39}$ ]] || exit 1

if [[ $operation == inspect ]]; then
  for environment in production development; do
    directory="/opt/apps/$app/$environment"
    owner="$directory/.launchpad-owner"
    [[ -f $owner && ! -L $owner && ! -L $directory ]] || continue
    repository=$(head -n 1 "$owner")
    domain=$(sed -n '2p' "$owner")
    mapping=''
    if [[ -f $directory/compose.yml && ! -L $directory/compose.yml ]]; then
      mapping=$(sed -nE 's/^[[:space:]]*-[[:space:]]*"127\.0\.0\.1:([0-9]+):([0-9]+)"[[:space:]]*$/\1:\2/p' "$directory/compose.yml")
    fi
    printf '%s\t%s\t%s\t%s\n' "$environment" "$repository" "$domain" "$mapping"
  done
  exit 0
fi

[[ $operation == publish ]] || exit 1
expected=$3
data=$4
repository=$5
[[ $expected == none || $expected =~ ^[a-f0-9]{64}$ ]] || exit 1
umask 077
install -d -m 0700 "$registry"
exec 9>/run/lock/vps-launchpad-projects.lock
flock 9
file="$registry/$app.json"
actual=none
if [[ -e $file || -L $file ]]; then
  [[ -f $file && ! -L $file ]] || exit 1
  actual=$(sha256sum < "$file")
  actual=${actual%% *}
fi
if [[ $actual != "$expected" ]]; then
  echo "Shared settings changed on the VPS. Pull the current plan before publishing." >&2
  exit 1
fi
for environment in production development; do
  owner="/opt/apps/$app/$environment/.launchpad-owner"
  if [[ -f $owner && $(head -n 1 "$owner") != "$repository" ]]; then
    echo "The app name belongs to another repository on this VPS." >&2
    exit 1
  fi
done
staging=$(mktemp "$registry/.project.XXXXXX")
trap 'rm -f -- "$staging"' EXIT
printf '%s' "$data" | base64 -d > "$staging"
[[ -s $staging && $(wc -c < "$staging") -le 32768 ]] || exit 1
mv -fT -- "$staging" "$file"
