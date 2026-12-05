import { env, stdout } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { heading, status, style } from './terminal.mjs';
import { teamCall, teamServers } from './team-ssh.mjs';

const refreshMs = 5_000;
const storageRefreshMs = 60_000;
const serverLabel = ({ vps, ssh }) => ssh.user + '@' + (vps.includes(':') ? '[' + vps + ']' : vps) + ':' + ssh.port;
const printable = value => String(value ?? '—').replace(/[\x00-\x1f\x7f-\x9f]/g, '');

function bytes(value) {
  if (!Number.isFinite(value) || value < 0) return 'unavailable';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return value.toFixed(index ? 1 : 0) + ' ' + units[index];
}

function meter(label, percent, detail) {
  if (!Number.isFinite(percent)) {
    console.log('  ' + label.padEnd(13) + ' unavailable · ' + detail);
    return;
  }
  const clamped = Math.min(100, Math.max(0, percent));
  const filled = Math.round(clamped / 5);
  const color = clamped >= 90 ? '31' : clamped >= 75 ? '33' : '32';
  const bar = style('█'.repeat(filled), color) + style('░'.repeat(20 - filled), '2');
  console.log('  ' + label.padEnd(13) + ' ' + bar + ' ' + clamped.toFixed(1).padStart(5) + '% ' + detail);
}

const percentage = (used, capacity) => capacity > 0 ? 100 * used / capacity : null;
const timestamp = value => {
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toLocaleTimeString([], { timeZoneName: 'short' }) : 'unavailable';
};

export function renderMonitor(server, sample, volumes, volumeTime, watching) {
  heading('Live VPS status', serverLabel(server) + ' · sampled ' + timestamp(sample.time));
  const load = sample.load.map(value => Number(value).toFixed(2)).join(' / ');
  meter('CPU', sample.cpu, sample.cores + ' vCPU · load ' + load + ' (1, 5, 15 min)');
  const ram = sample.memory;
  meter('RAM', percentage(ram.used, ram.total), bytes(ram.used) + ' of ' + bytes(ram.total));
  if (ram.swapTotal) meter('Swap', percentage(ram.swapUsed, ram.swapTotal), bytes(ram.swapUsed) + ' of ' + bytes(ram.swapTotal));
  for (const disk of sample.disks) {
    meter('Disk', percentage(disk.used, disk.used + disk.available),
      bytes(disk.available) + ' available of ' + bytes(disk.total) + ' · ' + disk.labels.join(', '));
  }

  heading('Launchpad containers');
  if (!sample.containers) console.log('  Docker statistics are unavailable.');
  else if (!sample.containers.length) console.log('  No Launchpad containers found on this VPS.');
  for (const item of sample.containers ?? []) {
    console.log('  ' + printable(item.name) + ' · ' + printable(item.status));
    if (item.state === 'running') {
      console.log('    CPU ' + printable(item.cpu) + ' · memory ' + printable(item.memory));
    }
  }

  heading('Managed PostgreSQL and Redis storage',
    'Disk used by the Docker volumes, including database logs and persistence files.');
  if (!volumes) console.log('  Volume statistics are unavailable.');
  else if (!volumes.length) console.log('  No managed PostgreSQL or Redis volumes found.');
  for (const volume of volumes ?? []) {
    console.log('  ' + printable(volume.target) + ' · ' + printable(volume.service) + ' · ' + bytes(volume.bytes));
  }
  if (watching && volumeTime) console.log('  Volume sizes sampled ' + timestamp(volumeTime));
  if (watching) console.log('\n  Refreshes every ' + refreshMs / 1000 + ' seconds after each sample. Press Ctrl+C to exit.');
}

export async function monitorMenu({ pick, closePrompt }) {
  const servers = teamServers();
  if (!servers.length) {
    throw new Error('No team VPS connections saved. Use access → Set up or upgrade a team server first.');
  }
  const labels = servers.map(serverLabel);
  const selected = await pick('VPS', [...labels, 'Back'], labels[0]);
  if (selected === 'Back') return;
  const server = servers[labels.indexOf(selected)];
  const call = (operation, data) => teamCall(server.vps, server.ssh, operation, data, 45_000);
  const identity = call('whoami');
  if (!identity.monitor) throw new Error('Install the latest VPS helper through access → Set up or upgrade a team server.');
  if (!identity.owner) throw new Error('Server Owner access is required to view VPS metrics.');
  const action = await pick('View', ['Live monitor', 'Single snapshot', 'Back'], 'Live monitor');
  if (action === 'Back') return;
  closePrompt();

  const watching = action === 'Live monitor';
  let volumes;
  let volumeTime;
  let nextStorage = 0;
  let stopped = false;
  const stop = () => { stopped = true; };
  if (watching) process.once('SIGINT', stop);
  try {
    do {
      try {
        const includeStorage = Date.now() >= nextStorage;
        const sample = call('monitor', { storage: includeStorage });
        if (includeStorage) {
          volumes = sample.volumes;
          volumeTime = sample.time;
          nextStorage = Date.now() + storageRefreshMs;
        }
        if (watching && stdout.isTTY && env.TERM !== 'dumb') stdout.write('\x1b[2J\x1b[H');
        renderMonitor(server, sample, volumes, volumeTime, watching);
      } catch (error) {
        if (!watching) throw error;
        status('warn', 'Could not refresh this VPS. ' + printable(error.message));
        if (/Server Owner access|SSH key is no longer approved|Permission denied \(publickey\)/i.test(error.message)) break;
      }
      if (watching && !stopped) {
        for (let elapsed = 0; elapsed < refreshMs && !stopped; elapsed += 250) await delay(250);
      }
    } while (watching && !stopped);
  } finally {
    if (watching) process.removeListener('SIGINT', stop);
  }
}
