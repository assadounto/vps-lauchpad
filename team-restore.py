"""Validate format-1 backups before giving known files to the restore runner."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tarfile
import tempfile

MAX_ARCHIVE = 32 * 1024 ** 3
FILES = {"manifest.json", "app.env", "build.env", "postgres.env", "redis.env",
         ".app.env.launchpad-values", ".build.env.launchpad-values", "compose.yml",
         ".launchpad-owner", "release.env", "postgres.dump", "redis.rdb"}
LIMITS = {"manifest.json": 32768, "app.env": 262144, "build.env": 262144,
          ".app.env.launchpad-values": 1024 ** 2, ".build.env.launchpad-values": 1024 ** 2}


class RestoreError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise RestoreError(message)


def digest(file):
    sha = hashlib.sha256()
    for data in iter(lambda: file.read(1024 * 1024), b""):
        sha.update(data)
    return sha.hexdigest()


def copy_input(stream, file, size):
    require(type(size) is int and 0 < size <= MAX_ARCHIVE, "The decrypted archive must be smaller than 32 GiB.")
    remaining = size
    while remaining:
        data = stream.read(min(remaining, 1024 * 1024))
        require(data, "The archive upload was interrupted.")
        file.write(data)
        remaining -= len(data)
    require(not stream.read(1), "The archive upload was longer than declared.")


@contextmanager
def unpack(stream, size, expected):
    require(isinstance(expected, str) and re.fullmatch(r"[a-f0-9]{64}", expected), "Provide the archive SHA-256.")
    with tempfile.TemporaryDirectory(prefix="launchpad-restore-") as temporary:
        directory = Path(temporary)
        budget = shutil.disk_usage(directory).free - 512 * 1024 ** 2
        require(type(size) is int and 0 < size < budget, "The VPS has insufficient free space to receive this archive.")
        with tempfile.TemporaryFile(dir=directory) as archive:
            copy_input(stream, archive, size)
            archive.seek(0)
            require(digest(archive) == expected, "The archive checksum did not match the submitted SHA-256.")
            archive.seek(0)
            seen = set()
            total = 0
            try:
                with tarfile.open(fileobj=archive, mode="r|gz") as tar:
                    for item in tar:
                        require(item.name in FILES and item.name not in seen and item.isreg(),
                                "The archive contains an unexpected path, duplicate file, or link.")
                        require(0 <= item.size <= LIMITS.get(item.name, MAX_ARCHIVE),
                                "A file in the backup exceeds its allowed size.")
                        total += item.size
                        require(total <= min(MAX_ARCHIVE, budget - size),
                                "The extracted backup is too large for the available disk space.")
                        seen.add(item.name)
                        with tar.extractfile(item) as source, (directory / item.name).open("xb") as output:
                            shutil.copyfileobj(source, output)
            except (tarfile.TarError, EOFError) as error:
                raise RestoreError("The archive is not a valid Launchpad backup.") from error
        require("manifest.json" in seen, "This archive has no Launchpad backup manifest.")
        try:
            manifest = json.loads((directory / "manifest.json").read_text())
        except (UnicodeError, ValueError):
            raise RestoreError("The backup manifest is invalid.") from None
        require(isinstance(manifest, dict) and manifest.get("format") == 1
                and isinstance(manifest.get("environment"), dict)
                and isinstance(manifest.get("data"), list) and isinstance(manifest.get("files"), list),
                "This backup format is not supported.")
        files = manifest["files"]
        require(all(isinstance(name, str) and name in FILES - {"manifest.json", "postgres.dump", "redis.rdb"} for name in files)
                and len(files) == len(set(files)),
                "The manifest file list is invalid.")
        services = manifest["data"]
        require(all(isinstance(name, str) and name in {"db", "redis"} for name in services)
                and len(services) == len(set(services)), "The manifest contains an invalid data service.")
        check = {"db": ("postgres.dump", b"PGDMP"), "redis": ("redis.rdb", b"REDIS")}
        expect = {"manifest.json", *files, *(check[name][0] for name in services)}
        require(expect == seen, "The archive files did not match the manifest.")
        for name in services:
            filename, magic = check[name]
            with (directory / filename).open("rb") as file:
                require(file.read(len(magic)) == magic, f"The {name} snapshot did not have a valid header.")
        yield directory, manifest


def prepare_environment(directory, include_env):
    if not include_env:
        return
    for scope in ("app.env", "build.env"):
        file = directory / scope
        if not file.exists():
            continue
        index = directory / ("." + scope + ".launchpad-values")
        if index.exists():
            lines = index.read_bytes().splitlines()
            with file.open("rb") as source:
                require(lines and lines[0].decode("ascii") == digest(source),
                        "The backup environment file does not match its saved checksum.")
            names = lines[1:]
        else:
            names = file.read_bytes().splitlines()
        require(not any(re.match(rb"\s*(?:export\s+)?(?:DATABASE_URL|DIRECT_URL|SHADOW_DATABASE_URL|REDIS_URL)\s*[:=]",
                                 name, re.IGNORECASE) for name in names),
                "Backed-up env files include an external database or Redis URL. Restore without those env files.")
