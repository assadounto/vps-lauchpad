import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { heading, status } from './terminal.mjs';
import { teamCall } from './team-ssh.mjs';

const modes = { 'Manual only': 'manual', 'Scheduled daily': 'daily', 'Manual + scheduled': 'both' };
const places = { 'VPS only': 'local', 'S3-compatible storage only': 's3', 'VPS + S3-compatible storage': 'both' };
const choiceFor = (settings, value) => Object.keys(settings).find(name => settings[name] === value);
const printable = value => String(value ?? '—').replace(/[\x00-\x1f\x7f-\x9f]/g, '');

async function recipientKey(ask, pick, yes, existing) {
  const use = 'Paste an existing public age recipient';
  const generate = 'Generate a recovery key on this laptop';
  const choice = await pick('Encryption key', [use, generate, 'Back'], use);
  if (choice === 'Back') return null;
  if (choice === use) {
    return ask('Public age recipient', existing, value => /^age1[023456789acdefghjklmnpqrstuvwxyz]{58}$/.test(value),
      { hint: 'Paste the public age1… value. Keep the AGE-SECRET-KEY… value outside the VPS.' });
  }
  const probe = spawnSync('age-keygen', ['--version'], { encoding: 'utf8' });
  if (probe.error?.code === 'ENOENT') throw new Error('Install age on this laptop to generate a key, or paste an existing public recipient.');
  const path = await ask('Recovery key file on this laptop', join(homedir(), 'launchpad-backup.agekey'),
    value => value.startsWith('/') && !existsSync(value), { hint: 'Choose a new file. Keep a secure copy outside the VPS.' });
  const key = spawnSync('age-keygen', ['-o', path], { encoding: 'utf8', timeout: 15_000 });
  if (key.status !== 0) throw new Error('Could not create the local age recovery key.');
  chmodSync(path, 0o600);
  const recipient = spawnSync('age-keygen', ['-y', path], { encoding: 'utf8', timeout: 15_000 });
  if (recipient.status !== 0) throw new Error('Could not derive the public key from the new recovery key.');
  status('ok', 'Recovery key saved on this laptop at ' + path);
  if (!(await yes('Use this recovery key for backups', 'y'))) return null;
  return recipient.stdout.trim();
}

function show(data) {
  if (!data.settings) {
    status('info', 'Backups are not configured for this environment.');
  } else {
    const { settings } = data;
    console.log('  Mode          ' + choiceFor(modes, settings.mode));
    console.log('  Destination   ' + choiceFor(places, settings.destination));
    if (settings.time) console.log('  Schedule      ' + settings.time + ' · ' + settings.zone);
    if (settings.s3) console.log('  Bucket        s3://' + settings.s3.bucket + '/' + settings.s3.prefix + '/');
    if (data.job) console.log('  Latest job    ' + data.job.status);
  }
  for (const item of (data.history ?? []).slice(0, 10)) {
    console.log('  ' + [item.time, item.status, item.commit?.slice(0, 12),
      item.bytes ? (item.bytes / 1024 ** 2).toFixed(1) + ' MiB' : null].filter(Boolean).join(' · '));
    if (item.path && item.local !== false) console.log('    VPS copy  ' + printable(item.path));
    if (item.remote) console.log('    S3 copy   ' + printable(item.remote));
    if (item.error) status('warn', printable(item.error));
  }
}

export async function backupsMenu({ plan, env, ask, pick, secret, yes, task }) {
  if (!plan.ssh.team) throw new Error('Migrate this project to named access before configuring backups.');
  const identity = teamCall(plan.vps, plan.ssh, 'whoami');
  if (!identity.backup) throw new Error('Install the latest VPS helper through access → Set up or upgrade a team server.');
  if (!identity.owner) throw new Error('Server Owner access is required to manage encrypted backups.');
  const target = plan.app + '-' + env.name;
  const call = (action, values = {}, timeout = 60_000) =>
    teamCall(plan.vps, plan.ssh, 'backup-' + action, { target, ...values }, timeout);

  function queue(action) {
    call(action);
    status('ok', (action === 'retry' ? 'S3 upload retry queued.' : 'Backup queued on the VPS.') +
      ' Run vps-launchpad backup status to check the result.');
  }

  async function configure(data) {
    const existing = data.settings;
    const mode = modes[await pick('Backup mode', [...Object.keys(modes), 'Back'],
      choiceFor(modes, existing?.mode) ?? 'Manual + scheduled')];
    if (!mode) return;
    const destination = places[await pick('Destination', [...Object.keys(places), 'Back'],
      choiceFor(places, existing?.destination) ?? 'VPS only')];
    if (!destination) return;
    const { tools } = call('deps', { destination });
    if (tools.length) {
      if (!(await yes('Install the required VPS tools (' + tools.join(', ') + ')', 'y'))) return;
      console.log('  Installing VPS backup tools…');
      call('deps', { destination, install: true }, 9 * 60_000);
    }
    const recipient = await recipientKey(ask, pick, yes, existing?.recipient);
    if (!recipient) return;
    const settings = { mode, destination, recipient };
    if (mode !== 'manual') {
      settings.time = await ask('Daily backup time (HH:mm)', existing?.time ?? '02:00',
        value => /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value));
      settings.zone = await ask('Timezone', existing?.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC',
        value => /^[A-Za-z0-9_+/-]+$/.test(value));
    }
    if (destination !== 'local') {
      const reuse = existing?.s3 && await yes('Reuse the saved S3 destination and credentials', 'y');
      if (!reuse) {
        const bucket = await ask('Private S3 bucket', existing?.s3?.bucket,
          value => /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value));
        const prefix = await ask('S3 object prefix', existing?.s3?.prefix ?? plan.app + '/' + env.name,
          value => /^[A-Za-z0-9][A-Za-z0-9_./-]{0,199}$/.test(value));
        const region = await ask('S3 region', existing?.s3?.region ?? 'us-east-1',
          value => /^[A-Za-z0-9-]{2,40}$/.test(value));
        const provider = await pick('S3 endpoint', ['AWS default endpoint', 'Custom HTTPS endpoint', 'Back'],
          existing?.s3?.endpoint ? 'Custom HTTPS endpoint' : 'AWS default endpoint');
        if (provider === 'Back') return;
        const endpoint = provider === 'Custom HTTPS endpoint'
          ? await ask('S3 endpoint URL', existing?.s3?.endpoint, value => /^https:\/\/[^\s]+$/.test(value)) : '';
        const access = (await secret('S3 access key ID (hidden, blank cancels)')).trim();
        if (!access) return;
        const key = (await secret('S3 secret access key (hidden, blank cancels)')).trim();
        if (!key) return;
        settings.s3 = { bucket, prefix, region, endpoint, access, secret: key };
      }
    }
    const verified = call('configure', settings, 120_000);
    status('ok', 'Backup settings saved on the VPS.');
    if (verified.verified) console.log('  Verified encrypted test object ' + printable(verified.verified));
    if (data.deployed && await yes('Run the first backup now', 'y')) queue('run');
    else if (!data.deployed) console.log('  Deploy this environment before running the first backup.');
  }

  heading('Encrypted backups', target);
  if (task === 'status') return show(call('status'));
  if (task === 'run' || task === 'retry') return queue(task);
  if (task === 'configure') return await configure(call('status'));
  for (;;) {
    const data = call('status');
    const menu = ['Configure backups', ...(data.settings && data.deployed ? ['Run backup now'] : []),
      ...(data.settings?.s3 && data.history?.[0]?.status === 'upload-failed' ? ['Retry failed S3 upload'] : []),
      'View backup status', 'Back'];
    const action = await pick('Backup action', menu, data.settings ? 'View backup status' : 'Configure backups');
    if (action === 'Back') return;
    if (action === 'Configure backups') await configure(data);
    if (action === 'Run backup now') queue('run');
    if (action === 'Retry failed S3 upload') queue('retry');
    if (action === 'View backup status') show(data);
  }
}
