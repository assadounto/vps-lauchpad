#!/usr/bin/env bash
set -Eeuo pipefail

project=$1
key=${2:-}
helper=${3:-}
ci_key=${4:-}
user=launchpad-deploy
base=/usr/local/lib/vps-launchpad
home=/var/lib/vps-launchpad/deploy-user

if [[ $project != init-team ]]; then
  [[ $project =~ ^[a-z0-9][a-z0-9-]{0,39}-(production|development)$ ]] || exit 1
  [[ $key =~ ^ssh-ed25519[[:space:]][a-zA-Z0-9+/=]+$ ]] || exit 1
fi
if [[ -n $ci_key && ! $ci_key =~ ^ssh-ed25519[[:space:]][a-zA-Z0-9+/=]+$ ]]; then exit 1; fi
for tool in sudo visudo useradd getent flock; do
  command -v "$tool" >/dev/null || { echo "Server enrollment requires $tool." >&2; exit 1; }
done

exec 9>/run/lock/vps-launchpad-enroll.lock
flock 9
install -d -o root -g root -m 0755 "$base" "$base/accounts"
account="$base/accounts/$user"
if getent passwd "$user" >/dev/null; then
  if [[ ! -f $account || $(getent passwd "$user" | cut -d: -f6) != "$home" ]]; then
    echo "An unmanaged $user account exists. Launchpad will not change it." >&2
    exit 1
  fi
else
  printf '%s\n' "$home" > "$account"
  useradd --system --no-create-home --home-dir "$home" --shell /bin/sh "$user"
fi
install -d -o root -g root -m 0755 "$home" "$home/.ssh"

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cat > "$work/dispatch" <<'DISPATCH'
#!/usr/bin/env bash
set -eu
target=${SSH_ORIGINAL_COMMAND:-}
base=/usr/local/lib/vps-launchpad
[[ $target =~ ^[a-z0-9][a-z0-9-]{0,39}-(production|development)$ ]] || exit 1
[[ ! -f $base/blocked-targets/$target ]] || { echo "This environment is archived or deleted." >&2; exit 1; }
if [[ $# == 1 || $# == 2 ]]; then
  [[ $target == "$1" ]] || exit 1
  generation="$base/ci-generations/$target"
  if [[ -f $generation ]]; then
    [[ $# == 2 && $(cat -- "$generation") == "$2" ]] || exit 1
  else
    [[ $# == 1 ]] || exit 1
  fi
  exec sudo -n -- "$base/ci-$target"
fi
[[ ! -f $base/legacy-personal-retired ]] || exit 1
[[ ! -f $base/scaled-targets/$target ]] || { echo "Use your named SSH account for this scaled environment." >&2; exit 1; }
exec sudo -n -- "/usr/local/lib/vps-launchpad/deploy-$target"
DISPATCH

path="$base/deploy-$project"
rule="/etc/sudoers.d/vps-launchpad-$project"
# These files are writable only by root. Publish each file by rename.
publish() {
  local source=$1 destination=$2 mode=$3 staging
  staging=$(mktemp "$(dirname "$destination")/.launchpad.XXXXXX")
  install -o root -g root -m "$mode" "$source" "$staging"
  mv -fT -- "$staging" "$destination"
}
publish "$work/dispatch" "$base/dispatch" 0755
if [[ $project == init-team ]]; then exit 0; fi
if [[ -f $base/legacy-personal-retired || -f $base/team-targets/$project || -f $base/blocked-targets/$project ]]; then
  echo "Use your named Launchpad SSH account for this operation." >&2
  exit 1
fi
printf '%s ALL=(root) NOPASSWD: %s ""\n' "$user" "$path" > "$work/sudoers"
chmod 0440 "$work/sudoers"
visudo -cf "$work/sudoers"
printf '%s\n' "$helper" > "$work/helper"
bash -n "$work/helper"
publish "$work/helper" "$path" 0755
ci_path="$base/ci-$project"
if [[ -n $ci_key || -f $ci_path ]]; then
  cat > "$work/ci" <<'CI'
#!/usr/bin/env bash
set -Eeuo pipefail
IFS= read -r commit
IFS= read -r blank
[[ $commit =~ ^[0-9a-f]{40}$ && -z $blank ]] || exit 1
project=${0##*/ci-}
{ printf '%s\n\n' "$commit"; cat; } | "/usr/local/lib/vps-launchpad/deploy-$project"
CI
  bash -n "$work/ci"
  publish "$work/ci" "$ci_path" 0755
  printf '%s ALL=(root) NOPASSWD: %s ""\n' "$user" "$ci_path" >> "$work/sudoers"
  visudo -cf "$work/sudoers"
fi
publish "$work/sudoers" "$rule" 0440

authorized="$home/.ssh/authorized_keys"
line='restrict,command="/usr/local/lib/vps-launchpad/dispatch" '"$key"
if [[ -f $authorized ]]; then cp -- "$authorized" "$work/authorized_keys"; fi
touch "$work/authorized_keys"
if ! grep -Fxq -- "$line" "$work/authorized_keys"; then
  printf '%s\n' "$line" >> "$work/authorized_keys"
fi
if [[ -n $ci_key ]]; then
  prefix='restrict,command="/usr/local/lib/vps-launchpad/dispatch '"$project"'" '
  awk -v prefix="$prefix" 'index($0, prefix) != 1' "$work/authorized_keys" > "$work/ci-keys"
  printf '%s%s\n' "$prefix" "$ci_key" >> "$work/ci-keys"
  mv -- "$work/ci-keys" "$work/authorized_keys"
fi
publish "$work/authorized_keys" "$authorized" 0644
echo "Registered $project for $user."
