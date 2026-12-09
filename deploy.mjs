import { spawn, spawnSync } from 'node:child_process';
import { status } from './terminal.mjs';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareSsh, savedSshArgs } from './deploy-ssh.mjs';
import { teamArgs, teamCall, teamHeader } from './team-ssh.mjs';

const portScript = readFileSync(new URL('./vps-ports.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const envSource = readFileSync(new URL('./env-source.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const withPortCheck = script => script.replace('# __LAUNCHPAD_PORT_CHECK__', () => portScript)
  .replace('# __LAUNCHPAD_ENV_SOURCE__', () => envSource);
const serverHelpers = readFileSync(new URL('./server-prerequisites.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const remoteScript = withPortCheck(readFileSync(new URL('./deploy-remote.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n'))
  .replace('# __LAUNCHPAD_SERVER_HELPERS__', () => serverHelpers)
  .replace('# __LAUNCHPAD_RESTORE_HELPERS__', () => readFileSync(new URL('./deploy-restore.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n'))
  .replace('# __LAUNCHPAD_REPLICA_HELPERS__', () => readFileSync(new URL('./deploy-replicas.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n'))
  .replace('# __LAUNCHPAD_SERVICE_HELPERS__', () => readFileSync(new URL('./deploy-services.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n'));

const manageScript = withPortCheck(readFileSync(new URL('./manage-remote.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n'));

export const teamFiles = {
  'deploy-remote.sh': remoteScript,
  'manage-remote.sh': manageScript,
  'lifecycle-remote.sh': readFileSync(new URL('./lifecycle-remote.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    .replace('# __LAUNCHPAD_SERVER_HELPERS__', () => serverHelpers),
  'team-restore.py': readFileSync(new URL('./team-restore.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n'),
  'team-backup.py': readFileSync(new URL('./team-backup.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n'),
  'team-alerts.py': readFileSync(new URL('./team-alerts.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n'),
  'team-security.py': readFileSync(new URL('./team-security.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n'),
  'team-monitor.py': readFileSync(new URL('./team-monitor.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n'),
  'team-server.py': readFileSync(new URL('./team-server.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n'),
  'enroll-remote.sh': readFileSync(new URL('./enroll-remote.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
};

const optionsFor = (plan, env) => plan.ssh.team ? teamArgs(plan.vps, plan.ssh) : savedSshArgs(plan, env);
const headerFor = (plan, env, operation) => plan.ssh.team ? teamHeader(plan, env, operation) : operation + '\n';

export function enrollManagement(plan, env, ciPublicKey, adminSocket) {
  if (plan.ssh.team) {
    if (ciPublicKey) teamCall(plan.vps, plan.ssh, 'ci-key', { target: plan.app + '-' + env.name, key: ciPublicKey });
    return teamArgs(plan.vps, plan.ssh);
  }
  return prepareSsh(plan, env, plan.ssh, remoteScript, manageScript, ciPublicKey, adminSocket);
}

export function manage(plan, env, operation, payload = '', args = optionsFor(plan, env)) {
  if (!args) throw new Error('No saved SSH key for this VPS.');
  const result = spawnSync('ssh', args, {
    input: headerFor(plan, env, operation) + payload,
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 1024 * 1024
  });
  if (result.status !== 0) {
    if (plan.ssh.team) throw new Error(result.stderr?.trim() || result.error?.message || 'Named VPS command failed.');
    throw new Error('VPS inspection or env command failed. To install the latest server helper, run deploy or reopen env and enroll.');
  }
  return operation.endsWith('env-view') ? result.stdout : result.stdout.trimEnd();
}

export function showLogs(plan, env, container, tail, follow, args = optionsFor(plan, env)) {
  if (!args) throw new Error('No saved SSH key for this VPS.');
  if (!/^[a-f0-9]{12,64}$/.test(container) || !Number.isInteger(tail) || tail < 1 || tail > 1000) {
    throw new Error('Invalid container or line count.');
  }
  const request = headerFor(plan, env, 'logs-read') + [container, tail, follow ? 1 : 0].join('\n') + '\n';
  const result = spawnSync('ssh', args, { input: request, stdio: ['pipe', 'inherit', 'inherit'] });
  if (result.error) throw result.error;
  if (result.signal === 'SIGINT' || result.status === 130) return;
  if (result.status !== 0) throw new Error('Unable to read the selected container logs. Check the message above.');
}

function run(command, args, options) {
  const result = spawnSync(command, args, options);
  if (result.error) throw new Error(command + ': ' + result.error.message);
  if (result.status !== 0) {
    const error = new Error(command + ' failed (' + (result.signal ?? result.status) + '). See the output above.');
    error.exitStatus = result.status;
    throw error;
  }
  return result.stdout;
}

const emailWidth = 254;
export function isTlsEmail(value) {
  return typeof value === 'string' && value.length <= emailWidth && /^[a-z0-9][a-z0-9.!_+%-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(value);
}

function streamNamedDeployment(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'inherit'] });
    let lastOutput = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      process.stdout.write(chunk);
      lastOutput = (lastOutput + chunk).slice(-4096);
    });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.once('error', reject);
    child.once('close', (status, signal) => {
      const commit = lastOutput.trimEnd().match(/(?:^|\n)Launchpad release ([0-9a-f]{40})$/)?.[1];
      resolve({ status, signal, commit });
    });
    child.stdin.end(input);
  });
}

async function deployAsMember(plan, env, ssh, requestCertificate) {
  const args = teamArgs(plan.vps, ssh);
  const token = run('gh', ['auth', 'token', '--hostname', 'github.com'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']
  }).trim();
  if (!/^[A-Za-z0-9_-]{16,512}$/.test(token)) throw new Error('Could not obtain your GitHub CLI session.');
  let email = isTlsEmail(plan.tlsEmails?.[env.name]) ? plan.tlsEmails[env.name] : '';
  for (;;) {
    const result = await streamNamedDeployment(args, teamHeader(plan, env, 'deploy') + token + '\n' + email + '\n');
    if (result.status === 0) {
      if (!result.commit) throw new Error('The VPS did not report a deployed commit.');
      return result.commit;
    }
    if (result.status === 42 && !email) {
      email = await requestCertificate();
      if (!email) return null;
      continue;
    }
    const error = new Error('VPS deployment as ' + ssh.user + ' failed (' + (result.status ?? result.signal) + '). See the output above.');
    error.exitStatus = result.status;
    throw error;
  }
}

export async function deploy(plan, env, ssh, requestCertificate) {
  if (ssh.team) return deployAsMember(plan, env, ssh, requestCertificate);
  const sshArgs = prepareSsh(plan, env, ssh, remoteScript, manageScript);
  const directory = mkdtempSync(join(tmpdir(), 'vps-launchpad-'));
  try {
    const commit = run('gh', ['api', '--hostname', 'github.com', '--method', 'GET',
      'repos/' + plan.repository + '/commits', '-f', 'sha=' + env.branch, '-f', 'per_page=1', '--jq', '.[0].sha'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Could not resolve the selected branch to a Git commit.');
    const archive = join(directory, 'source.tar.gz');
    const output = openSync(archive, 'wx', 0o600);
    try {
      const email = isTlsEmail(plan.tlsEmails?.[env.name]) ? plan.tlsEmails[env.name] : '';
      writeSync(output, commit + '\n' + email.padEnd(emailWidth) + '\n');
      console.log('Downloading ' + plan.repository + ' at ' + env.branch + ' (' + commit.slice(0, 12) + ') using your GitHub session.');
      run('gh', ['api', '--hostname', 'github.com', 'repos/' + plan.repository + '/tarball/' + commit], {
        stdio: ['ignore', output, 'inherit']
      });
    } finally {
      closeSync(output);
    }
    if (statSync(archive).size <= commit.length + emailWidth + 2) {
      throw new Error('GitHub returned an empty source archive.');
    }

    function upload() {
      const input = openSync(archive, 'r');
      try {
        run('ssh', sshArgs, { stdio: [input, 'inherit', 'inherit'] });
      } finally {
        closeSync(input);
      }
    }
    try {
      upload();
    } catch (error) {
      if (error.exitStatus !== 42 || isTlsEmail(plan.tlsEmails?.[env.name])) throw error;
      const email = await requestCertificate();
      if (!email) return null;
      if (!isTlsEmail(email)) throw new Error('Invalid certificate contact email.');
      const file = openSync(archive, 'r+');
      try {
        writeSync(file, email.padEnd(emailWidth), commit.length + 1, 'utf8');
      } finally {
        closeSync(file);
      }
      console.log('Continuing the deployment with HTTPS certificate setup.');
      upload();
    }
    return commit;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function checkHttps(domain, path = '/health') {
  const url = 'https://' + domain + path;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: 'error' });
      await response.body?.cancel();
      if (response.ok) {
        status('ok', 'HTTPS health check passed: ' + url);
        return true;
      }
    } catch {
      // Caddy may still be obtaining the certificate.
    }
    if (attempt < 7) await new Promise(resolve => setTimeout(resolve, 2000));
  }
  status('warn', 'Public HTTPS is still unverified: ' + url + '. Check DNS and the VPS proxy.');
  process.exitCode = 1;
  return false;
}
