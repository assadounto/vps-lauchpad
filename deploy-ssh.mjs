import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const enrollScript = readFileSync(new URL('./enroll-remote.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const user = 'launchpad-deploy';
const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const digest = value => createHash('sha256').update(value).digest('hex');

function sshArgs(host, port, username) {
  return ['-o', 'ConnectTimeout=15', '-o', 'ForwardAgent=no', '-p', String(port), '-l', username, '--', host];
}

function keyPath(host, port) {
  return join(homedir(), '.vps-launchpad', 'keys', digest(host + ':' + port).slice(0, 32));
}

function keyFor(host, port) {
  const directory = join(homedir(), '.vps-launchpad', 'keys');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const key = keyPath(host, port);
  if (!existsSync(key)) {
    const result = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'vps-launchpad', '-f', key], {
      stdio: ['ignore', 'inherit', 'inherit']
    });
    if (result.status !== 0) throw new Error('Could not create the local Launchpad SSH key.');
  }
  chmodSync(key, 0o600);
  return key;
}

export function legacyPublicKey(host, port) {
  const key = keyPath(host, port);
  if (!existsSync(key)) return null;
  const result = spawnSync('ssh-keygen', ['-y', '-f', key], { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error('Could not read the legacy SSH public key.');
  return result.stdout.trim().split(/\s+/).slice(0, 2).join(' ');
}

export function savedSshArgs(plan, env) {
  const { port } = plan.ssh;
  const identity = keyPath(plan.vps, port);
  if (!existsSync(identity)) return null;
  return ['-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-i', identity,
    ...sshArgs(plan.vps, port, user), plan.app + '-' + env.name];
}

export function prepareSsh(plan, env, ssh, remoteScript, manageScript, ciPublicKey, adminSocket) {
  const identity = keyFor(plan.vps, ssh.port);
  const project = plan.app + '-' + env.name;
  const settings = [plan.app, env.name, env.domain, env.hostPort, env.appPort ?? plan.appPort, plan.repository].map(quote).join(' ');
  const serviceFlags = [env.postgres, env.redis, env.postgres && env.prisma]
    .map(enabled => enabled ? '1' : '0').join(' ');
  const version = digest([remoteScript, manageScript, settings, serviceFlags, 'management-v1'].join('\n'));
  const args = ['-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-i', identity,
    ...sshArgs(plan.vps, ssh.port, user), project];

  function probe() {
    const result = spawnSync('ssh', args, {
      input: 'probe ' + version + '\n',
      encoding: 'utf8',
      timeout: 20_000
    });
    return result.status === 0 && result.stdout.split(/\r?\n/).includes('launchpad-ready');
  }

  if (ciPublicKey || !probe()) {
    console.log('Registering ' + project + ' on the VPS using ' + ssh.user + '. SSH or sudo may ask for your existing credentials.');
    const key = spawnSync('ssh-keygen', ['-y', '-f', identity], { encoding: 'utf8' });
    if (key.status !== 0) throw new Error('Could not read the Launchpad public key.');
    const publicKey = key.stdout.trim().split(/\s+/).slice(0, 2).join(' ');
    const helper = '#!/usr/bin/env bash\nset -Eeuo pipefail\n'
      + 'IFS= read -r request\n'
      + 'if [[ $request == ' + quote('probe ' + version) + ' ]]; then printf "launchpad-ready\\n"; exit 0; fi\n'
      + 'case "$request" in info|env-format|env-list|env-view|env-merge|env-remove|env-replace|env-source|build-env-list|build-env-view|build-env-merge|build-env-remove|build-env-replace|build-env-source|deploy-log|logs-list|logs-read|port-check|doctor|plan-read) exec bash -c '
      + quote(manageScript) + ' launchpad-manage ' + settings + ' "$request";; esac\n'
      + '[[ $request =~ ^[0-9a-f]{40}$ ]] || exit 1\n'
      + 'read -r tls_email\n'
      + '[[ -z $tls_email || $tls_email =~ ^[a-zA-Z0-9][a-zA-Z0-9.!_+%-]*@[a-zA-Z0-9-]+(\\.[a-zA-Z0-9-]+)+$ ]] || exit 1\n'
      + 'exec bash -c ' + quote(remoteScript) + ' launchpad ' + settings + ' "$request" "$tls_email" ' + serviceFlags + '\n';
    const direct = process.platform === 'win32';
    const sudo = ssh.user === 'root' ? '' : adminSocket || direct ? 'sudo -n -- ' : 'sudo -- ';
    const command = direct ? sudo + 'bash -s' : sudo + 'bash -c '
      + [enrollScript, 'launchpad-enroll', project, publicKey, helper, ciPublicKey ?? ''].map(quote).join(' ');
    const session = direct ? ['-T', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']
      : ['-tt', ...(adminSocket ? ['-S', adminSocket, '-o', 'BatchMode=yes'] : [])];
    const options = direct ? {
      input: 'set -- ' + [project, publicKey, helper, ciPublicKey ?? ''].map(quote).join(' ') + '\n' + enrollScript,
      stdio: ['pipe', 'inherit', 'inherit']
    } : { stdio: 'inherit' };
    const result = spawnSync('ssh', [...session, ...sshArgs(plan.vps, ssh.port, ssh.user), command], options);
    if (result.error) throw new Error('Could not run SSH enrollment: ' + result.error.message);
    if (result.status !== 0) throw new Error('VPS SSH enrollment failed (exit ' + (result.status ?? result.signal) + '). See the SSH output above.');
    if (!probe()) throw new Error('The server did not accept the new deploy key. Check the SSH service and its authorized-key settings.');
  }
  console.log('Connected as ' + user + ' using the saved SSH key.');
  return args;
}
