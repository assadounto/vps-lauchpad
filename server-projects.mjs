import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { isHostname } from './dns.mjs';

const serverScript = readFileSync(new URL('./server-projects.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const digest = value => createHash('sha256').update(value).digest('hex');

export function sharedPlan(plan) {
  return {
    repository: plan.repository,
    app: plan.app,
    appPort: plan.appPort,
    environments: plan.environments.map(env => ({
      name: env.name, branch: env.branch, domain: env.domain,
      hostPort: env.hostPort, appPort: env.appPort ?? plan.appPort,
      ...(env.dnsAlias ? { dnsAlias: env.dnsAlias } : {}),
      ...(env.healthPath ? { healthPath: env.healthPath } : {}),
      postgres: Boolean(env.postgres), redis: Boolean(env.redis),
      prisma: Boolean(env.prisma), actions: Boolean(env.actions)
    }))
  };
}

export const planRevision = plan => digest(JSON.stringify(sharedPlan(plan)));

export function readSharedPlan(raw, vps, ssh) {
  const value = JSON.parse(raw);
  const port = (input, min = 1) => Number.isInteger(input) && input >= min && input <= 65535;
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(value?.app ?? '') ||
      !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(value.repository ?? '') ||
      !port(value.appPort) || !Array.isArray(value.environments) ||
      !value.environments.length || value.environments.length > 2 ||
      value.environments.some(env => !env || !['production', 'development'].includes(env.name)
        || typeof env.branch !== 'string' || !env.branch || /[\x00-\x20\x7f]/.test(env.branch)
        || typeof env.domain !== 'string' || !isHostname(env.domain)
        || (env.dnsAlias != null && (typeof env.dnsAlias !== 'string' || !isHostname(env.dnsAlias)))
        || (env.healthPath != null && !/^\/(?!\/|.*\.\.)[A-Za-z0-9_./~-]{0,200}$/.test(env.healthPath))
        || !port(env.hostPort, 1024) || !port(env.appPort ?? value.appPort)) ||
      ['name', 'branch', 'domain', 'hostPort'].some(field =>
        new Set(value.environments.map(env => env[field])).size !== value.environments.length)) {
    throw new Error('The VPS returned an invalid Launchpad project.');
  }
  return { ...sharedPlan(value), vps, ssh };
}

export function applySharedPlan(project, raw, vps, ssh) {
  const plan = readSharedPlan(raw, vps, ssh);
  if (project.plan?.repository === plan.repository && project.plan?.vps === vps) {
    plan.tlsEmails = project.plan.tlsEmails;
  }
  project.plan = plan;
  project.ready = true;
  project.answers = {
    repository: plan.repository, app: plan.app, appPort: plan.appPort, vps,
    'ssh.user': ssh.user, 'ssh.port': ssh.port
  };
  for (const env of plan.environments) {
    for (const [key, value] of Object.entries(env)) {
      if (key !== 'name') project.answers[env.name + '.' + key] = value;
    }
  }
  project.shared = { ...project.shared, revision: digest(raw), baseline: planRevision(plan) };
  delete project.defaults;
}

export async function withServerAdmin(vps, ssh, action) {
  if ((!isIP(vps) && !isHostname(vps)) || !/^[a-z_][a-z0-9_-]{0,31}$/i.test(ssh.user) ||
      !Number.isInteger(ssh.port) || ssh.port < 1 || ssh.port > 65535) {
    throw new Error('Invalid VPS SSH settings.');
  }
  const useMultiplexing = process.platform !== 'win32';
  const dir = useMultiplexing ? mkdtempSync(join(tmpdir(), 'vps-launchpad-')) : undefined;
  const socket = dir ? join(dir, 'ssh') : undefined;
  const sessionArgs = socket ? ['-S', socket, '-o', 'BatchMode=yes']
    : ['-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ConnectTimeout=15', '-o', 'ForwardAgent=no'];
  const target = ['-p', String(ssh.port), '-l', ssh.user, '--', vps];
  let opened = false;
  try {
    if (socket) {
      const connect = spawnSync('ssh', ['-M', '-S', socket, '-fN', '-o', 'ConnectTimeout=15',
        '-o', 'ForwardAgent=no', ...target], { stdio: 'inherit' });
      if (connect.error || connect.status !== 0) throw new Error('Unable to open the VPS administrator connection.');
      opened = true;
    }
    const run = (operation, ...args) => {
      const command = (ssh.user === 'root' ? '' : 'sudo -n -- ') + 'bash -c '
        + [serverScript, 'launchpad-projects', operation, ...args].map(quote).join(' ');
      const result = spawnSync('ssh', ['-T', ...sessionArgs, ...target, command], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000
      });
      if (result.error || result.status !== 0) {
        throw new Error(result.stderr?.trim() || 'VPS project operation failed. Use root or an administrator with noninteractive sudo.');
      }
      return result.stdout.trimEnd();
    };
    const installTeam = (script, payload) => {
      const prerequisites = 'set -eu\n'
        + 'if ! command -v python3 >/dev/null || ! command -v sudo >/dev/null || ! command -v git >/dev/null; then\n'
        + '  test -r /etc/os-release && . /etc/os-release\n'
        + '  case "${ID:-}" in ubuntu|debian) ;; *) echo "Install python3, sudo and git on the VPS and retry." >&2; exit 1;; esac\n'
        + '  apt-get update </dev/null >&2\n  DEBIAN_FRONTEND=noninteractive apt-get install -y python3 sudo git </dev/null >&2\nfi\n'
        + 'exec /usr/bin/python3 -I -c "$1"';
      const command = (ssh.user === 'root' ? '' : 'sudo -n -- ') + 'bash -c '
        + [prerequisites, 'launchpad-team-install', script].map(quote).join(' ');
      const result = spawnSync('ssh', ['-T', ...sessionArgs, ...target, command], {
        input: JSON.stringify(payload), encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024
      });
      if (result.error || result.status !== 0) {
        throw new Error(result.stderr?.trim() || result.error?.message || 'Could not install the VPS team helper.');
      }
    };
    return await action(run, socket, installTeam);
  } finally {
    if (opened) spawnSync('ssh', ['-S', socket, '-O', 'exit', ...target], { stdio: 'ignore', timeout: 5000 });
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
