#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { isIP } from 'node:net';
import { checkDns, dnsRecords, isHostname, normalizeHostname, showDns } from './dns.mjs';
import { checkHttps, deploy } from './deploy.mjs';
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

async function wizard(deployMode, showFiles) {
  if (!stdin.isTTY) throw new Error('Run from a terminal, or use --demo.');
  connectGitHub();
  const prompt = createInterface({ input: stdin, output: stdout });
  prompt.once('SIGINT', () => {
    console.error('\nPreview canceled.');
    process.exit(130);
  });

  async function ask(label, fallback, validate) {
    for (;;) {
      const response = (await prompt.question(label + (fallback ? ' [' + fallback + ']' : '') + ': ')).trim();
      const value = response || fallback;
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

  try {
    const repos = githubList('user/repos?per_page=100&sort=updated', '.[].full_name');
    const repository = await pick('GitHub repository', repos);
    const branches = githubList('repos/' + repository + '/branches?per_page=100', '.[].name');
    const vps = normalizeHostname(await ask('VPS public IP or existing DNS hostname', '', value =>
      (isIP(value) !== 0 && !value.includes('%')) || isHostname(value)
    ));
    const slug = repository.split('/')[1].toLowerCase().replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
    const app = await ask('App name', slug || 'node-api', value => /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(value));
    const appPort = Number(await ask('Port inside the Node container', '3000', value =>
      /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535
    ));

    async function environment(name, candidates, preferred, previous) {
      console.log('\n' + name.toUpperCase());
      const branch = await pick('Branch', candidates, preferred);
      const domain = normalizeHostname(await ask(
        'App domain (different from the VPS hostname and other environments)', '', value =>
          isHostname(value) && normalizeHostname(value) !== previous?.domain && normalizeHostname(value) !== vps
      ));
      const hostPort = Number(await ask('Local VPS port for Caddy', name === 'production' ? '13000' : '13001', value =>
        /^\d+$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535 && Number(value) !== previous?.hostPort
      ));
      const postgres = await yes('Include PostgreSQL');
      const redis = await yes('Include Redis');
      const prisma = postgres && await yes('Run Prisma migrations during deployment', 'n');
      return { name, branch, domain, hostPort, postgres, redis, prisma };
    }

    const production = await environment('production', branches, 'main');
    const environments = [production];
    if (branches.length > 1 && await yes('Add a development environment')) {
      environments.push(await environment('development', branches.filter(branch => branch !== production.branch), 'dev', production));
    }
    const plan = { repository, vps, app, appPort, environments };
    const development = environments[1];
    if (development && isIP(vps) && !production.domain.endsWith('.' + development.domain)
        && await yes('Use a CNAME from development to production (development subdomains only)', 'n')) {
      development.dnsAlias = production.domain;
    }
    const records = dnsRecords(plan);
    showDns(records);
    console.log('Check after saving the records. If DNS is pending, you can retry or continue to the preview.');
    while (await yes('Check DNS now', 'n')) {
      const results = await checkDns(records, vps);
      results.forEach(result => console.log(result));
      if (results.every(result => result.startsWith('OK:'))) break;
      console.log('If you use a DNS proxy or flattened CNAME, its public answers may differ from the records you entered.');
    }
    if (!deployMode) return plan;

    showPlan(plan, showFiles);
    const name = await pick('Environment to deploy now', environments.map(env => env.name), 'development');
    const selected = environments.find(env => env.name === name);
    if (selected.postgres || selected.redis) {
      throw new Error('First deployment supports standalone Node apps. Rerun and answer No to PostgreSQL and Redis for this environment.');
    }
    const user = await ask('Existing VPS SSH username', '', value => /^[a-z_][a-z0-9_-]{0,31}$/i.test(value));
    const port = await ask('SSH port', '22', value => /^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) <= 65535);
    console.log('Deploy ' + plan.repository + ' (' + selected.branch + ') to '
      + user + '@' + plan.vps + ' at https://' + selected.domain + '.');
    if (await yes('Build the app on the VPS and add its Caddy route', 'n')) {
      prompt.close();
      deploy(plan, selected, { user, port });
      await checkHttps(selected.domain);
    } else {
      console.log('Deployment canceled.');
    }
    return plan;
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
  console.log('Use --deploy for a first deployment to a VPS with Docker Compose and host Caddy. GitHub Actions setup is pending.');
}

try {
  if (args.length === 1 && args[0] === 'login') {
    connectGitHub();
    console.log('GitHub connected. Run vps-launchpad to choose a repository.');
  } else if (args.some(arg => !['--help', '--demo', '--show-files', '--deploy'].includes(arg))) {
    throw new Error('Unknown option. Run with --help for usage.');
  } else if (args.includes('--help')) {
    console.log('Usage: vps-launchpad [--demo] [--show-files]\n' +
      '       vps-launchpad --deploy [--show-files]\n' +
      '       vps-launchpad login\n\n' +
      '  --demo        Preview sample DNS and deployment settings without network checks.\n' +
      '  --show-files  Print Docker Compose, env examples, and Caddy fragments.');
  } else {
    const isDemo = args.includes('--demo');
    const deployMode = args.includes('--deploy');
    const showFiles = args.includes('--show-files');
    if (isDemo && deployMode) throw new Error('--demo and --deploy cannot be used together.');
    if (isDemo) {
      showDns(dnsRecords(demo));
      showPlan(demo, showFiles);
    } else {
      const plan = await wizard(deployMode, showFiles);
      if (!deployMode) showPlan(plan, showFiles);
    }
  }
} catch (error) {
  console.error('VPS Launchpad: ' + error.message);
  process.exitCode = 1;
}
