#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { isIP } from 'node:net';
import { checkDns, dnsRecords, isHostname, normalizeHostname, showDns } from './dns.mjs';
import { checkHttps, deploy } from './deploy.mjs';
import { listProjects, saveProject } from './projects.mjs';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';

const args = process.argv.slice(2);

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

async function wizard(mode, showFiles) {
  if (!stdin.isTTY) throw new Error('Run from a terminal, or use --demo.');
  const prompt = createInterface({ input: stdin, output: stdout });
  prompt.once('SIGINT', () => {
    console.error('\nStopped. Completed setup answers are saved.');
    process.exit(130);
  });

  async function ask(label, fallback, validate) {
    for (;;) {
      const response = (await prompt.question(label + (fallback ? ' [' + fallback + ']' : '') + ': ')).trim();
      const value = response || fallback || '';
      if (validate(value)) return value;
      console.log('Enter a valid value for ' + label.toLowerCase() + '.');
    }
  }

  async function pick(label, choices, preferred) {
    if (choices.length === 0) throw new Error('No choices available for ' + label.toLowerCase() + '.');
    choices.forEach((choice, index) => console.log('  ' + (index + 1) + '. ' + choice));
    const index = choices.indexOf(preferred);
    const number = await ask(label, String(index < 0 ? 1 : index + 1), value =>
      /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= choices.length
    );
    return choices[Number(number) - 1];
  }

  const yes = async (label, fallback = 'y') =>
    (await ask(label + ' (y/n)', fallback, value => /^[yn]$/i.test(value))).toLowerCase() === 'y';

  const projects = mode === 'preview' ? [] : listProjects();
  const plans = projects.map((item, index) => {
    const name = item.answers.repository ?? item.defaults?.repository ?? 'New project';
    return (index + 1) + ' · ' + name + ' (' + (item.ready ? 'ready' : 'setup unfinished') + ')';
  });

  try {
    if (mode === 'deploy' && !projects.length) {
      throw new Error('No saved projects. Run vps-launchpad setup first.');
    }

    let project = { answers: {}, releases: {} };
    if (mode !== 'preview' && projects.length) {
      const choices = mode === 'setup' ? ['Set up a new project', ...plans] : plans;
      const selected = await pick(mode === 'setup' ? 'Create or open a project' : 'Project to deploy', choices);
      if (plans.includes(selected)) project = projects[plans.indexOf(selected)];
    }
    const save = () => { if (mode !== 'preview') saveProject(project); };

    if (mode === 'setup' && project.ready) {
      showPlan(project.plan, showFiles);
      if (!(await yes('Edit saved settings', 'n'))) return;
      project.defaults = project.answers;
      project.answers = {};
      project.ready = false;
      save();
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

      const validRepo = value => /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(value);
      const repository = await answer('repository', async previous => {
        const repos = githubList('user/repos?per_page=100&sort=updated', '.[].full_name');
        const manual = 'Enter owner/repository manually';
        const selected = await pick('GitHub repository', [...repos, manual], previous);
        return selected === manual ? ask('Repository (owner/name)', previous, validRepo) : selected;
      }, validRepo);
      const branches = githubList('repos/' + repository + '/branches?per_page=100', '.[].name');
      const validVps = value => (isIP(value) !== 0 && !value.includes('%')) || isHostname(value);
      const vps = await answer('vps', async previous =>
        normalizeHostname(await ask('VPS public IP or existing DNS hostname', previous, validVps)), validVps);
      const slug = repository.split('/')[1].toLowerCase().replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
      const validApp = value => /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(value);
      const app = await answer('app', previous => ask('App name', previous ?? (slug || 'node-api'), validApp), validApp);
      const validPort = value => Number.isInteger(Number(value)) && /^\d+$/.test(String(value))
        && Number(value) >= 1 && Number(value) <= 65535;
      const port = (key, label, fallback, valid = validPort) => answer(key, async previous =>
        Number(await ask(label, String(previous ?? fallback), valid)), valid);
      const appPort = await port('appPort', 'Port inside the Node container', 3000);
      const flag = (key, label, fallback) => answer(key, previous =>
        yes(label, typeof previous === 'boolean' ? (previous ? 'y' : 'n') : fallback));

      async function environment(name, candidates, preferred, other) {
        console.log('\n' + name.toUpperCase());
        const branch = await answer(name + '.branch', previous =>
          pick('Branch', candidates, previous ?? preferred), value => candidates.includes(value));
        const validDomain = value => isHostname(value) && normalizeHostname(value) !== other?.domain
          && normalizeHostname(value) !== vps;
        const domain = await answer(name + '.domain', async previous =>
          normalizeHostname(await ask('App domain', previous, validDomain)), validDomain);
        const hostPort = await port(name + '.hostPort', 'Local VPS port for Caddy',
          name === 'production' ? 13000 : 13001, value =>
            validPort(value) && Number(value) >= 1024 && Number(value) !== other?.hostPort);
        const postgres = await flag(name + '.postgres', 'Include PostgreSQL in preview', 'n');
        const redis = await flag(name + '.redis', 'Include Redis in preview', 'n');
        const prisma = postgres && await flag(name + '.prisma', 'Plan Prisma migrations', 'n');
        return { name, branch, domain, hostPort, postgres, redis, prisma };
      }

      const production = await environment('production', branches, 'main');
      const environments = [production];
      if (branches.length > 1 && await flag('addDevelopment', 'Add a development environment', 'y')) {
        const development = await environment('development', branches.filter(branch => branch !== production.branch), 'dev', production);
        if (isIP(vps) && !production.domain.endsWith('.' + development.domain)
            && await flag('aliasDevelopment', 'Use a CNAME from development to production (development subdomains only)', 'n')) {
          development.dnsAlias = production.domain;
        }
        environments.push(development);
      }

      const plan = { repository, vps, app, appPort, environments };
      if (mode !== 'preview') {
        const validUser = value => /^[a-z_][a-z0-9_-]{0,31}$/i.test(value);
        const user = await answer('ssh.user', previous => ask('Existing VPS SSH username', previous, validUser), validUser);
        const sshPort = await port('ssh.port', 'SSH port', 22);
        plan.ssh = { user, port: sshPort };
      }

      const records = dnsRecords(plan);
      showDns(records);
      if (!project.answers.dnsDone) {
        while (await yes('Check DNS now', 'n')) {
          const results = await checkDns(records, vps);
          results.forEach(result => console.log(result));
          if (results.every(result => result.startsWith('OK:'))) break;
          console.log('Retry after updating DNS, or continue with a saved plan.');
        }
        project.answers.dnsDone = true;
      }

      project.plan = plan;
      project.ready = true;
      delete project.defaults;
      save();
    }

    const plan = project.plan;
    showPlan(plan, showFiles);
    if (mode === 'setup') {
      console.log('Project saved. Run vps-launchpad deploy when you are ready.');
      return;
    }
    if (mode !== 'deploy') return;

    const labels = plan.environments.map(env => {
      const release = project.releases?.[env.name];
      const status = release ? ' · ' + release.status : '';
      return env.name + ' · ' + env.branch + ' · ' + env.domain + status;
    });
    const selected = await pick('Environment to deploy', labels, labels[1]);
    const env = plan.environments[labels.indexOf(selected)];
    if (env.postgres || env.redis) {
      throw new Error('Deployment supports standalone Node apps. Edit this environment in setup to remove PostgreSQL and Redis.');
    }
    console.log('Deploy ' + plan.repository + ' (' + env.branch + ') to '
      + plan.ssh.user + '@' + plan.vps + ' at https://' + env.domain + '.');
    if (!(await yes('Deploy this environment now', 'n'))) {
      console.log('Deployment canceled. Project is saved.');
      return;
    }

    connectGitHub();
    prompt.close();
    project.releases ??= {};
    const release = { status: 'deployment started', date: new Date().toISOString() };
    project.releases[env.name] = release;
    save();
    try {
      release.commit = deploy(plan, env, plan.ssh);
      release.status = 'VPS healthy, HTTPS unverified';
      save();
      if (await checkHttps(env.domain)) {
        release.status = 'live';
        save();
      }
    } catch (error) {
      release.status = 'deployment incomplete';
      save();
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
    '      - "127.0.0.1:' + env.hostPort + ':' + plan.appPort + '"'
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
  console.log('\nVPS Launchpad | Deployment preview');
  console.log('Repository: ' + plan.repository);
  console.log('VPS: ' + plan.vps);
  console.log('Target: Ubuntu VPS with Docker Compose and host Caddy');
  for (const env of plan.environments) {
    const directory = '/opt/apps/' + plan.app + '/' + env.name;
    const services = ['Node.js', ...(env.postgres ? ['PostgreSQL'] : []), ...(env.redis ? ['Redis'] : [])];
    console.log('\n' + env.branch + ' → ' + env.name + ' → https://' + env.domain);
    console.log('  Services: ' + services.join(', '));
    console.log('  Directory: ' + directory);
    console.log('  Compose project: ' + plan.app + '-' + env.name);
    console.log('  Caddy upstream: 127.0.0.1:' + env.hostPort);
    console.log('  GitHub Actions environment: ' + env.name + ' (planned)');
    if (env.prisma) console.log('  Release step: run prisma migrate deploy from the release image after PostgreSQL is healthy.');
    if (showFiles) {
      const appEnv = ['NODE_ENV=production', 'PORT=' + plan.appPort];
      if (env.postgres) appEnv.push('DATABASE_URL=postgresql://app:REPLACE_WITH_URL_ENCODED_PASSWORD@db:5432/app');
      if (env.redis) appEnv.push('REDIS_URL=redis://redis:6379');
      console.log('\n--- ' + directory + '/compose.yml ---\n' + compose(plan, env));
      console.log('\n--- ' + directory + '/app.env.example ---\n' + appEnv.join('\n'));
      if (env.postgres) {
        console.log('\n--- ' + directory + '/db.env.example ---\nPOSTGRES_USER=app\nPOSTGRES_DB=app\nPOSTGRES_PASSWORD=REPLACE_WITH_PASSWORD');
      }
      console.log('\n--- Caddy site fragment ---\n' + env.domain + ' {\n  reverse_proxy 127.0.0.1:' + env.hostPort + '\n}');
    }
  }
  console.log('\nPlanned CI/CD: mapped branch push → build release image → deploy over SSH → check HTTPS health.');
  console.log('Use vps-launchpad deploy to apply a saved plan to a VPS with Docker Compose and host Caddy. GitHub Actions setup is pending.');
}

try {
  if (args.length === 1 && args[0] === 'login') {
    connectGitHub();
    console.log('GitHub connected. Run vps-launchpad to choose a repository.');
  } else if (args.some(arg => !['--help', '--demo', '--show-files', '--deploy', 'deploy', 'setup'].includes(arg))) {
    throw new Error('Unknown option. Run with --help for usage.');
  } else if (args.includes('--help')) {
    console.log('Usage: vps-launchpad [--demo] [--show-files]\n' +
      '       vps-launchpad setup [--show-files]\n' +
      '       vps-launchpad deploy [--show-files]\n' +
      '       vps-launchpad login\n\n' +
      '  --demo        Preview sample DNS and deployment settings without network checks.\n' +
      '  --show-files  Print Docker Compose, env examples, and Caddy fragments.');
  } else {
    const isDemo = args.includes('--demo');
    const mode = args.includes('--deploy') || args.includes('deploy') ? 'deploy' : args.includes('setup') ? 'setup' : 'preview';
    if (mode === 'deploy' && args.includes('setup')) throw new Error('Choose either setup or deploy.');
    const showFiles = args.includes('--show-files');
    if (isDemo && mode !== 'preview') throw new Error('--demo cannot be combined with setup or deploy.');
    if (isDemo) {
      showDns(dnsRecords(demo));
      showPlan(demo, showFiles);
    } else {
      await wizard(mode, showFiles);
    }
  }
} catch (error) {
  console.error('VPS Launchpad: ' + error.message);
  process.exitCode = 1;
}
