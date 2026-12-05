"""Telegram subscription setup and timer-driven, read-only health checks."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

TOKEN = re.compile(r"[0-9]{4,20}:[A-Za-z0-9_-]{20,100}")
URL = re.compile(r"https://([A-Za-z0-9.-]{1,253})(/[A-Za-z0-9_./~-]{0,200})?")
USERNAME = re.compile(r"[A-Za-z0-9_]{5,32}")
TIMER = "vps-launchpad-alerts.timer"
SERVICE = "vps-launchpad-alerts.service"
UNIT_DIR = Path("/etc/systemd/system")
BASE = "[Unit]\nDescription=VPS Launchpad alert checks\nWants=network-online.target\nAfter=network-online.target\n\n"
UNITS = {
    SERVICE: BASE + """[Service]
Type=oneshot
ExecStart=/usr/local/lib/vps-launchpad/team alerts-tick
TimeoutStartSec=90
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/vps-launchpad/team /run/lock
""",
    TIMER: """[Unit]
Description=VPS Launchpad minute alerts

[Timer]
OnActiveSec=10s
OnUnitInactiveSec=60s
AccuracySec=2s

[Install]
WantedBy=timers.target
"""
}


class AlertError(Exception):
    pass


class WireError(AlertError):
    def __init__(self, message, code=0, retry=0):
        super().__init__(message)
        self.code = code
        self.retry = retry


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def require(condition, message):
    if not condition:
        raise AlertError(message)


def telegram(token, method, params=None):
    # Keep the token out of argument lists, proxy logs, and all returned errors.
    require(isinstance(token, str) and TOKEN.fullmatch(token), "Invalid Telegram bot token.")
    opener = build_opener(ProxyHandler({}), NoRedirect())
    request = Request("https://api.telegram.org/bot" + token + "/" + method,
                      data=json.dumps(params or {}).encode(), headers={"Content-Type": "application/json"})
    try:
        with opener.open(request, timeout=5) as response:
            result = json.loads(response.read(2 * 1024 * 1024))
    except HTTPError as error:
        code = error.code
        try:
            result = json.loads(error.read(16384))
        except (ValueError, OSError):
            result = {}
        error.close()
        if code == 409:
            raise WireError("Telegram bot polling is already in use. Use a dedicated bot or retry pairing.", code) from None
        retry = result.get("parameters", {}).get("retry_after", 0)
        retry = retry if type(retry) is int and retry > 0 else 0
        raise WireError(f"Telegram rejected the request (HTTP {code}).", code, retry) from None
    except (URLError, TimeoutError, OSError, ValueError):
        raise WireError("Could not reach the Telegram Bot API.") from None
    if not result.get("ok"):
        raise WireError("Telegram did not accept the request.")
    return result.get("result")


def systemctl(*args):
    try:
        result = subprocess.run(["systemctl", *args], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                text=True, timeout=10, check=False)
    except (OSError, subprocess.SubprocessError):
        raise AlertError("Could not access systemd on this VPS.") from None
    return result.returncode, result.stdout.strip()


def install_timer(atomic):
    for name, source in UNITS.items():
        path = UNIT_DIR / name
        require(not path.is_symlink() and (not path.exists() or path.read_text() == source),
                name + " is already managed by another configuration.")
    for name, source in UNITS.items():
        path = UNIT_DIR / name
        if not path.exists():
            atomic(path, source, 0o644)
    require(systemctl("daemon-reload")[0] == 0 and systemctl("enable", "--now", TIMER)[0] == 0,
            "Could not enable the Launchpad alerts timer.")


def checked_url(value):
    match = URL.fullmatch(value) if isinstance(value, str) else None
    require(match and "." in match[1] and not match[1].endswith(".")
            and all(re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", part)
                    for part in match[1].split(".")), "Use a public HTTPS URL with a hostname and optional health path.")
    host = match[1].lower()
    require(not all(part.isdigit() for part in host.split(".")), "Use a public DNS hostname.")
    return "https://" + host + (match[2] or "/"), host


def public_address(value):
    ip = ipaddress.ip_address(value)
    return ip.is_global and not (ip.is_multicast or ip.is_reserved or ip.is_loopback or ip.is_link_local)


def probe(value):
    url, host = checked_url(value)
    try:
        addresses = list(dict.fromkeys(info[4][0] for info in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)))
        if not addresses or any(not public_address(address) for address in addresses):
            return False
        # Pin the checked address for this request and preserve HTTPS SNI / certificate verification.
        resolve = ",".join("[" + address + "]" if ":" in address else address for address in addresses[:8])
        result = subprocess.run(["curl", "-q", "--noproxy", "*", "--proto", "=https", "--silent",
                                 "--output", "/dev/null", "--write-out", "%{http_code}", "--max-time", "5",
                                 "--resolve", f"{host}:443:{resolve}", "--", url],
                                stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=7, check=False)
        return result.returncode == 0 and re.fullmatch(r"2[0-9][0-9]", result.stdout) is not None
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def opt_in(username, link, updates):
    for update in reversed(updates):
        message = update.get("message", {})
        match = re.fullmatch(r"/start(?:@([A-Za-z0-9_]+))? ([A-Za-z0-9_-]+)", message.get("text", ""))
        if not match or (match[1] and match[1].lower() != username.lower()) or match[2] != link["code"]:
            continue
        chat = message.get("chat", {})
        chat_id = chat.get("id")
        if (chat.get("type") not in {"private", "group", "supergroup"} or type(chat_id) is not int
                or type(update.get("update_id")) is not int or message.get("date", 0) < link["created"]):
            continue
        label = chat.get("title") or " ".join(filter(None, [chat.get("first_name"), chat.get("last_name")]))
        if chat.get("username"):
            label += " (@" + chat["username"] + ")"
        return {"id": str(chat_id), "name": (label or chat["type"])[:120], "kind": chat["type"],
                "update": update["update_id"]}
    return None


def subscriptions(config, scope):
    return sorted(chat for chat, entry in config["chats"].items() if scope in entry["scopes"])


def status(config, state, scopes):
    return {"bot": config.get("bot"), "running": not config.get("paused") and systemctl("is-active", TIMER)[0] == 0,
            "scopes": scopes, "chats": config["chats"], "watches": config["watches"],
            "lastCheck": state.get("lastCheck"), "pending": len(state.get("outbox", [])),
            "incidents": sum(bool(state[key].get(name, {}).get("active"))
                             for key in ("health", "disk", "deploy", "backup") for name in state.get(key, {})),
            "deliveryIssue": state.get("deliveryIssue")}


def send(token, chat, message):
    telegram(token, "sendMessage", {"chat_id": chat, "text": message,
                                   "link_preview_options": {"is_disabled": True}})


def configure(action, request, config, state, scopes, persist, atomic, audit_file):
    if action == "status":
        return status(config, state, scopes)
    if action == "setup":
        token = request.get("token")
        bot = telegram(token, "getMe")
        require(bot and USERNAME.fullmatch(bot.get("username", "")), "Telegram did not return a valid bot username.")
        if config.get("bot") and config["bot"] != bot["username"]:
            require(not config["chats"], "Remove existing recipients before switching to a different bot.")
        config.update(token=token, bot=bot["username"], pairs={}, paused=False)
        if "auditOffset" not in state:
            state["auditOffset"] = audit_file.stat().st_size if audit_file.is_file() else 0
        persist()
        install_timer(atomic)
        return {"bot": bot["username"]}
    token = config.get("token")
    require(token, "Set up a Telegram bot first.")
    if action == "pause":
        config["paused"] = True
        persist()
        require(systemctl("disable", "--now", TIMER)[0] == 0, "Delivery is paused, but systemd could not disable the timer.")
        return True
    if action == "resume":
        install_timer(atomic)
        config["paused"] = False
        persist()
        return True
    now = int(time.time())
    config["pairs"] = {code: link for code, link in config["pairs"].items() if link["expires"] > now}
    if action == "watch-add":
        value, _ = checked_url(request.get("url"))
        require(len(config["watches"]) < 20 or value in config["watches"].values(),
                "This VPS already has 20 external uptime watches.")
        key = "watch-" + hashlib.sha256(value.encode()).hexdigest()[:16]
        config["watches"][key] = value
        persist()
        return {"scope": key}
    if action == "watch-remove":
        scope = request.get("scope")
        require(scope in config["watches"], "Unknown external uptime watch.")
        del config["watches"][scope]
        for entry in config["chats"].values():
            entry["scopes"] = [key for key in entry["scopes"] if key != scope]
        persist()
        return True
    if action == "pair-start":
        scope = request.get("scope")
        require(scope in scopes, "Select a valid alert scope.")
        require(len(config["chats"]) < 100 and len(config["pairs"]) < 10, "Too many recipients or pending pairings.")
        webhook = telegram(token, "getWebhookInfo")
        require(webhook and not webhook.get("url"), "This bot has a webhook configured. Pair a dedicated alerts bot.")
        code = secrets.token_urlsafe(18)
        config["pairs"][code] = {"code": code, "scope": scope, "created": now, "expires": now + 600}
        persist()
        return {"code": code, "bot": config["bot"]}
    if action in {"pair-read", "pair-approve"}:
        code = request.get("code")
        link = config["pairs"].get(code)
        require(link and link["scope"] in scopes, "This pairing code expired or its alert scope was removed.")
        if action == "pair-read":
            updates = telegram(token, "getUpdates", {"limit": 100, "timeout": 0, "allowed_updates": ["message"]})
            candidate = opt_in(config["bot"], link, updates)
            if candidate:
                link["candidate"] = candidate
                persist()
            return candidate
        candidate = link.get("candidate")
        require(candidate and candidate["id"] == request.get("chat"), "Verify the paired chat first.")
        entry = config["chats"].setdefault(candidate["id"], {"scopes": []})
        entry.update(name=candidate["name"], kind=candidate["kind"])
        entry["scopes"] = sorted(set(entry["scopes"] + [link["scope"]]))
        del config["pairs"][code]
        persist()
        # Confirm the consumed update so old messages do not fill the setup queue.
        try:
            telegram(token, "getUpdates", {"offset": candidate["update"] + 1, "limit": 1, "timeout": 0})
        except WireError:
            pass
        return True
    chat = request.get("chat")
    require(chat in config["chats"], "Unknown Telegram recipient.")
    entry = config["chats"][chat]
    if action == "test":
        send(token, chat, "VPS Launchpad · Test alert from " + socket.gethostname())
        return True
    if action == "forget":
        del config["chats"][chat]
    else:
        scope = request.get("scope")
        require(scope in scopes or (action == "unsubscribe" and scope in entry["scopes"]), "Unknown alert scope.")
        if action == "subscribe":
            entry["scopes"] = sorted(set(entry["scopes"] + [scope]))
        else:
            require(action == "unsubscribe", "Unknown alerts operation.")
            entry["scopes"] = [key for key in entry["scopes"] if key != scope]
    persist()
    return True


def enqueue(config, state, scope, message):
    chats = subscriptions(config, scope)
    if chats:
        state["outbox"].append({"scope": scope, "chats": chats, "message": message, "next": 0, "attempts": 0})


def transition(config, state, category, key, scope, bad, message, recovery, threshold=1, minimum_seconds=0, now=0):
    case = state.setdefault(category, {}).setdefault(key, {"active": False})
    if not bad:
        if case["active"]:
            enqueue(config, state, scope, recovery)
        state[category].pop(key)
        return
    case["count"] = case.get("count", 0) + 1
    case.setdefault("since", now)
    if not case["active"] and case["count"] >= threshold and now - case["since"] >= minimum_seconds:
        case["active"] = True
        enqueue(config, state, scope, message)


def recorded_jobs(config, state, scopes, path):
    if not path.is_file():
        return
    with path.open("rb") as file:
        offset = state.get("auditOffset", 0)
        size = path.stat().st_size
        file.seek(offset if offset <= size else 0)
        events = file.read(512 * 1024)
        safe = events.rfind(b"\n") + 1
        state["auditOffset"] = file.tell() - len(events) + safe
    for line in events[:safe].splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        target, result = row.get("target"), row.get("result", "")
        operation = row.get("operation")
        if operation not in {"deploy", "backup"} or target not in scopes or not subscriptions(config, target):
            continue
        if operation == "backup":
            if result in {"failed", "succeeded"}:
                transition(config, state, "backup", target, target, result == "failed",
                           "Backup failed · " + target, "Backup recovered · " + target)
            continue
        if result == "succeeded" or (re.fullmatch(r"exit [0-9]+", result) and result != "exit 42"):
            commit = row.get("commit", "")
            suffix = " · " + commit[:12] if re.fullmatch(r"[a-f0-9]{40}", commit) else ""
            transition(config, state, "deploy", target, target, result != "succeeded",
                       "Deployment failed · " + target + suffix, "Deployment recovered · " + target + suffix)


def disk_paths(state_path):
    paths = {"/", str(state_path)}
    try:
        result = subprocess.run(["docker", "info", "--format", "{{.DockerRootDir}}"],
                                stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=4, check=False)
        root = result.stdout.strip()
        if result.returncode == 0 and root.startswith("/"):
            paths.add(root)
    except (OSError, subprocess.SubprocessError):
        pass
    devices = set()
    for path in sorted(paths):
        try:
            disk = os.statvfs(path)
            device = os.stat(path).st_dev
            if device in devices:
                continue
            devices.add(device)
        except OSError:
            continue
        used = disk.f_blocks - disk.f_bfree
        if used + disk.f_bavail:
            yield path, 100 * used / (used + disk.f_bavail)


def deliver(config, state, persist):
    deadline = time.monotonic() + 15
    blocked = set()
    for item in state["outbox"]:
        scope = item["scope"]
        for chat in item["chats"][:]:
            if time.monotonic() > deadline:
                return
            if chat not in subscriptions(config, scope):
                item["chats"].remove(chat)
                continue
            if item["next"] > time.time() or (scope, chat) in blocked:
                blocked.add((scope, chat))
                continue
            try:
                send(config["token"], chat, "VPS Launchpad · " + socket.gethostname() + "\n" + item["message"])
            except WireError as error:
                state["deliveryIssue"] = str(error)
                if error.code in {400, 403, 404}:
                    item["chats"].remove(chat)
                else:
                    item["attempts"] += 1
                    item["next"] = int(time.time()) + max(error.retry, min(900, 30 * 2 ** min(item["attempts"], 5)))
                    blocked.update((scope, pending) for pending in item["chats"])
                    persist()
                    break
            else:
                item["chats"].remove(chat)
            persist()


def tick(config, state, environments, state_path, audit_file, persist):
    if not config.get("token") or config.get("paused"):
        return
    state.setdefault("outbox", [])
    now = int(time.time())
    watches = {**environments, **config["watches"]}
    watched = {key: url for key, url in watches.items() if subscriptions(config, key)}
    active_cases = state.setdefault("health", {})
    for key in active_cases.keys() - watched.keys():
        del active_cases[key]
    if watched:
        with ThreadPoolExecutor(max_workers=12) as pool:
            jobs = {key: pool.submit(probe, url) for key, url in watched.items()}
            for key, future in jobs.items():
                url = watched[key]
                transition(config, state, "health", key, key, not future.result(),
                           "Health check failed · " + url, "Health check recovered · " + url, threshold=3, now=now)
    if subscriptions(config, "host"):
        for path, used in disk_paths(state_path):
            active = state.get("disk", {}).get(path, {}).get("active", False)
            transition(config, state, "disk", path, "host", used >= (80 if active else 85),
                       f"Disk usage is {used:.0f}% · {path}", f"Disk usage recovered to {used:.0f}% · {path}",
                       minimum_seconds=300, now=now)
    recorded_jobs(config, state, environments, audit_file)
    state["lastCheck"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    state["outbox"] = [item for item in state["outbox"][-300:] if item["chats"]]
    persist()
    deliver(config, state, persist)
    state["outbox"] = [item for item in state["outbox"] if item["chats"]]
    persist()
