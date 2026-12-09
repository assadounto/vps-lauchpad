import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { isHostname, normalizeHostname } from './dns.mjs';
import { teamFiles } from './deploy.mjs';
import { legacyPublicKey } from './deploy-ssh.mjs';
import { applySharedPlan, planRevision, sharedPlan } from './server-projects.mjs';
import { deleteProject, saveProject } from './projects.mjs';
import { removeActions } from './actions.mjs';
import { fingerprint, finishApproval, makeApproval, makeJoinRequest, pinHost, publicTeamKey, readJoinRequest,
  defaultMemberName, saveServer, teamCall, teamServers, validMember, verifiedHostKeys } from './team-ssh.mjs';
import { heading, status } from './terminal.mjs';

const installer = readFileSync(new URL('./team-install.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const serverLabel = ({ vps, ssh }) => ssh.user + '@' + vps + ':' + ssh.port;
const sameServer = (left, right) => left?.vps === right?.vps && left?.ssh?.port === right?.ssh?.port;
const sameProject = (left, right) => left.app === right.app && left.repository === right.repository;
const call = (server, operation, data, timeout) => teamCall(server.vps, server.ssh, operation, data, timeout);
const labelEnv = (entry, env) => entry.plan.app + ' · ' + env.name;
const appTarget = (plan, env) => plan.app + '-' + env.name;
const shortFingerprint = hex => 'SHA256:' + Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '');
const validPort = value => /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535;

export function cacheEntry(project, entry, { vps, ssh }) {
  applySharedPlan(project, JSON.stringify(entry.plan), vps, ssh);
  project.plan.teamRevision = entry.revision;
  project.plan.teamArchived = entry.archived ?? [];
  project.plan.teamPermissions = entry.permissions;
  project.shared.revision = entry.revision;
  // Named access is authorized on the VPS, including imported projects.
  delete project.shared.imported;
  delete project.pendingTeamPublish;
  saveProject(project);
  return project;
}

export function refreshTeamProject(project) {
  const plan = project.plan;
  const entry = call(plan, 'list').find(item => sameProject(item.plan, plan));
  if (!entry) throw new Error('No active environments are available to this account. Check access or restore an archived environment.');
  return cacheEntry(project, entry, plan);
}

export function canTeam(plan, env, ability) {
  if (!plan.ssh.team) return true;
  const permission = plan.teamPermissions?.[env.name];
  if (!permission) return false;
  if (permission.role === 'owner') return true;
  if (ability === 'edit') return permission.role === 'maintainer';
  if (ability === 'deploy') return ['deployer', 'maintainer'].includes(permission.role);
  return permission.extras.includes(ability);
}

export function saveTeamEnvironment(project, env) {
  const plan = project.plan;
  call(plan, 'save', {
    target: appTarget(plan, env), revision: plan.teamRevision,
    environment: sharedPlan({ ...plan, environments: [env] }).environments[0]
  });
  refreshTeamProject(project);
}

export function addTeamEnvironment(project, env) {
  const plan = project.plan;
  call(plan, 'add-environment', {
    target: appTarget(plan, env), revision: plan.teamRevision,
    environment: sharedPlan({ ...plan, environments: [env] }).environments[0]
  });
  refreshTeamProject(project);
}

export async function teamMenu({ ask, pick, yes, adminSession, projects, setup }) {
  const bootstrap = 'Set up or upgrade a team server';
  const request = 'Request to join a team';
  const finish = 'Finish joining with an approval code';
  const open = 'Open a saved team server';
  const servers = teamServers();
  const options = setup ? [bootstrap, request, finish, open, 'Back'] : [open, bootstrap, request, finish, 'Back'];
  const choice = await pick('Team access', options, options[0]);
  if (choice === 'Back') return;

  async function connection(defaults = {}) {
    const vps = normalizeHostname(await ask('VPS address', defaults.vps,
      value => (isIP(value) && !value.includes('%')) || isHostname(value)));
    const port = Number(await ask('SSH port', String(defaults.ssh?.port ?? 22), validPort));
    return { vps, port };
  }

  async function memberConnection() {
    const { vps, port } = await connection();
    const user = await ask('Your Launchpad username', defaultMemberName(), validMember);
    return { vps, ssh: { user, port, team: true } };
  }

  if (choice === request) {
    const { vps, ssh } = await memberConnection();
    const data = makeJoinRequest(vps, ssh);
    console.log('Send your server owner this join request and confirm your key fingerprint directly.');
    console.log(data.code);
    console.log('Your SSH key fingerprint ' + data.fingerprint);
    return;
  }

  const sync = server => syncTeamProject(server, pick, projects);

  if (choice === finish) {
    const code = await ask('Approval code from your server owner', '', value => value.startsWith('LPAPPROVE1.'));
    const approved = finishApproval(code, value => value);
    const { vps, ssh, keys } = approved;
    console.log('  Server ' + serverLabel(approved));
    keys.forEach(key => console.log('  Server key ' + fingerprint(key)));
    if (!(await yes('Trust the server keys sent by your owner', 'n',
      'Confirm one of these fingerprints directly with the owner.'))) return;
    pinHost(vps, ssh, keys);
    const identity = call(approved, 'whoami');
    if (identity.user !== ssh.user) throw new Error('The VPS reported a different SSH identity.');
    saveServer(vps, ssh);
    status('ok', 'SSH authenticated as ' + identity.user + '.');
    await sync(approved);
    return;
  }

  async function publish(server) {
    const local = projects.filter(item => item.ready && sameServer(item.plan, server) && !item.plan.ssh.team);
    if (!local.length) {
      console.log('No local legacy projects for this server. Use setup to create a new project.');
      return;
    }
    const labels = local.map(item => item.plan.app + ' · ' + item.plan.repository + ' · ' + item.id.slice(0, 8));
    const selected = await pick('Project to migrate', [...labels, 'Back'], labels[0]);
    if (selected === 'Back') return;
    const item = local[labels.indexOf(selected)];
    const existing = call(server, 'list').find(entry => entry.plan.app === item.plan.app);
    if (existing && !sameProject(existing.plan, item.plan)) throw new Error('That app belongs to another repository.');
    if (!(await yes('Use named access for ' + item.plan.app, 'n', existing
      ? 'Launchpad will use the current VPS plan. Review any local-only edits first.'
      : 'Launchpad will publish the saved local plan. The next deployment applies any settings that differ from the live app.'))) return;
    call(server, 'publish', { revision: existing?.revision ?? 'none', plan: sharedPlan(existing?.plan ?? item.plan) });
    const updated = call(server, 'list').find(entry => sameProject(entry.plan, item.plan));
    cacheEntry(item, updated, server);
    status('ok', 'Project migrated. Verify a named deployment before retiring old personal SSH keys.');
  }

  let selectedServer;
  if (choice === bootstrap) {
    const defaults = projects.find(item => item.plan?.vps)?.plan;
    const { vps, port } = await connection(defaults);
    const names = new Set(servers.filter(server => sameServer(server, { vps, ssh: { port } }))
      .map(server => server.ssh.user));
    const saved = defaults?.ssh?.team && sameServer(defaults, { vps, ssh: { port } })
      ? defaults.ssh.user : names.size === 1 ? [...names][0] : undefined;
    const user = await ask('Your personal Launchpad username', defaultMemberName(saved), validMember);
    const admin = await ask('Current VPS administrator', defaults?.ssh?.team ? 'root' : defaults?.ssh?.user ?? 'root',
      value => /^[a-z_][a-z0-9_-]{0,31}$/i.test(value));
    const ssh = { user, port, team: true };
    selectedServer = await initializeTeamOwner(vps, ssh, admin, adminSession);
  } else {
    if (!servers.length) {
      console.log('No team server is saved. Set up a server or finish joining one first.');
      return;
    }
    const labels = servers.map(serverLabel);
    const chosen = await pick('Server', [...labels, 'Back'], labels[0]);
    if (chosen === 'Back') return;
    selectedServer = servers[labels.indexOf(chosen)];
  }

  const server = selectedServer;
  const me = call(server, 'whoami');
  if (!me.owner) {
    await sync(server);
    return;
  }

  async function grant(user, revoke = false) {
    const entries = call(server, 'list');
    const targets = entries.flatMap(entry => entry.plan.environments.map(env => ({
      target: appTarget(entry.plan, env), label: labelEnv(entry, env), branch: env.branch
    })));
    if (!targets.length) {
      console.log('Publish a project before assigning an environment.');
      return;
    }
    const selected = await pick('Environment', [...targets.map(item => item.label), 'Back'], targets[0].label);
    if (selected === 'Back') return;
    const { target, branch } = targets.find(item => item.label === selected);
    if (revoke) {
      if (await yes('Revoke ' + user + ' on ' + selected, 'n')) call(server, 'ungrant', { user, target });
      return;
    }
    const role = await pick('Role', ['viewer', 'deployer', 'maintainer'], 'deployer');
    const extras = [];
    for (const capability of ['logs', 'secrets', 'actions']) {
      if (await yes('Allow ' + capability, 'n')) extras.push(capability);
    }
    const branches = role === 'maintainer'
      ? (await ask('Additional branches they can assign, comma-separated', '-', value =>
        value === '-' || value.split(',').every(item => /^[A-Za-z0-9_./-]+$/.test(item.trim())),
      { hint: 'The assigned branch is ' + branch + '. Enter keeps branch selection as it is.' }))
        .split(',').map(item => item.trim()).filter(item => item !== '-')
      : [];
    call(server, 'grant', { user, target, role, extras, branches: [branch, ...branches] });
    status('ok', user + ' · ' + selected + ' · ' + role);
  }

  async function lifecycle() {
    if (me.lifecycle !== 1) {
      console.log('Upgrade the VPS helper first through Access → Set up or upgrade a team server.');
      return;
    }
    const entries = call(server, 'lifecycle-list');
    if (!entries.length) {
      console.log('No migrated projects. Migrate a saved project first.');
      return;
    }
    const labels = entries.map(entry => entry.plan.app + ' · ' + entry.plan.repository);
    const choice = await pick('Project', [...labels, 'Back'], 'Back');
    if (choice === 'Back') return;
    const entry = entries[labels.indexOf(choice)];
    const plan = { ...entry.plan, vps: server.vps, ssh: server.ssh };
    const environments = Object.entries(entry.statuses);
    const scopes = environments.map(([name, state]) => name + ' · ' + state);
    if (environments.length > 1 && environments.length === plan.environments.length) scopes.push('Entire project');
    const scope = await pick('Scope', [...scopes, 'Back'], 'Back');
    if (scope === 'Back') return;
    const name = scope === 'Entire project' ? 'all' : environments[scopes.indexOf(scope)][0];
    const selected = plan.environments.filter(env => name === 'all' || name === env.name);
    const states = selected.map(env => entry.statuses[env.name]);
    const actions = [];
    if (!states.includes('deleting') && !states.every(state => state === 'archived')) actions.push('Archive');
    if (states.every(state => state === 'archived')) actions.push('Restore archived settings');
    actions.push('Permanently delete', 'Back');
    const action = await pick('Action', actions, 'Back');
    if (action === 'Back') return;
    const operation = action === 'Archive' ? 'archive' : action === 'Permanently delete' ? 'delete' : 'restore';
    const label = name === 'all' ? plan.app : plan.app + '/' + name;
    let backup = false;
    let confirmation;
    let cleanup = false;
    if (operation === 'delete') {
      console.log('  This stops the selected deployment and deletes its VPS files, env values, managed volumes, routes and keys.');
      backup = await yes('Keep a root-only backup on the VPS', 'y');
      cleanup = await yes('Also remove Launchpad’s GitHub workflow and environment secrets', 'n',
        'Requires GitHub repository permissions. Your source code and DNS stay in place.');
      confirmation = await ask('Type ' + label + ' to permanently delete, or type cancel', '',
        value => value === label || value === 'cancel');
      if (confirmation === 'cancel' && confirmation !== label) return;
    } else {
      const hint = operation === 'archive'
        ? 'Stops the selected deployment and blocks push-to-deploy. Runtime files and managed volumes are kept.'
        : 'Restores access and the saved settings. Run deploy to start the app again.';
      if (!(await yes(action + ' for ' + label, 'n', hint))) return;
    }
    console.log('  Updating ' + label + ' on the VPS. Backups and container shutdown can take a few minutes.');
    const result = call(server, operation, { app: plan.app, environment: name, revision: entry.revision, confirmation, backup }, 30 * 60_000);
    if (operation === 'delete') {
      const remaining = call(server, 'list').find(entry => sameProject(entry.plan, plan));
      for (const item of projects.filter(item => sameServer(item.plan, server) && sameProject(item.plan, plan))) {
        if (!item.plan.ssh.team || item.plan.ssh.user !== server.ssh.user) continue;
        for (const env of selected) {
          delete item.releases?.[env.name];
          delete item.actions?.[env.name];
        }
        if (remaining) cacheEntry(item, remaining, server);
        else deleteProject(item.id);
      }
    }
    status('ok', label + ' · ' + ({ delete: 'deleted', archive: 'archived', restore: 'ready to deploy' })[operation]);
    for (const path of result.backups) console.log('  VPS backup ' + path);
    if (cleanup) {
      for (const env of selected) {
        try {
          removeActions(plan, env);
          status('ok', 'Removed Launchpad GitHub settings for ' + env.name + '.');
        } catch (error) {
          status('warn', 'GitHub cleanup for ' + env.name + ' is pending. ' + error.message);
          process.exitCode = 1;
        }
      }
    }
  }

  for (;;) {
    heading('Team server', serverLabel(server));
    const options = ['Sync a project', 'Migrate a saved project', 'Approve a join request',
      'List members', 'Grant project access', 'Revoke environment access', 'Revoke a device key',
      'Remove member', 'View access audit', 'Archive, restore or delete a project', 'Retire this laptop’s legacy key', 'Retire legacy personal deploy keys', 'Back'];
    const action = await pick('Action', options, 'Back');
    if (action === 'Back') return;
    if (action === 'Archive, restore or delete a project') {
      await lifecycle();
      continue;
    }
    if (action === 'Sync a project') {
      await sync(server);
      continue;
    }
    if (action === 'Migrate a saved project') {
      await publish(server);
      continue;
    }
    if (action === 'Approve a join request') {
      const request = readJoinRequest(await ask('Join request', '', value => value.startsWith('LPJOIN1.')));
      if (request.vps !== server.vps || request.port !== server.ssh.port) {
        console.log('This request is for another VPS address or port.');
        continue;
      }
      const keys = verifiedHostKeys(server.vps, server.ssh);
      console.log('  ' + request.user + ' · ' + fingerprint(request.key));
      if (!(await yes('Approve this verified key for ' + request.user, 'n',
        'Confirm the key fingerprint directly with the intended teammate.'))) continue;
      call(server, 'approve', { user: request.user, key: request.key });
      if (await yes('Grant access to a project environment now', 'y')) await grant(request.user);
      console.log('Send ' + request.user + ' this approval code and confirm the server fingerprint directly.');
      console.log(makeApproval(request, keys));
      keys.forEach(key => console.log('  Server key ' + fingerprint(key)));
      continue;
    }
    if (action === 'View access audit') {
      const rows = call(server, 'audit');
      if (!rows.length) console.log('No audit entries yet.');
      for (const row of rows) console.log([row.time, row.actor, row.operation, row.target, row.commit,
        row.result, row.fields?.join(', ')].filter(Boolean).join(' · '));
      continue;
    }
    if (action === 'Retire this laptop’s legacy key') {
      const key = legacyPublicKey(server.vps, server.ssh.port);
      if (!key) {
        console.log('No legacy key found for this VPS on this laptop.');
        continue;
      }
      if (await yes('Retire this laptop’s legacy key', 'n',
        'Verify that named access works for the projects you manage on this machine.')) {
        call(server, 'retire-device', { key });
        status('ok', 'This laptop’s legacy key retired.');
      }
      continue;
    }
    if (action === 'Retire legacy personal deploy keys') {
      if (await yes('Retire legacy personal deployment keys on this VPS', 'n',
        'Verify that you have migrated and tested each personal deployment. GitHub Actions keys are kept.')) {
        call(server, 'retire-legacy');
        status('ok', 'Legacy personal deploy keys retired.');
      }
      continue;
    }
    const members = call(server, 'members');
    const names = Object.keys(members).filter(name => Object.keys(members[name].keys).length);
    if (action === 'List members') {
      for (const name of names) {
        const member = members[name];
        const grants = Object.entries(member.grants).map(([target, access]) => target + ' ' + access.role);
        console.log('  ' + name + ' · ' + (member.owner ? 'Server Owner' : grants.join(', ') || 'No environment access')
          + ' · ' + Object.keys(member.keys).length + ' device key(s)');
      }
      continue;
    }
    const user = await pick('Member', [...names, 'Back'], 'Back');
    if (user === 'Back') continue;
    if (action === 'Grant project access' || action === 'Revoke environment access') {
      await grant(user, action === 'Revoke environment access');
    } else if (action === 'Remove member') {
      if (await yes('Remove ' + user + ' from this VPS', 'n')) {
        call(server, 'remove', { user });
        status('ok', 'Access revoked for ' + user + '.');
      }
    } else {
      const keys = Object.keys(members[user].keys);
      const labels = keys.map(shortFingerprint);
      const key = await pick('Device fingerprint', [...labels, 'Back'], 'Back');
      if (key !== 'Back' && await yes('Revoke this device key', 'n')) {
        call(server, 'revoke-key', { user, fingerprint: keys[labels.indexOf(key)] });
        status('ok', 'Device key revoked.');
      }
    }
  }
}

export async function syncTeamProject(server, pick, projects) {
  const entries = call(server, 'list');
  if (!entries.length) {
    console.log('No projects available. Ask the owner to grant access to an environment or publish a project.');
    return;
  }
  const labels = entries.map(({ plan }) =>
    plan.app + ' · ' + plan.repository + ' · ' + plan.environments.map(env => env.name).join(', '));
  const all = 'Sync all available projects';
  const selected = await pick('Project to sync', [...(entries.length > 1 ? [all] : []), ...labels, 'Back'],
    entries.length > 1 ? all : labels[0]);
  if (selected === 'Back') return;
  const chosen = selected === all ? entries : [entries[labels.indexOf(selected)]];
  for (const entry of chosen) {
    const matching = projects.filter(item => sameServer(item.plan, server) && sameProject(item.plan, entry.plan));
    const named = matching.find(item => item.plan.ssh.team && item.plan.ssh.user === server.ssh.user);
    const legacy = entry.plan.environments.every(env => entry.permissions?.[env.name]?.role === 'owner')
      ? matching.find(item => !item.plan.ssh.team) : undefined;
    cacheEntry(named ?? legacy ?? { releases: {} }, entry, server);
  }
  status('ok', 'Synced ' + chosen.length + ' project(s) as ' + server.ssh.user + '. Run vps-launchpad deploy or setup.');
}

export async function chooseTeamServer(vps, pick, port) {
  const saved = teamServers().filter(server => server.vps === vps && (port === undefined || server.ssh.port === port));
  if (!saved.length) return null;
  if (port !== undefined && saved.length === 1) return saved[0];
  const labels = saved.map(serverLabel);
  const selected = await pick('Connection for this project', [...labels, 'Use legacy administrator setup'], labels[0]);
  return saved[labels.indexOf(selected)] ?? null;
}

export function publishNewTeamProject(project) {
  const plan = project.plan;
  const existing = call(plan, 'list').find(entry => entry.plan.app === plan.app);
  if (existing) {
    if (!sameProject(existing.plan, plan) || planRevision(existing.plan) !== planRevision(plan)) {
      throw new Error('That app already has different shared settings. Use access → Sync a project, or choose a different app name.');
    }
  } else {
    call(plan, 'publish', { plan: sharedPlan(plan), revision: 'none' });
  }
  refreshTeamProject(project);
}

export async function initializeTeamOwner(vps, ssh, admin, adminSession) {
  const key = publicTeamKey(vps, ssh, true);
  await adminSession(vps, { user: admin, port: ssh.port }, (_run, _socket, install) => {
    install(installer, { files: teamFiles, owner: { user: ssh.user, key } });
  });
  const server = { vps, ssh };
  if (!call(server, 'whoami').owner) throw new Error('Could not verify the Server Owner SSH account.');
  saveServer(vps, ssh);
  status('ok', 'SSH verified as ' + ssh.user + ' · Server Owner.');
  return server;
}
