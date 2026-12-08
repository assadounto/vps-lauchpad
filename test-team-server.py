"""Regression checks for named-user authorization and the legacy CI handoff."""
import contextlib
import importlib.util
import json
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("team_server", Path(__file__).with_name("team-server.py"))
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)


class DeploymentArchiveTest(unittest.TestCase):
    def test_extraction_preserves_entrypoint_permissions_with_private_umask(self):
        deployment = Path(__file__).with_name("deploy-remote.sh").read_text()
        extraction = deployment.split("phase='source extraction and image build'\n", 1)[1]
        extraction = extraction.split('cd "$work/source"', 1)[0]

        # Bypass the root-only ownership and user switch. Run real tar under
        # the same inherited umask as the team helper.
        shell = """
set -e
work=$1
install() { command install -d "${@:4}"; }
runuser() { "${@:4}"; }
"""
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archive = root / "source.tar.gz"
            with tarfile.open(archive, "w:gz") as source:
                for name, mode in [("bin", 0o755), ("bin/docker-entrypoint.sh", 0o755),
                                   ("package.json", 0o644), ("private.txt", 0o600)]:
                    item = tarfile.TarInfo(f"project/{name}")
                    item.mode = mode
                    if name == "bin":
                        item.type = tarfile.DIRTYPE
                    source.addfile(item)

            # Every deployment starts with a fresh work directory.
            for attempt in range(2):
                with self.subTest(attempt=attempt):
                    work = root / str(attempt)
                    work.mkdir()
                    with archive.open("rb") as source:
                        subprocess.run(
                            ["bash", "-c", shell + extraction + '\n[[ $(umask) == 0077 ]]',
                             "test", str(work)],
                            stdin=source, umask=0o077, check=True,
                        )
                    for name, mode in [(".", 0o700), ("bin", 0o755),
                                       ("bin/docker-entrypoint.sh", 0o755),
                                       ("package.json", 0o644), ("private.txt", 0o600)]:
                        self.assertEqual((work / "source" / name).stat().st_mode & 0o777, mode)


class TeamAccessTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        self.app = "griotiq-backend"
        self.dev = self.app + "-development"
        self.prod = self.app + "-production"
        fixtures = patch.multiple(server, STATE=root, BASE=root / "lib", TEAM=root / "team",
                                  PROJECTS=root / "projects", lock=lambda name: contextlib.nullcontext())
        fixtures.start()
        self.addCleanup(fixtures.stop)
        self.identity = patch.object(server, "identity", return_value=None).start()
        self.addCleanup(patch.stopall)
        server.BASE.mkdir()
        server.TEAM.mkdir()
        server.PROJECTS.mkdir()
        self.fingerprint = "a" * 64
        self.key = "b" * 64
        server.save(server.TEAM / "members.json", {
            "rich": {"owner": True, "keys": {self.fingerprint: "owner public key"}, "grants": {}},
            "chris": {"owner": False, "keys": {self.key: "member public key"}, "grants": {}}
        })
        self.plan = {
            "app": self.app, "repository": "Chris/griotiq", "appPort": 3000,
            "environments": [
                {"name": "production", "branch": "main", "domain": "api.example.com", "hostPort": 13000},
                {"name": "development", "branch": "dev", "domain": "dev-api.example.com", "hostPort": 13001}
            ]
        }
        self.owner("publish", plan=self.plan, revision="none")

    def owner(self, operation, **fields):
        return server.serve({"operation": operation, **fields}, "rich", self.fingerprint)

    def member(self, operation, **fields):
        return server.serve({"operation": operation, **fields}, "chris", self.key)

    def grant(self, role, extras=None, branches=None):
        self.owner("grant", user="chris", target=self.dev, role=role,
                   extras=extras or [], branches=branches or [])

    def test_environment_visibility_and_deployment_permissions(self):
        self.assertEqual(self.member("list"), [])
        self.grant("viewer")
        visible = self.member("list")[0]
        self.assertEqual(list(visible["permissions"]), ["development"])
        self.assertEqual([env["name"] for env in visible["plan"]["environments"]], ["development"])
        with self.assertRaisesRegex(server.Denied, "Deploy access"):
            self.member("deploy", target=self.dev, revision=visible["revision"])
        with self.assertRaisesRegex(server.Denied, "No access"):
            self.member("deploy", target=self.prod, revision=visible["revision"])
        self.grant("deployer")
        with patch.object(server, "run_target", return_value=0) as deployment:
            self.assertEqual(self.member("deploy", target=self.dev, revision=visible["revision"]), 0)
            self.assertEqual(deployment.call_args.args[4:6], ("chris", self.dev))
        with self.assertRaisesRegex(server.Denied, "Logs access"):
            self.member("logs-list", target=self.dev)
        with self.assertRaisesRegex(server.Denied, "Secrets access"):
            self.member("build-env-view", target=self.dev)
        with self.assertRaisesRegex(server.Denied, "Server Owner"):
            self.member("grant", target=self.prod, user="chris", role="deployer")

    def test_scoped_revision_checked_edits(self):
        self.grant("maintainer", branches=["release"])
        visible = self.member("list")[0]
        development = visible["plan"]["environments"][0]
        with self.assertRaisesRegex(server.Denied, "has not allowed"):
            self.member("save", target=self.dev, revision=visible["revision"],
                        environment={**development, "branch": "private"})
        with self.assertRaisesRegex(server.Denied, "Actions access"):
            self.member("save", target=self.dev, revision=visible["revision"],
                        environment={**development, "actions": True})
        self.member("save", target=self.dev, revision=visible["revision"],
                    environment={**development, "branch": "release", "healthPath": "/api/health",
                                 "hostPort": 13002})
        with self.assertRaisesRegex(server.Denied, "Settings changed"):
            self.member("save", target=self.dev, revision=visible["revision"], environment=development)
        whole = self.owner("list")[0]["plan"]
        self.assertEqual(whole["environments"][0]["branch"], "main")
        self.assertEqual(whole["environments"][1]["branch"], "release")
        audit = self.owner("audit")[-1]
        self.assertEqual(audit["actor"], "chris")
        self.assertEqual(set(audit["fields"]), {"branch", "healthPath", "hostPort"})

    def test_revocation_and_preserving_last_owner(self):
        self.grant("deployer")
        revision = self.member("list")[0]["revision"]
        self.owner("ungrant", user="chris", target=self.dev)
        with self.assertRaisesRegex(server.Denied, "No access"):
            self.member("deploy", target=self.dev, revision=revision)
        self.owner("revoke-key", user="chris", fingerprint=self.key)
        with self.assertRaisesRegex(server.Denied, "no longer approved"):
            self.member("whoami")
        with self.assertRaisesRegex(server.Denied, "at least one active Server Owner"):
            self.owner("remove", user="rich")

    def test_ci_handoff_keeps_ci_key_and_refuses_other_targets(self):
        ci = server.BASE / ("ci-" + self.dev)
        ci.write_text("legacy wrapper")
        current = self.owner("list")[0]
        self.owner("publish", plan=current["plan"], revision=current["revision"])
        self.assertIn("team ci " + self.dev, ci.read_text())
        with patch.object(server, "run_target", return_value=0) as deployment:
            server.serve({"operation": "deploy", "target": self.prod}, "github-actions",
                         ci_target=self.dev, release=("a" * 40, ""))
            self.assertEqual(deployment.call_args.args[4:6], ("github-actions", self.dev))
        authorized = server.STATE / "deploy-user/.ssh/authorized_keys"
        authorized.parent.mkdir(parents=True)
        legacy = 'restrict,command="/usr/local/lib/vps-launchpad/dispatch" ssh-ed25519 legacy\n'
        automation = 'restrict,command="/usr/local/lib/vps-launchpad/dispatch ' + self.dev + '" ssh-ed25519 ci\n'
        authorized.write_text(legacy + automation)
        self.owner("retire-legacy")
        self.assertEqual(authorized.read_text(), automation)

    def lifecycle(self, operation, name="development", **fields):
        entries = self.owner("lifecycle-list")
        return self.owner(operation, app=self.app, environment=name, revision=entries[0]["revision"], **fields)

    def test_archive_hides_one_environment_and_restore_reenables_it(self):
        self.grant("deployer")
        with patch.object(server, "deployment_lock", return_value=contextlib.nullcontext()), patch.object(server, "run") as script:
            self.lifecycle("archive")
            self.assertEqual(script.call_args.args[2:5], ("archive", self.app, "development"))
            self.assertEqual(self.member("list"), [])
            self.assertEqual([item["name"] for item in self.owner("list")[0]["plan"]["environments"]], ["production"])
            with self.assertRaisesRegex(server.Denied, "archived"):
                server.serve({"operation": "deploy"}, "github-actions", ci_target=self.dev, release=("a" * 40, ""))
            self.lifecycle("restore")
            self.assertFalse(server.blocked_path(self.dev).exists())
            self.assertEqual([item["name"] for item in self.member("list")[0]["plan"]["environments"]], ["development"])

    def test_delete_requires_exact_confirmation_and_revokes_ci_before_reuse(self):
        self.grant("deployer")
        authorized = server.ci_authorized()
        authorized.parent.mkdir(parents=True)
        development = server.ci_prefix(self.dev) + '" ssh-ed25519 old'
        production = server.ci_prefix(self.prod) + '" ssh-ed25519 production'
        authorized.write_text(development + "\n" + production + "\n")
        (server.BASE / ("ci-" + self.dev)).write_text("legacy")
        with patch.object(server, "deployment_lock", return_value=contextlib.nullcontext()), patch.object(server, "run") as script:
            with self.assertRaisesRegex(server.Denied, "exact"):
                self.lifecycle("delete", confirmation="wrong")
            script.assert_not_called()
            result = self.lifecycle("delete", confirmation=self.app + "/development", backup=True)
            self.assertTrue(result["backups"][0].endswith(".tar.gz"))
            self.assertEqual(authorized.read_text(), production + "\n")
            self.assertFalse((server.BASE / ("ci-" + self.dev)).exists())
            self.assertTrue(server.blocked_path(self.dev).exists())
            self.assertEqual(self.member("list"), [])
            entry = self.owner("list")[0]
            self.owner("add-environment", target=self.dev, revision=entry["revision"],
                       environment=self.plan["environments"][1])
            self.assertFalse(server.blocked_path(self.dev).exists())
            with self.assertRaisesRegex(server.Denied, "automation key has been replaced"):
                server.serve({"operation": "deploy"}, "github-actions", ci_target=self.dev, release=("a" * 40, ""))

    def test_delete_entire_project_and_publish_same_name(self):
        with patch.object(server, "deployment_lock", return_value=contextlib.nullcontext()), patch.object(server, "run") as script:
            self.lifecycle("delete", name="all", confirmation=self.app)
            self.assertEqual(script.call_count, 2)
            self.assertEqual(self.owner("list"), [])
            self.owner("publish", plan=self.plan, revision="none")
            self.assertEqual(len(self.owner("list")[0]["plan"]["environments"]), 2)
            self.assertFalse(server.blocked_path(self.prod).exists())
            self.assertFalse(server.blocked_path(self.dev).exists())

    def test_cleanup_failure_keeps_target_blocked_until_retry(self):
        self.grant("deployer")
        with patch.object(server, "deployment_lock", return_value=contextlib.nullcontext()), patch.object(server, "run") as script:
            script.side_effect = subprocess.CalledProcessError(1, "cleanup")
            with self.assertRaisesRegex(server.Denied, "target is blocked"):
                self.lifecycle("delete", confirmation=self.app + "/development")
            self.assertEqual(self.owner("lifecycle-list")[0]["statuses"]["development"], "deleting")
            self.assertEqual(self.member("list"), [])
            with self.assertRaisesRegex(server.Denied, "fully archived"):
                self.lifecycle("restore")
            script.side_effect = None
            self.lifecycle("delete", confirmation=self.app + "/development")
            self.assertEqual(self.owner("lifecycle-list")[0]["statuses"], {"production": "active"})

    def test_scale_requires_maintainer_and_current_plan(self):
        self.grant("deployer")
        revision = self.member("list")[0]["revision"]
        with patch.object(server, "scale_environment", return_value={"count": 2}) as scaling:
            with self.assertRaisesRegex(server.Denied, "Maintainer access"):
                self.member("scale", target=self.dev, revision=revision, previous=1, count=2)
            self.grant("maintainer")
            with self.assertRaisesRegex(server.Denied, "Settings changed"):
                self.member("scale", target=self.dev, revision="old", previous=1, count=2)
            scaling.assert_not_called()
            self.assertEqual(self.member("scale", target=self.dev, revision=revision, previous=1, count=2),
                             {"count": 2})
            self.assertEqual(scaling.call_args.args[2:4], ("chris", self.dev))

    def test_monitor_is_reserved_for_server_owner(self):
        self.grant("maintainer", extras=["logs", "secrets", "actions"])
        with self.assertRaisesRegex(server.Denied, "Server Owner"):
            self.member("monitor", storage=True)
        self.owner("revoke-key", user="chris", fingerprint=self.key)
        with self.assertRaisesRegex(server.Denied, "Server Owner"):
            self.member("monitor", storage=True)

    def test_security_check_requires_owner_and_valid_port(self):
        self.grant("maintainer", extras=["logs", "secrets", "actions"])
        with patch.object(server, "diagnostic_asset") as report:
            with self.assertRaisesRegex(server.Denied, "Server Owner"):
                self.member("security-check", sshPort=22)
            with self.assertRaisesRegex(server.Denied, "Invalid SSH port"):
                self.owner("security-check", sshPort=65536)
            self.assertFalse(report.called)
            self.owner("security-check", sshPort=2222)
            report.return_value.report.assert_called_once_with(2222)

    def test_alert_settings_require_server_owner(self):
        self.grant("maintainer", extras=["logs", "secrets", "actions"])
        with patch.object(server, "diagnostic_asset") as alerts:
            with self.assertRaisesRegex(server.Denied, "Server Owner"):
                self.member("alerts-status")
            alerts.assert_not_called()

    def test_backup_is_owner_only_and_failed_s3_upload_is_retryable(self):
        self.grant("maintainer", extras=["secrets"])
        with self.assertRaisesRegex(server.Denied, "Server Owner"):
            self.member("backup-status", target=self.dev)
        server.STATE.mkdir(exist_ok=True)
        root = server.STATE / "backups"
        destination = root / self.dev / "backup.tar.gz.age"
        destination.parent.mkdir(parents=True)
        destination.write_bytes(b"encrypted archive fixture")
        state_file = server.backup_state(self.dev)
        server.save(server.backup_config(self.dev), {"destination": "s3", "mode": "manual",
                                                    "s3": {"access": "private", "secret": "secret"}})
        server.save(state_file, {"job": {"status": "queued", "actor": "rich", "requested": "now"}})
        snapshot = {"path": str(destination), "name": destination.name, "sha256": "deadbeef"}
        backup = server.diagnostic_asset("backup")
        directory = destination.parent
        with patch.object(server, "backup_environment", return_value=(self.plan, self.plan["environments"][1], directory)), patch.object(
                server, "diagnostic_asset", return_value=backup), patch.object(backup, "prepare", return_value=snapshot) as prepare, patch.object(
                backup, "finish_copy", side_effect=backup.BackupError("S3 upload failed.")) as upload, patch.object(backup, "systemctl"):
            server.backup_tick()
            state = server.load(state_file)
            self.assertEqual(state["job"]["status"], "upload-failed")
            self.assertTrue(destination.is_file())
            self.assertNotIn("secret", json.dumps(self.owner("backup-status", target=self.dev)))
            self.owner("backup-retry", target=self.dev)
            upload.side_effect = lambda entry, *args: entry.update(remote="s3://backup/example")
            server.backup_tick()
            self.assertEqual(prepare.call_count, 1)
            self.assertFalse(destination.exists())
            self.assertEqual(server.load(state_file)["history"][0]["remote"], "s3://backup/example")

    def test_restore_reserves_new_project_and_uses_recorded_commit(self):
        self.grant("maintainer", extras=["secrets"])
        with self.assertRaisesRegex(server.Denied, "Server Owner"):
            self.member("restore-sources")
        with self.assertRaisesRegex(server.Denied, "requires a new app name"):
            self.owner("restore-import", app=self.app, confirmation=self.dev)
        restore = server.diagnostic_asset("restore")
        commit = "b" * 40
        manifest = {"commit": commit, "repository": self.plan["repository"],
                    "environment": {**self.plan["environments"][1], "appPort": 3000}, "data": ["db", "redis"]}
        fresh = self.app + "-restore"
        target = fresh + "-development"
        with patch.object(server, "diagnostic_asset", return_value=restore), patch.object(
                restore, "unpack", return_value=contextlib.nullcontext((server.STATE, manifest))), patch.object(
                server, "INPUT", None, create=True), patch.object(
                server, "github_source", return_value=contextlib.nullcontext((commit, None))) as gh:
            original = subprocess.run
            def runner(args, **kwargs):
                if args[0] != "bash":
                    return original(args, **kwargs)
                self.assertTrue(server.blocked_path(target).exists())
                self.assertEqual(server.lifecycle_state(target)["state"], "restoring")
                self.assertEqual(args[-6:], [commit, "", "1", "1", "0", "restore"])
                return subprocess.CompletedProcess(args, 0)
            with patch.object(server.subprocess, "run", side_effect=runner):
                self.assertEqual(self.owner("restore-import", app=fresh, confirmation=target,
                                            domain="recover.example.com", hostPort=13180), 0)
            self.assertEqual(gh.call_args.kwargs["pinned_commit"], commit)
        self.assertFalse(server.blocked_path(target).exists())
        recovery = next(entry["plan"] for entry in self.owner("list") if entry["plan"]["app"] == fresh)
        self.assertEqual([env["name"] for env in recovery["environments"]], ["development"])

    def test_real_ed25519_key_matches_openssh(self):
        key = Path(self.temporary.name) / "key"
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True)
        public = " ".join(key.with_suffix(".pub").read_text().split()[:2])
        self.assertEqual(len(server.key_id(public)), 64)
        with self.assertRaises(server.Denied):
            server.key_id(public + '\n')



class MonitorMetricsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        metrics_spec = importlib.util.spec_from_file_location(
            "team_monitor", Path(__file__).with_name("team-monitor.py"))
        cls.metrics = importlib.util.module_from_spec(metrics_spec)
        metrics_spec.loader.exec_module(cls.metrics)

    def test_cpu_sample_and_shared_filesystem(self):
        self.assertEqual(self.metrics.cpu_percent((100, 50), (300, 100)), 75)
        self.assertIsNone(self.metrics.cpu_percent((100, 50), (100, 50)))
        with tempfile.TemporaryDirectory() as tmp:
            one, = self.metrics.filesystems([("System", tmp), ("Docker", tmp)])
            self.assertEqual(one["labels"], ["System", "Docker"])
            self.assertGreater(one["total"], 0)

    def test_only_reports_owned_container_stats(self):
        live = "a" * 64
        other = "b" * 64
        listings = (f"{live}\tsample-db\trunning\tUp 2 minutes\tsample-development\tdb\n"
                    f"{other}\tother-db\trunning\tUp 2 minutes\tother-development\tdb")
        stats = json.dumps({"Container": live, "CPUPerc": "3.4%", "MemUsage": "128MiB / 4GiB"})
        with patch.object(self.metrics, "run", side_effect=[listings, stats]) as docker:
            rows = self.metrics.containers({"sample-development"})
            self.assertEqual([row["name"] for row in rows], ["sample-db"])
            self.assertEqual(rows[0]["memory"], "128MiB / 4GiB")
            self.assertIn(live, docker.call_args.args)
            self.assertNotIn(other, docker.call_args.args)

    def test_measures_only_matching_local_volume_path(self):
        name = "sample-development_pgdata"
        expected = {name: ("sample-development", "PostgreSQL", "pgdata")}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data = root / "volumes" / name / "_data"
            data.mkdir(parents=True)
            (data / "sample.dat").write_bytes(b"x" * 8192)
            volume = {"Name": name, "Driver": "local", "Mountpoint": str(data),
                      "Labels": {"com.docker.compose.project": "sample-development",
                                 "com.docker.compose.volume": "pgdata"}}
            import time
            deadline = time.monotonic() + 5
            row = self.metrics.measure_volume(volume, expected, root, deadline)
            self.assertEqual(row["service"], "PostgreSQL")
            self.assertGreaterEqual(row["bytes"], 8192)
            volume["Mountpoint"] = str(root)
            row = self.metrics.measure_volume(volume, expected, root, deadline)
            self.assertIsNone(row["bytes"])
            volume["Labels"]["com.docker.compose.project"] = "other-development"
            self.assertIsNone(self.metrics.measure_volume(volume, expected, root, deadline))



class SecurityChecksTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("team_security", Path(__file__).with_name("team-security.py"))
        cls.security = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.security)

    def test_listener_classifies_ipv4_and_ipv6_bindings(self):
        listeners = (
            'tcp LISTEN 0 128 127.0.0.1:6379 0.0.0.0:* users:(("redis",pid=12,fd=1))\n'
            'tcp LISTEN 0 128 [::]:5432 [::]:* users:(("postgres",pid=14,fd=1))\n'
            'tcp LISTEN 0 128 0.0.0.0:2222 0.0.0.0:* users:(("sshd",pid=15,fd=1))\n'
            'udp UNCONN 0 0 10.0.0.5:3029 0.0.0.0:*'
        )
        with patch.object(self.security, "command", return_value=listeners):
            rows = self.security.host_listeners({("tcp", 2222)})
        self.assertEqual([row["level"] for row in rows], ["info", "fail", "info", "info"])
        self.assertIn("private", rows[3]["message"])

    def test_docker_reports_remapped_database_port_and_host_network(self):
        docker_rows = [
            '"/db"\t"bridge"\t' + json.dumps({
                "5432/tcp": [{"HostIp": "0.0.0.0", "HostPort": "25432"}]
            }),
            '"/dns"\t"host"\t{}'
        ]
        with patch.object(self.security, "which", return_value="/usr/bin/docker"), patch.object(
                self.security, "command", side_effect=["a" * 64, "\n".join(docker_rows)]):
            rows = self.security.docker_bindings(set())
        self.assertEqual([row["level"] for row in rows], ["fail", "warn"])
        self.assertIn("PostgreSQL", rows[0]["message"])

    def test_inactive_ufw_and_accept_policy_do_not_confirm_input_filter(self):
        def probe(*args, **kwargs):
            return {"ufw": "Status: inactive", "systemctl": "inactive",
                    "nft": '{"nftables": []}', "iptables": "-P INPUT ACCEPT",
                    "ip6tables": "-P INPUT ACCEPT"}.get(args[0])
        with patch.object(self.security, "which", return_value="/usr/bin/tool"), patch.object(
                self.security, "command", side_effect=probe):
            rows = self.security.firewalls()
        self.assertTrue(any(row["level"] == "warn" and "No active" in row["message"] for row in rows))

    def test_reports_ssh_flags_and_apt_scheduling(self):
        config = ("passwordauthentication no\nkbdinteractiveauthentication no\npubkeyauthentication yes\n"
                  "permitrootlogin prohibit-password\nport 2222")
        with patch.object(self.security, "which", return_value="/usr/sbin/sshd"), patch.object(
                self.security, "command", return_value=config):
            rows, ports = self.security.server_ssh()
        self.assertEqual(ports, {2222})
        self.assertTrue(any(row["level"] == "warn" and "PermitRootLogin" in row["message"] for row in rows))
        apt = 'APT::Periodic::Unattended-Upgrade "1";\nAPT::Periodic::Update-Package-Lists "1";'
        with patch.object(self.security, "which", return_value="/usr/bin/apt-config"), patch.object(
                self.security, "command", side_effect=[apt, "installed", "active"]):
            self.assertEqual(self.security.automatic_updates()[0]["level"], "ok")



class AlertsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("team_alerts", Path(__file__).with_name("team-alerts.py"))
        cls.alerts = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.alerts)

    def setUp(self):
        self.scope = "sample-development"
        self.config = {"bot": "LaunchpadDemoBot", "token": "123456:" + "a" * 32,
                       "pairs": {}, "watches": {}, "chats": {}}
        self.state = {}
        self.scopes = {"host": "VPS disk usage", self.scope: "https://api.example.com/health"}
        self.persist = lambda: None

    def configure(self, operation, request):
        return self.alerts.configure(operation, request, self.config, self.state, self.scopes,
                                     self.persist, None, Path("/missing-launchpad-audit.log"))

    def test_telegram_chat_opt_in_and_approval(self):
        with patch.object(self.alerts, "telegram", return_value={"url": ""}):
            pair = self.configure("pair-start", {"scope": self.scope})
        code = pair["code"]
        candidates = [
            {"update_id": 70, "message": {"date": self.config["pairs"][code]["created"],
              "text": "/start wrong", "chat": {"id": 12, "type": "private", "first_name": "Other"}}},
            {"update_id": 71, "message": {"date": self.config["pairs"][code]["created"],
              "text": "/start@" + self.config["bot"] + " " + code,
              "chat": {"id": -100123, "type": "supergroup", "title": "Development"}}}
        ]
        with patch.object(self.alerts, "telegram", return_value=candidates):
            candidate = self.configure("pair-read", {"code": code})
            self.assertEqual(candidate["id"], "-100123")
            self.assertFalse(self.config["chats"])
            with self.assertRaisesRegex(self.alerts.AlertError, "Verify the paired chat"):
                self.configure("pair-approve", {"code": code, "chat": "12"})
            self.configure("pair-approve", {"code": code, "chat": "-100123"})
        self.assertEqual(self.config["chats"]["-100123"]["scopes"], [self.scope])
        self.assertNotIn(code, self.config["pairs"])

    def test_delivers_only_to_scope_and_deduplicates_until_recovery(self):
        self.config["chats"] = {"10": {"scopes": [self.scope]}, "20": {"scopes": ["host"]}}
        self.state["outbox"] = []
        for time in (1, 2, 3, 4, 5):
            self.alerts.transition(self.config, self.state, "health", self.scope, self.scope, True,
                                   "Down", "Recovered", threshold=3, now=time)
        self.assertEqual(len(self.state["outbox"]), 1)
        self.assertEqual(self.state["outbox"][0]["chats"], ["10"])
        self.alerts.transition(self.config, self.state, "health", self.scope, self.scope, False,
                               "Down", "Recovered", threshold=3, now=6)
        self.assertEqual([item["message"] for item in self.state["outbox"]], ["Down", "Recovered"])
        self.configure("unsubscribe", {"chat": "10", "scope": self.scope})
        with patch.object(self.alerts, "send") as send:
            self.alerts.deliver(self.config, self.state, self.persist)
        send.assert_not_called()

    def test_disk_dwell_and_sender_backoff(self):
        self.config["chats"] = {"10": {"scopes": ["host"]}}
        self.state["outbox"] = []
        for time in (100, 160, 220, 280, 340):
            self.alerts.transition(self.config, self.state, "disk", "/", "host", True, "Full", "Recovered",
                                   minimum_seconds=300, now=time)
        self.assertEqual(self.state["outbox"], [])
        self.alerts.transition(self.config, self.state, "disk", "/", "host", True, "Full", "Recovered",
                               minimum_seconds=300, now=400)
        original = self.state["outbox"][0]
        with patch.object(self.alerts, "send", side_effect=self.alerts.WireError("Rate limited", 429, 90)):
            self.alerts.deliver(self.config, self.state, self.persist)
        self.assertEqual(original["attempts"], 1)
        self.assertGreater(original["next"], 0)
        self.assertEqual(original["chats"], ["10"])

    def test_retry_keeps_recovery_after_failure_for_same_chat(self):
        self.config["chats"] = {"10": {"scopes": [self.scope]}}
        self.state["outbox"] = []
        self.alerts.enqueue(self.config, self.state, self.scope, "Failed")
        self.alerts.enqueue(self.config, self.state, self.scope, "Recovered")
        self.state["outbox"][0]["next"] = 2 ** 40
        with patch.object(self.alerts, "send") as send:
            self.alerts.deliver(self.config, self.state, self.persist)
        send.assert_not_called()

    def test_external_check_accepts_public_dns_only_and_uses_pinned_address(self):
        public = [(0, 0, 0, "", ("8.8.8.8", 443))]
        private = [(0, 0, 0, "", ("10.0.0.7", 443))]
        with patch.object(self.alerts.socket, "getaddrinfo", return_value=private), patch.object(
                self.alerts.subprocess, "run") as curl:
            self.assertFalse(self.alerts.probe("https://app.example.com/health"))
            curl.assert_not_called()
        with patch.object(self.alerts.socket, "getaddrinfo", return_value=public), patch.object(
                self.alerts.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout="200")) as curl:
            self.assertTrue(self.alerts.probe("https://app.example.com/health"))
            self.assertIn("app.example.com:443:8.8.8.8", curl.call_args.args[0])
            self.assertNotIn("--location", curl.call_args.args[0])

    def test_external_watcher_sends_alert_and_recovery_on_timer_ticks(self):
        watch = "watch-123"
        self.config["watches"][watch] = "https://app.example.com/health"
        self.config["chats"] = {"10": {"scopes": [watch]}}
        with patch.object(self.alerts, "probe", side_effect=[False, False, False, False, True]), patch.object(
                self.alerts, "send") as send:
            for _ in range(5):
                self.alerts.tick(self.config, self.state, {}, Path("/"),
                                 Path("/missing-launchpad-audit.log"), self.persist)
        self.assertEqual(send.call_count, 2)
        messages = [call.args[2] for call in send.call_args_list]
        self.assertIn("Health check failed", messages[0])
        self.assertIn("Health check recovered", messages[1])
        self.assertIn("lastCheck", self.state)

    def test_deploy_events_are_scoped_and_processed_once(self):
        self.config["chats"] = {"10": {"scopes": [self.scope]}}
        self.state["outbox"] = []
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "audit.jsonl"
            file.write_text("".join(json.dumps({"operation": "deploy", "target": self.scope, "result": outcome}) + "\n"
                                    for outcome in ("started", "exit 42", "exit 1", "exit 1", "succeeded")))
            self.alerts.recorded_jobs(self.config, self.state, self.scopes, file)
            self.alerts.recorded_jobs(self.config, self.state, self.scopes, file)
        self.assertEqual([item["message"] for item in self.state["outbox"]],
                         ["Deployment failed · " + self.scope, "Deployment recovered · " + self.scope])



class BackupTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.backup = server.diagnostic_asset("backup")

    def test_daily_schedule_uses_selected_timezone(self):
        from datetime import datetime, timezone
        eastern = {"mode": "daily", "zone": "America/New_York", "time": "02:00"}
        self.assertIsNone(self.backup.due_slot(eastern, datetime(2026, 12, 5, 6, tzinfo=timezone.utc)))
        self.assertEqual(self.backup.due_slot(eastern, datetime(2026, 12, 5, 7, tzinfo=timezone.utc)), "2026-12-05")

    def test_s3_verification_checks_uploaded_size_and_hash_and_hides_credentials_from_args(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "backup.age"
            source.write_bytes(b"encrypted fixture")
            settings = {"bucket": "archive-private", "prefix": "app/production", "access": "private-access",
                        "secret": "private-secret", "region": "auto", "endpoint": "https://s3.example.com"}
            digest = self.backup.filesum(source)
            response = json.dumps({"ContentLength": source.stat().st_size, "Metadata": {"launchpad-sha256": digest}})
            with patch.object(self.backup, "execute", side_effect=[b"", response]) as aws:
                uri = self.backup.upload(settings, source, "backup.age", digest)
                self.assertEqual(uri, "s3://archive-private/app/production/backup.age")
                self.assertNotIn("private-secret", repr(aws.call_args_list[0].args))
                self.assertEqual(aws.call_args_list[0].kwargs["env"]["AWS_SECRET_ACCESS_KEY"], "private-secret")
            with patch.object(self.backup, "execute", side_effect=[b"", '{"ContentLength":0}']):
                with self.assertRaisesRegex(self.backup.BackupError, "metadata did not match"):
                    self.backup.upload(settings, source, "backup.age", digest)

    def test_snapshot_captures_the_deployed_commit_and_managed_services(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            directory = root / "app"
            directory.mkdir()
            work = root / "snapshot"
            work.mkdir()
            (directory / ".launchpad-owner").write_text("owner/example\napi.example.com\n13001\n")
            (directory / "app.env").write_text("SECRET=fixture\n")
            (directory / ".app.env.launchpad-values").write_text("parsed env fixture")
            (directory / "compose.yml").write_text(
                "services:\n  app:\n    image: example-development:" + "a" * 40 + "-local\n"
                '    ports:\n      - "127.0.0.1:13001:3000"\n  db:\n    image: postgres\n  redis:\n    image: redis\n')
            def capture(args, message, **kwargs):
                kwargs["output"].write(b"PGDMPfixture" if "pg_dump" in " ".join(args) else b"REDISfixture")
            with patch.object(self.backup, "execute", side_effect=capture), patch.object(
                    self.backup, "available_bytes", return_value=3 * 1024 ** 3):
                snapshot = self.backup.capture(work, "example-development", {"app": "example", "repository": "owner/example"},
                                              {"name": "development"}, directory, root)
            self.assertEqual(snapshot, {"commit": "a" * 40, "data": ["db", "redis"]})
            self.assertIn("postgres.dump", {path.name for path in work.iterdir()})
            self.assertIn("redis.rdb", {path.name for path in work.iterdir()})
            self.assertTrue((work / ".app.env.launchpad-values").is_file())
            self.assertEqual(json.loads((work / "manifest.json").read_text())["environment"]["appPort"], 3000)



class RestoreTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.restore = server.diagnostic_asset("restore")

    def archive(self, extra=()):
        import io
        import tarfile
        stream = io.BytesIO()
        manifest = json.dumps({"format": 1, "files": [], "environment": {"name": "development"},
                               "data": ["db", "redis"]}).encode()
        with tarfile.open(fileobj=stream, mode="w:gz") as tar:
            for name, data in (("manifest.json", manifest), ("postgres.dump", b"PGDMPfixture"),
                               ("redis.rdb", b"REDISfixture"), *extra):
                item = tarfile.TarInfo(name)
                if data is None:
                    item.type = tarfile.SYMTYPE
                    item.linkname = "/etc/passwd"
                    tar.addfile(item)
                else:
                    item.size = len(data)
                    tar.addfile(item, io.BytesIO(data))
        encrypted_size = stream.tell()
        stream.seek(0)
        sha = self.restore.digest(stream)
        stream.seek(0)
        return stream, encrypted_size, sha

    def test_restore_checks_archive_integrity_and_managed_snapshots(self):
        stream, size, sha = self.archive()
        with self.restore.unpack(stream, size, sha) as (folder, manifest):
            self.assertEqual(manifest["data"], ["db", "redis"])
            self.assertEqual((folder / "postgres.dump").read_bytes(), b"PGDMPfixture")
            self.assertEqual((folder / "redis.rdb").read_bytes(), b"REDISfixture")
        stream, size, _ = self.archive()
        with self.assertRaisesRegex(self.restore.RestoreError, "checksum did not match"):
            with self.restore.unpack(stream, size, "0" * 64):
                pass

    def test_restore_rejects_traversal_links_and_duplicate_files(self):
        for extra in (("../escape", b"x"), ("app.env", None), ("postgres.dump", b"PGDMPdifferent")):
            stream, size, sha = self.archive((extra,))
            with self.assertRaisesRegex(self.restore.RestoreError, "unexpected path, duplicate file, or link"):
                with self.restore.unpack(stream, size, sha):
                    pass

    def test_restore_declines_external_db_env_credentials(self):
        with tempfile.TemporaryDirectory() as temporary:
            folder = Path(temporary)
            (folder / "app.env").write_text("DATABASE_URL=postgres://example\n")
            self.restore.prepare_environment(folder, False)
            with self.assertRaisesRegex(self.restore.RestoreError, "external database"):
                self.restore.prepare_environment(folder, True)


if __name__ == "__main__":
    unittest.main()
