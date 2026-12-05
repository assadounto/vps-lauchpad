"""Read-only VPS metrics for the Server Owner."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import time


def cpu_counters():
    fields = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    return sum(fields), fields[3] + fields[4]


def cpu_percent(before, after):
    total = after[0] - before[0]
    idle = after[1] - before[1]
    return round(max(0, min(100, (total - idle) * 100 / total)), 1) if total > 0 else None


def memory():
    fields = {}
    for line in Path("/proc/meminfo").read_text().splitlines():
        key, value = line.split(":", 1)
        fields[key] = int(value.split()[0]) * 1024
    total = fields["MemTotal"]
    available = fields.get("MemAvailable", fields["MemFree"])
    swap = fields.get("SwapTotal", 0)
    return {"used": max(0, total - available), "total": total,
            "swapUsed": max(0, swap - fields.get("SwapFree", 0)), "swapTotal": swap}


def filesystems(paths):
    by_device = {}
    for label, path in paths:
        try:
            disk = os.statvfs(path)
            device = os.stat(path).st_dev
        except OSError:
            continue
        if device not in by_device:
            block = disk.f_frsize
            by_device[device] = {
                "labels": [], "total": disk.f_blocks * block,
                "used": (disk.f_blocks - disk.f_bfree) * block,
                "available": disk.f_bavail * block
            }
        by_device[device]["labels"].append(label)
    return list(by_device.values())


def run(*args, timeout=6):
    try:
        return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, text=True, errors="replace",
                              timeout=timeout, check=True).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None


def containers(targets):
    template = '{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}'
    output = run("docker", "ps", "--all", "--no-trunc", "--format", template)
    if output is None:
        return None
    rows = {}
    for line in output.splitlines():
        row = line.split("\t")
        if len(row) != 6:
            continue
        identity, name, state, status, target, service = row
        if target not in targets or not re.fullmatch(r"[0-9a-f]{64}", identity):
            continue
        rows[identity] = {"name": name, "state": state, "status": status, "target": target,
                          "service": service}
    running = [identity for identity, row in rows.items() if row["state"] == "running"]
    if running:
        stats = run("docker", "stats", "--no-stream", "--format", "{{json .}}", *running[:80], timeout=8)
        for line in (stats or "").splitlines():
            try:
                row = json.loads(line)
            except ValueError:
                continue
            identity = row.get("Container")
            if identity in rows:
                rows[identity].update(cpu=row.get("CPUPerc"), memory=row.get("MemUsage"))
    return sorted(rows.values(), key=lambda row: (row["target"], row["service"], row["name"]))


def volume_usage(item, deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return None
    output = run("du", "--summarize", "--one-file-system", "--block-size=1", "--", item,
                 timeout=min(remaining, 6))
    if output is None:
        return None
    first = output.split(None, 1)[0] if output else ""
    return int(first) if first.isdecimal() else None


def measure_volume(volume, expected, docker_root, deadline):
    name = volume.get("Name")
    if name not in expected:
        return None
    target, service, key = expected[name]
    labels = volume.get("Labels") or {}
    if labels.get("com.docker.compose.project") != target or labels.get("com.docker.compose.volume") != key:
        return None
    root = Path(docker_root).resolve()
    path = Path(volume.get("Mountpoint") or "/")
    expected_path = root / "volumes" / name / "_data"
    size = None
    if (volume.get("Driver") == "local" and not volume.get("Options") and path.is_absolute()
            and path.resolve() == expected_path and path.is_dir()):
        size = volume_usage(path, deadline)
    return {"name": name, "target": target, "service": service, "bytes": size}


def storage(targets, docker_root):
    expected = {f"{target}_{key}": (target, service, key) for target in targets
                for key, service in (("pgdata", "PostgreSQL"), ("redisdata", "Redis"))}
    if not expected:
        return []
    names = run("docker", "volume", "ls", "--format", "{{.Name}}")
    if names is None:
        return None
    selected = sorted(set(names.splitlines()) & expected.keys())
    if not selected:
        return []
    response = run("docker", "volume", "inspect", *selected)
    try:
        volumes = json.loads(response) if response is not None else None
    except ValueError:
        return None
    if not isinstance(volumes, list):
        return None
    deadline = time.monotonic() + 7
    with ThreadPoolExecutor(max_workers=4) as workers:
        rows = workers.map(lambda volume: measure_volume(volume, expected, docker_root, deadline), volumes)
        return sorted((row for row in rows if row is not None), key=lambda row: (row["target"], row["service"]))


def snapshot(targets, state_path, include_storage):
    before = cpu_counters()
    captured_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    docker_root = run("docker", "info", "--format", "{{.DockerRootDir}}")
    if docker_root and not Path(docker_root).is_absolute():
        docker_root = None
    disks = [("System (/)", "/"), ("Launchpad", state_path)]
    if docker_root:
        disks.append(("Docker data", docker_root))
    # Sample CPU over an interval. Docker stats and volume scans can run together.
    with ThreadPoolExecutor(max_workers=2) as workers:
        container_result = workers.submit(containers, targets) if docker_root else None
        storage_result = workers.submit(storage, targets, docker_root) if docker_root and include_storage else None
        time.sleep(0.5)
        result = {
            "time": captured_at, "cpu": cpu_percent(before, cpu_counters()), "cores": os.cpu_count(),
            "load": list(os.getloadavg()), "memory": memory(), "disks": filesystems(disks),
            "containers": container_result.result() if container_result else None,
        }
        if include_storage:
            result["volumes"] = storage_result.result() if storage_result else None
        return result
