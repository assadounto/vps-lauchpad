#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { banner, deploymentCheck, diagnostic, heading as section, menuRow, status, style } from './terminal.mjs';
import { isIP } from 'node:net';
import { enableActions } from './actions.mjs';
import { checkDns, dnsRecords, isHostname, normalizeHostname, showDns, inspectDns } from './dns.mjs';
import { checkHttps, deploy, isTlsEmail, enrollManagement, manage, showLogs } from './deploy.mjs';
import { applySharedPlan, planRevision, readSharedPlan, sharedPlan, withServerAdmin } from './server-projects.mjs';
import { deleteProject, listProjects, saveProject } from './projects.mjs';
import { readFileSync, statSync } from 'node:fs';
import { Writable } from 'node:stream';
import { parseEnv } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stdin, stderr, stdout } from 'node:process';
import { addTeamEnvironment, canTeam, chooseTeamServer, initializeTeamOwner, publishNewTeamProject,
  refreshTeamProject, saveTeamEnvironment, syncTeamProject, teamMenu } from './team-ui.mjs';
import { defaultMemberName, teamCall, validMember, verifiedHostKeys } from './team-ssh.mjs';
import { monitorMenu } from './monitor.mjs';
import { securityMenu } from './security.mjs';
import { alertsMenu } from './alerts.mjs';
import { backupsMenu } from './backup.mjs';
import { restoreMenu } from './restore.mjs';
import { createInterface } from 'node:readline/promises';

const args = process.argv.slice(2);
const emailOptions = args.filter(arg => arg.startsWith('--tls-email='));
const tlsEmail = emailOptions[0]?.slice('--tls-email='.length);
const acmeTerms = args.includes('--accept-acme-terms');

const githubHost = 'github.com';

function github(args, options) {
  const result = spawnSync('gh', args, options);
  if (result.error?.code === 'ENOENT') {
    throw new Error('Install GitHub CLI from https://cli.github.com/, then run vps-launchpad login.');
  }
  if (result.error) throw new Error('GitHub CLI could not complete the request: ' + result.error.message);
  return result;
}

function connectGitHub() {
  const status = github(['auth', 'status', '--hostname', githubHost], {
    stdio: 'ignore',
    timeout: 30_000
  });
  if (status.status === 0) return;

  if (!stdin.isTTY) throw new Error('Run vps-launchpad login from an interactive terminal.');
  console.log('Follow the GitHub CLI prompts to sign in through your browser.');
  const login = github(['auth', 'login', '--hostname', githubHost, '--web', '--git-protocol', 'https', '--skip-ssh-key'], {
    stdio: 'inherit'
  });
  if (login.status !== 0) throw new Error('GitHub login did not complete. Run vps-launchpad login to retry.');
}

function githubList(endpoint, filter) {
  const result = github(['api', '--hostname', githubHost, '--paginate', endpoint, '--jq', filter], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 8 * 1024 * 1024,
    timeout: 30_000
  });
  if (result.status !== 0) {
    throw new Error('GitHub request failed. Run vps-launchpad login and confirm access to the repository.');
  }
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

async function wizard(mode, showFiles, securityOnly, alertsTask, backupTask) {
  if (!stdin.isTTY) throw new Error('Run from a terminal, or use --demo.');
  banner(({ setup: 'Project setup', deploy: 'Deploy project', preview: 'Preview setup', info: 'Project info', env: 'App environment variables', logs: 'Container logs', doctor: 'Deployment readiness', scale: 'Scale app replicas', monitor: 'Live VPS monitor', alerts: 'VPS alerts', backup: 'Encrypted backups', restore: 'Restore a backup', access: 'Team access' })[mode]);
  console.log('  Press Enter to accept the value shown in brackets.');
  let hideInput = false;
  const terminal = new Writable({
    write(chunk, encoding, done) {
      if (hideInput) done();
      else stdout.write(chunk, encoding, done);
    }
  });
  terminal.columns = stdout.columns;
  function openPrompt() {
    const input = createInterface({ input: stdin, output: terminal, terminal: true, historySize: 0 });
    input.once('SIGINT', () => {
      input.close();
      console.error('\nStopped.');
      process.exit(130);
    });
    return input;
  }
  let prompt = openPrompt();

  async function secret(label) {
    stdout.write('  ' + label + ': ');
    hideInput = true;
    try {
      return await prompt.question('');
    } finally {
      hideInput = false;
      stdout.write('\n');
    }
  }

  async function pasteEnv(visible = false) {
    console.log('  Paste your .env, then type :done on its own line and press Enter. Input is ' + (visible ? 'visible.' : 'hidden.'));
    hideInput = !visible;
    try {
      return await new Promise(resolve => {
        const lines = [];
        function finish(value) {
          prompt.removeListener('line', onLine);
          prompt.removeListener('close', onClose);
          resolve(value);
        }
        function onClose() { finish(null); }
        function onLine(line) {
          if (line === ':done') finish(lines.length ? lines.join('\n') + '\n' : '');
          else lines.push(line);
        }
        prompt.on('line', onLine);
        prompt.on('close', onClose);
      });
    } finally {
      hideInput = false;
      stdout.write('\n');
    }
  }

  async function ask(label, fallback, validate, { hint, error } = {}) {
    const defaultValue = fallback != null && validate(String(fallback)) ? String(fallback) : '';
    if (hint) console.log('  ' + hint);
    for (;;) {
      const value = (await prompt.question('  ' + style(label, '1') + (defaultValue ? ' ' + style('[' + defaultValue + ']', '36') : '') + ': ')).trim() || defaultValue;
      if (validate(value)) return value;
      status('warn', typeof error === 'function' ? error(value) : error ?? 'Try again with one of the choices above.');
    }
  }

  async function pick(label, choices, preferred, hint) {
    if (!choices.length) throw new Error('No choices for ' + label.toLowerCase() + '. Confirm the repository has a branch with a commit.');
    if (hint) console.log('  ' + hint);
    const pageSize = 10;
    let filter = '';
    let page = Math.max(0, Math.floor(choices.indexOf(preferred) / pageSize));
    for (;;) {
      const matches = choices.filter(choice => choice.toLowerCase().includes(filter));
      const visible = matches.slice(page * pageSize, (page + 1) * pageSize);
      if (!visible.length) console.log('  No matches. Type ! to show all choices.');
      const defaultIndex = Math.max(0, visible.indexOf(preferred));
      visible.forEach((choice, index) => menuRow(index + 1, choice, index === defaultIndex));
      const canNext = (page + 1) * pageSize < matches.length;
      if (choices.length > pageSize || filter) {
        console.log('  ' + (page > 0 ? '< previous · ' : '') + (canNext ? '> next · ' : '') + '/text search · ! show all');
      }
      const value = await ask(label, visible.length ? String(defaultIndex + 1) : '', input =>
        (/^\d+$/.test(input) && Number(input) >= 1 && Number(input) <= visible.length)
          || (input === '<' && page > 0) || (input === '>' && canNext) || input === '!'
          || (input.startsWith('/') && input.slice(1).trim().length > 0),
      { error: 'Choose an option by number, or type /text to search.' });
      if (value === '>') page++;
      else if (value === '<') page--;
      else if (value === '!' || value.startsWith('/')) {
        filter = value === '!' ? '' : value.slice(1).trim().toLowerCase();
        page = 0;
      } else return visible[Number(value) - 1];
    }
  }

  async function reviewDns(plan, environments) {
    const records = dnsRecords({ ...plan, environments });
    showDns(records);
    for (;;) {
      const results = await checkDns(records, plan.vps);
      results.forEach(result => status(result.state === 'verified' ? 'ok' : 'warn', result.message));
      if (results.every(result => result.state === 'verified')) return;
      console.log('  Update the records at your DNS provider. You can save setup while DNS is pending.');
      if (!(await yes('Check DNS again', 'n'))) return;
    }
  }

  const yes = async (label, fallback = 'y', hint) =>
    /^y/i.test(await ask(label + ' (y/n)', fallback, value => /^(y(es)?|n(o)?)$/i.test(value),
      { hint, error: 'Type yes or no.' }));

  const hasCompletedPlan = project => Boolean(project.plan?.repository && project.plan.vps
    && project.plan.app && project.plan.ssh && project.plan.environments?.length);
  const projects = mode === 'preview' ? [] : listProjects();
  const plans = projects.map(item => {
    const name = item.answers.repository ?? item.defaults?.repository ?? 'New project';
    const app = item.answers.app ?? item.defaults?.app;
    const target = item.answers.vps ?? item.defaults?.vps;
    return [name, app, target, item.ready || hasCompletedPlan(item) ? 'ready' : 'resume setup', item.id.slice(0, 8)].filter(Boolean).join(' · ');
  });

  try {
    if (mode === 'doctor') {
      const choice = securityOnly ? 'Server security check' :
        await pick('Check', ['Deployment readiness', 'Server security check', 'Back'], 'Deployment readiness');
      if (choice === 'Back') return;
      if (choice === 'Server security check') return await securityMenu(pick);
    }
    if (['deploy', 'info', 'env', 'logs', 'doctor', 'scale', 'backup'].includes(mode) && !projects.length) {
      throw new Error('No saved projects. Run vps-launchpad setup first.');
    }

    async function adminSession(vps, ssh, action) {
      prompt.close();
      try {
        return await withServerAdmin(vps, ssh, async (run, socket, install) => {
          prompt = openPrompt();
          return action(run, socket, install);
        });
      } finally {
        prompt.close();
        prompt = openPrompt();
      }
    }

    async function removeSavedProject(item) {
      const name = item.plan?.app ?? item.answers.app ?? item.answers.repository ?? 'this project';
      if (await yes('Delete the saved project ' + name, 'n',
        'This removes the local plan from Launchpad. The VPS deployment and GitHub workflow keep running.')) {
        deleteProject(item.id);
        console.log('Saved project removed. You can restore its file from ~/.vps-launchpad/deleted-projects.');
      }
    }

    const openTeamMenu = setup => teamMenu({ ask, pick, yes, adminSession, projects, setup });
    if (mode === 'access') return await openTeamMenu(false);
    if (mode === 'monitor') return await monitorMenu({ pick, closePrompt: () => prompt.close() });
    if (mode === 'alerts') return await alertsMenu({ ask, pick, secret, yes, task: alertsTask });
    if (mode === 'restore') return await restoreMenu({ ask, pick, yes });

    let project = { answers: {}, releases: {} };
    async function publishWithPortCheck() {
      const plan = project.plan;
      const features = teamCall(plan.vps, plan.ssh, 'whoami');
      if (features.suggestPorts) {
        const suggested = teamCall(plan.vps, plan.ssh, 'suggest-ports', { plan: sharedPlan(plan) });
        const changes = plan.environments.filter(env => suggested[env.name] !== env.hostPort);
        if (changes.length) {
          for (const env of changes) {
            console.log(env.name + ' VPS port ' + env.hostPort + ' is unavailable. Suggested port: ' + suggested[env.name]);
          }
          if (!(await yes('Use the suggested free VPS ports', 'y'))) return false;
          for (const env of changes) {
            env.hostPort = suggested[env.name];
            project.answers[env.name + '.hostPort'] = env.hostPort;
          }
          saveProject(project);
        }
      }
      publishNewTeamProject(project);
      return true;
    }
    if (mode === 'setup' || (mode !== 'preview' && projects.length)) {
      section('Saved projects');
      const remove = 'Delete a saved project';
      const connect = 'Connect to an existing Launchpad server as administrator';
      const team = 'Set up or join a team server';
      const choices = mode === 'setup'
        ? [...plans, 'Set up a new project', team, connect, ...(plans.length ? [remove] : [])] : plans;
      const selected = await pick(mode === 'setup' ? 'Open a saved project or start a new one' : 'Select project', choices, plans[0]);
      if (selected === team) return await openTeamMenu(true);
      if (selected === connect) {
        const vps = normalizeHostname(await ask('VPS address', '', value => isIP(value) || isHostname(value)));
        const sshPort = Number(await ask('SSH port', '22',
          value => /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535));
        const saved = await chooseTeamServer(vps, pick, sshPort);
        if (saved) return await syncTeamProject(saved, pick, projects);
        if (await yes('Use a named Launchpad account for this server', 'y',
          'Set up or recover your account once with the VPS administrator login. Future operations use your device key.')) {
          const name = await ask('Your personal Launchpad username', defaultMemberName(), validMember);
          const admin = await ask('VPS administrator', 'root', value => /^[a-z_][a-z0-9_-]{0,31}$/i.test(value));
          const server = await initializeTeamOwner(vps, { user: name, port: sshPort, team: true }, admin, adminSession);
          return await syncTeamProject(server, pick, projects);
        }
        const user = await ask('VPS administrator', 'root', value => /^[a-z_][a-z0-9_-]{0,31}$/i.test(value));
        await adminSession(vps, { user, port: sshPort }, async (run, socket) => {
          const ssh = { user, port: sshPort };
          const entries = run('list').split('\n').filter(Boolean).map(line => {
            const raw = Buffer.from(line, 'base64').toString('utf8');
            return { raw, plan: readSharedPlan(raw, vps, ssh) };
          });
          if (!entries.length) {
            console.log('No published projects. On the original machine, open setup and choose Publish shared settings to VPS.');
            return;
          }
          const names = entries.map(({ plan }) => plan.app + ' · ' + plan.repository);
          const choice = await pick('Project to sync', [...names, 'Back'], 'Back');
          if (choice === 'Back') return;
          const entry = entries[names.indexOf(choice)];
          const local = projects.find(item => item.plan?.vps === vps && Number(item.plan?.ssh?.port) === sshPort
            && item.plan?.app === entry.plan.app);
          if (local && local.plan.repository !== entry.plan.repository) {
            throw new Error('The matching local app name belongs to a different repository. Keep its plan and choose another project.');
          }
          if (local && !(await yes('Replace the local settings with the VPS copy', 'n'))) return;
          project = local ?? { answers: {}, releases: {} };
          applySharedPlan(project, entry.raw, vps, ssh);
          if (!local?.actions) project.shared.imported = true;
          saveProject(project);
          for (const env of project.plan.environments) enrollManagement(project.plan, env, undefined, socket);
          status('ok', "Project synced and this machine enrolled. Run vps-launchpad deploy.");
        });
        return;
      }
      if (selected === remove) {
        const target = await pick('Project to delete', [...plans, 'Cancel'], 'Cancel');
        if (target === 'Cancel') return;
        await removeSavedProject(projects[plans.indexOf(target)]);
        return;
      }
      if (plans.includes(selected)) {
        project = projects[plans.indexOf(selected)];
        const repo = project.answers.repository ?? project.plan?.repository ?? project.defaults?.repository;
        if (repo) console.log('  Opened saved project: ' + repo);
        if (project.pendingTeamPublish) {
          if (!(await publishWithPortCheck())) return;
          status('ok', 'Shared project setup resumed and saved on the VPS.');
        } else if (!project.ready && hasCompletedPlan(project)) {
          // Older releases marked a project incomplete when starting a full edit.
          // Keep that unfinished draft, and open the most recent completed plan.
          project.previousSetupDraft = { answers: project.answers, defaults: project.defaults };
          const plan = project.plan;
          project.answers = {
            repository: plan.repository, vps: plan.vps, app: plan.app, appPort: plan.appPort,
            'ssh.user': plan.ssh.user, 'ssh.port': plan.ssh.port,
            addDevelopment: plan.environments.some(env => env.name === 'development'),
            aliasDevelopment: plan.environments.some(env => Boolean(env.dnsAlias)),
            dnsDone: true
          };
          for (const env of plan.environments) {
            for (const field of ['branch', 'domain', 'hostPort', 'appPort', 'postgres', 'redis', 'prisma', 'actions']) {
              if (Object.hasOwn(env, field)) project.answers[env.name + '.' + field] = env[field];
            }
          }
          delete project.defaults;
          project.ready = true;
          if (mode === 'setup' || mode === 'deploy') saveProject(project);
          console.log('  Using the last completed setup.');
        } else if (mode === 'setup' && !project.ready) {
          console.log('  This project has not finished its first setup. Continuing from the first missing answer.');
        }
      } else {
        console.log('  Starting a new project.');
      }
    }
    if (project.ready && project.plan?.ssh?.team) {
      refreshTeamProject(project);
      status('ok', 'Settings synced as ' + project.plan.ssh.user + '.');
    }

    if (['info', 'env', 'logs', 'doctor', 'scale', 'backup'].includes(mode)) {
      if (!project.ready) throw new Error('Finish configuring this project with vps-launchpad setup first.');
      const plan = project.plan;
      section('Environment');
      const labels = plan.environments.map(env => env.name + ' · ' + env.branch + ' · ' + env.domain);
      const choice = await pick('Select environment', labels, labels[1]);
      const env = plan.environments[labels.indexOf(choice)];
      if (mode === 'logs' && !canTeam(plan, env, 'logs')) throw new Error('This environment requires logs access.');
      if (mode === 'env' && !canTeam(plan, env, 'secrets')) throw new Error('This environment requires secrets access.');
      const appEnvPath = '/opt/apps/' + plan.app + '/' + env.name + '/app.env';

      if (mode === 'backup') return await backupsMenu({ plan, env, ask, pick, secret, yes, task: backupTask });
      if (mode === 'scale') {
        if (!plan.ssh.team) throw new Error('Migrate this project to named access before scaling.');
        const identity = teamCall(plan.vps, plan.ssh, 'whoami');
        if (!identity.scale) throw new Error('Install the latest VPS helper through access → Set up or upgrade a team server.');
        const target = plan.app + '-' + env.name;
        const { replicas } = teamCall(plan.vps, plan.ssh, 'scale-status', { target });
        if (!replicas.length) throw new Error('Deploy this environment before scaling.');
        section('Current replicas', env.domain);
        replicas.forEach((replica, index) => status(replica.healthy ? 'ok' : 'warn',
          'Replica ' + (index + 1) + ' · VPS loopback ' + replica.port + ' · ' + (replica.healthy ? 'healthy' : 'unhealthy')));
        if (!canTeam(plan, env, 'edit')) {
          console.log('Changing the replica count requires Maintainer access.');
          return;
        }
        const mode = await pick('Replica action', ['Change replica count on this VPS', 'Back'], 'Back');
        if (mode === 'Back') return;
        const count = Number(await ask('Desired replicas', String(replicas.length), value => /^[1-8]$/.test(value),
          { hint: 'Choose 1 to 8. Each replica uses additional CPU and memory on this VPS.' }));
        if (count === replicas.length) return;
        if (!(await yes('Change to ' + count + ' replicas', 'n',
          'Replicas share the existing database and Redis. New replicas must pass the health check before they receive traffic.'))) return;
        console.log('  Updating replicas and checking the proxy. This can take a few minutes.');
        teamCall(plan.vps, plan.ssh, 'scale', { target, count, previous: replicas.length, revision: plan.teamRevision }, 15 * 60_000);
        status('ok', count + ' healthy replicas on the VPS.');
        await checkHttps(env.domain, env.healthPath);
        return;
      }

      if (mode === 'doctor') {
        section('Readiness check', env.domain + ' · VPS ' + plan.vps);
        let blocked = false;
        const [record] = dnsRecords({ ...plan, environments: [env] });
        const dns = await inspectDns(record, plan.vps);
        if (dns.state !== 'verified') {
          blocked = true;
          console.log('  ' + (dns.state === 'mismatch' ? 'WARN ' : 'FAIL ') + dns.message);
          showDns([record]);
          if (dns.state === 'mismatch') {
            console.log('  If you deliberately use a DNS proxy, verify its origin before confirming it in deploy.');
          }
        } else {
          console.log('  PASS ' + dns.message);
        }

        try {
          const report = manage(plan, env, 'doctor', env.hostPort + '\n');
          const findings = report.split('\n');
          if (!findings.length || findings.some(line => !/^(PASS|WARN|FAIL|INFO) /.test(line))) {
            throw new Error('Unrecognized VPS diagnostic response.');
          }
          status('ok', 'SSH authenticated with the saved deploy key.');
          for (const finding of findings) {
            diagnostic(finding);
            if (finding.startsWith('FAIL ')) blocked = true;
          }
        } catch {
          try {
            const portStatus = manage(plan, env, 'port-check', env.hostPort + '\n');
            if (!['available', 'occupied'].includes(portStatus)) throw new Error('No VPS port status.');
            status('ok', 'SSH authenticated with the saved deploy key.');
            console.log(portStatus === 'available'
              ? '  PASS VPS port ' + env.hostPort + ' is available or assigned to this app.'
              : '  FAIL VPS port ' + env.hostPort + ' is busy. Pick a different port in Setup or Deploy.');
            console.log('  WARN Update the VPS helper through deploy to enable the full readiness check.');
          } catch {
            console.log('  FAIL VPS diagnostics unavailable. Check the saved SSH address, port and key.');
            console.log('  First deployment or an older helper may need enrollment through deploy.');
          }
          blocked = true;
        }

        console.log(blocked ? 'Readiness not confirmed. Review the findings before deploying.'
          : 'No blocking issues found. Review any warnings before running vps-launchpad deploy.');
        if (blocked) process.exitCode = 1;
        return;
      }

      if (mode === 'info') {
        section('Saved plan');
        console.log('Repository        ' + plan.repository);
        console.log('Branch            ' + env.branch);
        console.log('VPS               ' + plan.vps);
        console.log('Public health URL https://' + env.domain + (env.healthPath ?? '/health'));
        console.log('Planned app port  ' + (env.appPort ?? plan.appPort));
        console.log('Planned VPS port  ' + env.hostPort);
        console.log('Compose project   ' + plan.app + '-' + env.name);
        console.log('PostgreSQL        ' + (env.postgres ? 'Enabled in plan' : 'Not configured'));
        console.log('Redis             ' + (env.redis ? 'Enabled in plan' : 'Not configured'));
        const release = project.releases?.[env.name];
        if (release?.commit) console.log('Last saved commit ' + release.commit);
        section('Live VPS status');
        try {
          console.log(manage(plan, env, 'info'));
        } catch (error) {
          console.log('Unverified. ' + error.message);
        }
        return;
      }

      if (mode === 'logs') {
        const kind = await pick('Log type', ['Latest deployment attempt', 'Container output']);
        const operation = kind === 'Latest deployment attempt' ? 'deploy-log' : 'logs-list';
        let containers;
        let sshOptions;
        try {
          containers = manage(plan, env, operation);
        } catch {
          console.log('The VPS log helper is unavailable. Enrollment may require your VPS admin login.');
          if (!(await yes('Refresh the VPS helper and retry', 'n'))) return;
          prompt.close();
          sshOptions = enrollManagement(plan, env);
          prompt = openPrompt();
          containers = manage(plan, env, operation, '', sshOptions);
        }
        if (operation === 'deploy-log') {
          section('Deployment log', env.domain);
          const visible = containers.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
          console.log(visible || 'No saved deployment log yet. Deploy once with the updated helper.');
          return;
        }
        if (!containers) {
          console.log('No containers found for this environment. Run vps-launchpad deploy first.');
          return;
        }

        const entries = containers.split('\n').map(line => {
          const [id, service, name, status] = line.split('\t');
          return { id, label: [service, name, status].filter(Boolean).join(' · ') };
        });
        section('Containers', env.domain);
        const selected = await pick('Container', entries.map(entry => entry.label));
        const container = entries.find(entry => entry.label === selected);
        const tail = await ask('Recent lines', '100', value =>
          /^\d{1,4}$/.test(value) && Number(value) >= 1 && Number(value) <= 1000,
        { error: 'Enter a whole number from 1 to 1000.' });
        const follow = await yes('Follow live output', 'n', 'Press Ctrl+C to stop following.');
        prompt.close();
        showLogs(plan, env, container.id, Number(tail), follow, sshOptions);
        return;
      }

      section('Variable scope');
      const scope = await pick('When are these variables needed?', ['App runtime (app.env)', 'Docker build (build.env)'],
        'App runtime (app.env)', 'NEXT_PUBLIC_* values in app.env are also passed to the build. Use build.env for build-only values.');
      const buildScope = scope === 'Docker build (build.env)';
      const fileName = buildScope ? 'build.env' : 'app.env';
      const envPath = appEnvPath.replace(/app\.env$/, fileName);
      const operationName = action => (buildScope ? 'build-env-' : 'env-') + action;
      let args;
      try {
        if (manage(plan, env, 'env-format') !== '3') throw new Error('VPS env helper needs an update.');
      } catch {
        if (!(await yes('Connect with your VPS administrator to enable env management', 'n'))) return;
        prompt.close();
        args = enrollManagement(plan, env);
        prompt = openPrompt();
      }

      for (;;) {
        section(buildScope ? 'Build variables' : 'App environment variables', envPath);
        const appendOption = 'Append or update variables';
        const action = await pick('Action', [appendOption, 'Paste and replace ' + fileName, 'Replace from a local .env file', 'View full ' + fileName, 'Done'], 'Done');
        if (action === 'Done') return;
        if (action === 'View full ' + fileName) {
          if (!(await yes('Show all saved values in this terminal', 'n',
            'Values will be visible in terminal scrollback.'))) continue;
          const contents = manage(plan, env, operationName('view'), '', args);
          section(env.name + ' · ' + fileName, envPath);
          if (!contents) {
            console.log('  The saved file is empty.');
          } else {
            const visible = contents.replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/g,
              character => '\\x' + character.charCodeAt(0).toString(16).padStart(2, '0'));
            stdout.write(visible + (visible.endsWith('\n') ? '' : '\n'));
          }
          continue;
        }

        let original;
        let variables;
        try {
          if (action === appendOption || action === 'Paste and replace ' + fileName) {
            const visible = action === appendOption && await yes('Show input as you type or paste', 'n',
              'Values will be visible in terminal scrollback.');
            const contents = await pasteEnv(visible);
            if (contents === null) return;
            original = Buffer.from(contents, 'utf8');
          } else {
            let path = await ask('Path to .env file', '', Boolean);
            path = path.replace(/^(['"])(.*)\1$/, '$2');
            if (path.startsWith('~/')) path = join(homedir(), path.slice(2));
            const info = statSync(path);
            if (!info.isFile() || info.size > 256 * 1024) throw new Error('Invalid file.');
            original = readFileSync(path);
          }
          if (original.length > 256 * 1024 || original.includes(0)) throw new Error('Invalid input.');
          variables = Object.entries(parseEnv(new TextDecoder('utf-8', { fatal: true }).decode(original)));
        } catch {
          console.log('  Could not read the dotenv input. Use a UTF-8 file no larger than 256 KB.');
          continue;
        }
        const managed = variables.filter(([name]) => ['PORT', 'NODE_ENV'].includes(name));
        if (managed.length) console.log('  PORT and NODE_ENV stay in the file if provided. Launchpad controls their effective values.');
        const records = variables.filter(([name]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
          && !['PORT', 'NODE_ENV'].includes(name)).map(([name, value]) =>
            /[\r\n]/.test(value) ? name + ':' + Buffer.from(value, 'utf8').toString('base64') : name + '=' + value);
        const append = action === appendOption;
        if (append && !records.length) {
          console.log('  Enter at least one app variable as NAME=value.');
          continue;
        }
        if (!(await yes((append ? 'Add or update variables in ' : 'Replace ') + fileName + ' for ' + env.name, 'n',
          append ? 'Existing variable names get the new values. Other settings are kept.'
            : 'The pasted or imported contents replace the saved file in full.'))) continue;
        const payload = [(append ? 'append:' : '') + original.toString('base64'), ...records].join('\n') + '\n';
        console.log(manage(plan, env, operationName('source'), payload, args));

      }
    }
    const save = () => { if (mode !== 'preview') saveProject(project); };

    async function publishProject() {
      const current = project.plan;
      await adminSession(current.vps, current.ssh, async (run, socket) => {
        const proposed = readSharedPlan(JSON.stringify(sharedPlan(current)), current.vps, current.ssh);
        proposed.tlsEmails = current.tlsEmails;
        const actual = run('inspect', current.app).split('\n').filter(Boolean);
        section('Review shared settings', current.repository + ' · ' + current.vps);
        for (const entry of actual) {
          const [name, repository, hostname, mapping] = entry.split('\t');
          const env = proposed.environments.find(item => item.name === name);
          if (repository !== current.repository) throw new Error('That app name is registered to another repository.');
          if (!env || !mapping) continue;
          const [hostPort, appPort] = mapping.split(':').map(Number);
          if (!hostPort || !appPort) continue;
          if (hostname === env.domain && hostPort === env.hostPort && appPort === env.appPort) continue;
          console.log('  ' + name + ' on VPS: ' + hostname + ' · ' + mapping);
          console.log('  ' + name + ' in plan: ' + env.domain + ' · ' + env.hostPort + ':' + env.appPort);
          if (await yes('Adopt the live hostname and ports for ' + name, 'n',
            'Choose No to publish the saved values as settings for a future deployment.')) {
            const before = env.domain;
            env.domain = hostname;
            env.hostPort = hostPort;
            env.appPort = appPort;
            for (const other of proposed.environments) {
              if (other.dnsAlias === before) other.dnsAlias = hostname;
            }
          }
        }
        const raw = JSON.stringify(sharedPlan(proposed));
        readSharedPlan(raw, current.vps, current.ssh);
        if (!project.shared) {
          const seen = run('list').split('\n').filter(Boolean).map(line => JSON.parse(Buffer.from(line, 'base64').toString('utf8')));
          if (seen.some(item => item.app === current.app)) {
            throw new Error('This project is already shared. Connect to the existing server and sync it before publishing edits.');
          }
        }
        for (const env of proposed.environments) {
          console.log('  ' + env.name + ' · ' + env.branch + ' · ' + env.domain + ' · VPS ' + env.hostPort + ' → app ' + env.appPort);
        }
        if (!(await yes('Save these project settings to the VPS', 'n',
          'This shares the plan with server administrators. It does not restart the app.'))) return;
        run('publish', current.app, project.shared?.revision ?? 'none', Buffer.from(raw).toString('base64'), current.repository);
        applySharedPlan(project, raw, current.vps, current.ssh);
        save();
        status('ok', "Shared project settings saved on the VPS.");
        for (const env of project.plan.environments) {
          enrollManagement(project.plan, env, undefined, socket);
        }
      });
    }

    function actionsSignature(plan, env) {
      return JSON.stringify([plan.repository, plan.app, plan.vps, plan.ssh.port, env.branch, env.domain, env.hostPort]);
    }

    async function askDomain(plan, env, current = env.domain) {
      return normalizeHostname(await ask('Public hostname', current,
        value => isHostname(value) && normalizeHostname(value) !== plan.vps
          && plan.environments.every(item => item === env || item.domain !== normalizeHostname(value)),
        { hint: 'Enter a hostname you control, such as cloud.griotiq.com.',
          error: 'Use a unique hostname, with no https://, port, or path.' }));
    }

    function saveDomain(plan, env, hostname) {
      const original = env.domain;
      env.domain = hostname;
      project.answers[env.name + '.domain'] = hostname;
      for (const item of plan.environments) {
        if (item.dnsAlias === original) item.dnsAlias = hostname;
      }
      const production = plan.environments.find(item => item.name === 'production');
      const development = plan.environments.find(item => item.name === 'development');
      if (development?.dnsAlias && production?.domain.endsWith('.' + development.domain)) {
        delete development.dnsAlias;
        project.answers.aliasDevelopment = false;
      }
      save();
    }

    const viewWorkflow = 'View workflow environment settings';
    function showWorkflowEnvironment(env) {
      const { app, repository, vps, ssh } = project.plan;
      const target = app + '-' + env.name;
      console.log('GitHub repository: ' + repository);
      console.log('GitHub Environment: launchpad-' + target);
      console.log('Allowed deployment branch: ' + env.branch);
      console.log('Workflow: .github/workflows/launchpad-' + target + '.yml');
      const copyValue = (name, value) => console.log('\n' + name + '\n```\n' + value + '\n```');
      copyValue('LAUNCHPAD_VPS_HOST', vps);
      copyValue('LAUNCHPAD_SSH_PORT', ssh.port);
      copyValue('LAUNCHPAD_SSH_USER', 'launchpad-deploy');
      copyValue('LAUNCHPAD_DEPLOY_TARGET', target);
      copyValue('LAUNCHPAD_HEALTH_URL', 'https://' + env.domain + '/health');
      const host = Number(ssh.port) === 22 ? vps : '[' + vps + ']:' + ssh.port;
      try {
        const records = ssh.team
          ? verifiedHostKeys(vps, ssh).map(key => host + ' ' + key)
          : spawnSync('ssh-keygen', ['-F', host, '-f', join(homedir(), '.ssh', 'known_hosts')], { encoding: 'utf8' })
            .stdout?.split(/\r?\n/).filter(line => line && !line.startsWith('#'));
        if (records?.length) copyValue('LAUNCHPAD_KNOWN_HOSTS (copy every line in the block)', records.join('\n'));
        else console.log('LAUNCHPAD_KNOWN_HOSTS: Verify the VPS host key with OpenSSH first.');
      } catch (error) {
        console.log('LAUNCHPAD_KNOWN_HOSTS: ' + error.message);
      }
      console.log('LAUNCHPAD_SSH_KEY: Use Reset workflow credentials to provision a new deployment key.');
    }

    async function configureActions(env, refresh = false, resetKey = false) {
      const plan = project.plan;
      if (!env.actions || (project.shared?.imported && !refresh) || !canTeam(plan, env, 'actions')) return;
      const signature = actionsSignature(plan, env);
      const existing = project.actions?.[env.name];
      if (!refresh && existing?.signature === signature) return;
      if (existing && existing.signature !== signature) {
        console.log('GitHub Actions already exists for a previous configuration. Disable the old workflow and review its environment in GitHub before setting up another.');
        return;
      }
      console.log('Setting up GitHub Actions for ' + env.branch + ' → ' + env.domain + '.');
      prompt.close();
      try {
        const path = enableActions(plan, env, { resetKey });
        project.actions ??= {};
        project.actions[env.name] = { signature, path };
        save();
        console.log('GitHub Actions enabled: ' + path + '. Future pushes deploy this environment.');
      } catch (error) {
        console.error('GitHub Actions setup is pending: ' + error.message);
        console.log('Your VPS deployment status is unchanged. Use setup to retry.');
        process.exitCode = 1;
      } finally {
        prompt = openPrompt();
      }
    }

    async function editNamedProject() {
      for (;;) {
        const plan = project.plan;
        section('Shared VPS settings', 'Connected as ' + plan.ssh.user);
        const labels = plan.environments.map(env => env.name + ' · ' + env.domain);
        const missing = ['production', 'development'].find(name => !plan.environments.some(env => env.name === name) && !plan.teamArchived?.includes(name));
        const owner = Object.values(plan.teamPermissions).some(permission => permission.role === 'owner');
        const add = 'Add ' + missing + ' environment';
        const selected = await pick('Environment',
          [...labels, ...(owner && missing ? [add] : []), 'Delete saved project', 'Done'], 'Done');
        if (selected === add) {
          connectGitHub();
          const branches = githubList('repos/' + plan.repository + '/branches?per_page=100', '.[].name')
            .filter(branch => plan.environments.every(env => env.branch !== branch));
          const env = { name: missing, branch: await pick('Deploy branch', branches) };
          env.domain = await askDomain(plan, env, '');
          env.hostPort = Number(await ask('VPS loopback port', missing === 'production' ? '13000' : '13001',
            value => /^\d{1,5}$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535
              && plan.environments.every(other => other.hostPort !== Number(value))));
          env.appPort = Number(await ask('Container port', String(plan.appPort),
            value => /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535));
          env.postgres = await yes('Provision PostgreSQL', 'n');
          env.redis = await yes('Provision Redis', 'n');
          env.prisma = env.postgres && await yes('Run Prisma migrations', 'n');
          env.actions = await yes('Request push-to-deploy', 'n');
          addTeamEnvironment(project, env);
          status('ok', 'Environment saved. Run deploy to start it.');
          continue;
        }
        if (selected === 'Done') return;
        if (selected === 'Delete saved project') return await removeSavedProject(project);
        const env = plan.environments[labels.indexOf(selected)];
        const canEdit = canTeam(plan, env, 'edit');
        const canActions = canTeam(plan, env, 'actions');
        const menu = ['Verify DNS', ...(canEdit ? ['Branch', 'Domain', 'Ports', 'Services', 'Health check path'] : []),
          ...(canActions ? ['GitHub Actions'] : []), ...(owner ? ['Backups'] : []), 'Back'];
        const action = await pick('Change', menu, 'Back');
        if (action === 'Back') continue;
        if (action === 'Backups') {
          await backupsMenu({ plan, env, ask, pick, secret, yes, task: 'configure' });
          continue;
        }
        if (action === 'Verify DNS') {
          await reviewDns(plan, [env]);
          continue;
        }
        const next = { ...env };
        if (action === 'Branch') {
          connectGitHub();
          const available = githubList('repos/' + plan.repository + '/branches?per_page=100', '.[].name');
          const grant = plan.teamPermissions[env.name];
          const choices = [...new Set([env.branch, ...available.filter(branch =>
            !plan.environments.some(other => other !== env && other.branch === branch)
            && (grant.role === 'owner' || grant.branches.includes(branch)))])];
          next.branch = await pick('Deploy branch', choices, env.branch);
        } else if (action === 'Domain') {
          next.domain = await askDomain(plan, env);
          if (next.domain !== env.domain && next.dnsAlias) {
            if (!(await yes('Keep the CNAME pointing to ' + next.dnsAlias, 'y'))) delete next.dnsAlias;
          }
        } else if (action === 'Ports') {
          const validPort = (value, min) => /^\d{1,5}$/.test(value) && Number(value) >= min && Number(value) <= 65535;
          next.appPort = Number(await ask('Container port', String(env.appPort ?? plan.appPort), value => validPort(value, 1)));
          next.hostPort = Number(await ask('VPS loopback port', String(env.hostPort), value =>
            validPort(value, 1024) && plan.environments.every(other => other === env || other.hostPort !== Number(value))));
        } else if (action === 'Services') {
          next.postgres = await yes('Provision PostgreSQL', env.postgres ? 'y' : 'n');
          next.redis = await yes('Provision Redis', env.redis ? 'y' : 'n');
          next.prisma = next.postgres && await yes('Run Prisma migrations', env.prisma ? 'y' : 'n');
        } else if (action === 'Health check path') {
          const path = await ask('Health check path', env.healthPath ?? '/health',
            value => /^\/(?!\/|.*\.\.)[A-Za-z0-9_./~-]{0,200}$/.test(value));
          if (path === '/health') delete next.healthPath;
          else next.healthPath = path;
        } else if (action === 'GitHub Actions') {
          const reset = 'Reset workflow credentials';
          const options = ['Install or refresh workflow', reset, viewWorkflow, 'Back'];
          if (canEdit) options.unshift('Change push-to-deploy preference');
          const choice = await pick('GitHub Actions', options, 'Back');
          if (choice === viewWorkflow) {
            showWorkflowEnvironment(env);
            continue;
          }
          if (choice === 'Back') continue;
          if (choice === 'Install or refresh workflow' || choice === reset) {
            if (!env.actions) {
              console.log('Enable push-to-deploy in this environment’s settings first.');
              continue;
            }
            if (choice === reset && !(await yes('Replace the deployment SSH key for ' + env.name, 'n'))) continue;
            connectGitHub();
            await configureActions(env, true, choice === reset);
            continue;
          }
          next.actions = await yes('Request push-to-deploy', env.actions ? 'y' : 'n',
            'To disable a workflow that is already installed, use GitHub Actions settings.');
        }
        if (JSON.stringify(next) === JSON.stringify(env)) continue;
        if (!(await yes('Save changes to ' + env.name + ' on the VPS', 'y'))) continue;
        saveTeamEnvironment(project, next);
        status('ok', 'Settings saved on the VPS.');
        if (next.domain !== env.domain) await reviewDns(project.plan, [next]);
      }
    }

    if (mode === 'setup' && project.ready && project.plan.ssh.team) return await editNamedProject();

    if (mode === 'setup' && project.ready) {
      const plan = project.plan;
      if (showFiles) showPlan(plan, true);

      function saveSetting(env, name, value) {
        env[name] = value;
        project.answers[env.name + '.' + name] = value;
      }

      const publish = project.shared ? 'Save shared changes to VPS' : 'Publish shared settings to VPS';
      const options = [...plan.environments.map(env => env.name + ' · ' + env.branch + ' · ' + env.domain), publish, 'Delete saved project', 'Done'];
      for (;;) {
        section('Edit saved settings', 'Choose an environment. Changes are saved as you go.');
        const target = await pick('Environment', options, 'Done');
        if (target === 'Done') {
          if (project.shared && planRevision(plan) !== project.shared.baseline
              && await yes('Save these local edits to the VPS', 'n')) await publishProject();
          return;
        }
        if (target === publish) {
          await publishProject();
          return;
        }
        if (target === 'Delete saved project') {
          await removeSavedProject(project);
          return;
        }
        const index = options.indexOf(target);
        const env = plan.environments[index];

        for (;;) {
          const installed = project.actions?.[env.name];
          section(env.name + ' settings', env.domain);
          const choices = [
            'Branch · ' + env.branch,
            'Push-to-deploy · ' + (installed ? 'installed' : env.actions ? 'requested' : 'off'),
            'Services · PostgreSQL ' + (env.postgres ? 'enabled' : 'off') + ' · Redis ' + (env.redis ? 'enabled' : 'off'),
            'Ports · VPS ' + env.hostPort + ' → container ' + (env.appPort ?? plan.appPort),
            'DNS · Check records or change hostname',
            'Back'
          ];
          const action = choices.indexOf(await pick('Change', choices, 'Back'));
          if (action === 5) break;
          if (action === 4) {
            for (;;) {
              const production = plan.environments.find(item => item.name === 'production');
              const canAlias = env.name === 'development' && isIP(plan.vps)
                && production && !production.domain.endsWith('.' + env.domain);
              const dnsOptions = ['Show records and verify', 'Change hostname'];
              if (canAlias) dnsOptions.push('Change development DNS record');
              dnsOptions.push('Back');
              const choice = await pick('DNS settings', dnsOptions, 'Back');
              if (choice === 'Back') break;
              if (choice === 'Show records and verify') {
                await reviewDns(plan, [env]);
              } else if (choice === 'Change hostname') {
                if (installed || (project.shared?.imported && env.actions)) {
                  console.log('  An installed GitHub workflow uses the current hostname. Update or remove that workflow before migrating it.');
                  continue;
                }
                const hostname = await askDomain(plan, env);
                if (hostname === env.domain) continue;
                if (!(await yes('Save ' + hostname + ' for ' + env.name, 'y',
                  'The VPS route changes on the next deploy. Point the new hostname to the VPS first.'))) continue;
                saveDomain(plan, env, hostname);
                options[index] = env.name + ' · ' + env.branch + ' · ' + hostname;
                await reviewDns(plan, [env]);
              } else {
                const alias = await yes('Use a CNAME to ' + production.domain, env.dnsAlias ? 'y' : 'n',
                  'Choose No to point this hostname directly to the VPS IP.');
                if (alias) env.dnsAlias = production.domain;
                else delete env.dnsAlias;
                project.answers.aliasDevelopment = alias;
                save();
                await reviewDns(plan, [env]);
              }
            }
            continue;
          }

          if (action === 0) {
            if (installed || (project.shared?.imported && env.actions)) {
              console.log('  This branch has an installed GitHub workflow. Changing that branch mapping from Launchpad is not supported yet.');
              continue;
            }
            connectGitHub();
            const otherBranches = new Set(plan.environments.filter(item => item !== env).map(item => item.branch));
            const branches = githubList('repos/' + plan.repository + '/branches?per_page=100', '.[].name')
              .filter(branch => !otherBranches.has(branch));
            const branch = await pick('Deploy branch', branches, env.branch,
              'Branches already assigned to another environment are hidden.');
            if (branch !== env.branch) {
              saveSetting(env, 'branch', branch);
              const release = project.releases?.[env.name];
              if (release) release.status = 'branch changed; deploy required';
              options[index] = env.name + ' · ' + branch + ' · ' + env.domain;
              save();
              status('ok', "Branch saved. Run deploy to release the new branch.");
            }
          } else if (action === 1) {
            if (installed || env.actions) {
              if (installed) console.log('  Workflow: ' + installed.path);
              const refresh = 'Install or refresh workflow';
              const reset = 'Reset workflow credentials';
              const choice = await pick('GitHub Actions', [refresh, reset, viewWorkflow, 'Change push-to-deploy preference', 'Back'], 'Back');
              if (choice === viewWorkflow) {
                showWorkflowEnvironment(env);
                continue;
              }
              if (choice === 'Back') continue;
              if (choice === refresh || choice === reset) {
                if (choice === reset && !(await yes('Replace the deployment SSH key for ' + env.name, 'n'))) continue;
                connectGitHub();
                await configureActions(env, true, choice === reset);
                continue;
              }
              if (installed) {
                console.log('Disable the installed workflow in GitHub Actions settings.');
                continue;
              }
            }
            const enabled = await yes('Enable GitHub Actions', env.actions ? 'y' : 'n',
              'Launchpad can install the workflow once this environment is live.');
            saveSetting(env, 'actions', enabled);
            save();
            if (enabled && project.releases?.[env.name]?.status === 'live') {
              if (await yes('Set up GitHub Actions now', 'y')) {
                connectGitHub();
                await configureActions(env);
              }
            } else if (enabled) {
              console.log('  Saved. GitHub Actions setup will run after a successful deployment.');
            }
          } else if (action === 3) {
            const portInRange = (value, min) => /^\d{1,5}$/.test(value) && Number(value) >= min && Number(value) <= 65535;
            const siblings = plan.environments.filter(item => item !== env);
            const appPort = Number(await ask('Port inside the container', String(env.appPort ?? plan.appPort),
              value => portInRange(value, 1), { hint: 'Use the port the app listens on. Enter keeps the current value.', error: 'Choose a port from 1 to 65535.' }));
            const hostPort = Number(await ask('VPS loopback port', String(env.hostPort),
              value => portInRange(value, 1024) && siblings.every(item => item.hostPort !== Number(value)),
              { hint: 'Use a different port for each environment on this VPS.',
                error: 'Choose a port from 1024 to 65535 that is not used by another environment in this project.' }));
            if (appPort !== (env.appPort ?? plan.appPort) || hostPort !== env.hostPort) {
              const sameWorkflow = installed?.signature === actionsSignature(plan, env);
              saveSetting(env, 'appPort', appPort);
              saveSetting(env, 'hostPort', hostPort);
              if (sameWorkflow) installed.signature = actionsSignature(plan, env);
              save();
              status('ok', "Ports saved. Run deploy to update the container and its proxy route.");
            }
          } else {
            const postgres = await yes('Provision PostgreSQL', env.postgres ? 'y' : 'n',
              'Launchpad generates DATABASE_URL and keeps a persistent database volume.');
            const redis = await yes('Provision Redis', env.redis ? 'y' : 'n');
            const prisma = postgres && await yes('Run Prisma migrations on deploy', env.prisma ? 'y' : 'n');
            saveSetting(env, 'postgres', postgres);
            saveSetting(env, 'redis', redis);
            saveSetting(env, 'prisma', prisma);
            save();
            status('ok', "Service options saved. They take effect on the next deployment.");
          }
        }
      }
    }

    async function answer(key, askValue, valid = () => true) {
      if (Object.hasOwn(project.answers, key) && valid(project.answers[key])) return project.answers[key];
      const value = await askValue(project.defaults?.[key]);
      project.answers[key] = value;
      save();
      return value;
    }

    if (!project.ready) {
      if (mode === 'deploy') console.log('Resume the unfinished setup before deploying.');
      connectGitHub();
      if (project.id && Object.keys(project.answers).length) {
        console.log('Resuming setup. Saved answers will be reused.');
      }

      const validRepo = value => typeof value === 'string' && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(value);
      const savedRepo = [project.answers.repository, project.plan?.repository, project.defaults?.repository].find(validRepo);
      if (savedRepo && project.answers.repository !== savedRepo) {
        project.answers.repository = savedRepo;
        save();
      }
      const repository = await answer('repository', async previous => {
        section('GitHub repository', 'Select the repo containing the app you want to deploy.');
        const repos = githubList('user/repos?per_page=100&sort=updated', '.[].full_name');
        const manual = 'Enter owner/repository manually';
        if (previous && !repos.includes(previous)) repos.unshift(previous);
        const selected = await pick('Repository', [manual, ...repos], previous ?? repos[0],
          'If you cannot find the repo, choose the manual entry and paste owner/repo.');
        return selected === manual ? ask('Repository', previous, validRepo, { error: 'Use owner/repo, for example Chrissiku/griotiq-backend.' }) : selected;
      }, validRepo);
      const branches = githubList('repos/' + repository + '/branches?per_page=100', '.[].name');
      section('Server and app', 'These settings are shared by your environments.');
      const validVps = value => (isIP(value) !== 0 && !value.includes('%')) || isHostname(value);
      const vps = await answer('vps', async previous =>
        normalizeHostname(await ask('VPS address', previous, validVps, {
          hint: 'Copy the public IP or hostname from your VPS dashboard.',
          error: 'Enter a public IPv4, IPv6, or hostname. Leave out https://, the SSH username, and port.'
        })), validVps);
      const slug = repository.split('/')[1].toLowerCase().replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
      const validApp = value => /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(value);
      const app = await answer('app', previous => ask('App name', previous ?? (slug || 'node-api'), validApp, {
        hint: 'Used for the deployment folder and Docker project name.',
        error: 'Use 1–40 lowercase letters, numbers, and hyphens. Start and end with a letter or number.'
      }), validApp);
      const validPort = value => Number.isInteger(Number(value)) && /^\d+$/.test(String(value))
        && Number(value) >= 1 && Number(value) <= 65535;
      const port = (key, label, fallback, valid = validPort, details) => answer(key, async previous =>
        Number(await ask(label, String(previous ?? fallback), valid, details ?? { error: 'Enter a whole port number from 1 to 65535.' })), valid);
      const appPort = await port('appPort', 'Port inside the Node container', 3000, validPort, {
        hint: 'Use the port your app listens on. Many Node apps use 3000.',
        error: 'Enter a whole port number from 1 to 65535.'
      });
      const flag = (key, label, fallback, hint) => answer(key, previous =>
        yes(label, typeof previous === 'boolean' ? (previous ? 'y' : 'n') : fallback, hint));

      async function environment(name, candidates, preferred, other) {
        section(name === 'production' ? 'Production environment' : 'Development environment');
        const branch = await answer(name + '.branch', previous =>
          pick('Branch', candidates, previous ?? preferred, 'Launchpad deploys the code from this branch.'), value => candidates.includes(value));
        const validDomain = value => isHostname(value) && normalizeHostname(value) !== other?.domain
          && normalizeHostname(value) !== vps;
        const example = other
          ? 'dev-' + other.domain
          : 'api.' + (slug || 'my-app') + '.example';
        const domain = await answer(name + '.domain', async previous =>
          normalizeHostname(await ask('App domain', previous, validDomain, {
            hint: 'Enter a hostname you control, for example ' + example + '. Leave out https://, ports, and paths.',
            error: value => {
              if (normalizeHostname(value) === other?.domain) return 'Production already uses that hostname. Choose a separate one for development.';
              if (normalizeHostname(value) === vps) return 'Choose an app hostname different from the VPS address you entered.';
              return 'Enter a hostname such as ' + example + '. Example hostnames are for guidance only.';
            }
          })), validDomain);
        const hostPort = await port(name + '.hostPort', 'Local VPS port for Caddy',
          name === 'production' ? 13000 : 13001, value =>
            validPort(value) && Number(value) >= 1024 && Number(value) !== other?.hostPort, {
            hint: 'Caddy connects to this port on the VPS. Each app and environment needs its own free port.',
            error: 'Enter an unused port from 1024 to 65535' + (other ? ', different from production port ' + other.hostPort : '') + '.'
          });
        const postgres = await flag(name + '.postgres', 'Provision PostgreSQL', 'n', 'Choose Yes to create a private database and generate DATABASE_URL.');
        const redis = await flag(name + '.redis', 'Provision Redis', 'n', 'Choose Yes to create a private Redis service and generate REDIS_URL.');
        const prisma = postgres && await flag(name + '.prisma', 'Run Prisma migrations on deploy', 'n', 'Choose Yes if your release image includes Prisma CLI and migration files.');
        const actions = mode !== 'preview' && await flag(name + '.actions', 'Enable GitHub Actions for this environment', 'n',
          'After this environment is live, Launchpad can add a workflow and a dedicated key. Future pushes to this branch will deploy it.');
        return { name, branch, domain, hostPort, postgres, redis, prisma, actions };
      }

      const production = await environment('production', branches, 'main');
      const environments = [production];
      if (branches.length > 1 && await flag('addDevelopment', 'Add a development environment', 'y', 'Use another branch and hostname to try changes separately from production.')) {
        const development = await environment('development', branches.filter(branch => branch !== production.branch), 'dev', production);
        if (isIP(vps) && !production.domain.endsWith('.' + development.domain)
            && await flag('aliasDevelopment', 'Point the development subdomain to the production hostname with a CNAME', 'n',
              'No gives development its own DNS record for the VPS IP. Yes makes development DNS follow production.')) {
          development.dnsAlias = production.domain;
        }
        environments.push(development);
      }

      const plan = { repository, vps, app, appPort, environments };
      if (mode === 'setup') {
        const team = await chooseTeamServer(vps, pick);
        if (team) {
          plan.ssh = team.ssh;
        } else if (await yes('Set up a personal Server Owner SSH account', 'y',
          'Launchpad can create your account and key using your current administrator login once.')) {
          section('Server Owner SSH');
          const user = await ask('Your personal Launchpad username', defaultMemberName(), validMember);
          const admin = await ask('Current VPS administrator', 'root', name => /^[a-z_][a-z0-9_-]{0,31}$/i.test(name));
          const sshPort = await port('ssh.port', 'SSH port', 22, validPort);
          plan.ssh = { user, port: sshPort, team: true };
          await initializeTeamOwner(vps, plan.ssh, admin, adminSession);
        }
      }
      if (mode !== 'preview' && !plan.ssh) {
        section('SSH connection', 'Use your existing administrator login for one-time deploy key enrollment.');
        const validUser = value => /^[a-z_][a-z0-9_-]{0,31}$/i.test(value);
        const user = await answer('ssh.user', previous => ask('SSH username', previous, validUser, {
          hint: 'Enter just the username before @ in your SSH command, for example ubuntu for ssh ubuntu@your-vps.',
          error: 'Enter just the SSH username, without @, the server address, or a password.'
        }), validUser);
        const sshPort = await port('ssh.port', 'SSH port', 22, validPort, {
          hint: 'Keep 22 unless your VPS uses a custom SSH port.', error: 'Enter a whole SSH port number from 1 to 65535.'
        });
        plan.ssh = { user, port: sshPort };
      }

      if (mode === 'setup') {
        await reviewDns(plan, plan.environments);
      } else {
        showDns(dnsRecords(plan));
      }

      project.plan = plan;
      project.ready = true;
      delete project.defaults;
      if (plan.ssh?.team) {
        project.ready = false;
        project.pendingTeamPublish = true;
        save();
        if (!(await publishWithPortCheck())) return;
      } else {
        save();
      }
    }

    if (mode === 'deploy' && project.shared && !project.plan.ssh.team) {
      const current = project.plan;
      if (planRevision(current) !== project.shared.baseline) {
        throw new Error('This project has local edits. Use setup → Save shared changes to VPS before deploying.');
      }
      const raw = manage(current, current.environments[0], 'plan-read');
      const updated = readSharedPlan(raw, current.vps, current.ssh);
      if (updated.repository !== current.repository || updated.app !== current.app) {
        throw new Error('The shared project has a different identity. Reconnect to the server in setup.');
      }
      applySharedPlan(project, raw, current.vps, current.ssh);
      save();
      status('ok', "Shared project settings refreshed from the VPS.");
    }
    const plan = project.plan;
    showPlan(plan, showFiles);
    if (mode === 'setup') {
      if (plan.ssh.team && await yes('Configure encrypted backups now', 'n')) {
        const labels = plan.environments.map(env => env.name + ' · ' + env.domain);
        const selected = await pick('Backup environment', [...labels, 'Back'], labels[0]);
        if (selected !== 'Back') {
          await backupsMenu({ plan, env: plan.environments[labels.indexOf(selected)],
            ask, pick, secret, yes, task: 'configure' });
        }
      }
      for (const env of plan.environments) {
        if (!env.actions || project.actions?.[env.name]) continue;
        if (project.releases?.[env.name]?.status === 'live') {
          if (await yes('Set up GitHub Actions now for ' + env.name, 'y')) await configureActions(env);
        } else {
          console.log('GitHub Actions for ' + env.name + ' will be set up after its first successful deployment.');
        }
      }
      if (!plan.ssh.team && await yes('Publish this project to the VPS so another machine can discover it', 'n')) {
        await publishProject();
      }
      status('ok', "Project saved. Run vps-launchpad deploy when you are ready.");
      return;
    }
    if (mode !== 'deploy') return;

    const labels = plan.environments.map(env => {
      const release = project.releases?.[env.name];
      const status = release ? ' · ' + release.status : '';
      return env.name + ' · ' + env.branch + ' · ' + env.domain + status;
    });
    section('Deploy target', 'Only the environment you select will be deployed.');
    const selected = await pick('Environment', labels, labels[1]);
    const env = plan.environments[labels.indexOf(selected)];
    if (!canTeam(plan, env, 'deploy')) throw new Error('Deploy access is required for this environment.');
    deploymentCheck(1, 'Check the public hostname');
    let hostname = env.domain;
    for (;;) {
      const record = dnsRecords({ ...plan, environments: [{ ...env, domain: hostname }] })[0];
      const dns = await inspectDns(record, plan.vps);
      status(dns.state === 'verified' ? 'ok' : 'warn', dns.message);
      if (dns.state === 'verified') break;

      showDns([record]);
      const options = ['Retry DNS check', 'Correct the hostname', 'Cancel deployment'];
      const proxy = 'Continue with a confirmed DNS proxy or flattened record';
      if (dns.state === 'mismatch' && dns.addresses.length) options.splice(2, 0, proxy);
      const next = await pick('How would you like to continue?', options, 'Cancel deployment');
      if (next === 'Cancel deployment') return;
      if (next === proxy) {
        const confirmed = await yes('I verified the origin points to this VPS', 'n',
          'DNS resolves, but Launchpad cannot verify the route to your VPS. Confirm it in your DNS or proxy dashboard.');
        if (confirmed) {
          console.log('  Proceeding with DNS origin confirmed by you.');
          break;
        }
        continue;
      }
      if (next === 'Correct the hostname') {
        if (project.actions?.[env.name] || (project.shared?.imported && env.actions)) {
          console.log('  An installed GitHub workflow uses the saved hostname. Restore DNS or update that workflow before migrating it.');
          continue;
        }
        hostname = await askDomain(plan, env, hostname);
      }
    }
    if (hostname !== env.domain) {
      if (plan.ssh.team) {
        if (!canTeam(plan, env, 'edit')) throw new Error('Ask a Maintainer to correct the hostname in setup.');
        saveTeamEnvironment(project, { ...env, domain: hostname });
        status('ok', 'Hostname saved. Run deploy to use the verified shared settings.');
        return;
      }
      if (project.shared) throw new Error('Edit the hostname in setup and publish it to the VPS before deploying.');
      if (!(await yes('Save ' + hostname + ' as the deployment hostname', 'y'))) return;
      saveDomain(plan, env, hostname);
    }
    console.log('Deploy ' + plan.repository + ' (' + env.branch + ') to '
      + plan.vps + ' at https://' + env.domain + '.');
    if (env.postgres || env.redis) {
      console.log('  Managed services: ' + [env.postgres && 'PostgreSQL', env.redis && 'Redis'].filter(Boolean).join(', '));
    }
    if (env.prisma) console.log('  Runs Prisma migrations before updating the app. App rollback does not undo database migrations.');
    if (!(await yes('Deploy this environment now', 'n',
      'Launchpad checks Docker and HTTPS routing, then installs missing packages on supported servers.'))) {
      status('info', "Deployment canceled. Project is saved.");
      return;
    }

    deploymentCheck(2, 'Check SSH access and VPS port');
    prompt.close();
    let preflightArgs;
    let portStatus;
    try {
      try {
        portStatus = manage(plan, env, 'port-check', env.hostPort + '\n');
      } catch (error) {
        if (plan.ssh.team) throw error;
        preflightArgs = enrollManagement(plan, env);
        portStatus = manage(plan, env, 'port-check', env.hostPort + '\n', preflightArgs);
      }
    } finally {
      prompt = openPrompt();
    }
    let candidate = env.hostPort;
    for (;;) {
      if (portStatus === 'available') {
        status('ok', 'SSH reached the VPS; port ' + candidate + ' is available or already assigned to this app.');
        break;
      }
      if (portStatus !== 'occupied') throw new Error('Unexpected response while checking the VPS port.');
      section('VPS port is busy', 'Port ' + candidate + ' is already in use. Enter a different loopback port, or 0 to cancel.');
      candidate = Number(await ask('Replacement VPS port', '', value =>
        value === '0' || (/^\d{4,5}$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535
          && Number(value) !== candidate && plan.environments.every(item => item === env || item.hostPort !== Number(value))),
      { error: 'Choose a different port from 1024 to 65535 that is not assigned to another environment, or enter 0.' }));
      if (candidate === 0) {
        status('info', "Deployment canceled. The saved port is unchanged.");
        return;
      }
      portStatus = manage(plan, env, 'port-check', candidate + '\n', preflightArgs);
    }
    if (candidate !== env.hostPort) {
      if (plan.ssh.team) {
        if (!canTeam(plan, env, 'edit')) throw new Error('Ask a Maintainer to update the VPS port in setup.');
        saveTeamEnvironment(project, { ...env, hostPort: candidate });
        const updated = project.plan.environments.find(item => item.name === env.name);
        env.hostPort = updated.hostPort;
        plan.teamRevision = project.plan.teamRevision;
      } else if (project.shared) throw new Error('Edit the VPS port in setup and publish it to the VPS before deploying.');
      const installed = project.actions?.[env.name];
      const sameWorkflow = installed?.signature === actionsSignature(plan, env);
      env.hostPort = candidate;
      project.answers[env.name + '.hostPort'] = candidate;
      if (sameWorkflow) installed.signature = actionsSignature(plan, env);
      save();
      console.log('Saved replacement VPS port ' + candidate + '. Continuing deployment.');
    }

    connectGitHub();
    if (tlsEmail) {
      project.plan.tlsEmails ??= {};
      project.plan.tlsEmails[env.name] = tlsEmail;
      save();
    }
    prompt.close();
    project.releases ??= {};
    const release = { status: 'deployment started', date: new Date().toISOString() };
    project.releases[env.name] = release;
    save();
    try {
      deploymentCheck(3, 'Build and start the selected release');
      release.commit = await deploy(plan, env, plan.ssh, async () => {
        const tlsPrompt = createInterface({ input: stdin, output: stdout });
        try {
          section('HTTPS certificate', 'Nginx needs a Let’s Encrypt certificate for ' + env.domain + '.');
          console.log('  Subscriber agreement: https://letsencrypt.org/repository/');
          const approve = (await tlsPrompt.question('  Do you accept the agreement and want Launchpad to request the certificate? (y/n) [n]: ')).trim();
          if (!/^(y|yes)$/i.test(approve)) return null;
          for (;;) {
            const email = (await tlsPrompt.question('  Certificate contact email (leave blank to cancel): ')).trim();
            if (!email) return null;
            if (isTlsEmail(email)) {
              project.plan.tlsEmails ??= {};
              project.plan.tlsEmails[env.name] = email;
              save();
              return email;
            }
            console.log('  Enter an email address such as you@example.com.');
          }
        } finally {
          tlsPrompt.close();
        }
      });
      if (!release.commit) {
        release.status = 'waiting for HTTPS approval';
        save();
        status('warn', "Deployment paused. Run vps-launchpad deploy when you are ready to set up HTTPS.");
        return;
      }
      status('ok', 'The app passed its VPS health check.');
      release.status = 'VPS healthy, HTTPS unverified';
      save();
      deploymentCheck(4, 'Verify public HTTPS');
      if (await checkHttps(env.domain, env.healthPath)) {
        release.status = 'live';
        save();
        status('ok', env.name + ' is live at https://' + env.domain + ' · ' + release.commit.slice(0, 12));
        await configureActions(env);
      }
    } catch (error) {
      release.status = 'deployment incomplete';
      save();
      console.error('For the saved server output, open vps-launchpad logs and choose Latest deployment attempt.');
      if (error.exitStatus === 43) {
        throw new Error('The port became busy during deployment. Run deploy again to choose a replacement.');
      }
      throw error;
    }
  } finally {
    prompt.close();
  }
}

const demo = {
  repository: 'example/node-api',
  vps: '203.0.113.10',
  app: 'node-api',
  appPort: 3000,
  environments: [
    { name: 'production', branch: 'main', domain: 'api.example.com', hostPort: 13000, postgres: true, redis: true, prisma: true },
    { name: 'development', branch: 'dev', domain: 'dev-api.example.com', dnsAlias: 'api.example.com', hostPort: 13001, postgres: true, redis: true, prisma: true }
  ]
};

function compose(plan, env) {
  const lines = [
    'name: ' + plan.app + '-' + env.name,
    'services:',
    '  app:',
    '    image: "${APP_IMAGE:?Set APP_IMAGE to the release image}"',
    '    restart: unless-stopped',
    '    env_file: app.env',
    '    ports:',
    '      - "127.0.0.1:' + env.hostPort + ':' + (env.appPort ?? plan.appPort) + '"'
  ];
  if (env.postgres || env.redis) {
    lines.push('    depends_on:');
    if (env.postgres) lines.push('      db:', '        condition: service_healthy');
    if (env.redis) lines.push('      redis:', '        condition: service_healthy');
  }
  if (env.postgres) {
    lines.push(
      '  db:',
      '    image: postgres:16',
      '    restart: unless-stopped',
      '    env_file: db.env',
      '    volumes:',
      '      - pgdata:/var/lib/postgresql/data',
      '    healthcheck:',
      '      test: ["CMD-SHELL", "pg_isready -U $$POSTGRES_USER -d $$POSTGRES_DB"]',
      '      interval: 5s',
      '      timeout: 3s',
      '      retries: 12'
    );
  }
  if (env.redis) {
    lines.push(
      '  redis:',
      '    image: redis:7',
      '    restart: unless-stopped',
      '    command: ["redis-server", "--appendonly", "yes"]',
      '    volumes:',
      '      - redisdata:/data',
      '    healthcheck:',
      '      test: ["CMD", "redis-cli", "ping"]',
      '      interval: 5s',
      '      timeout: 3s',
      '      retries: 12'
    );
  }
  if (env.postgres || env.redis) {
    lines.push('volumes:');
    if (env.postgres) lines.push('  pgdata:');
    if (env.redis) lines.push('  redisdata:');
  }
  return lines.join('\n');
}

function showPlan(plan, showFiles) {
  section('Deployment summary');
  console.log('Repository: ' + plan.repository);
  console.log('VPS: ' + plan.vps);
  console.log('Target: Ubuntu or Debian VPS with Docker Compose and Caddy or Nginx');
  for (const env of plan.environments) {
    const directory = '/opt/apps/' + plan.app + '/' + env.name;
    const services = ['Node.js', ...(env.postgres ? ['PostgreSQL'] : []), ...(env.redis ? ['Redis'] : [])];
    console.log('\n' + env.branch + ' → ' + env.name + ' → https://' + env.domain);
    console.log('  Services: ' + services.join(', '));
    console.log('  Directory: ' + directory);
    console.log('  Compose project: ' + plan.app + '-' + env.name);
    console.log('  Ports: VPS ' + env.hostPort + ' → container ' + (env.appPort ?? plan.appPort));
    console.log('  Push-to-deploy: ' + (env.actions ? 'Enabled in plan' : 'Off in plan'));
    if (env.prisma) console.log('  Release step: run prisma migrate deploy from the release image after PostgreSQL is healthy.');
    if (showFiles) {
      const appEnv = ['NODE_ENV=production', 'PORT=' + (env.appPort ?? plan.appPort)];
      if (env.postgres) appEnv.push('DATABASE_URL=postgresql://app:REPLACE_WITH_URL_ENCODED_PASSWORD@db:5432/app');
      if (env.redis) appEnv.push('REDIS_URL=redis://:REPLACE_WITH_PASSWORD@redis:6379/0');
      console.log('\n--- ' + directory + '/compose.yml ---\n' + compose(plan, env));
      console.log('\n--- ' + directory + '/app.env.example ---\n' + appEnv.join('\n'));
      if (env.postgres) {
        console.log('\n--- ' + directory + '/db.env.example ---\nPOSTGRES_USER=app\nPOSTGRES_DB=app\nPOSTGRES_PASSWORD=REPLACE_WITH_PASSWORD');
      }
      console.log('\n--- Caddy site fragment ---\n' + env.domain + ' {\n  reverse_proxy 127.0.0.1:' + env.hostPort + '\n}');
    }
  }
  console.log('\nPlanned CI/CD: mapped branch push → build release image → deploy over SSH → check HTTPS health.');
  console.log('Use vps-launchpad deploy to apply a saved plan to a VPS with Docker Compose and host Caddy. You can enable GitHub Actions in setup.');
}

try {
  if (args.length === 1 && args[0] === 'login') {
    connectGitHub();
    status('ok', "GitHub connected. Run vps-launchpad to choose a repository.");
  } else if (emailOptions.length > 1
      || Boolean(tlsEmail) !== acmeTerms
      || (emailOptions.length && !isTlsEmail(tlsEmail))
      || ((acmeTerms || emailOptions.length) && !args.some(arg => ['deploy', '--deploy'].includes(arg)))) {
    throw new Error('Use both --tls-email=YOUR_EMAIL and --accept-acme-terms with deploy to request a certificate.');
  } else if (args.some(arg => !['--help', '--demo', '--show-files', '--security', '--deploy', 'deploy', 'setup', 'info', 'env', 'logs', 'doctor', 'scale', 'monitor', 'alerts', 'backup', 'restore', 'access', '--accept-acme-terms', ...(args[0] === 'alerts' ? ['test', 'status'] : []), ...(args[0] === 'backup' ? ['configure', 'run', 'retry', 'status'] : [])].includes(arg) && !arg.startsWith('--tls-email='))) {
    throw new Error('Unknown option. Run with --help for usage.');
  } else if (args.includes('--help')) {
    console.log('Usage: vps-launchpad [--demo] [--show-files]\n' +
      '       vps-launchpad setup [--show-files]\n' +
      '       vps-launchpad deploy [--show-files]\n' +
      '       vps-launchpad info | env | logs | doctor | scale | monitor | access\n' +
      '       vps-launchpad alerts [setup | test | status]\n' +
      '       vps-launchpad backup [configure | run | status | retry]\n' +
      '       vps-launchpad restore\n' +
      '       vps-launchpad doctor --security\n' +
      '       vps-launchpad login\n\n' +
      '  --demo        Preview sample DNS and deployment settings without network checks.\n' +
      '  --show-files  Print Docker Compose, env examples, and Caddy fragments.\n' +
      '  --tls-email=EMAIL --accept-acme-terms  Allow Certbot to request an Nginx certificate.');
  } else {
    const isDemo = args.includes('--demo');
    const alertsTask = args[0] === 'alerts' ? args[1] : undefined;
    const backupTask = args[0] === 'backup' ? args[1] : undefined;
    const parsed = ['setup', 'test', 'status'].includes(alertsTask) || ['configure', 'run', 'retry', 'status'].includes(backupTask)
      ? [args[0], ...args.slice(2)] : args;
    const modes = parsed.filter(arg => ['setup', 'deploy', '--deploy', 'info', 'env', 'logs', 'doctor', 'scale', 'monitor', 'alerts', 'backup', 'restore', 'access'].includes(arg));
    if (modes.length > 1) throw new Error('Choose one command: setup, deploy, info, env, logs, doctor, scale, monitor, alerts, backup, restore, or access.');
    const mode = modes[0] === '--deploy' ? 'deploy' : modes[0] ?? 'preview';
    const showFiles = args.includes('--show-files');
    const securityOnly = args.includes('--security');
    if (securityOnly && mode !== 'doctor') throw new Error('Use --security with the doctor command.');
    if (isDemo && mode !== 'preview') throw new Error('--demo cannot be combined with a project command.');
    if (isDemo) {
      showDns(dnsRecords(demo));
      showPlan(demo, showFiles);
    } else {
      await wizard(mode, showFiles, securityOnly, alertsTask, backupTask);
    }
  }
} catch (error) {
  status('error', 'VPS Launchpad: ' + error.message, { stream: stderr });
  process.exitCode = 1;
}
