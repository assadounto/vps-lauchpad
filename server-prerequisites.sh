# Server prerequisites and Caddy integration (sourced by deploy-remote.sh).
apt_install() {
  if ! command -v apt-get >/dev/null || [[ ! -r /etc/os-release ]]; then
    echo "Automatic package setup requires Ubuntu or Debian." >&2
    return 1
  fi
  local distro
  distro=$( ( . /etc/os-release; printf '%s' "$ID" ) )
  case "$distro" in ubuntu|debian) ;; *) echo "Install the missing packages on $distro first." >&2; return 1 ;; esac
  if [[ ${apt_ready:-0} == 0 ]]; then
    apt-get update || return 1
    apt_ready=1
  fi
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@" </dev/null
}

prepare_docker() {
  if ! command -v docker >/dev/null; then
    echo "Installing Docker from the system package repository."
    apt_install docker.io || return 1
    systemctl enable --now docker || return 1
  fi
  if ! docker info >/dev/null; then
    if ! systemctl cat docker.service >/dev/null 2>&1; then
      echo "Docker is installed but its daemon is unavailable." >&2
      return 1
    fi
    systemctl start docker && docker info >/dev/null || return 1
  fi
  if ! docker compose version >/dev/null 2>&1; then
    echo "Installing Docker Compose v2."
    local package=docker-compose-plugin
    if dpkg-query -W -f='${db:Status-Status}' docker.io 2>/dev/null | grep -qx installed; then
      package=docker-compose-v2
    fi
    apt_install "$package" && docker compose version >/dev/null || {
      echo "The package repository could not supply Compose v2. Install it for this Docker installation and retry." >&2
      return 1
    }
  fi
  command -v curl >/dev/null || apt_install curl || return 1
  echo "Docker and Compose are ready."
}

discover_caddy_container() {
  local id image name ports
  local -a matches=()
  while IFS=$'\t' read -r id image name ports; do
    [[ -n $id ]] || continue
    if [[ "${image,,} ${name,,}" == *caddy* ]] &&
       docker exec "$id" caddy version >/dev/null 2>&1; then
      if [[ $ports =~ :(80|443)-\> ]] || [[ $(docker inspect -f '{{.HostConfig.NetworkMode}}' "$id") == host ]]; then
        matches+=("$id")
      fi
    fi
  done < <(docker ps --format '{{.ID}}\t{{.Image}}\t{{.Names}}\t{{.Ports}}')
  if (( ${#matches[@]} > 1 )); then
    echo "Multiple running Caddy containers appear to own HTTP or HTTPS. Select a single proxy on the VPS before retrying." >&2
    return 1
  fi
  caddy_container=${matches[0]:-}
}

configure_container_proxy() {
  local destination source mount_type args network_mode driver network
  local -a candidates=()
  args=$(docker inspect -f '{{json .Args}}' "$caddy_container")
  if [[ $args != *'"/etc/caddy/Caddyfile"'* || $args == *'"--watch"'* || $args == *'"--resume"'* ]]; then
    echo "Caddy container detected, but its command must load /etc/caddy/Caddyfile without --watch or --resume." >&2
    return 1
  fi
  local direct='' directory=''
  while IFS=$'\t' read -r destination source mount_type; do
    [[ $mount_type == bind ]] || continue
    case "$destination" in
      /etc/caddy/Caddyfile) direct=$source ;;
      /etc/caddy) directory=$source ;;
    esac
  done < <(docker inspect -f '{{range .Mounts}}{{printf "%s\t%s\t%s\n" .Destination .Source .Type}}{{end}}' "$caddy_container")
  config=${direct:-${directory:+$directory/Caddyfile}}
  if [[ -z $config || ! -f $config || -L $config ]]; then
    echo "Caddy container detected. Bind-mount its Caddyfile or /etc/caddy from the host so Launchpad can persist routes." >&2
    return 1
  fi

  network_mode=$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$caddy_container")
  if [[ $network_mode != host ]]; then
    while IFS= read -r network; do
      [[ -n $network && $network != bridge && $network =~ ^[a-zA-Z0-9_.-]+$ ]] || continue
      driver=$(docker network inspect -f '{{.Driver}}' "$network")
      [[ $driver != bridge ]] || candidates+=("$network")
    done < <(docker inspect -f '{{range $name, $value := .NetworkSettings.Networks}}{{println $name}}{{end}}' "$caddy_container")
    if (( ${#candidates[@]} > 1 )); then
      local compose_project
      compose_project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$caddy_container")
      for network in "${candidates[@]}"; do
        if [[ -n $compose_project && $network == "${compose_project}_default" ]]; then
          candidates=("$network")
          break
        fi
      done
    fi
    if (( ${#candidates[@]} != 1 )); then
      echo "The Caddy container needs an unambiguous user-defined bridge network for app routing. Launchpad stopped before changing its config." >&2
      return 1
    fi
    proxy_network=${candidates[0]}
    upstream="$project:$app_port"
  fi

  local proxy_id
  proxy_id=$(printf '%s' "$config" | sha256sum | cut -c1-16)
  site_dir="/etc/vps-launchpad/caddy/$proxy_id"
  echo "Reusing Caddy container $(docker inspect -f '{{.Name}}' "$caddy_container") and its host Caddyfile at $config."
}

prepare_caddy() {
  caddy_container=''
  proxy_network=''
  upstream="127.0.0.1:$host_port"
  config=/etc/caddy/Caddyfile
  site_dir=/etc/caddy/launchpad
  discover_caddy_container || return 1
  if [[ -n $caddy_container ]]; then
    if systemctl is-active --quiet caddy; then
      echo "Both host and Docker Caddy are running. Resolve which proxy should manage this server before deploying." >&2
      return 1
    fi
    configure_container_proxy || return 1
  elif systemctl is-active --quiet caddy; then
    command -v caddy >/dev/null || { echo "The Caddy system service is running, but the caddy command is missing." >&2; return 1; }
    if ! systemctl show -p ExecStart --value caddy | grep -F '/etc/caddy/Caddyfile' >/dev/null; then
      echo "The running Caddy service uses a custom config path. Launchpad expects /etc/caddy/Caddyfile." >&2
      return 1
    fi
    echo "Reusing the host Caddy service."
  else
    if [[ -n $(ss -Hltn '( sport = :80 or sport = :443 )') ]] ||
       docker ps --format '{{.Ports}}' | grep -E ':(80|443)->' >/dev/null; then
      echo "Ports 80 or 443 are already in use by another proxy or service. Launchpad will not replace it." >&2
      return 1
    fi
    if ! command -v caddy >/dev/null; then
      echo "No Caddy found. Installing the host service from the system package repository."
      apt_install caddy || return 1
    fi
    systemctl enable --now caddy || return 1
    echo "Host Caddy is running."
  fi
  [[ -f $config && ! -L $config ]] || { echo "Expected a regular Caddyfile at $config." >&2; return 1; }
  site="$site_dir/$project.caddy"
  echo "Launchpad routes are stored in $site_dir."
}

write_proxy_config() {
  local candidate="$work/Caddyfile.next"
  local backup="$work/Caddyfile.backup"
  local begin='# BEGIN VPS LAUNCHPAD ROUTES'
  local end='# END VPS LAUNCHPAD ROUTES'
  local import='import /etc/caddy/launchpad/*.caddy'
  cp -p -- "$config" "$backup" || return 1
  if [[ -n $caddy_container ]]; then
    awk -v begin="$begin" -v end="$end" '
      $0 == begin { managed = 1; next }
      $0 == end { managed = 0; next }
      !managed { print }
      END { if (managed) exit 1 }
    ' "$backup" > "$candidate" || return 1
    {
      printf '\n%s\n' "$begin"
      local fragment
      for fragment in "$site_dir"/*.caddy; do
        [[ -f $fragment ]] || continue
        cat -- "$fragment" || return 1
        printf '\n'
      done
      printf '%s\n' "$end"
    } >> "$candidate" || return 1
    # Update the existing inode so single-file Docker bind mounts see the change.
    if cat -- "$candidate" > "$config" &&
       docker exec "$caddy_container" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile &&
       docker exec "$caddy_container" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; then
      return 0
    fi
    cat -- "$backup" > "$config" || return 1
    docker exec "$caddy_container" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile || true
    return 1
  fi

  if ! grep -Fxq "$import" "$config"; then
    candidate=$(mktemp /etc/caddy/.launchpad-Caddyfile.XXXXXX) || return 1
    cp -p -- "$config" "$candidate" &&
      printf '\n%s\n' "$import" >> "$candidate" &&
      caddy validate --config "$candidate" --adapter caddyfile &&
      mv -f -- "$candidate" "$config" || { rm -f -- "$candidate"; return 1; }
  fi
  if caddy validate --config "$config" --adapter caddyfile && systemctl reload caddy; then
    return 0
  fi
  cp -p -- "$backup" "$config" && systemctl reload caddy || true
  return 1
}
