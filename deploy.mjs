import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareSsh } from './deploy-ssh.mjs';

const remoteScript = readFileSync(new URL('./deploy-remote.sh', import.meta.url), 'utf8')
  .replace('# __LAUNCHPAD_SERVER_HELPERS__', () => readFileSync(new URL('./server-prerequisites.sh', import.meta.url), 'utf8'));

function run(command, args, options) {
  const result = spawnSync(command, args, options);
  if (result.error) throw new Error(command + ': ' + result.error.message);
  if (result.status !== 0) throw new Error(command + ' failed (' + (result.signal ?? result.status) + '). See the output above.');
  return result.stdout;
}

export function deploy(plan, env, ssh) {
  const sshArgs = prepareSsh(plan, env, ssh, remoteScript);
  const directory = mkdtempSync(join(tmpdir(), 'vps-launchpad-'));
  try {
    const commit = run('gh', ['api', '--hostname', 'github.com', '--method', 'GET',
      'repos/' + plan.repository + '/commits', '-f', 'sha=' + env.branch, '-f', 'per_page=1', '--jq', '.[0].sha'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Could not resolve the selected branch to a Git commit.');
    const archive = join(directory, 'source.tar.gz');
    const output = openSync(archive, 'wx', 0o600);
    try {
      writeSync(output, commit + '\n');
      console.log('Downloading ' + plan.repository + ' at ' + env.branch + ' (' + commit.slice(0, 12) + ') using your GitHub session.');
      run('gh', ['api', '--hostname', 'github.com', 'repos/' + plan.repository + '/tarball/' + commit], {
        stdio: ['ignore', output, 'inherit']
      });
    } finally {
      closeSync(output);
    }
    if (statSync(archive).size <= commit.length + 1) throw new Error('GitHub returned an empty source archive.');

    const input = openSync(archive, 'r');
    try {
      run('ssh', sshArgs, { stdio: [input, 'inherit', 'inherit'] });
    } finally {
      closeSync(input);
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
