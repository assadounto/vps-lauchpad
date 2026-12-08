# Service credentials live on the VPS and are never printed or sent back to the CLI.
ensure_service_credentials() {
  local file=$1 volume=$2 variable=$3 password staging
  if [[ -e $file || -L $file ]]; then
    if [[ ! -f $file || -L $file ]] || ! grep -Eq "^$variable=[0-9a-f]{64}$" "$file"; then
      echo "Expected Launchpad-managed credentials in $file." >&2
      return 1
    fi
    return
  fi
  if docker volume inspect "$volume" >/dev/null 2>&1; then
    echo "The existing volume $volume has no saved credentials. Restore $file from backup before deploying." >&2
    return 1
  fi
  password=$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')
  [[ $password =~ ^[0-9a-f]{64}$ ]] || return 1
  staging=$(mktemp "$directory/.credentials.XXXXXX")
  if [[ $variable == POSTGRES_PASSWORD ]]; then
    printf 'POSTGRES_DB=app\nPOSTGRES_USER=app\n'
  fi > "$staging"
  printf '%s=%s\n' "$variable" "$password" >> "$staging"
  mv -fT -- "$staging" "$file"
}

stage_app_env() {
  local file="$directory/app.env" password
  release_env=''
  if [[ -e $file || -L $file ]]; then
    [[ -f $file && ! -L $file ]] || { echo "Expected a regular app.env file." >&2; return 1; }
  fi
  local records="$work/app-env-records"
  install -m 0600 /dev/null "$records"
  env_records "$file" > "$records" || return 1
  file=$records
  if [[ -s $file ]]; then
    if (( postgres )) && grep -q '^DATABASE_URL[:=]' "$file"; then
      echo "DATABASE_URL already exists in app.env. Remove it with vps-launchpad env to use built-in PostgreSQL, or leave PostgreSQL off to keep your external database." >&2
      return 1
    fi
    if (( redis )) && grep -q '^REDIS_URL[:=]' "$file"; then
      echo "REDIS_URL already exists in app.env. Remove it with vps-launchpad env to use built-in Redis, or leave Redis off to keep your external Redis." >&2
      return 1
    fi
  fi
  if [[ -s $file ]] || (( postgres || redis )); then
    release_env=$(mktemp "$directory/.app-release.XXXXXX.env")
    if [[ -s $file ]]; then cat -- "$file" > "$release_env"; fi
    if (( postgres )); then
      ensure_service_credentials "$directory/postgres.env" "${project}_pgdata" POSTGRES_PASSWORD
      password=$(sed -n 's/^POSTGRES_PASSWORD=//p' "$directory/postgres.env")
      printf 'DATABASE_URL=postgresql://app:%s@db:5432/app\n' "$password" >> "$release_env"
    fi
    if (( redis )); then
      ensure_service_credentials "$directory/redis.env" "${project}_redisdata" REDISCLI_AUTH
      password=$(sed -n 's/^REDISCLI_AUTH=//p' "$directory/redis.env")
      printf 'REDIS_URL=redis://:%s@redis:6379/0\n' "$password" >> "$release_env"
    fi
  fi
}

append_services() {
  if (( postgres )); then
    cat <<COMPOSE
  db:
    image: postgres:16-bookworm
    restart: unless-stopped
    env_file: "$directory/postgres.env"
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U app -d app"]
      interval: 5s
      timeout: 3s
      retries: 20
COMPOSE
  fi
  if (( redis )); then
    cat <<COMPOSE
  redis:
    image: redis:7-bookworm
    restart: unless-stopped
    env_file: "$directory/redis.env"
    volumes:
      - redisdata:/data
    healthcheck:
      test: ["CMD-SHELL", "redis-cli ping | grep -qx PONG"]
      interval: 5s
      timeout: 3s
      retries: 20
COMPOSE
    cat <<'COMPOSE'
    command: ["/bin/sh", "-ec", "exec redis-server --appendonly yes --requirepass \"$$REDISCLI_AUTH\""]
COMPOSE
  fi
}

append_volumes() {
  if (( postgres || redis )); then
    printf 'volumes:\n'
    if (( postgres )); then printf '  pgdata:\n'; fi
    if (( redis )); then printf '  redisdata:\n'; fi
  fi
}

start_services() {
  local -a services=()
  if (( postgres )); then services+=(db); fi
  if (( redis )); then services+=(redis); fi
  if (( ${#services[@]} )); then
    echo "Starting managed services and waiting for health checks: ${services[*]}."
    compose "$active" up -d --wait --wait-timeout 120 "${services[@]}" || return 1
  fi
  if (( prisma )); then
    phase="Prisma migrations"
    echo "Applying Prisma migrations with the release image."
    compose "$active" run -T --no-deps --rm --entrypoint node app -e '
      const { spawnSync } = require("node:child_process");
      const { existsSync, readFileSync } = require("node:fs");
      let manifest;
      try {
        manifest = readFileSync("package.json", "utf8");
      } catch (error) {
        if (!["EACCES", "EPERM"].includes(error.code)) throw error;
        const user = process.getuid?.() ?? "unknown";
        console.error(`Prisma cannot read ${process.cwd()}/package.json as UID ${user} in the release image.`);
        console.error("For a custom Dockerfile, make the manifest and its parent directories accessible to the final USER. For a generated image, upgrade the VPS deployment helper and retry.");
        process.exit(1);
      }
      const pkg = JSON.parse(manifest);
      const prisma = "./node_modules/.bin/prisma";
      const options = { env: { ...process.env, CI: "true" } };
      function run(command, args) {
        const result = spawnSync(command, args, { ...options, stdio: "inherit" });
        if (result.error) console.error(result.error.message);
        process.exit(result.status ?? 1);
      }
      if (pkg.scripts?.["prisma:migrate:deploy"]) {
        const marker = "/usr/local/share/launchpad-package-manager";
        const manager = existsSync(marker) && readFileSync(marker, "utf8") === "pnpm" ? "pnpm" : "npm";
        console.log(`Migration command: ${manager} run prisma:migrate:deploy`);
        run(manager, ["run", "prisma:migrate:deploy"]);
      }
      if (!existsSync(prisma)) {
        console.error("Prisma CLI not found in the release image. Install it or define prisma:migrate:deploy.");
        process.exit(1);
      }
      const modern = spawnSync(prisma, ["db", "migrate", "--help"], { ...options, encoding: "utf8" });
      if (modern.status === 0 && /\bprisma\s+db\s+migrate\b/.test(modern.stdout + modern.stderr)) {
        if (existsSync("./node_modules/.bin/prisma7") || existsSync("./prisma/migrations/migration_lock.toml")) {
          console.error("Prisma 7 migration tooling or legacy migration files were detected. Define prisma:migrate:deploy as prisma7 migrate deploy for legacy migrations, or prisma db migrate for planned Prisma 8 migrations.");
          process.exit(1);
        }
        console.log("Migration command: prisma db migrate");
        run(prisma, ["db", "migrate"]);
      }
      const legacy = spawnSync(prisma, ["migrate", "deploy", "--help"], { ...options, encoding: "utf8" });
      if (legacy.status === 0 && /\bprisma\s+migrate\s+deploy\b/.test(legacy.stdout + legacy.stderr)) {
        console.log("Migration command: prisma migrate deploy");
        run(prisma, ["migrate", "deploy"]);
      }
      console.error("Unable to identify the Prisma migration command. Set prisma:migrate:deploy in package.json.");
      process.exit(1);
    ' || return 1
  fi
}

prepare_multiline_env() {
  local snapshot=$1 compose_file=$2
  if ! grep -Eq '^[A-Za-z_][A-Za-z0-9_]*:' "$snapshot"; then return 0; fi
  command -v python3 >/dev/null || apt_install python3 || return 1
  python3 - "$snapshot" "$compose_file" <<'PY'
import base64
import json
import re
import sys
from pathlib import Path

snapshot, compose = map(Path, sys.argv[1:])
variables, raw = [], []
for line in snapshot.read_text(encoding="utf-8").split("\n"):
    match = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*):([A-Za-z0-9+/=]+)", line)
    if match:
        name, encoded = match.groups()
        value = base64.b64decode(encoded, validate=True).decode("utf-8")
        if "\0" in value:
            sys.exit("An environment variable contains a null byte.")
        # Compose interpolates dollar signs in YAML strings.
        variables.append("      " + name + ": " + json.dumps(value.replace("$", "$$"), ensure_ascii=False))
    elif line:
        raw.append(line)
contents = compose.read_text(encoding="utf-8")
compose.write_text(contents.replace("\n    ports:\n", "\n" + "\n".join(variables) + "\n    ports:\n", 1), encoding="utf-8")
snapshot.write_text("".join(line + "\n" for line in raw), encoding="utf-8")
PY
}
