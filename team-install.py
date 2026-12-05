"""Install trusted assets received over the existing administrator SSH session."""
import fcntl
import json
import os
from pathlib import Path
from shutil import which
import subprocess
import sys
import tempfile

base = Path("/usr/local/lib/vps-launchpad")
os.umask(0o077)

if os.geteuid() != 0:
    sys.exit("Team setup requires root or an administrator with passwordless sudo.")
for tool in ("git", "sudo", "visudo", "ssh-keygen"):
    if not which(tool):
        sys.exit(f"Team setup requires {tool} on the VPS. Install it and retry with your administrator account.")

payload = json.load(sys.stdin)
lock = open("/run/lock/vps-launchpad-team-install.lock", "a")
fcntl.flock(lock, fcntl.LOCK_EX)
base.mkdir(mode=0o755, parents=True, exist_ok=True)
# Publish a complete set at once so running requests continue using their original files.
directory = Path(tempfile.mkdtemp(prefix="team-release-", dir=base))
for name in ("team-server.py", "team-monitor.py", "team-security.py", "team-alerts.py", "team-backup.py", "team-restore.py", "deploy-remote.sh", "manage-remote.sh", "enroll-remote.sh", "lifecycle-remote.sh"):
    path = directory / name
    path.write_text(payload["files"][name])
    if name.endswith(".sh"):
        subprocess.run(["bash", "-n", str(path)], check=True)
subprocess.run([sys.executable, "-I", "-m", "py_compile", str(directory / "team-server.py"), str(directory / "team-monitor.py"),
                str(directory / "team-security.py"), str(directory / "team-alerts.py"),
                str(directory / "team-backup.py"), str(directory / "team-restore.py")], check=True)
subprocess.run(["bash", str(directory / "enroll-remote.sh"), "init-team"], check=True)
launcher = directory / "launcher"
launcher.write_text("#!/bin/sh\nexec /usr/bin/python3 -I /usr/local/lib/vps-launchpad/team-current/team-server.py \"$@\"\n")
launcher.chmod(0o755)
link = base / (directory.name + "-link")
link.symlink_to(directory.name)
link.replace(base / "team-current")
launcher.replace(base / "team")
subprocess.run([str(base / "team"), "bootstrap"], input=json.dumps(payload["owner"]) + "\n",
               text=True, check=True)
