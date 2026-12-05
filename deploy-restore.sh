# Import into a newly reserved Compose project. A normal release never calls these functions.
restore_preflight() {
  [[ -d $restore_source && ! -e $directory && ! -L $directory && ! -e $site && ! -L $site ]] ||
    { echo "Restore requires a fresh environment with no existing route." >&2; return 1; }
  local containers networks volumes volume
  containers=$(docker ps -aq --filter "label=com.docker.compose.project=$project") || return 1
  networks=$(docker network ls -q --filter "label=com.docker.compose.project=$project") || return 1
  volumes=$(docker volume ls --format '{{.Name}}') || return 1
  [[ -z $containers && -z $networks ]] || { echo "This Docker project name is already in use." >&2; return 1; }
  for volume in "${project}_pgdata" "${project}_redisdata"; do
    if grep -Fxq "$volume" <<< "$volumes"; then
      echo "A data volume named $volume already exists. Choose another restore app name." >&2
      return 1
    fi
  done
  check_vps_port "$host_port" '' || { echo "The restore port is already in use." >&2; return 1; }
}

copy_restore_env() {
  local name
  [[ ${LAUNCHPAD_RESTORE_ENV:-0} == 1 ]] || return 0
  for name in app.env build.env .app.env.launchpad-values .build.env.launchpad-values; do
    if [[ -f $restore_source/$name ]]; then
      install -m 0600 -- "$restore_source/$name" "$directory/$name" || return 1
    fi
  done
}

restore_redis() {
  compose "$active" run -T --no-deps --rm --entrypoint sh redis -eu -c '
    cd /data
    umask 077
    # The staging server is reachable only on its private Unix socket.
    unset REDISCLI_AUTH
    test ! -e dump.rdb && test ! -e appendonlydir
    cat > dump.rdb
    sock=/tmp/launchpad-restore.sock
    redis-server --port 0 --unixsocket "$sock" --unixsocketperm 700 --daemonize yes \
      --dir /data --dbfilename dump.rdb --save "" --appendonly no --logfile /tmp/launchpad-restore.log
    trap '"'"'redis-cli -s "$sock" -e shutdown nosave >/dev/null 2>&1 || true'"'"' EXIT
    for attempt in $(seq 1 20); do
      if redis-cli -s "$sock" -e ping | grep -qx PONG; then break; fi
      sleep 1
    done
    if ! redis-cli -s "$sock" -e config set appendonly yes | grep -qx OK; then exit 1; fi
    for attempt in $(seq 1 120); do
      output=$(redis-cli -s "$sock" -e --raw info persistence | tr -d "\r")
      if printf "%s\n" "$output" | grep -qx aof_rewrite_in_progress:0 &&
         printf "%s\n" "$output" | grep -qx aof_rewrite_scheduled:0 &&
         printf "%s\n" "$output" | grep -qx aof_last_bgrewrite_status:ok &&
         test -s appendonlydir/appendonly.aof.manifest; then
        redis-cli -s "$sock" -e shutdown nosave
        trap - EXIT
        exit 0
      fi
      sleep 1
    done
    exit 1
  ' < "$restore_source/redis.rdb"
}

restore_postgres() {
  compose "$active" exec -T db sh -eu -c '
    PGPASSWORD="$POSTGRES_PASSWORD" exec pg_restore -h 127.0.0.1 -U "$POSTGRES_USER" \
      -d "$POSTGRES_DB" --no-owner --no-privileges --single-transaction --exit-on-error
  ' < "$restore_source/postgres.dump"
}
