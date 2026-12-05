import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, chmodSync, closeSync, mkdtempSync, openSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { dnsRecords, inspectDns, isHostname, normalizeHostname, showDns } from './dns.mjs';
import { checkHttps, isTlsEmail } from './deploy.mjs';
import { heading, status } from './terminal.mjs';
import { teamArgs, teamCall, teamServers } from './team-ssh.mjs';
import { cacheEntry } from './team-ui.mjs';

const printable = value => String(value ?? '—').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
const labelFor = ({ vps, ssh }) => ssh.user + '@' + (vps.includes(':') ? '[' + vps + ']' : vps) + ':' + ssh.port;
const localPath = value => value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
const validPath = value => {
  try { return statSync(localPath(value)).isFile(); } catch { return false; }
};

function localCommand(program, args, message, options = {}) {
  const result = spawnSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
  if (result.error?.code === 'ENOENT') throw new Error('Install ' + program + ' on this laptop to continue.');
  if (result.error || result.status !== 0) throw new Error(message);
  return result.stdout;
}

async function digest(file) {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(file)) sha.update(chunk);
  return sha.digest('hex');
}

async function chooseServer(servers, label, pick) {
  const labels = servers.map(labelFor);
  const selected = await pick(label, [...labels, 'Back'], labels[0]);
  if (selected === 'Back') return null;
  const server = servers[labels.indexOf(selected)];
  const identity = teamCall(server.vps, server.ssh, 'whoami');
  if (!identity.restore) throw new Error('Upgrade this VPS helper through access → Set up or upgrade a team server.');
  if (!identity.owner) throw new Error('Server Owner access is required to restore a backup.');
  return server;
}

function downloadVps(server, entry, destination) {
  const output = openSync(destination, 'wx', 0o600);
  try {
    const result = spawnSync('ssh', teamArgs(server.vps, server.ssh), {
      input: JSON.stringify({ operation: 'restore-fetch', target: entry.target, name: entry.name }) + '\n',
      stdio: ['pipe', output, 'inherit'], timeout: 60 * 60_000
    });
    if (result.error || result.status !== 0) throw new Error('Could not download the encrypted backup from the VPS.');
  } finally {
    closeSync(output);
  }
}

function streamRestore(server, file, request) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', teamArgs(server.vps, server.ssh), { stdio: ['pipe', 'pipe', 'inherit'] });
    let last = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      process.stdout.write(chunk);
      last = (last + chunk).slice(-4096);
    });
    child.once('error', reject);
    child.once('close', code => resolve({ code, restored: last.match(/(?:^|\n)Launchpad restored ([0-9a-f]{40})(?=\r?\n|$)/)?.[1] }));
    const contents = async function* () {
      yield JSON.stringify({ ...request, operation: 'restore-import' }) + '\n';
      yield* createReadStream(file);
    };
    pipeline(contents(), child.stdin).catch(error => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') reject(error);
    });
  });
}

export async function restoreMenu({ ask, pick, yes }) {
  const servers = teamServers();
  if (!servers.length) throw new Error('Set up or connect to the destination VPS under vps-launchpad access first.');
  const destination = await chooseServer(servers, 'Restore to which VPS', pick);
  if (!destination) return;

  const fromFile = 'Encrypted backup on this laptop';
  const fromVps = 'Encrypted backup on a saved VPS';
  const fromS3 = 'Encrypted backup in S3-compatible storage';
  const source = await pick('Backup source', [fromFile, fromVps, fromS3, 'Back'], fromFile);
  if (source === 'Back') return;
  const work = mkdtempSync(join(tmpdir(), 'vps-launchpad-restore-'));
  const encrypted = join(work, 'download.tar.gz.age');
  const decrypted = join(work, 'backup.tar.gz');
  let file = encrypted;
  try {
    if (source === fromFile) {
      file = localPath(await ask('Encrypted backup file', '', validPath));
    } else if (source === fromVps) {
      const original = await chooseServer(servers, 'Backup source VPS', pick);
      if (!original) return;
      const entries = teamCall(original.vps, original.ssh, 'restore-sources');
      if (!entries.length) throw new Error('No encrypted local backup is available on this VPS. Choose a file or S3.');
      const labels = entries.map(item => item.target + ' · ' + item.time + ' · ' + item.name);
      const selection = await pick('Backup archive', [...labels, 'Back'], labels[0]);
      if (selection === 'Back') return;
      const entry = entries[labels.indexOf(selection)];
      console.log('  Downloading the encrypted archive…');
      downloadVps(original, entry, encrypted);
      if (await digest(encrypted) !== entry.sha256) throw new Error('Downloaded backup did not match its recorded SHA-256.');
    } else {
      const uri = await ask('S3 backup URI', '', value => /^s3:\/\/[a-z0-9.-]+\/[a-zA-Z0-9_./-]+\.tar\.gz\.age$/.test(value),
        { hint: 'Use the URI from backup status. AWS CLI credentials must already be configured on this laptop.' });
      const provider = await pick('S3 endpoint', ['AWS default endpoint', 'Custom HTTPS endpoint', 'Back'], 'AWS default endpoint');
      if (provider === 'Back') return;
      const args = [];
      if (provider === 'Custom HTTPS endpoint') {
        args.push('--endpoint-url', await ask('HTTPS S3 endpoint', '', value => /^https:\/\/[^\s]+$/.test(value)));
      }
      const region = await ask('S3 signing region', 'us-east-1', value => /^[a-zA-Z0-9-]{2,40}$/.test(value));
      args.push('--region', region);
      console.log('  Downloading the encrypted archive from S3…');
      const awsEnv = { ...process.env, AWS_PAGER: '',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required', AWS_RESPONSE_CHECKSUM_VALIDATION: 'when_required' };
      const object = uri.slice(5);
      const slash = object.indexOf('/');
      const objectInfo = JSON.parse(localCommand('aws', [...args, 's3api', 'head-object', '--output', 'json',
        '--bucket', object.slice(0, slash), '--key', object.slice(slash + 1)],
      'Could not read S3 backup metadata. Check the URI, credentials, and endpoint.',
      { timeout: 60_000, env: awsEnv }));
      const expected = objectInfo.Metadata?.['launchpad-sha256'];
      if (!/^[0-9a-f]{64}$/.test(expected ?? '')) {
        throw new Error('S3 backup is missing Launchpad’s SHA-256 metadata. Download a trusted copy and use the local-file option.');
      }
      localCommand('aws', [...args, 's3', 'cp', uri, encrypted, '--only-show-errors'],
        'Could not download the S3 object. Check the URI, credentials, and endpoint.',
        { timeout: 60 * 60_000, env: awsEnv });
      chmodSync(encrypted, 0o600);
      if (objectInfo.ContentLength !== statSync(encrypted).size || await digest(encrypted) !== expected) {
        throw new Error('The S3 archive did not match its saved size and SHA-256.');
      }
    }

    const key = localPath(await ask('Recovery key file on this laptop', join(homedir(), 'launchpad-backup.agekey'), validPath,
      { hint: 'The private age key stays on this laptop.' }));
    console.log('  Decrypting the archive locally…');
    localCommand('age', ['--decrypt', '--identity', key, '--output', decrypted, file],
      'Could not decrypt the archive with that recovery key.', { timeout: 60 * 60_000 });
    chmodSync(decrypted, 0o600);
    const manifest = JSON.parse(localCommand('tar', ['-xOzf', decrypted, 'manifest.json'],
      'Could not read the backup manifest.', { timeout: 30_000, maxBuffer: 32768 }));
    if (manifest.format !== 1 || typeof manifest.repository !== 'string' || !/^[0-9a-f]{40}$/.test(manifest.commit)
        || !Array.isArray(manifest.data) || !manifest.environment) throw new Error('This is not a supported Launchpad backup.');

    heading('Backup to restore', printable(manifest.target));
    console.log('  Repository    ' + printable(manifest.repository));
    console.log('  Git commit    ' + manifest.commit);
    console.log('  Managed data  ' + (manifest.data.map(value => value === 'db' ? 'PostgreSQL' : printable(value)).join(', ') || 'none'));
    const suggestion = String(manifest.app ?? 'app').slice(0, 31).replace(/-+$/, '') + '-restore';
    const app = await ask('New app name', suggestion, value => /^[a-z0-9][a-z0-9-]{0,39}$/.test(value),
      { hint: 'Launchpad creates a new development environment with its own data volumes.' });
    const domain = normalizeHostname(await ask('New public hostname', '', isHostname));
    const hostPort = Number(await ask('VPS loopback port', '13002', value => /^\d{4,5}$/.test(value)
      && Number(value) >= 1024 && Number(value) <= 65535));
    const includeEnv = await yes('Copy saved app and build environment variables', 'n',
      'Only enable this if the saved credentials and integrations are safe to use on the recovery environment.');
    for (;;) {
      const [record] = dnsRecords({ vps: destination.vps, environments: [{ domain }] });
      const result = await inspectDns(record, destination.vps);
      status(result.state === 'verified' ? 'ok' : 'warn', result.message);
      if (result.state === 'verified') break;
      showDns([record]);
      if (result.state === 'mismatch' && await yes('I verified that my DNS proxy points to this VPS', 'n')) break;
      if (!(await yes('Check the new hostname again', 'n'))) return;
    }

    let tlsEmail = '';
    if (await yes('Authorize a Let’s Encrypt certificate for this hostname if Nginx needs one', 'n',
      'Review the subscriber agreement at https://letsencrypt.org/repository/.')) {
      tlsEmail = await ask('Certificate contact email', '', isTlsEmail);
    }
    const target = app + '-development';
    const confirmation = await ask('Type ' + target + ' to start the restore, or :cancel', '',
      value => value === target || value === ':cancel');
    if (confirmation === ':cancel') return;
    const githubToken = localCommand('gh', ['auth', 'token', '--hostname', 'github.com'],
      'Connect GitHub first with vps-launchpad login.', { timeout: 15_000 }).trim();
    if (!/^[A-Za-z0-9_-]{16,512}$/.test(githubToken)) throw new Error('Could not read your GitHub session.');
    console.log('  Uploading the checked archive to ' + labelFor(destination) + '…');
    const result = await streamRestore(destination, decrypted, {
      app, domain, hostPort, includeEnv, tlsEmail, confirmation, githubToken,
      bytes: statSync(decrypted).size, sha256: await digest(decrypted)
    });
    if (result.code !== 0 || result.restored !== manifest.commit) {
      throw new Error('The restore did not complete. Review the VPS output above.');
    }
    const entry = teamCall(destination.vps, destination.ssh, 'list').find(item => item.plan.app === app);
    if (!entry) throw new Error('The release started, but its saved project could not be synced.');
    cacheEntry({ releases: { development: { commit: result.restored, status: 'restored', date: new Date().toISOString() } } }, entry, destination);
    status('ok', target + ' restored at commit ' + result.restored.slice(0, 12) + '.');
    await checkHttps(domain, manifest.environment.healthPath ?? '/health');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
