import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const projects = join(homedir(), '.vps-launchpad', 'projects');

export function listProjects() {
  mkdirSync(projects, { recursive: true, mode: 0o700 });
  return readdirSync(projects).filter(name => /^[\da-f-]{36}\.json$/.test(name))
    .map(name => JSON.parse(readFileSync(join(projects, name), 'utf8')))
    .sort((a, b) => b.updated.localeCompare(a.updated));
}

export function saveProject(project) {
  project.id ??= randomUUID();
  if (!/^[\da-f-]{36}$/.test(project.id)) throw new Error('Invalid saved project ID.');
  project.updated = new Date().toISOString();
  mkdirSync(projects, { recursive: true, mode: 0o700 });
  const destination = join(projects, project.id + '.json');
  const staging = destination + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(staging, JSON.stringify(project, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    chmodSync(staging, 0o600);
    renameSync(staging, destination);
  } finally {
    rmSync(staging, { force: true });
  }
}

export function deleteProject(id) {
  if (typeof id !== 'string' || !/^[\da-f-]{36}$/.test(id)) throw new Error('Invalid saved project ID.');
  const deleted = join(homedir(), '.vps-launchpad', 'deleted-projects');
  mkdirSync(deleted, { recursive: true, mode: 0o700 });
  renameSync(join(projects, id + '.json'), join(deleted, id + '.' + randomUUID() + '.json'));
}
