# The source file is kept verbatim. A separate private copy holds parsed assignments.
env_index() {
  printf '%s/.%s.launchpad-values\n' "$(dirname "$1")" "$(basename "$1")"
}

env_records() {
  local source=$1 index actual expected
  index=$(env_index "$source")
  if [[ -e $index || -L $index ]]; then
    [[ -f $index && ! -L $index && -f $source && ! -L $source ]] || return 1
    actual=$(sha256sum < "$source") || return 1
    IFS= read -r expected < "$index" || return 1
    if [[ "${actual%% *}" != "$expected" ]]; then
      echo "Saved environment file and deployment values differ. Replace the file again in vps-launchpad env." >&2
      return 1
    fi
    tail -n +2 -- "$index"
  elif [[ -e $source || -L $source ]]; then
    [[ -f $source && ! -L $source ]] || return 1
    cat -- "$source"
  fi
}
