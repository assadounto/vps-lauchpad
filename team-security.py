"""Read-only SSH, network and update checks for a Linux VPS."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import ipaddress
import json
import os
from pathlib import Path
import re
from shutil import which
import subprocess


SENSITIVE = {2375: "Docker API", 2376: "Docker API", 3306: "MySQL", 5432: "PostgreSQL",
             6379: "Redis", 9200: "Elasticsearch", 11211: "Memcached", 27017: "MongoDB"}
PRIVATE = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
                                           "100.64.0.0/10", "fc00::/7")))


def finding(level, message):
    return {"level": level, "message": message}


def command(*args, accepted=(0,)):
    try:
        result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, text=True, errors="replace",
                                timeout=5, env={**os.environ, "LC_ALL": "C"})
    except (OSError, subprocess.SubprocessError):
        return None
    return result.stdout.strip() if result.returncode in accepted else None


def bind_scope(address):
    if not address or address == "*":
        return "wildcard"
    try:
        ip = ipaddress.ip_address(address.strip("[]").split("%", 1)[0])
    except ValueError:
        return "unknown"
    if getattr(ip, "ipv4_mapped", None):
        ip = ip.ipv4_mapped
    if ip.is_unspecified:
        return "wildcard"
    if ip.is_loopback:
        return "loopback"
    if ip.is_link_local or any(ip in block for block in PRIVATE):
        return "private"
    return "non-private"


def server_ssh():
    sshd = which("sshd")
    config = command(sshd, "-T") if sshd else None
    if not config:
        return [finding("warn", "Could not read OpenSSH settings with sshd -T.")], set()
    values = dict(line.split(maxsplit=1) for line in config.splitlines() if len(line.split(maxsplit=1)) == 2)
    ports = {int(line.split()[1]) for line in config.splitlines() if re.fullmatch(r"port [0-9]+", line)}
    rows = [finding("info", "OpenSSH on disk, using default connection settings. Match rules and service overrides may differ.")]
    flags = (("PasswordAuthentication", "passwordauthentication", "no"),
             ("KbdInteractiveAuthentication", "kbdinteractiveauthentication", "no"),
             ("PubkeyAuthentication", "pubkeyauthentication", "yes"),
             ("PermitRootLogin", "permitrootlogin", "no"))
    for label, key, desired in flags:
        value = values.get(key)
        if value is None:
            rows.append(finding("info", f"OpenSSH did not report {label}."))
        else:
            rows.append(finding("ok" if value == desired else "warn", f"{label} is {value}."))
    if any(values.get(key) not in (desired, None) for _, key, desired in flags):
        rows.append(finding("info", "Verify a separate sudo administrator login and provider console access before changing SSH settings."))
    return rows, ports


def binding(protocol, address, port, label, expected, destination_port=None):
    scope = bind_scope(address)
    sensitive = SENSITIVE.get(destination_port) or SENSITIVE.get(port)
    if sensitive and scope in {"non-private", "wildcard"}:
        level = "fail"
    elif scope in {"non-private", "wildcard", "unknown"} and (protocol, port) not in expected:
        level = "warn"
    elif sensitive and scope == "private":
        level = "warn"
    else:
        level = "info"
    message = f"{label}{protocol.upper()} {address or '*'} port {port} · {scope}"
    if sensitive:
        message += " · " + sensitive
    return finding(level, message)


def host_listeners(expected):
    output = command("ss", "-H", "-lntu", "-p")
    if output is None:
        return [finding("warn", "Could not inspect host TCP and UDP listeners with ss.")]
    rows = []
    seen = set()
    for line in output.splitlines():
        columns = line.split(maxsplit=6)
        if len(columns) < 5 or columns[0] not in {"tcp", "udp"}:
            continue
        protocol = columns[0]
        address, _, raw_port = columns[4].rpartition(":")
        if not raw_port.isdecimal():
            continue
        port = int(raw_port)
        processes = re.findall(r'\("([^"]+)"', columns[6]) if len(columns) > 6 else []
        label = "/".join(dict.fromkeys(processes)) + " · " if processes else ""
        identifier = (protocol, address, port, label)
        if identifier not in seen:
            rows.append(binding(protocol, address, port, label, expected))
            seen.add(identifier)
    return rows or [finding("info", "No TCP or UDP listeners were reported by ss.")]


def docker_bindings(expected):
    if not which("docker"):
        return [finding("info", "Docker CLI is unavailable.")]
    ids = command("docker", "ps", "--quiet", "--no-trunc")
    if ids is None:
        return [finding("warn", "Docker is unavailable or did not answer the running-container query.")]
    if not ids:
        return [finding("info", "No running Docker containers.")]
    containers = [value for value in ids.splitlines() if re.fullmatch(r"[a-f0-9]{64}", value)]
    template = '{{json .Name}}\t{{json .HostConfig.NetworkMode}}\t{{json .NetworkSettings.Ports}}'
    output = command("docker", "inspect", "--type", "container", "--format", template, *containers) if containers else None
    if output is None:
        return [finding("warn", "Could not inspect Docker bindings. A container may have changed during the check.")]
    rows = []
    for line in output.splitlines():
        parts = line.split("\t")
        if len(parts) != 3:
            continue
        try:
            name, mode, ports = (json.loads(value) for value in parts)
        except ValueError:
            continue
        name = name.lstrip("/")
        if mode == "host":
            rows.append(finding("warn", name + " uses host networking. Review the host listeners above."))
        for container_port, mappings in (ports or {}).items():
            match = re.fullmatch(r"([0-9]+)/(tcp|udp)", container_port)
            if not match:
                continue
            for mapping in mappings or []:
                host_port = mapping.get("HostPort", "")
                if host_port.isdecimal():
                    rows.append(binding(match[2], mapping.get("HostIp", ""), int(host_port),
                                        f"{name} → {container_port} · ", expected, int(match[1])))
    return rows or [finding("info", "No published ports or host networking found on running Docker containers.")]


def firewalls():
    rows = []
    evidence = False
    ufw = command("ufw", "status", "verbose") if which("ufw") else None
    if ufw and (state := re.search(r"^Status:\s+(active|inactive)$", ufw, re.MULTILINE)):
        rows.append(finding("info", "UFW is " + state[1] + "."))
        evidence = state[1] == "active"
    firewalld = command("systemctl", "is-active", "firewalld.service", accepted=(0, 3, 4))
    if firewalld in {"active", "activating"}:
        rows.append(finding("info", "firewalld service is " + firewalld + "."))
        evidence |= firewalld == "active"
    nftables = command("nft", "-j", "list", "ruleset") if which("nft") else None
    if nftables:
        try:
            objects = json.loads(nftables).get("nftables", [])
        except ValueError:
            objects = []
        for item in objects:
            chain = item.get("chain", {})
            if chain.get("hook") in {"input", "forward"}:
                evidence |= chain.get("hook") == "input" and chain.get("type") == "filter"
                rows.append(finding("info", "nftables " + chain["hook"] + " policy · " +
                                    chain.get("family", "?") + " " + chain.get("name", "?") +
                                    " · " + chain.get("policy", "unspecified")))
    for utility, family in (("iptables", "IPv4"), ("ip6tables", "IPv6")):
        rules = command(utility, "-S", "INPUT") if which(utility) else None
        if rules and (policy := re.search(r"^-P INPUT ([A-Z]+)$", rules, re.MULTILINE)):
            count = sum(line.startswith("-A INPUT ") for line in rules.splitlines())
            rows.append(finding("info", f"{family} INPUT policy is {policy[1]} with {count} listed rule(s)."))
            evidence |= count > 0 or policy[1] != "ACCEPT"
    if not evidence:
        rows.append(finding("warn", "No active host input filtering was confirmed."))
    rows.append(finding("info", "Provider firewalls, Docker forwarding, and internet reachability require separate verification."))
    return rows


def automatic_updates():
    if not which("apt-config"):
        return [finding("info", "Automatic update checks are available for APT-based VPSs.")]
    config = command("apt-config", "dump")
    installed = command("dpkg-query", "-W", "-f=${db:Status-Status}", "unattended-upgrades")
    timer = command("systemctl", "is-active", "apt-daily-upgrade.timer", accepted=(0, 3, 4))
    if config is None:
        rows = [finding("warn", "Could not read APT automatic update configuration.")]
    else:
        enabled = re.search(r'^APT::Periodic::Unattended-Upgrade\s+"([^"]+)";', config, re.MULTILINE)
        refresh = re.search(r'^APT::Periodic::Update-Package-Lists\s+"([^"]+)";', config, re.MULTILINE)
        on = installed == "installed" and enabled and enabled[1].isdigit() and int(enabled[1]) > 0
        refresh_on = refresh and refresh[1].isdigit() and int(refresh[1]) > 0
        if on and refresh_on and timer == "active":
            rows = [finding("ok", "APT unattended upgrades and package list refresh are scheduled.")]
        else:
            rows = [finding("warn", "APT unattended updates were not confirmed. Review the package, periodic settings, and upgrade timer.")]
        rows.append(finding("info", "Check allowed repositories and update logs to verify which security patches are applied."))
    if Path("/run/reboot-required").exists():
        rows.append(finding("warn", "The VPS reports that a reboot is required."))
    return rows


def report(ssh_port):
    rows, ssh_ports = server_ssh()
    expected = {("tcp", 80), ("tcp", 443), ("udp", 443)}
    expected.update(("tcp", port) for port in ssh_ports | {ssh_port})
    with ThreadPoolExecutor(max_workers=4) as workers:
        probes = [("Host listeners", workers.submit(host_listeners, expected)),
                  ("Docker bindings", workers.submit(docker_bindings, expected)),
                  ("Firewall", workers.submit(firewalls)),
                  ("Automatic updates", workers.submit(automatic_updates))]
        sections = [{"name": "SSH authentication", "findings": rows}]
        sections += [{"name": name, "findings": future.result()} for name, future in probes]
    return {"time": datetime.now(timezone.utc).isoformat(timespec="seconds"), "sections": sections}
