# Check host TCP listeners and Docker bindings. A running app can reuse its own mapping.
check_vps_port() {
  local port=$1 allowed_service=${2-app} listeners ids published own
  listeners=$(ss -H -ltn "sport = :$port") || return 2
  if ! command -v docker >/dev/null || ! docker info >/dev/null 2>&1; then
    [[ -z $listeners ]]
    return
  fi
  ids=$(docker ps -q) || return 2
  [[ -z $ids ]] || {
    local -a containers
    mapfile -t containers <<< "$ids"
    published=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{range $port, $bindings := .NetworkSettings.Ports}}{{range $bindings}}{{printf "%s:%s/%s " .HostIp .HostPort $port}}{{end}}{{end}}' "${containers[@]}") || return 2
    own=0
    local owner service mappings binding
    while IFS='|' read -r owner service mappings; do
      for binding in $mappings; do
        [[ $binding =~ :$port/[0-9]+/tcp$ ]] || continue
        if [[ $owner == "$project" && $service == "$allowed_service" && $binding == 127.0.0.1:* ]]; then
          own=1
        else
          return 1
        fi
      done
    done <<< "$published"
    if (( own )); then return 0; fi
  }
  [[ -z $listeners ]]
}
