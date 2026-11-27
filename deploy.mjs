import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareSsh, savedSshArgs } from './deploy-ssh.mjs';

const remoteScript = readFileSync(new URL('./deploy-remote.sh', import.meta.url), 'utf8')
  .replace('# __LAUNCHPAD_SERVER_HELPERS__', () => readFileSync(new URL('./server-prerequisites.sh', import.meta.url), 'utf8'))
  .replace('# __LAUNCHPAD_SERVICE_HELPERS__', () => readFileSync(new URL('./deploy-services.sh', import.meta.url), 'utf8'));

const manageScript = readFileSync(new URL('./manage-remote.sh', import.meta.url), 'utf8');

export function enrollManagement(plan, env, ciPublicKey) {
  return prepareSsh(plan, env, plan.ssh, remoteScript, manageScript, ciPublicKey);
}

export function manage(plan, env, operation, payload = '', args = savedSshArgs(plan, env)) {
  if (!args) throw new Error('No saved SSH key for this VPS.');
  const result = spawnSync('ssh', args, {
    input: operation + '\n' + payload,
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 1024 * 1024
  });
  if (result.status !== 0) {
    throw new Error('VPS inspection or env command failed. To install the latest server helper, run deploy or reopen env and enroll.');
  }
  return operation === 'env-view' ? result.stdout : result.stdout.trimEnd();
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

export async function deploy(plan, env, ssh, requestCertificate) {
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

export async function checkHttps(domain) {
  const url = 'https://' + domain + '/health';
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: 'error' });
      await response.body?.cancel();
      if (response.ok) {
        console.log('HTTPS health check passed: ' + url);
        return true;
      }
    } catch {
      // Caddy may still be obtaining the certificate.
    }
    if (attempt < 7) await new Promise(resolve => setTimeout(resolve, 2000));
  }
  console.warn('Container health passed on the VPS. Public HTTPS is still unverified: ' + url
    + '. Check DNS and Caddy on the server.');
  process.exitCode = 1;
  return false;
}
