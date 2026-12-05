"""Regression checks for named-user authorization and the legacy CI handoff."""
import contextlib
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("team_server", Path(__file__).with_name("team-server.py"))
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)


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


if __name__ == "__main__":
    unittest.main()
