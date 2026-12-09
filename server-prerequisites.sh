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
  local id name image mode port binding
  local -a matches=()
  local -a bindings=()
  local template='{{.Id}}|{{.Name}}|{{.Config.Image}}|{{.HostConfig.NetworkMode}}|{{range $port, $maps := .NetworkSettings.Ports}}{{range $maps}}{{.HostIp}}:{{.HostPort}}->{{$port}},{{end}}{{end}}'
  docker_web_ports=()
  local ids
  ids=$(docker ps -q) || return 1
  while IFS= read -r id; do
    [[ -n $id ]] || continue
    local details
    details=$(docker inspect -f "$template" "$id") || return 1
    IFS='|' read -r id name image mode binding <<< "$details"
    IFS=',' read -ra bindings <<< "$binding"
    local owns_web_port=0
    for port in "${bindings[@]}"; do
      if [[ $port =~ :(80|443)-\>[0-9]+/tcp$ ]]; then
        docker_web_ports+=("${name#/} ($image) publishes $port")
        owns_web_port=1
      fi
    done
    if (( owns_web_port )) || [[ $mode == host ]]; then
      if docker exec "$id" caddy version >/dev/null 2>&1; then
        matches+=("$id")
      fi
    fi
  done <<< "$ids"
  if (( ${#matches[@]} > 1 )); then
    echo "Multiple Caddy containers could serve HTTP or HTTPS. Launchpad stopped before changing the proxy." >&2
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

prepare_nginx() {
  proxy_kind=nginx
  config=/etc/nginx/nginx.conf
  site_dir=/etc/nginx/conf.d
  site="$site_dir/vps-launchpad-$project.conf"
  nginx_webroot=/var/lib/vps-launchpad/acme
  nginx_cert="/etc/letsencrypt/live/$domain"
  [[ -f $config && -d $site_dir ]] || { echo "Nginx must use /etc/nginx and conf.d." >&2; return 1; }
  if ! nginx -T 2>/dev/null | grep -E '^[[:space:]]*include[[:space:]]+(/etc/nginx/)?conf\.d/\*\.conf[[:space:]]*;' >/dev/null; then
    echo "Nginx must include /etc/nginx/conf.d/*.conf for Launchpad routes." >&2
    return 1
  fi
  echo "Reusing host Nginx. Launchpad route: $site"
}

reload_nginx() {
  local output
  if ! output=$(nginx -T 2>&1); then
    # nginx -T prints the config only if validation succeeds.
    printf '%s\n' "$output" >&2
    return 1
  fi
  if grep -Fq "conflicting server name \"$domain\"" <<< "$output" ||
     { [[ -n ${www_alias:-} ]] && grep -Fq "conflicting server name \"$www_alias\"" <<< "$output"; }; then
    echo "Nginx already has a route for $domain. Launchpad won't replace it." >&2
    return 1
  fi
  if [[ -f $site ]] && ! grep -Fx "# configuration file $site:" <<< "$output" >/dev/null; then
    echo "Nginx did not load $site. Check its conf.d include." >&2
    return 1
  fi
  if ! systemctl reload nginx; then
    echo "Nginx config passed validation, but systemd could not reload it. Trying Nginx's reload command." >&2
    nginx -s reload || { echo "Nginx reload failed. Inspect the nginx service and its error log on the VPS." >&2; return 1; }
  fi
}

detect_www_alias() {
  www_alias=''
  # Restrict automatic aliases to two-label domains with matching DNS.
  [[ $domain =~ ^[a-z0-9-]+\.[a-z0-9-]+$ ]] || return 0
  local primary alias
  primary=$(getent ahosts "$domain" | awk '{ print $1 }' | sort -u) || return 0
  alias=$(getent ahosts "www.$domain" | awk '{ print $1 }' | sort -u) || return 0
  if [[ -n $primary && $primary == "$alias" ]]; then
    www_alias="www.$domain"
    echo "Managing $www_alias as a redirect to $domain."
  else
    echo "To enable the www redirect, point www.$domain to $domain with a DNS CNAME."
  fi
}

nginx_www_cert_ready() {
  [[ -n "${www_alias:-}" && -s $nginx_cert/fullchain.pem ]] &&
    openssl x509 -in "$nginx_cert/fullchain.pem" -noout -checkhost "$www_alias" 2>/dev/null |
      grep -Fq 'does match certificate'
}

write_nginx_site() {
  local mode=$1 destination="127.0.0.1:$host_port"
  local pool="launchpad_${project//-/_}"
  {
    if [[ $mode == https && ${#route_upstreams[@]} -gt 1 ]]; then
      printf 'upstream %s {\n' "$pool"
      printf '    server %s max_fails=1 fail_timeout=10s;\n' "${route_upstreams[@]}"
      printf '}\n'
      destination=$pool
    elif [[ $mode == https && ${#route_upstreams[@]} == 1 ]]; then
      destination=${route_upstreams[0]}
    fi
    printf 'server {\n    listen 80;\n    listen [::]:80;\n    server_name %s;\n' "$domain${www_alias:+ $www_alias}"
    cat <<NGINX
    location ^~ /.well-known/acme-challenge/ {
        root $nginx_webroot;
        try_files \$uri =404;
    }
NGINX
    if [[ $mode == https ]]; then
      printf '    location / { return 301 https://%s$request_uri; }\n' "$domain"
    else
      printf '    location / { return 503; }\n'
    fi
    printf '}\n'
    if [[ $mode == https ]]; then
      cat <<NGINX
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name $domain;
    ssl_certificate $nginx_cert/fullchain.pem;
    ssl_certificate_key $nginx_cert/privkey.pem;
    location / {
        proxy_pass http://$destination;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
NGINX
      if nginx_www_cert_ready; then
        cat <<NGINX
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name $www_alias;
    ssl_certificate $nginx_cert/fullchain.pem;
    ssl_certificate_key $nginx_cert/privkey.pem;
    return 301 https://$domain\$request_uri;
}
NGINX
      fi
    fi
  } > "$work/nginx-site" || return 1
  install -m 0644 "$work/nginx-site" "$site.next" &&
    mv -f -- "$site.next" "$site" &&
    reload_nginx
}

finish_nginx_site() {
  install -d -m 0755 "$nginx_webroot"
  local -a names=(-d "$domain") contact=()
  [[ -z $www_alias ]] || names+=(-d "$www_alias")
  [[ -z $tls_email ]] || contact=(--email "$tls_email")
  local mode=https
  [[ -s $nginx_cert/fullchain.pem && -s $nginx_cert/privkey.pem ]] || mode=challenge
  if [[ $mode == challenge ]] || { [[ -n $www_alias ]] && ! nginx_www_cert_ready; }; then
    command -v certbot >/dev/null || apt_install certbot || return 1
    write_nginx_site "$mode" || return 1
    certbot certonly --webroot --webroot-path "$nginx_webroot" --cert-name "$domain" "${names[@]}" \
      --expand --non-interactive --agree-tos "${contact[@]}" </dev/null || return 1
  fi
  write_nginx_site https || return 1
  if command -v certbot >/dev/null && [[ -d /etc/letsencrypt/renewal-hooks ]]; then
    local hook=/etc/letsencrypt/renewal-hooks/deploy/vps-launchpad-nginx
    if [[ ! -e $hook ]]; then
      install -d -m 0755 "$(dirname "$hook")"
      printf '%s\n' '#!/bin/sh' 'nginx -t && systemctl reload nginx' > "$work/certbot-hook"
      install -m 0755 "$work/certbot-hook" "$hook"
    fi
  fi
}

prepare_proxy() {
  detect_www_alias
  proxy_kind=caddy;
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
  elif command -v nginx >/dev/null && systemctl is-active --quiet nginx &&
       ss -Hltnp '( sport = :80 or sport = :443 )' | grep -F '"nginx"' >/dev/null; then
    prepare_nginx || return 1
    if [[ ${proxy_existing_only:-0} != 1 && ( ! -s $nginx_cert/fullchain.pem || ! -s $nginx_cert/privkey.pem ) ]]; then
      if [[ -z $tls_email ]]; then
        echo "Nginx needs an HTTPS certificate for $domain." >&2
        return 42
      fi
    fi
    return 0
  else
    if [[ ${proxy_existing_only:-0} == 1 ]]; then
      echo "The proxy that owns this route is unavailable. Restore its service and retry." >&2
      return 1
    fi
    local listeners
    listeners=$(ss -Hltnp '( sport = :80 or sport = :443 )') || return 1
    if [[ -n $listeners ]] || (( ${#docker_web_ports[@]} > 0 )); then
      echo "Ports 80 or 443 are occupied. Launchpad stopped before changing the proxy." >&2
      if (( ${#docker_web_ports[@]} > 0 )); then
        printf '  Docker: %s\n' "${docker_web_ports[@]}" >&2
      fi
      if [[ -n $listeners ]]; then
        printf '  VPS listeners:\n%s\n' "$listeners" >&2
      fi
      if [[ $listeners == *'"caddy"'* ]]; then
        echo "Caddy is listening, but it is outside the supported caddy system service or detected Docker setup." >&2
      fi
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
  if [[ $proxy_kind == nginx ]]; then reload_nginx; return; fi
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
