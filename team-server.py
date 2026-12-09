"""Server-side authorization for Launchpad's forced SSH command."""
import base64
import binascii
import fcntl
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from contextlib import contextmanager
from datetime import datetime, timezone

BASE = Path("/usr/local/lib/vps-launchpad")
STATE = Path("/var/lib/vps-launchpad")
ASSETS = Path(__file__).resolve().parent
PROJECTS = STATE / "projects"
TEAM = STATE / "team"
ACCOUNT = re.compile(r"[a-z_][a-z0-9_-]{0,30}")
APP = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")
REPO = re.compile(r"[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+")
DOMAIN = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
BRANCH = re.compile(r"[A-Za-z0-9_./-]{1,250}")
HEALTH = re.compile(r"/[A-Za-z0-9_./~-]{0,200}")
COMMIT = re.compile(r"[0-9a-f]{40}")
EMAIL = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9.!_+%-]*@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+")
ENVIRONMENTS = ("production", "development")
ROLES = ("viewer", "deployer", "maintainer")
EXTRAS = {"logs", "secrets", "actions"}
INFO = {"info", "doctor", "port-check"}
LOGS = {"logs-list", "logs-read", "deploy-log"}
ENV_WRITES = {"env-merge", "env-remove", "env-replace", "env-source"}
SECRETS = {"env-format", "env-list", "env-view", "env-merge", "env-remove",
           "env-replace", "env-source"}
SOURCE_USER = "launchpad-deploy"


class Denied(Exception):
    pass

class DeploymentBusy(Denied):
    pass



def require(condition, message):
    if not condition:
        raise Denied(message)


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def atomic(path, content, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as file:
        name = file.name
        try:
            os.fchmod(file.fileno(), mode)
            file.write(content if isinstance(content, bytes) else content.encode())
            file.flush()
            os.fsync(file.fileno())
            os.replace(name, path)
        finally:
            Path(name).unlink(missing_ok=True)


def save(path, value):
    atomic(path, json.dumps(value, separators=(",", ":"), sort_keys=True))


def load(path, default=None):
    try:
        return json.loads(path.read_bytes())
    except FileNotFoundError:
        return default


def revision(path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else "none"


@contextmanager
def lock(name):
    directory = Path("/run/lock") if name in {"enroll", "projects"} else TEAM
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    filename = directory / ("vps-launchpad-" + name + ".lock")
    fd = os.open(filename, os.O_CREAT | os.O_NOFOLLOW | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "a") as file:
        details = os.fstat(fd)
        require(stat.S_ISREG(details.st_mode) and details.st_uid == 0, "Invalid Launchpad lock file.")
        fcntl.flock(file, fcntl.LOCK_EX)
        yield


def audit(actor, operation, result, *, target=None, commit=None, fields=None):
    with lock("audit"):
        data = {"time": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "actor": actor, "operation": operation, "result": result}
        data.update({k: v for k, v in (("target", target), ("commit", commit), ("fields", fields))
                     if v is not None})
        with (TEAM / "audit.jsonl").open("a") as file:
            file.write(json.dumps(data, separators=(",", ":")) + "\n")


def key_id(key):
    require(isinstance(key, str) and re.fullmatch(r"ssh-ed25519 [A-Za-z0-9+/=]{68}", key),
            "Use an Ed25519 public SSH key.")
    raw = base64.b64decode(key.split()[1], validate=True)
    require(len(raw) == 51 and raw.startswith(b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20"),
            "Invalid Ed25519 SSH key.")
    return hashlib.sha256(raw).hexdigest()


def member_name(user):
    require(matches(ACCOUNT, user) and user not in {"root", SOURCE_USER}, "Invalid member name.")
    return user


def run(*args):
    subprocess.run(args, check=True, stdin=subprocess.DEVNULL, stdout=sys.stderr)


def identity(user, member):
    home = TEAM / "homes" / user
    entry = subprocess.run(["getent", "passwd", user], capture_output=True, text=True, check=False)
    if entry.returncode == 0:
        require(entry.stdout.strip().split(":")[5] == str(home),
                "This Unix account exists outside Launchpad. Choose another name.")
    else:
        require(entry.returncode == 2, "Could not check the Unix account.")
        run("useradd", "--no-create-home", "--home-dir", str(home), "--shell", "/bin/sh", user)
    # sshd reads authorized_keys as the named user. Allow traversal of the
    # Launchpad path while leaving private state files root-readable only.
    state_mode = STATE.stat().st_mode
    if state_mode & 0o011 != 0o011:
        STATE.chmod((state_mode & 0o777) | 0o011)
    ssh = home / ".ssh"
    ssh.mkdir(mode=0o755, parents=True, exist_ok=True)
    for directory in (TEAM, home.parent, home, ssh):
        directory.chmod(0o711)
    rule = Path("/etc/sudoers.d") / ("vps-launchpad-member-" + user)
    commands = []
    lines = []
    for fingerprint, key in member["keys"].items():
        command = str(BASE / "team") + " entry " + fingerprint
        commands.append(command)
        lines.append('restrict,command="sudo -n -- ' + command + '" ' + key)
    if commands:
        policy = user + " ALL=(root) NOPASSWD: " + ", ".join(commands) + "\n"
        with tempfile.NamedTemporaryFile(dir=rule.parent) as check:
            check.write(policy.encode())
            check.flush()
            os.chmod(check.name, 0o440)
            run("visudo", "-cf", check.name)
        atomic(rule, policy, 0o440)
    atomic(ssh / "authorized_keys", "".join(line + "\n" for line in lines), 0o644)
    if not commands:
        rule.unlink(missing_ok=True)


def account_db():
    return load(TEAM / "members.json", {})


def add_key(members, name, public, owner=False):
    name = member_name(name)
    fingerprint = key_id(public)
    require(not any(fingerprint in entry["keys"] for user, entry in members.items() if user != name),
            "This key is already assigned to another member.")
    member = members.setdefault(name, {"owner": False, "keys": {}, "grants": {}})
    if owner:
        member["owner"] = True
    member["keys"][fingerprint] = public
    identity(name, member)
    return member


def plan_path(app):
    require(matches(APP, app), "Invalid project name.")
    return PROJECTS / (app + ".json")


def branch_valid(value):
    return (matches(BRANCH, value) and not value.startswith("-") and ".." not in value
            and subprocess.run(["git", "check-ref-format", "refs/heads/" + value],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0)


def hostname(value):
    return matches(DOMAIN, value) and 3 <= len(value) <= 253


def port(value, minimum=1):
    return type(value) is int and minimum <= value <= 65535


def normalize_plan(value):
    require(isinstance(value, dict) and matches(APP, value.get("app"))
            and matches(REPO, value.get("repository")) and port(value.get("appPort"))
            and all(part not in {".", ".."} for part in value["repository"].split("/")),
            "Invalid project settings.")
    entries = value.get("environments")
    require(isinstance(entries, list) and 1 <= len(entries) <= 2, "Select valid environments.")
    normalized = []
    for entry in entries:
        require(isinstance(entry, dict) and entry.get("name") in ENVIRONMENTS
                and branch_valid(entry.get("branch")) and hostname(entry.get("domain"))
                and port(entry.get("hostPort"), 1024) and port(entry.get("appPort", value["appPort"])),
                "Invalid environment branch, hostname or port.")
        clean = {field: entry[field] for field in ("name", "branch", "domain", "hostPort")}
        clean["appPort"] = entry.get("appPort", value["appPort"])
        for field in ("postgres", "redis", "prisma", "actions"):
            clean[field] = entry.get(field, False)
            require(type(clean[field]) is bool, "Invalid service or Actions setting.")
        require(not clean["prisma"] or clean["postgres"], "Prisma migrations require PostgreSQL.")
        if "dnsAlias" in entry:
            require(hostname(entry["dnsAlias"]) and entry["dnsAlias"] != entry["domain"],
                    "Invalid DNS alias.")
            clean["dnsAlias"] = entry["dnsAlias"]
        if entry.get("healthPath", "/health") != "/health":
            path = entry["healthPath"]
            require(matches(HEALTH, path) and not path.startswith("//") and ".." not in path,
                    "Use a health path such as /api/health.")
            require(not clean["actions"], "Keep /health while the existing GitHub workflow is enabled.")
            clean["healthPath"] = path
        normalized.append(clean)
    for field in ("name", "branch", "domain", "hostPort"):
        require(len({entry[field] for entry in normalized}) == len(normalized),
                "Each environment needs a unique " + field + ".")
    return {"app": value["app"], "repository": value["repository"],
            "appPort": value["appPort"], "environments": normalized}


def split_target(target):
    require(isinstance(target, str) and "-" in target, "Invalid environment target.")
    app, env = target.rsplit("-", 1)
    require(matches(APP, app) and env in ENVIRONMENTS, "Invalid environment target.")
    return app, env


def environment(plan, name):
    return next((env for env in plan["environments"] if env["name"] == name), None)


def lifecycle_path(target):
    return TEAM / "lifecycle" / (target + ".json")


def lifecycle_state(target):
    return load(lifecycle_path(target))


def blocked_path(target):
    return BASE / "blocked-targets" / target


def generation_path(target):
    return BASE / "ci-generations" / target


def require_active(target):
    require(not lifecycle_state(target) and not blocked_path(target).exists(),
            "This environment is archived or being decommissioned.")


@contextmanager
def deployment_lock():
    fd = os.open("/run/lock/vps-launchpad.lock", os.O_CREAT | os.O_NOFOLLOW | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "a") as file:
        details = os.fstat(fd)
        require(stat.S_ISREG(details.st_mode) and details.st_uid == 0, "Invalid deployment lock file.")
        try:
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise DeploymentBusy("A deployment or env change is running. Retry after it finishes.") from None
        yield


def grant_for(member, target):
    return {"role": "owner", "extras": sorted(EXTRAS)} if member["owner"] else member["grants"].get(target)


def authorize(member, target, operation):
    grant = grant_for(member, target)
    require(grant is not None, "No access to this environment.")
    if operation == "deploy":
        require(grant["role"] != "viewer", "Deploy access is required.")
    elif operation == "save":
        require(grant["role"] in {"owner", "maintainer"}, "Maintainer access is required.")
    elif operation in EXTRAS:
        require(operation in grant["extras"], operation.capitalize() + " access is required.")
    return grant


def visible_plans(member):
    results = []
    for path in sorted(PROJECTS.glob("*.json")):
        plan = load(path)
        if not isinstance(plan, dict) or not matches(APP, plan.get("app")):
            continue
        permissions = {env["name"]: grant_for(member, plan["app"] + "-" + env["name"])
                       for env in plan["environments"]}
        visible = [env for env in plan["environments"] if permissions[env["name"]]
                   and not lifecycle_state(plan["app"] + "-" + env["name"])]
        if visible:
            archived = [env["name"] for env in plan["environments"]
                        if lifecycle_state(plan["app"] + "-" + env["name"])]
            results.append({"plan": {**plan, "environments": visible},
                            "archived": archived if member["owner"] else [],
                            "revision": revision(path),
                            "permissions": {env["name"]: permissions[env["name"]] for env in visible}})
    return results


def check_allocations(plan, restoring=None):
    app = plan["app"]
    for env in plan["environments"]:
        owner = Path("/opt/apps") / app / env["name"] / ".launchpad-owner"
        if owner.is_file():
            require(owner.read_text().splitlines()[0] == plan["repository"],
                    "This app name belongs to another repository on the VPS.")
    def reserved(target):
        state = lifecycle_state(target)
        return target == restoring or not state or state["state"] != "archived"

    active = [env for env in plan["environments"] if reserved(app + "-" + env["name"])]
    ports = {env["hostPort"] for env in active}
    domains = {env["domain"] for env in active}
    for path in PROJECTS.glob("*.json"):
        if path.stem == app:
            continue
        for env in load(path)["environments"]:
            if not reserved(path.stem + "-" + env["name"]):
                continue
            require(env["hostPort"] not in ports, "That VPS port is reserved by another project.")
            require(env["domain"].lower() not in domains, "That hostname is reserved by another project.")
    for owner in Path("/opt/apps").glob("*/*/.launchpad-owner"):
        if owner.is_symlink() or owner.parent.is_symlink() or owner.parent.parent.is_symlink():
            continue
        if not reserved(owner.parent.parent.name + "-" + owner.parent.name):
            continue
        lines = owner.read_text().splitlines()
        for env in active:
            if (owner.parent.parent.name, owner.parent.name) == (app, env["name"]):
                continue
            require(len(lines) < 2 or lines[1].lower() != env["domain"],
                    "That hostname is used by another deployed Launchpad environment.")
            require(len(lines) < 3 or not lines[2].isdigit() or int(lines[2]) != env["hostPort"],
                    "That VPS port is used by another deployed Launchpad environment.")


def require_current(path, expected):
    require(revision(path) == expected, "Settings changed on the VPS. Refresh setup and retry.")


def save_environment(member, actor, target, path, data):
    grant = authorize(member, target, "save")
    require_current(path, data.get("revision"))
    plan = load(path)
    _, name = split_target(target)
    old = environment(plan, name)
    require(old is not None and isinstance(data.get("environment"), dict)
            and data["environment"].get("name") == name, "Invalid environment edit.")
    plan["environments"] = [data["environment"] if env["name"] == name else env
                            for env in plan["environments"]]
    plan = normalize_plan(plan)
    new = environment(plan, name)
    if new["actions"] != old.get("actions", False):
        authorize(member, target, "actions")
    if old.get("actions") or (BASE / ("ci-" + target)).exists():
        require(all(new.get(field) == old.get(field) for field in ("branch", "domain", "healthPath")),
                "Review the existing GitHub workflow before changing its branch, hostname or health path.")
    if new.get("branch") != old["branch"] and not member["owner"]:
        require(new["branch"] in grant.get("branches", []), "The owner has not allowed that branch.")
    check_allocations(plan)
    save(path, plan)
    audit(actor, "settings", "saved", target=target,
          fields=sorted(field for field in old.keys() | new.keys() if old.get(field) != new.get(field)))
    return {"revision": revision(path)}


def install_ci_bridge(target):
    with lock("enroll"):
        atomic(BASE / "team-targets" / target, "", 0o644)
        dest = BASE / ("ci-" + target)
        if dest.is_file() and not generation_path(target).exists():
            atomic(dest, ci_wrapper(target), 0o755)


def activate_target(target, previous=None):
    state = lifecycle_state(target)
    if not previous and state and state["state"] == "deleting":
        # A completed removal may have been interrupted after saving the new plan.
        lifecycle_path(target).unlink(missing_ok=True)
        state = None
    install_ci_bridge(target)
    if not state:
        blocked_path(target).unlink(missing_ok=True)


def ci_wrapper(target, generation=None):
    suffix = " " + generation if generation else ""
    return "#!/bin/sh\nexec " + str(BASE / "team") + " ci " + target + suffix + "\n"


def ci_authorized():
    return STATE / "deploy-user/.ssh/authorized_keys"


def ci_prefix(target):
    return 'restrict,command="/usr/local/lib/vps-launchpad/dispatch ' + target


def ci_lines(target, lines):
    prefix = ci_prefix(target)
    return [line for line in lines if line.startswith(prefix + '" ') or line.startswith(prefix + ' ')]


def ci_ready(target):
    authorized = ci_authorized()
    if not (BASE / ("ci-" + target)).is_file() or not authorized.is_file():
        return False
    lines = ci_lines(target, authorized.read_text().splitlines())
    generation = generation_path(target)
    suffix = " " + generation.read_text() if generation.exists() else ""
    return any(line.startswith(ci_prefix(target) + suffix + '" ') for line in lines)


def register_ci(target, key):
    key_id(key)
    authorized = ci_authorized()
    require((BASE / "dispatch").is_file(), "Install the Launchpad deploy account first.")
    generation = secrets.token_hex(16)
    prefix = ci_prefix(target) + " " + generation + '" '
    with lock("enroll"):
        rule = Path("/etc/sudoers.d") / ("vps-launchpad-team-ci-" + target)
        policy = SOURCE_USER + " ALL=(root) NOPASSWD: " + str(BASE / ("ci-" + target)) + ' ""\n'
        with tempfile.NamedTemporaryFile(dir=rule.parent) as check:
            check.write(policy.encode())
            check.flush()
            os.chmod(check.name, 0o440)
            run("visudo", "-cf", check.name)
        dest = BASE / ("ci-" + target)
        atomic(dest, ci_wrapper(target, generation), 0o755)
        atomic(rule, policy, 0o440)
        atomic(generation_path(target), generation, 0o644)
        lines = authorized.read_text().splitlines() if authorized.exists() else []
        atomic(authorized, "".join(line + "\n" for line in lines if line not in ci_lines(target, [line]))
               + prefix + key + "\n", 0o644)


def revoke_target(target):
    with lock("enroll"):
        authorized = ci_authorized()
        if authorized.exists():
            lines = authorized.read_text().splitlines()
            remove = set(ci_lines(target, lines))
            atomic(authorized, "".join(line + "\n" for line in lines if line not in remove), 0o644)
        # Keep an epoch marker so already authenticated SSH sessions using the
        # old forced command cannot pick up new credentials after recreation.
        atomic(generation_path(target), secrets.token_hex(16), 0o644)
        for name in ("ci-", "deploy-"):
            (BASE / (name + target)).unlink(missing_ok=True)
        (BASE / "scaled-targets" / target).unlink(missing_ok=True)
        policy = Path("/etc/sudoers.d")
        for name in ("vps-launchpad-", "vps-launchpad-team-ci-"):
            (policy / (name + target)).unlink(missing_ok=True)


def lifecycle_projects():
    entries = []
    for path in sorted(PROJECTS.glob("*.json")):
        plan = load(path)
        statuses = {}
        for env in plan["environments"]:
            target = plan["app"] + "-" + env["name"]
            if (BASE / "team-targets" / target).is_file():
                statuses[env["name"]] = (lifecycle_state(target) or {}).get("state", "active")
        if statuses:
            entries.append({"plan": plan, "statuses": statuses, "revision": revision(path)})
    return entries


def restore_is_running(state):
    if not state or state.get("state") != "restoring":
        return False
    try:
        info = (Path("/proc") / str(state["pid"]) / "stat").read_text().rsplit(")", 1)[1].split()
        return info[19] == state["started"] and info[0] != "Z"
    except (OSError, KeyError, IndexError):
        return False


def change_lifecycle(operation, actor, members, request):
    path = plan_path(request.get("app"))
    require_current(path, request.get("revision"))
    plan = load(path)
    require(plan is not None, "The project no longer exists.")
    app = plan["app"]
    name = request.get("environment")
    require(name in (*ENVIRONMENTS, "all"), "Select a valid environment.")
    chosen = plan["environments"] if name == "all" else [environment(plan, name)]
    require(all(chosen), "Unknown environment.")
    if operation == "delete":
        label = app if name == "all" else app + "/" + name
        require(request.get("confirmation") == label, "Type the exact project or environment name to delete it.")
    backup_requested = request.get("backup") is True
    backups = []
    with deployment_lock():
        targets = []
        for env in chosen:
            target = app + "-" + env["name"]
            state = lifecycle_state(target)
            require(not restore_is_running(state), "A restore is running for this environment.")
            require((BASE / "team-targets" / target).is_file(),
                    "Migrate the environment to named access before decommissioning.")
            directory = Path("/opt/apps") / app / env["name"]
            require(not (directory / ".pending").exists(), "Finish deployment recovery before removing this environment.")
            if operation == "restore":
                require(state and state["state"] == "archived", "Only a fully archived environment can be restored.")
            elif operation == "archive":
                require(not state or state["state"] != "deleting", "A permanent deletion started. Retry that deletion.")
            targets.append((env, target, state))
        for env, target, state in targets:
            if operation == "restore":
                check_allocations(plan, restoring=target)
                blocked_path(target).unlink(missing_ok=True)
                lifecycle_path(target).unlink()
                audit(actor, operation, "saved", target=target)
                continue
            if operation == "archive" and state and state["state"] == "archived":
                continue
            data = {"state": "deleting" if operation == "delete" else "archiving"}
            backup = (state or {}).get("backup", "")
            if backup_requested and not backup:
                require(not state or state["state"] != "deleting",
                        "Deletion already started without a backup. Retry without a backup.")
                backup = str(STATE / "backups" / (target + "-" + secrets.token_hex(6) + ".tar.gz"))
            if backup:
                data["backup"] = backup
            save(lifecycle_path(target), data)
            atomic(blocked_path(target), "", 0o644)
            for user in members:
                close_logs(user, target)
            audit(actor, operation, "started", target=target)
            try:
                run("bash", str(ASSETS / "lifecycle-remote.sh"), operation, app, env["name"], plan["repository"],
                    env["domain"], str(env["hostPort"]), str(env.get("appPort", plan["appPort"])),
                    backup, json.dumps({**plan, "environments": [env]}, separators=(",", ":")))
            except subprocess.CalledProcessError:
                audit(actor, operation, "incomplete", target=target)
                raise Denied("Cleanup stopped for " + target + ". The target is blocked. Resolve the VPS error and retry.") from None
            if backup:
                backups.append(backup)
                print("Backup saved on the VPS: " + backup, file=sys.stderr, flush=True)
            if operation == "delete":
                revoke_target(target)
                remove_alert_scope(target)
                remove_backup_policy(target)
                for entry in members.values():
                    entry["grants"].pop(target, None)
                save(TEAM / "members.json", members)
                plan["environments"] = [item for item in plan["environments"] if item["name"] != env["name"]]
                if plan["environments"]:
                    save(path, plan)
                else:
                    path.unlink(missing_ok=True)
                lifecycle_path(target).unlink(missing_ok=True)
                # Keep the public block until the owner publishes a new environment.
            else:
                save(lifecycle_path(target), {"state": "archived"})
            audit(actor, operation, "completed", target=target)
    return {"backups": backups}


def log_sessions():
    path = TEAM / "log-sessions"
    path.mkdir(mode=0o700, exist_ok=True)
    return path


def close_logs(user, target=None, fingerprint=None):
    for path in log_sessions().glob("*.json"):
        session = load(path, {})
        if (session.get("user") != user or (target and session["target"] != target)
                or (fingerprint and session["key"] != fingerprint)):
            continue
        try:
            # Match the running process's boot-time identity before signaling it.
            stat = Path("/proc") / path.stem / "stat"
            if stat.read_text().rsplit(")", 1)[1].split()[19] == session["started"]:
                os.killpg(int(path.stem), signal.SIGTERM)
        except ProcessLookupError:
            pass
        except FileNotFoundError:
            pass
        path.unlink(missing_ok=True)


def owner_operation(operation, data, actor, members):
    require(members[actor]["owner"], "Server Owner access is required.")
    if operation == "members":
        return members
    if operation == "lifecycle-list":
        return lifecycle_projects()
    if operation in {"archive", "restore", "delete"}:
        return change_lifecycle(operation, actor, members, data)
    if operation == "audit":
        from collections import deque
        path = TEAM / "audit.jsonl"
        if not path.exists():
            return []
        with path.open() as file:
            return [json.loads(line) for line in deque(file, maxlen=100)]
    if operation in {"retire-legacy", "retire-device"}:
        remaining = [file.name.removeprefix("deploy-") for file in BASE.glob("deploy-*")
                     if not (BASE / "team-targets" / file.name.removeprefix("deploy-")).is_file()]
        if operation == "retire-legacy":
            require(not remaining, "Migrate these targets before retiring legacy keys: " + ", ".join(sorted(remaining)))
        authorized = STATE / "deploy-user/.ssh/authorized_keys"
        manual = 'restrict,command="/usr/local/lib/vps-launchpad/dispatch" '
        if operation == "retire-device":
            key_id(data.get("key"))
            manual += data["key"]
        with lock("enroll"):
            if authorized.exists():
                lines = authorized.read_text().splitlines()
                remove = (lambda line: line.startswith(manual)) if operation == "retire-legacy" else (lambda line: line == manual)
                atomic(authorized, "".join(line + "\n" for line in lines if not remove(line)), 0o644)
            if operation == "retire-legacy":
                atomic(BASE / "legacy-personal-retired", "", 0o644)
        audit(actor, operation, "applied")
        return True
    user = member_name(data.get("user"))
    if operation == "approve":
        add_key(members, user, data.get("key"))
        save(TEAM / "members.json", members)
        audit(actor, operation, "approved", target=user)
        return True
    member = members.get(user)
    require(member is not None, "Unknown member.")
    if operation in {"revoke-key", "remove"}:
        require(not member["owner"] or
                (operation == "revoke-key" and len(member["keys"]) > 1) or
                any(entry["owner"] and entry["keys"] for name, entry in members.items() if name != user),
                "Keep at least one active Server Owner key.")
        fingerprint = data.get("fingerprint")
        if operation == "revoke-key":
            require(fingerprint in member["keys"], "Unknown key.")
            del member["keys"][fingerprint]
        else:
            member["keys"] = {}
            member["grants"] = {}
            member["owner"] = False
        save(TEAM / "members.json", members)
        identity(user, member)
        close_logs(user, fingerprint=fingerprint if operation == "revoke-key" else None)
        audit(actor, operation, "revoked", target=user)
        return True
    target = data.get("target")
    app, env = split_target(target)
    plan = load(plan_path(app))
    require(plan is not None and environment(plan, env) is not None, "Unknown environment.")
    require_active(target)
    require(not member["owner"], "Server Owners already have access to all environments.")
    if operation == "grant":
        role = data.get("role")
        extras = data.get("extras", [])
        branches = data.get("branches", [])
        require(role in ROLES and isinstance(extras, list) and all(extra in EXTRAS for extra in extras)
                and isinstance(branches, list) and len(branches) <= 50 and all(map(branch_valid, branches)),
                "Invalid role, capabilities or branch list.")
        member["grants"][target] = {"role": role, "extras": sorted(set(extras)),
                                    "branches": sorted(set(branches))}
        if "logs" not in extras:
            close_logs(user, target)
    else:
        member["grants"].pop(target, None)
        close_logs(user, target)
    save(TEAM / "members.json", members)
    audit(actor, operation, "saved", target=target, fields=[user])
    return True


def line(limit):
    raw = INPUT.readline(limit + 1)
    require(len(raw) <= limit and raw.endswith(b"\n"), "Invalid SSH request.")
    return raw[:-1].decode("utf-8")


def bash_env(health):
    # sudo already resets the member's environment. Keep scripts on a fixed system PATH.
    return {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "LANG": "C.UTF-8", "HOME": "/root", "LAUNCHPAD_HEALTH_PATH": health}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


@contextmanager
def github_source(repo, branch, token, pinned_commit=None):
    require(matches(re.compile(r"[A-Za-z0-9_-]{16,512}"), token), "GitHub login is required.")
    opener = build_opener(ProxyHandler({}), NoRedirect())
    headers = {"Authorization": "Bearer " + token, "Accept": "application/vnd.github+json",
               "User-Agent": "vps-launchpad"}
    base = "https://api.github.com/repos/" + repo
    try:
        commit = pinned_commit
        if commit is None:
            with opener.open(Request(base + "/branches/" + quote(branch, safe=""), headers=headers), timeout=15) as response:
                commit = json.loads(response.read(512 * 1024))["commit"]["sha"]
        require(matches(COMMIT, commit), "GitHub did not return a valid commit.")
        try:
            with opener.open(Request(base + "/tarball/" + commit, headers=headers), timeout=15):
                raise Denied("GitHub did not redirect to its archive service.")
        except HTTPError as redirect:
            location = redirect.headers.get("Location", "")
            code = redirect.code
            redirect.close()
            url = urlsplit(location)
            require(code in {301, 302, 303, 307, 308} and url.scheme == "https"
                    and url.netloc == "codeload.github.com", "GitHub did not provide a valid archive URL.")
        with opener.open(Request(location, headers={"User-Agent": "vps-launchpad"}), timeout=30) as archive:
            with tempfile.TemporaryFile() as file:
                end = time.monotonic() + 300
                while block := archive.read(1024 * 1024):
                    require(time.monotonic() < end and file.tell() + len(block) <= 1024 ** 3,
                            "The GitHub source download exceeded the size or time limit.")
                    file.write(block)
                require(file.tell() > 0, "GitHub returned an empty archive.")
                file.seek(0)
                yield commit, file
    except (URLError, TimeoutError):
        raise Denied("The VPS could not download the requested release from GitHub. Check repo access and VPS connectivity.") from None


def run_target(operation, env, plan, args, actor, target, fingerprint=None, expected=None, ci_generation=None):
    health = env.get("healthPath", "/health")
    if operation == "deploy":
        first, email = args
        flags = [str(int(env.get(field, False))) for field in ("postgres", "redis", "prisma")]

        def apply_release(commit, source):
            with lock("team"), lock("projects"):
                require_active(target)
                show_output = fingerprint is None
                if fingerprint is None:
                    generation = generation_path(target)
                    require(ci_generation == (generation.read_text() if generation.exists() else None),
                            "This automation key has been replaced.")
                else:
                    current = account_db().get(actor)
                    require(current and fingerprint in current["keys"], "This SSH key has been revoked.")
                    grant = authorize(current, target, "deploy")
                    show_output = "logs" in grant["extras"]
                require_current(plan_path(plan[0]), expected)
                audit(actor, operation, "started", target=target, commit=commit)
                print("Deploying " + plan[-1] + " at " + env["branch"] + " (" + commit[:12] + ").", flush=True)
                child_env = bash_env(health)
                if not show_output:
                    child_env["LAUNCHPAD_DEPLOY_SUMMARY"] = "1"
                child = subprocess.Popen(["bash", str(ASSETS / "deploy-remote.sh"), *plan, commit, email, *flags],
                                         env=child_env, stdin=source)
            result = child.wait()
            audit(actor, operation, "succeeded" if result == 0 else f"exit {result}", target=target, commit=commit)
            if result == 0:
                print("Launchpad release " + commit, flush=True)
            return result

        if fingerprint is None:
            return apply_release(first, 0)
        with github_source(plan[-1], env["branch"], first) as (commit, source):
            return apply_release(commit, source)
    command = ["bash", str(ASSETS / "manage-remote.sh"), *plan, operation]
    action = operation.removeprefix("build-")
    if action in ENV_WRITES:
        payload = bytearray()
        while chunk := INPUT.read(64 * 1024):
            payload.extend(chunk)
            require(len(payload) <= 1024 * 1024, "Environment input exceeds the maximum size.")
        with lock("team"), lock("projects"):
            require_active(target)
            current = account_db().get(actor)
            require(current and fingerprint in current["keys"], "This SSH key has been revoked.")
            authorize(current, target, "secrets")
            require_current(plan_path(plan[0]), expected)
            result = subprocess.run(command, env=bash_env(health), input=payload).returncode
        audit(actor, operation, "succeeded" if result == 0 else f"exit {result}", target=target)
        return result
    if operation != "logs-read":
        result = subprocess.run(command, env=bash_env(health)).returncode
        if action.startswith("env-"):
            audit(actor, operation, "succeeded" if result == 0 else f"exit {result}", target=target)
        return result
    # Register long-lived container log sessions under the same lock used by revocation.
    with lock("team"):
        require_active(target)
        current = account_db().get(actor)
        require(current and fingerprint in current["keys"], "This SSH key has been revoked.")
        authorize(current, target, "logs")
        child = subprocess.Popen(command, env=bash_env(health), stdin=0, start_new_session=True)
        pid = str(child.pid)
        registration = log_sessions() / (pid + ".json")
        try:
            started = (Path("/proc") / pid / "stat").read_text().rsplit(")", 1)[1].split()[19]
        except FileNotFoundError:
            return child.wait()
        save(registration, {"user": actor, "key": fingerprint, "target": target, "started": started})
    try:
        return child.wait()
    finally:
        registration.unlink(missing_ok=True)
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGTERM)


OWNER_OPS = {"members", "approve", "grant", "ungrant", "revoke-key", "remove", "audit", "retire-legacy",
             "retire-device", "lifecycle-list", "archive", "restore", "delete"}


def replica_status(app, name, repository, health_path):
    directory = Path("/opt/apps") / app / name
    compose = directory / "compose.yml"
    owner = directory / ".launchpad-owner"
    if not compose.is_file():
        return {"replicas": []}
    require(not directory.is_symlink() and not compose.is_symlink() and owner.is_file()
            and not owner.is_symlink() and owner.read_text().splitlines()[0] == repository,
            "The running Compose project does not match this saved project.")
    ports = []
    app_service = False
    for line in compose.read_text().splitlines():
        if re.match(r"^(?:  \S|\S)", line):
            app_service = bool(re.fullmatch(r"  app(?:_[1-9][0-9]*)?:", line))
        if app_service and (matched := re.fullmatch(r'      - "127\.0\.0\.1:([0-9]+):[0-9]+"', line)):
            ports.append(int(matched[1]))
    require(1 <= len(ports) <= 8 and len(ports) == len(set(ports))
            and all(port(value, 1024) for value in ports), "Invalid app replica mapping on the VPS.")
    replicas = []
    for value in ports:
        result = subprocess.run(
            ["curl", "--noproxy", "*", "--silent", "--max-time", "2", "--output", "/dev/null",
             "--write-out", "%{http_code}", f"http://127.0.0.1:{value}{health_path}"],
            capture_output=True, text=True
        )
        replicas.append({"port": value, "healthy": result.returncode == 0 and result.stdout.startswith("2")})
    return {"replicas": replicas}


def scale_environment(command, env, actor, target, request):
    wanted, previous = request.get("count"), request.get("previous")
    require(type(wanted) is int and 1 <= wanted <= 8 and type(previous) is int and 1 <= previous <= 8,
            "Select a replica count from 1 to 8.")
    reserved = [str(item["hostPort"]) for path in PROJECTS.glob("*.json")
                for item in load(path)["environments"]]
    runtime = bash_env(env.get("healthPath", "/health"))
    runtime["LAUNCHPAD_RESERVED_PORTS"] = " ".join(reserved)
    runtime["LAUNCHPAD_PREVIOUS_REPLICAS"] = str(previous)
    audit(actor, "scale", "started", target=target, fields=[f"{previous} → {wanted}"])
    result = subprocess.run(["bash", str(ASSETS / "deploy-remote.sh"), *command,
                             "0" * 40, "", "0", "0", "0", "scale", str(wanted)],
                            env=runtime, stdin=subprocess.DEVNULL, stdout=sys.stderr)
    audit(actor, "scale", "succeeded" if result.returncode == 0 else f"exit {result.returncode}", target=target)
    require(result.returncode == 0, "The server could not change the replica count.")
    return {"count": wanted}


def diagnostic_asset(name):
    spec = importlib.util.spec_from_file_location("launchpad_" + name, ASSETS / ("team-" + name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def require_owner_key(actor, fingerprint, permission):
    member = account_db().get(actor)
    require(member and fingerprint in member["keys"] and member["owner"],
            "Server Owner access is required " + permission + ".")


def security_report(actor, fingerprint, ssh_port):
    with lock("team"):
        require_owner_key(actor, fingerprint, "to run the VPS security check")
    require(port(ssh_port), "Invalid SSH port for the security check.")
    return diagnostic_asset("security").report(ssh_port)


def monitor_server(actor, fingerprint, include_storage):
    with lock("team"), lock("projects"):
        require_owner_key(actor, fingerprint, "to view VPS metrics")
        targets = set()
        for file in PROJECTS.glob("*.json"):
            plan = load(file)
            for env in plan["environments"]:
                targets.add(plan["app"] + "-" + env["name"])
    return diagnostic_asset("monitor").snapshot(targets, STATE, include_storage)


def remove_alert_scope(scope):
    config_path = TEAM / "alerts.json"
    if not config_path.exists():
        return
    with lock("alerts"):
        config = load(config_path)
        for entry in config["chats"].values():
            entry["scopes"] = [key for key in entry["scopes"] if key != scope]
        config["pairs"] = {code: link for code, link in config["pairs"].items() if link["scope"] != scope}
        save(config_path, config)
        path = TEAM / "alerts-state.json"
        state = load(path, {})
        for key in ("health", "deploy", "backup"):
            state.get(key, {}).pop(scope, None)
        if "outbox" in state:
            state["outbox"] = [item for item in state["outbox"] if item["scope"] != scope]
        save(path, state)


def alert_environments():
    environments = {}
    with lock("projects"):
        for file in PROJECTS.glob("*.json"):
            plan = load(file)
            for env in plan["environments"]:
                app, name = plan["app"], env["name"]
                target = app + "-" + name
                directory = Path("/opt/apps") / app / name
                if not lifecycle_state(target) and not blocked_path(target).exists() and (directory / "compose.yml").is_file():
                    environments[target] = "https://" + env["domain"] + env.get("healthPath", "/health")
    return environments


def handle_alerts(action, request=None, actor=None, fingerprint=None):
    if action != "tick":
        with lock("team"):
            require_owner_key(actor, fingerprint, "to manage VPS alerts")
    alerts = diagnostic_asset("alerts")
    config_path = TEAM / "alerts.json"
    state_path = TEAM / "alerts-state.json"
    audit_file = TEAM / "audit.jsonl"
    environments = alert_environments()
    with lock("alerts"):
        config = load(config_path, {"chats": {}, "pairs": {}, "watches": {}})
        state = load(state_path, {})
        try:
            if action == "tick":
                alerts.tick(config, state, environments, STATE, audit_file, lambda: save(state_path, state))
                return 0
            scopes = {"host": "VPS disk usage", **environments, **config["watches"]}

            def persist():
                save(config_path, config)
                save(state_path, state)

            return alerts.configure(action, request, config, state, scopes, persist, atomic, audit_file)
        except alerts.AlertError as error:
            raise Denied(str(error)) from None


def backup_config(target):
    return TEAM / "backup-policies" / (target + ".json")


def backup_state(target):
    return TEAM / "backup-jobs" / (target + ".json")


def backup_environment(target):
    app, name = split_target(target)
    plan = load(plan_path(app))
    env = environment(plan, name) if plan else None
    require(env is not None, "Unknown backup environment.")
    return plan, env, Path("/opt/apps") / app / name


def remove_backup_policy(target):
    with lock("backups"):
        backup_config(target).unlink(missing_ok=True)
        file = backup_state(target)
        state = load(file, {})
        if state.get("job", {}).get("status") == "queued":
            state.pop("job", None)
            save(file, state)


def backup_operation(action, request, actor, fingerprint):
    with lock("team"):
        require_owner_key(actor, fingerprint, "to manage encrypted backups")
    backup = diagnostic_asset("backup")
    target = request.get("target")
    try:
        if action == "deps":
            destination = request.get("destination")
            require(destination in {"local", "s3", "both"}, "Choose a valid backup destination.")
            tools = backup.install_tools(destination) if request.get("install") is True else backup.missing_tools(destination)
            return {"tools": tools}
        split_target(target)
        if action != "status":
            require_active(target)
            _, _, directory = backup_environment(target)
        config_path, state_path = backup_config(target), backup_state(target)
        if action == "status":
            with lock("backups"):
                state = load(state_path, {})
                try:
                    _, _, deployed = backup_environment(target)
                    ready = (deployed / "compose.yml").is_file() and not lifecycle_state(target)
                except Denied:
                    ready = False
                return {"settings": backup.public_settings(load(config_path)), "deployed": ready, **state}
        if action == "configure":
            previous = load(config_path)
            settings = backup.validate(request, previous)
            require(not backup.missing_tools(settings["destination"]), "Install the backup tools before continuing.")
            location = STATE / "backups"
            location.mkdir(mode=0o700, parents=True, exist_ok=True)
            verification = backup.verify_destination(settings, location)
            backup.install_timer(atomic)
            with lock("backups"):
                require_active(target)
                backup_environment(target)
                state = load(state_path, {})
                require(state.get("job", {}).get("status") not in {"queued", "running"}, "Wait for the active backup before changing settings.")
                schedule = [settings.get("time"), settings.get("zone")]
                if not previous or schedule != [previous.get("time"), previous.get("zone")]:
                    state["lastSlot"] = backup.due_slot(settings, datetime.now(timezone.utc))
                save(config_path, settings)
                save(state_path, state)
            audit(actor, "backup-settings", "saved", target=target)
            return {"verified": verification}
        with lock("backups"):
            require_active(target)
            settings = load(config_path)
            require(settings is not None, "Configure backups for this environment first.")
            state = load(state_path, {})
            require(state.get("job", {}).get("status") not in {"queued", "running"}, "A backup is already queued or running.")
            job = {"status": "queued", "requested": backup.stamp(), "actor": actor}
            if action == "retry":
                entry = state.get("history", [None])[0] if state.get("history") else None
                require(entry and entry.get("status") == "upload-failed" and settings["destination"] != "local",
                        "No failed upload is available to retry.")
                job["archive"] = entry
            else:
                require((directory / "compose.yml").is_file(), "Deploy this environment before running a backup.")
            state["job"] = job
            save(state_path, state)
        backup.systemctl("start", "--no-block", backup.SERVICE)
        return {"status": "queued"}
    except backup.BackupError as error:
        raise Denied(str(error)) from None


def backup_tick():
    backup = diagnostic_asset("backup")
    root = STATE / "backups"
    pending = []
    now = datetime.now(timezone.utc)
    for path in sorted((TEAM / "backup-policies").glob("*.json")):
        target = path.stem
        try:
            require_active(target)
            plan, env, directory = backup_environment(target)
        except Denied:
            continue
        with lock("backups"):
            state = load(backup_state(target), {})
            config = load(path)
            if config is None:
                continue
            job = state.get("job", {})
            if job.get("status") in {"queued", "running"}:
                pending.append((0, job.get("requested", ""), target, plan, env, directory))
                continue
            slot = backup.due_slot(config, now)
            if slot and slot != state.get("lastSlot") and (directory / "compose.yml").is_file():
                state["lastSlot"] = slot
                state["job"] = {"status": "queued", "requested": backup.stamp(), "actor": "backup-timer"}
                save(backup_state(target), state)
                pending.append((1, slot, target, plan, env, directory))
    for _, _, target, plan, env, directory in sorted(pending):
        file = backup_state(target)
        with lock("backups"):
            config = load(backup_config(target))
            state = load(file, {})
            job = state.get("job", {})
            if not config or job.get("status") not in {"queued", "running"}:
                continue
            job["status"] = "running"
            save(file, state)
        entry = job.get("archive")
        try:
            require_active(target)
            if entry is None:
                entry = backup.prepare(target, plan, env, config, directory, root, deployment_lock)
                job["archive"] = entry
                save(file, state)
            backup.finish_copy(entry, target, config, root)
            entry.update(status="verified", time=backup.stamp())
            entry.pop("error", None)
            if config["destination"] == "s3":
                entry["local"] = False
        except DeploymentBusy:
            job["status"] = "queued"
            save(file, state)
            return 0
        except (Denied, backup.BackupError, OSError, ValueError) as error:
            first = entry is None
            entry = entry or {}
            entry.update(status="failed" if first else "upload-failed", time=backup.stamp(),
                         error=str(error) if isinstance(error, (Denied, backup.BackupError)) else "The backup could not read or write a required file.")
            if not first:
                entry["local"] = True
        status = entry["status"]
        history = state.get("history", [])
        if entry.get("name"):
            history = [row for row in history if row.get("name") != entry["name"]]
        state["history"] = [entry, *history[:29]]
        state["job"] = {"status": status, "completed": entry["time"]}
        save(file, state)
        audit(job["actor"], "backup", "succeeded" if status == "verified" else "failed",
              target=target, commit=entry.get("commit"))
        if status == "verified" and entry.get("local") is False:
            backup.valid_backup_path(entry, target, root).unlink(missing_ok=True)
        # Process one job per tick. This keeps the service timeout per backup.
        return 0
    return 0


def local_backup_entries():
    backup = diagnostic_asset("backup")
    entries = []
    for path in (TEAM / "backup-jobs").glob("*.json"):
        target = path.stem
        split_target(target)
        for item in load(path, {}).get("history", []):
            if not item.get("name") or item.get("local") is False:
                continue
            try:
                backup.valid_backup_path(item, target, STATE / "backups")
            except backup.BackupError:
                continue
            entries.append({key: item.get(key) for key in ("name", "commit", "sha256", "time", "bytes")}
                           | {"target": target})
    return sorted(entries, key=lambda entry: entry["time"] or "", reverse=True)


def restore_source(request):
    target, name = request.get("target"), request.get("name")
    split_target(target)
    require(matches(re.compile(r"[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}\.tar\.gz\.age"), name),
            "Select a recorded encrypted backup.")
    backup = diagnostic_asset("backup")
    for item in load(backup_state(target), {}).get("history", []):
        if item.get("name") == name and item.get("local") is not False:
            try:
                archive = backup.valid_backup_path(item, target, STATE / "backups")
                with archive.open("rb") as source:
                    shutil.copyfileobj(source, sys.stdout.buffer, 1024 * 1024)
            except backup.BackupError as error:
                raise Denied(str(error)) from None
            return 0
    raise Denied("The local encrypted backup is unavailable.")


def restore_deployment(request, actor, fingerprint):
    restore = diagnostic_asset("restore")
    app = request.get("app")
    path = plan_path(app)
    target = app + "-development"
    directory = Path("/opt/apps") / app / "development"
    require(request.get("confirmation") == target, "Confirm the exact new restore target name.")
    require(not path.exists() and not directory.parent.exists() and not directory.parent.is_symlink(),
            "Restore requires a new app name on this VPS.")
    require(not lifecycle_state(target) and not blocked_path(target).exists(),
            "Choose a new app name with no previous deployment on this VPS.")
    email = request.get("tlsEmail") or ""
    require(not email or (matches(EMAIL, email) and len(email) <= 254), "Invalid TLS contact email.")
    try:
        with lock("restore"), restore.unpack(INPUT, request.get("bytes"), request.get("sha256")) as (stage, manifest):
            commit = manifest.get("commit")
            require(matches(COMMIT, commit), "The backup does not contain a valid deployed Git commit.")
            previous = manifest["environment"]
            flags = manifest["data"]
            env = {"name": "development", "branch": previous.get("branch"), "domain": request.get("domain"),
                   "hostPort": request.get("hostPort"), "appPort": previous.get("appPort"),
                   "postgres": "db" in flags, "redis": "redis" in flags,
                   "prisma": "db" in flags and previous.get("prisma") is True, "actions": False}
            if previous.get("healthPath"):
                env["healthPath"] = previous["healthPath"]
            plan = normalize_plan({"app": app, "repository": manifest.get("repository"),
                                   "appPort": env["appPort"], "environments": [env]})
            include_env = request.get("includeEnv") is True
            restore.prepare_environment(stage, include_env)
            with github_source(plan["repository"], env["branch"], request.get("githubToken"), pinned_commit=commit) as (_, source):
                with lock("team"), lock("projects"):
                    require_owner_key(actor, fingerprint, "to restore encrypted backups")
                    require(not path.exists() and not directory.parent.exists() and not directory.parent.is_symlink(),
                            "This restore app name was just taken. Choose another name.")
                    require(not blocked_path(target).exists(), "The restore target is already blocked.")
                    check_allocations(plan)
                    atomic(blocked_path(target), "", 0o644)
                    info = Path("/proc/self/stat").read_text().rsplit(")", 1)[1].split()
                    save(lifecycle_path(target), {"state": "restoring", "pid": os.getpid(), "started": info[19]})
                    install_ci_bridge(target)
                    save(path, plan)
                audit(actor, "restore", "started", target=target, commit=commit)
                arguments = [app, "development", env["domain"], str(env["hostPort"]), str(env["appPort"]),
                             plan["repository"], commit, email, str(int(env["postgres"])), str(int(env["redis"])),
                             "0", "restore"]
                runtime = {**bash_env(env.get("healthPath", "/health")),
                           "LAUNCHPAD_RESTORE_DIR": str(stage), "LAUNCHPAD_RESTORE_ENV": "1" if include_env else "0"}
                result = subprocess.run(["bash", str(ASSETS / "deploy-remote.sh"), *arguments], env=runtime,
                                        stdin=source, check=False).returncode
                with lock("team"), lock("projects"):
                    if result == 0:
                        lifecycle_path(target).unlink()
                        blocked_path(target).unlink()
                    elif not directory.exists() and not directory.is_symlink():
                        path.unlink(missing_ok=True)
                        lifecycle_path(target).unlink(missing_ok=True)
                        blocked_path(target).unlink(missing_ok=True)
                        (BASE / "team-targets" / target).unlink(missing_ok=True)
                    else:
                        save(lifecycle_path(target), {"state": "restore-failed"})
                audit(actor, "restore", "succeeded" if result == 0 else f"exit {result}", target=target, commit=commit)
                if result:
                    if directory.exists():
                        print("Restore stopped. The new environment is blocked. Review its restore log or remove the incomplete environment from Access.", file=sys.stderr)
                    return result
                print("Launchpad restored " + commit, flush=True)
                return 0
    except restore.RestoreError as error:
        raise Denied(str(error)) from None


def serve(request, actor, fingerprint=None, ci_target=None, release=None, ci_generation=None):
    if request.get("operation") == "monitor" and not ci_target:
        return monitor_server(actor, fingerprint, request.get("storage") is True)
    operation = request.get("operation")
    if not ci_target and operation in {"restore-import", "restore-sources", "restore-fetch"}:
        with lock("team"):
            require_owner_key(actor, fingerprint, "to restore encrypted backups")
        if operation == "restore-sources":
            return local_backup_entries()
        if operation == "restore-fetch":
            return restore_source(request)
        return restore_deployment(request, actor, fingerprint)
    if operation == "security-check" and not ci_target:
        return security_report(actor, fingerprint, request.get("sshPort"))
    if not ci_target and operation.startswith("alerts-"):
        action = operation.removeprefix("alerts-")
        require(action in {"status", "setup", "pause", "resume", "test", "pair-start", "pair-read", "pair-approve",
                           "subscribe", "unsubscribe", "forget", "watch-add", "watch-remove"}, "Unknown alerts operation.")
        return handle_alerts(action, request, actor, fingerprint)
    if not ci_target and operation.startswith("backup-"):
        action = operation.removeprefix("backup-")
        require(action in {"status", "deps", "configure", "run", "retry"}, "Unknown backup operation.")
        return backup_operation(action, request, actor, fingerprint)
    target = ci_target or request.get("target")
    with lock("team"), lock("projects"):
        if ci_target:
            generation = generation_path(ci_target)
            require(ci_generation == (generation.read_text() if generation.exists() else None),
                    "This automation key has been replaced.")
            member = {"owner": False, "grants": {target: {"role": "deployer", "extras": []}}}
        else:
            members = account_db()
            member = members.get(actor)
            require(member and fingerprint in member["keys"], "SSH key is no longer approved.")
        if operation == "whoami":
            return {"user": actor, "owner": member["owner"], "suggestPorts": 1, "lifecycle": 1, "scale": 1, "monitor": 1, "security": 1, "alerts": 1, "backup": 1, "restore": 1}
        if operation == "list":
            return visible_plans(member)
        if operation in OWNER_OPS:
            return owner_operation(operation, request, actor, members)
        if operation == "suggest-ports":
            require(not ci_target and member["owner"], "Server Owner access is required.")
            plan = normalize_plan(request.get("plan"))
            app = plan["app"]
            reserved = set()
            for path in PROJECTS.glob("*.json"):
                if path.stem != app:
                    for env in load(path)["environments"]:
                        state = lifecycle_state(path.stem + "-" + env["name"])
                        if not state or state["state"] != "archived":
                            reserved.add(env["hostPort"])
            owners = {}
            for path in Path("/opt/apps").glob("*/*/.launchpad-owner"):
                if path.is_symlink() or path.parent.is_symlink() or path.parent.parent.is_symlink():
                    continue
                lines = path.read_text().splitlines()
                if len(lines) > 2 and lines[2].isdigit():
                    owners.setdefault(int(lines[2]), set()).add((path.parent.parent.name, path.parent.name))
            listeners = subprocess.check_output(["ss", "-H", "-ltn"], text=True).splitlines()
            listening = {int(line.split()[3].rsplit(":", 1)[-1]) for line in listeners
                         if len(line.split()) > 3 and line.split()[3].rsplit(":", 1)[-1].isdigit()}
            suggested = {}
            for env in plan["environments"]:
                current = env["hostPort"]
                other_ports = {item["hostPort"] for item in plan["environments"] if item is not env}
                deployed = owners.get(current, set())
                own_live_port = deployed == {(app, env["name"])}
                if current not in reserved and (own_live_port or not deployed and current not in listening):
                    suggested[env["name"]] = current
                    continue
                unavailable = reserved | owners.keys() | listening | other_ports | set(suggested.values())
                available = next((port for port in range(13000, 20000) if port not in unavailable), None)
                require(available is not None, "No free VPS ports were found between 13000 and 19999.")
                suggested[env["name"]] = available
            return suggested
        if operation == "publish":
            require(member["owner"], "Server Owner access is required.")
            plan = normalize_plan(request.get("plan"))
            path = plan_path(plan["app"])
            expected = request.get("revision")
            require_current(path, expected)
            old = load(path)
            if old:
                require(old["repository"] == plan["repository"], "Cannot change the project repository.")
                require(set(env["name"] for env in old["environments"])
                        <= set(env["name"] for env in plan["environments"]), "Cannot drop environments through publish.")
                for before in old["environments"]:
                    after = environment(plan, before["name"])
                    ci = BASE / ("ci-" + plan["app"] + "-" + before["name"])
                    if ci.exists() or before.get("actions"):
                        require(all(before.get(field) == after.get(field) for field in ("branch", "domain", "healthPath")),
                                "Review the existing GitHub workflow before changing its branch, hostname or health path.")
            check_allocations(plan)
            save(path, plan)
            for env in plan["environments"]:
                target = plan["app"] + "-" + env["name"]
                activate_target(target, previous=old and environment(old, env["name"]))
            audit(actor, operation, "saved", target=plan["app"])
            return {"revision": revision(path)}
        app, name = split_target(target)
        if operation == "add-environment":
            require(member["owner"], "Server Owner access is required.")
            path = plan_path(app)
            require_current(path, request.get("revision"))
            plan = load(path)
            require(plan is not None and not environment(plan, name), "This environment is already configured.")
            candidate = request.get("environment")
            require(isinstance(candidate, dict) and candidate.get("name") == name, "Invalid environment settings.")
            plan["environments"].append(candidate)
            plan = normalize_plan(plan)
            check_allocations(plan, restoring=target)
            activate_target(target)
            save(path, plan)
            audit(actor, operation, "saved", target=target)
            return {"revision": revision(path)}
        require_active(target)
        path = plan_path(app)
        shared = load(path)
        require(shared is not None, "This project has not been published to this VPS.")
        selected_revision = revision(path)
        env = environment(shared, name)
        require(env is not None, "Unknown environment.")
        if operation == "scale-status":
            authorize(member, target, "view")
            return replica_status(app, name, shared["repository"], env.get("healthPath", "/health"))
        if operation == "scale":
            authorize(member, target, "save")
            require_current(path, request.get("revision"))
            require((BASE / "team-targets" / target).is_file(), "Migrate this project to named access before scaling.")
            settings = [app, name, env["domain"], str(env["hostPort"]),
                        str(env.get("appPort", shared["appPort"])), shared["repository"]]
            return scale_environment(settings, env, actor, target, request)
        if operation == "save":
            return save_environment(member, actor, target, path, request)
        if operation == "ci-status":
            authorize(member, target, "actions")
            return ci_ready(target)
        if operation == "ci-key":
            authorize(member, target, "actions")
            require(env.get("actions"), "Enable push-to-deploy in the saved settings first.")
            register_ci(target, request.get("key"))
            audit(actor, operation, "registered", target=target)
            return True
        if operation in INFO | LOGS | SECRETS or (
                isinstance(operation, str) and operation.startswith("build-") and operation[6:] in SECRETS):
            capability = "logs" if operation in LOGS else "view" if operation in INFO else "secrets"
            authorize(member, target, capability)
        else:
            require(operation == "deploy", "Unknown Launchpad operation.")
            authorize(member, target, "deploy")
            if not ci_target:
                require_current(path, request.get("revision"))
    settings = [app, name, env["domain"], str(env["hostPort"]),
                str(env.get("appPort", shared["appPort"])), shared["repository"]]
    return run_target(operation, env, settings, release, actor, target, fingerprint, selected_revision, ci_generation)


def main():
    os.umask(0o077)
    require(os.geteuid() == 0, "Launchpad team helper must run as root.")
    if sys.argv[1:] == ["backup-tick"]:
        require(not os.environ.get("SUDO_USER"), "Reserved for the local backup worker.")
        return backup_tick()
    if sys.argv[1:] == ["alerts-tick"]:
        require(not os.environ.get("SUDO_USER"), "Reserved for the local alerts timer.")
        return handle_alerts("tick")
    if sys.argv[1:] == ["bootstrap"]:
        require(not os.environ.get("SUDO_USER") or os.environ["SUDO_USER"] != SOURCE_USER,
                "Server administrator access is required.")
        data = json.loads(line(4096))
        with lock("team"):
            members = account_db()
            add_key(members, data.get("user"), data.get("key"), owner=True)
            save(TEAM / "members.json", members)
            audit(data["user"], "bootstrap", "owner enrolled")
        return 0
    require(len(sys.argv) in (3, 4), "Invalid team helper invocation.")
    mode, identity_arg = sys.argv[1:3]
    actor = os.environ.get("SUDO_USER", "")
    if mode == "ci":
        require(actor == SOURCE_USER, "This command is reserved for GitHub Actions.")
        split_target(identity_arg)
        commit, email = line(64), line(256)
        require(matches(COMMIT, commit) and not email, "Invalid CI release.")
        generation = sys.argv[3] if len(sys.argv) == 4 else None
        return serve({"operation": "deploy"}, "github-actions", ci_target=identity_arg,
                     release=(commit, ""), ci_generation=generation)
    require(len(sys.argv) == 3 and mode == "entry" and matches(ACCOUNT, actor) and re.fullmatch(r"[0-9a-f]{64}", identity_arg),
            "A named SSH member is required.")
    request = json.loads(line(32768))
    require(isinstance(request, dict) and isinstance(request.get("operation"), str), "Invalid request.")
    release = None
    if request.get("operation") == "deploy":
        token, email = line(514), line(256).strip()
        require(not email or matches(EMAIL, email), "Invalid certificate email.")
        release = (token, email)
    try:
        result = serve(request, actor, fingerprint=identity_arg, release=release)
    except Denied:
        operation = request["operation"]
        target = request.get("target")
        if matches(re.compile(r"[a-z-]{1,25}"), operation):
            valid_target = target if matches(re.compile(r"[a-z0-9-]{1,52}"), target) else None
            audit(actor, operation, "denied", target=valid_target)
        raise
    if type(result) is int:
        return result
    print(json.dumps(result, separators=(",", ":")), flush=True)
    return 0


if __name__ == "__main__":
    # Unbuffered reads leave the archive and management payload on stdin for Bash.
    INPUT = open(0, "rb", buffering=0, closefd=False)
    try:
        sys.exit(main())
    except (Denied, ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError, binascii.Error) as error:
        print("Launchpad access: " + str(error), file=sys.stderr)
        sys.exit(1)
