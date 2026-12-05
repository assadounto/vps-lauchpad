"""Encrypted snapshots, optional S3 copies, and the per-VPS backup queue."""
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
from shutil import copyfile, which
import subprocess
import tarfile
import tempfile
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

RECIPIENT = re.compile(r"age1[023456789acdefghjklmnpqrstuvwxyz]{58}")
BUCKET = re.compile(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]")
PREFIX = re.compile(r"[A-Za-z0-9][A-Za-z0-9_./-]{0,199}")
CLOCK = re.compile(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]")
TIMER = "vps-launchpad-backups.timer"
SERVICE = "vps-launchpad-backups.service"
UNIT_DIR = Path("/etc/systemd/system")
UNITS = {
    SERVICE: """[Unit]
Description=VPS Launchpad encrypted backup worker
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/lib/vps-launchpad/team backup-tick
TimeoutStartSec=3h
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/vps-launchpad /run/lock
""",
    TIMER: """[Unit]
Description=VPS Launchpad backup queue

[Timer]
OnCalendar=*-*-* *:*:00
AccuracySec=3s
Persistent=true

[Install]
WantedBy=timers.target
"""
}


class BackupError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise BackupError(message)


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def execute(args, error, *, output=None, env=None, timeout=30):
    try:
        result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=output or subprocess.PIPE,
                                stderr=subprocess.DEVNULL, env=env, timeout=timeout, check=True)
    except (OSError, subprocess.SubprocessError):
        raise BackupError(error) from None
    return result.stdout


def systemctl(*args):
    execute(["systemctl", *args], "Could not start or configure the backup service.", timeout=15)


def install_timer(atomic):
    for name, source in UNITS.items():
        path = UNIT_DIR / name
        require(not path.is_symlink() and (not path.exists() or path.read_text() == source),
                name + " is already managed by another configuration.")
    changed = False
    for name, source in UNITS.items():
        path = UNIT_DIR / name
        if not path.exists():
            atomic(path, source, 0o644)
            changed = True
    if changed:
        systemctl("daemon-reload")
    systemctl("enable", "--now", TIMER)


def credentials(value):
    require(isinstance(value, dict), "Enter S3 backup settings.")
    bucket, prefix = value.get("bucket"), value.get("prefix")
    require(isinstance(bucket, str) and BUCKET.fullmatch(bucket) and ".." not in bucket,
            "Enter a valid S3 bucket name.")
    require(isinstance(prefix, str) and PREFIX.fullmatch(prefix) and
            all(part not in {"", ".", ".."} for part in prefix.split("/")), "Enter a valid S3 object prefix.")
    region = value.get("region")
    require(isinstance(region, str) and re.fullmatch(r"[a-zA-Z0-9-]{2,40}", region), "Enter an S3 region.")
    endpoint = value.get("endpoint", "")
    require(isinstance(endpoint, str) and len(endpoint) <= 253, "Enter a valid HTTPS S3 endpoint.")
    if endpoint:
        require(re.fullmatch(r"https://(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(?::[0-9]{1,5})?/?", endpoint),
                "Use an HTTPS S3 endpoint with no path or credentials.")
        origin = urlsplit(endpoint)
        try:
            origin.port
        except ValueError:
            raise BackupError("Use a valid HTTPS endpoint port.") from None
        require(origin.scheme == "https" and origin.hostname and not origin.username and not origin.password
                and origin.path in {"", "/"} and not origin.query and not origin.fragment,
                "Use an HTTPS S3 endpoint with no path or credentials.")
    access, secret = value.get("access"), value.get("secret")
    require(isinstance(access, str) and re.fullmatch(r"[A-Za-z0-9_-]{8,128}", access)
            and isinstance(secret, str) and re.fullmatch(r"[A-Za-z0-9/+=_-]{12,256}", secret),
            "Enter a valid S3 access key ID and secret key.")
    return {"bucket": bucket, "prefix": prefix, "region": region, "endpoint": endpoint,
            "access": access, "secret": secret}


def validate(value, previous=None):
    recipient = value.get("recipient")
    require(isinstance(recipient, str) and RECIPIENT.fullmatch(recipient),
            "Enter a public age recipient (age1…). Keep its private key on your laptop or in secure recovery storage.")
    mode = value.get("mode")
    destination = value.get("destination")
    require(mode in {"manual", "daily", "both"} and destination in {"local", "s3", "both"},
            "Choose a valid backup mode and destination.")
    result = {"recipient": recipient, "mode": mode, "destination": destination}
    if mode != "manual":
        at, zone = value.get("time"), value.get("zone")
        require(isinstance(at, str) and CLOCK.fullmatch(at), "Use a daily time such as 02:00.")
        require(isinstance(zone, str) and len(zone) < 100 and re.fullmatch(r"[A-Za-z0-9_+/-]+", zone)
                and not zone.startswith("/") and ".." not in zone, "Use an IANA timezone such as Africa/Accra.")
        try:
            ZoneInfo(zone)
        except (ZoneInfoNotFoundError, ValueError):
            raise BackupError("Timezone unavailable on this VPS.") from None
        result.update(time=at, zone=zone)
    if destination != "local":
        s3 = value.get("s3")
        if s3 is None and previous:
            s3 = previous.get("s3")
        result["s3"] = credentials(s3)
    return result


def public_settings(settings):
    if not settings:
        return None
    result = {key: value for key, value in settings.items() if key != "s3"}
    if "s3" in settings:
        result["s3"] = {key: value for key, value in settings["s3"].items() if key not in {"access", "secret"}}
    return result


def due_slot(config, now):
    if config["mode"] == "manual":
        return None
    local = now.astimezone(ZoneInfo(config["zone"]))
    return local.date().isoformat() if local.strftime("%H:%M") >= config["time"] else None


def missing_tools(destination):
    wanted = ["age"] + (["aws"] if destination != "local" else [])
    return [name for name in wanted if not which(name)]


def install_tools(destination):
    require(destination in {"local", "s3", "both"}, "Choose a valid backup destination.")
    missing = missing_tools(destination)
    if not missing:
        return []
    release = Path("/etc/os-release").read_text()
    require(re.search(r'^ID="?((?:debian|ubuntu))"?$', release, re.MULTILINE) and which("apt-get"),
            "Install age and, for S3, AWS CLI using your VPS administrator.")
    packages = [("awscli" if name == "aws" else name) for name in missing]
    execute(["apt-get", "update"], "Could not update the VPS package index.", timeout=180)
    execute(["apt-get", "install", "-y", "--no-install-recommends", *packages],
            "Could not install the backup tools. Install them as the VPS administrator.",
            env={**os.environ, "DEBIAN_FRONTEND": "noninteractive"}, timeout=300)
    return missing


def filesum(path):
    with path.open("rb") as file:
        digest = hashlib.sha256()
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(chunk)
        return digest.hexdigest()


def encrypt_tar(work, destination, recipient):
    # Stream the archive into age. No unencrypted tar is written to disk.
    try:
        with subprocess.Popen(["age", "--encrypt", "--recipient", recipient, "--output", str(destination)],
                              stdin=subprocess.PIPE, stderr=subprocess.DEVNULL) as encryption:
            try:
                with tarfile.open(fileobj=encryption.stdin, mode="w|gz") as tar:
                    for file in sorted(work.iterdir()):
                        tar.add(file, arcname=file.name, recursive=False)
            finally:
                encryption.stdin.close()
            require(encryption.wait(timeout=120) == 0, "Could not encrypt the backup.")
    except (OSError, subprocess.SubprocessError):
        raise BackupError("Could not encrypt the backup. Verify the age recipient and available disk space.") from None


def aws_args(storage):
    arguments = ["aws", "--region", storage["region"], "--cli-connect-timeout", "15", "--cli-read-timeout", "90"]
    if storage["endpoint"]:
        arguments += ["--endpoint-url", storage["endpoint"]]
    return arguments


def upload(storage, source, key, digest):
    # Use only these scoped credentials, not pre-existing profiles or instance metadata.
    aws_env = {"PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"), "LANG": "C.UTF-8",
               "AWS_ACCESS_KEY_ID": storage["access"], "AWS_SECRET_ACCESS_KEY": storage["secret"],
               "AWS_CONFIG_FILE": "/dev/null", "AWS_SHARED_CREDENTIALS_FILE": "/dev/null",
               "AWS_EC2_METADATA_DISABLED": "true", "AWS_PAGER": "",
               "AWS_REQUEST_CHECKSUM_CALCULATION": "when_required",
               "AWS_RESPONSE_CHECKSUM_VALIDATION": "when_required"}
    target = storage["prefix"] + "/" + key
    uri = "s3://" + storage["bucket"] + "/" + target
    cli = aws_args(storage)
    with tempfile.TemporaryDirectory(prefix="launchpad-s3-") as directory:
        if storage["endpoint"]:
            config = Path(directory) / "config"
            config.write_text("[default]\ns3 =\n    addressing_style = path\n")
            aws_env["AWS_CONFIG_FILE"] = str(config)
        execute([*cli, "s3", "cp", str(source), uri, "--only-show-errors", "--metadata", "launchpad-sha256=" + digest],
                "S3 upload failed. Check the endpoint, bucket, network, and write permissions.", env=aws_env, timeout=1800)
        remote = execute([*cli, "s3api", "head-object", "--bucket", storage["bucket"], "--key", target, "--output", "json"],
                         "The S3 upload could not be verified. Check read permission for the backup prefix.",
                         env=aws_env, timeout=45)
    try:
        metadata = json.loads(remote)
    except ValueError:
        raise BackupError("S3 did not return valid object metadata.") from None
    require(metadata.get("ContentLength") == source.stat().st_size
            and metadata.get("Metadata", {}).get("launchpad-sha256") == digest,
            "S3 object size or backup hash metadata did not match.")
    return uri


def verify_destination(config, directory):
    with tempfile.TemporaryDirectory(prefix="verify-", dir=directory) as temporary:
        work = Path(temporary)
        (work / "verification.txt").write_text("VPS Launchpad backup destination check\n")
        ciphertext = work.parent / (work.name + ".tar.gz.age")
        try:
            encrypt_tar(work, ciphertext, config["recipient"])
            if "s3" in config:
                return upload(config["s3"], ciphertext, ".checks/" + secrets.token_hex(10) + ".tar.gz.age", filesum(ciphertext))
        finally:
            ciphertext.unlink(missing_ok=True)
    return None


def available_bytes(path):
    disk = os.statvfs(path)
    return disk.f_bavail * disk.f_frsize


def capture(work, target, plan, env, directory, output_directory):
    owner = directory / ".launchpad-owner"
    compose = directory / "compose.yml"
    require(not directory.is_symlink() and owner.is_file() and not owner.is_symlink()
            and compose.is_file() and not compose.is_symlink()
            and owner.read_text().splitlines()[0] == plan["repository"],
            "Deploy this environment before backing it up. The active deployment does not match the project.")
    require(not (directory / ".pending").exists(), "Resolve the interrupted deployment before backing up.")
    text = compose.read_text()
    image = re.search(r"^  app:\n    image: " + re.escape(target) + r":([a-f0-9]{40})-[A-Za-z0-9]+$", text, re.MULTILINE)
    require(image, "The deployed app image and commit could not be identified.")
    owner_fields = owner.read_text().splitlines()
    runtime_plan = dict(env)
    if len(owner_fields) >= 3 and owner_fields[2].isdigit():
        runtime_plan.update(domain=owner_fields[1], hostPort=int(owner_fields[2]))
    services = []
    reserve = 512 * 1024 * 1024
    budget = (min(available_bytes(work), available_bytes(output_directory)) - reserve) // 2
    require(budget > 0, "The VPS needs more free disk space before creating a backup.")
    command = ["docker", "compose", "--project-name", target, "-f", str(compose), "exec", "-T"]
    methods = [
        ("db", "postgres.dump", b"PGDMP", ["sh", "-ec",
          'PGPASSWORD="$POSTGRES_PASSWORD" exec pg_dump -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --no-owner --no-privileges']),
        ("redis", "redis.rdb", b"REDIS", ["redis-cli", "--rdb", "-"])
    ]
    for service, file, magic, args in methods:
        if re.search(r"^  " + service + r":$", text, re.MULTILINE):
            dest = work / file
            require(budget >= 1024, "Insufficient free disk budget for the remaining snapshot.")
            limiter = ["bash", "-c", 'ulimit -f "$1"; shift; exec "$@"', "launchpad-backup", str(budget // 1024)]
            with dest.open("xb") as output:
                execute([*limiter, *command, service, *args],
                        f"Could not capture the managed {service} service. Check service health and free disk.",
                        output=output, timeout=2400)
            budget -= dest.stat().st_size
            with dest.open("rb") as contents:
                require(contents.read(len(magic)) == magic and dest.stat().st_size > len(magic),
                        f"The {service} snapshot was empty or had an invalid header.")
            services.append(service)
    runtime_plan["postgres"] = "db" in services
    runtime_plan["redis"] = "redis" in services
    ports = re.search(r'^      - "127\.0\.0\.1:([0-9]+):([0-9]+)"$', text, re.MULTILINE)
    if ports:
        runtime_plan.update(hostPort=int(ports[1]), appPort=int(ports[2]))
    indexes = []
    for name in ("app.env", "build.env", "postgres.env", "redis.env", ".app.env.launchpad-values", ".build.env.launchpad-values",
                 "compose.yml", ".launchpad-owner"):
        source = directory / name
        if source.exists() or source.is_symlink():
            require(source.is_file() and not source.is_symlink(), "Unsafe environment file in the deployment directory.")
            copyfile(source, work / name)
            indexes.append(name)
    release = re.search(r'^      - path: "([^"]+/\.app-release\.[A-Za-z0-9]+\.env)"$', text, re.MULTILINE)
    if release:
        path = Path(release[1])
        require(path.parent == directory and path.is_file() and not path.is_symlink(),
                "The active release environment file is unavailable.")
        copyfile(path, work / "release.env")
        indexes.append("release.env")
    manifest = {"format": 1, "time": stamp(), "target": target, "commit": image[1],
                "app": plan["app"], "repository": plan["repository"], "environment": runtime_plan,
                "data": services, "files": indexes}
    (work / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    return {"commit": image[1], "data": services}


def prepare(target, plan, env, config, directory, file_root, snapshot_lock):
    folder = file_root / target
    folder.mkdir(parents=True, exist_ok=True)
    identifier = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + secrets.token_hex(6)
    destination = folder / (identifier + ".tar.gz.age")
    staging = folder / ("." + identifier + ".partial")
    try:
        with tempfile.TemporaryDirectory(prefix="launchpad-snapshot-") as temporary:
            work = Path(temporary)
            with snapshot_lock():
                snapshot = capture(work, target, plan, env, directory, folder)
            require(available_bytes(folder) > sum(file.stat().st_size for file in work.iterdir()) + 512 * 1024 * 1024,
                    "Insufficient free disk space to encrypt the snapshot.")
            encrypt_tar(work, staging, config["recipient"])
        digest = filesum(staging)
        os.replace(staging, destination)
        return {"path": str(destination), "name": destination.name, "sha256": digest,
                "bytes": destination.stat().st_size, "recipient": config["recipient"], **snapshot}
    finally:
        staging.unlink(missing_ok=True)


def valid_backup_path(entry, target, file_root):
    path = Path(entry.get("path", ""))
    require(path.parent == file_root / target and path.name == entry.get("name") and path.is_file()
            and not path.is_symlink(), "The encrypted local archive is unavailable.")
    return path


def finish_copy(entry, target, config, file_root):
    source = valid_backup_path(entry, target, file_root)
    if config["destination"] != "local":
        entry["remote"] = upload(config["s3"], source, entry["name"], entry["sha256"])
    return entry
