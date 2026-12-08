import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { isHostname } from './dns.mjs';

export const validMember = name => /^[a-z_][a-z0-9_-]{0,30}$/.test(name) && !['root', 'launchpad-deploy'].includes(name);
export function defaultMemberName(saved) {
  if (saved && validMember(saved)) return saved;
  try {
    const local = userInfo().username.toLowerCase();
    return validMember(local) ? local : '';
  } catch {
    return '';
  }
}

const state = join(homedir(), '.vps-launchpad');
const serverId = (vps, ssh) => hash(vps + ':' + ssh.port + ':' + ssh.user);
const hostId = (vps, ssh) => hash(vps + ':' + ssh.port);
const hash = value => createHash('sha256').update(value).digest('hex');
const localIdentity = (vps, ssh) => join(state, 'keys', 'member-' + serverId(vps, ssh));
const hostPins = (vps, ssh) => join(state, 'servers', hostId(vps, ssh) + '.known-hosts');
const hostRecord = (vps, ssh) => ssh.port === 22 ? vps : '[' + vps + ']:' + ssh.port;
const defaultPins = join(homedir(), '.ssh', 'known_hosts');
const keyTypes = /^(?:ssh-(?:ed25519|rsa)|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/=]+$/;

function atomic(path, text) {
  const temporary = path + '.' + randomUUID();
  try {
    writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function sshOutput(result, message) {
  if (result.status !== 0 || result.error) {
    const error = new Error(result.stderr?.trim() || result.error?.message || message);
    error.exitStatus = result.status;
    throw error;
  }
  return result.stdout;
}

export function validateConnection(vps, ssh) {
  if ((!isIP(vps) && !isHostname(vps)) || vps.includes('%') || !validMember(ssh.user)
      || !Number.isInteger(ssh.port) || ssh.port < 1 || ssh.port > 65535) {
    throw new Error('Invalid VPS address, port or named user.');
  }
}

export function teamKey(vps, ssh, create = false) {
  validateConnection(vps, ssh);
  const key = localIdentity(vps, ssh);
  if (!existsSync(key)) {
    if (!create) throw new Error('No local key for ' + ssh.user + '. Run setup → Request to join a team.');
    mkdirSync(join(state, 'keys'), { recursive: true, mode: 0o700 });
    sshOutput(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'vps-launchpad-' + ssh.user, '-f', key],
      { encoding: 'utf8' }), 'Could not generate the team SSH key.');
  }
  chmodSync(key, 0o600);
  return key;
}

export function publicTeamKey(vps, ssh, create = false) {
  const file = teamKey(vps, ssh, create) + '.pub';
  if (!existsSync(file)) throw new Error('The public part of the local SSH key is missing.');
  return readFileSync(file, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
}

export function fingerprint(key) {
  return 'SHA256:' + createHash('sha256').update(Buffer.from(key.split(' ')[1], 'base64')).digest('base64').replace(/=+$/, '');
}

function decode(code, prefix) {
  if (!code.startsWith(prefix) || code.length > 16000) throw new Error('Paste the complete ' + prefix + ' code.');
  return JSON.parse(Buffer.from(code.slice(prefix.length), 'base64url').toString('utf8'));
}

const encode = (prefix, data) => prefix + Buffer.from(JSON.stringify(data)).toString('base64url');

export function makeJoinRequest(vps, ssh) {
  const key = publicTeamKey(vps, ssh, true);
  return { code: encode('LPJOIN1.', { vps, user: ssh.user, port: ssh.port, key }), fingerprint: fingerprint(key) };
}

export function readJoinRequest(code) {
  const data = decode(code, 'LPJOIN1.');
  validateConnection(data.vps, data);
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]{68}$/.test(data.key)) throw new Error('The request does not contain a valid Ed25519 key.');
  return data;
}

export function verifiedHostKeys(vps, ssh) {
  const path = existsSync(hostPins(vps, ssh)) ? hostPins(vps, ssh) : defaultPins;
  const result = spawnSync('ssh-keygen', ['-F', hostRecord(vps, ssh), '-f', path], { encoding: 'utf8' });
  const lines = sshOutput(result, 'Could not find a verified SSH host key. Connect as administrator first.');
  const resultKeys = lines.split(/\r?\n/).filter(line => line && !/^[#@]/.test(line))
    .map(line => line.split(/\s+/).slice(1, 3).join(' ')).filter(line => keyTypes.test(line));
  if (!resultKeys.length) throw new Error('No supported SSH host keys are pinned for this VPS.');
  return [...new Set(resultKeys)];
}

export function makeApproval(request, keys) {
  return encode('LPAPPROVE1.', { ...request, keys });
}

export function finishApproval(code, confirm) {
  const data = decode(code, 'LPAPPROVE1.');
  validateConnection(data.vps, data);
  if (!Array.isArray(data.keys) || !data.keys.length || data.keys.length > 16
      || data.keys.some(key => !keyTypes.test(key))) throw new Error('The approval has invalid server host keys.');
  const { vps, user, port, key, keys } = data;
  const ssh = { user, port, team: true };
  if (publicTeamKey(vps, ssh) !== key) throw new Error('This approval is for a different local key.');
  return confirm({ vps, ssh, keys });
}

export function pinHost(vps, ssh, keys) {
  mkdirSync(join(state, 'servers'), { recursive: true, mode: 0o700 });
  const path = hostPins(vps, ssh);
  if (existsSync(path) && !keys.some(key => verifiedHostKeys(vps, ssh).includes(key))) {
    throw new Error('The approval conflicts with the host key already trusted on this machine.');
  }
  atomic(path, keys.map(key => hostRecord(vps, ssh) + ' ' + key).join('\n') + '\n');
}

export function saveServer(vps, ssh) {
  mkdirSync(join(state, 'servers'), { recursive: true, mode: 0o700 });
  atomic(join(state, 'servers', serverId(vps, ssh) + '.json'), JSON.stringify({ vps, ssh }));
}

export function teamServers() {
  const directory = join(state, 'servers');
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
    .map(name => JSON.parse(readFileSync(join(directory, name), 'utf8')));
}

export function teamArgs(vps, ssh) {
  const pins = hostPins(vps, ssh);
  return ['-T', '-o', 'ConnectTimeout=15', '-o', 'ForwardAgent=no', '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    ...(existsSync(pins) ? ['-o', 'UserKnownHostsFile=' + pins, '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'UpdateHostKeys=no'] : []),
    '-i', teamKey(vps, ssh), '-p', String(ssh.port), '-l', ssh.user, '--', vps, 'launchpad-team'];
}

export function teamCall(vps, ssh, operation, fields = {}, timeout = 30_000) {
  const result = spawnSync('ssh', teamArgs(vps, ssh), {
    input: JSON.stringify({ ...fields, operation }) + '\n', encoding: 'utf8', timeout,
    maxBuffer: 4 * 1024 * 1024
  });
  return JSON.parse(sshOutput(result, 'Could not complete the named SSH operation.'));
}

export function teamHeader(plan, env, operation) {
  return JSON.stringify({ operation, target: plan.app + '-' + env.name, revision: plan.teamRevision }) + '\n';
}
