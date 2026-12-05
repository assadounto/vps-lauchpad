import { heading, status } from './terminal.mjs';
import { teamCall, teamServers } from './team-ssh.mjs';

const printable = input => String(input).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
const labelFor = ({ vps, ssh }) => ssh.user + '@' + (vps.includes(':') ? '[' + vps + ']' : vps) + ':' + ssh.port;
const levelMap = new Map([['ok', 'ok'], ['warn', 'warn'], ['fail', 'error'], ['info', 'info']]);

export function renderSecurity(label, report) {
  if (!Array.isArray(report.sections) || !report.sections.length
      || report.sections.some(section => !Array.isArray(section.findings))) {
    throw new Error('The VPS returned an invalid security report.');
  }
  heading('VPS security check', label);
  let flagged = 0;
  let warnings = 0;
  for (const section of report.sections) {
    heading(printable(section.name));
    for (const { level, message } of section.findings) {
      status(levelMap.get(level) ?? 'info', printable(message));
      if (level === 'fail') flagged++;
      if (level === 'warn') warnings++;
    }
  }
  heading('Findings', flagged + ' high-priority · ' + warnings + ' to review');
  console.log('  This check reads the VPS configuration and local bindings. Internet reachability was not tested.');
  return flagged;
}

export async function securityMenu(pick) {
  const servers = teamServers();
  if (!servers.length) throw new Error('No team VPS connections saved. Use access → Set up or upgrade a team server first.');
  const labels = servers.map(labelFor);
  const choice = await pick('VPS', [...labels, 'Back'], labels[0]);
  if (choice === 'Back') return;
  const { vps, ssh } = servers[labels.indexOf(choice)];
  const identity = teamCall(vps, ssh, 'whoami');
  if (!identity.security) throw new Error('Install the latest VPS helper through access → Set up or upgrade a team server.');
  if (!identity.owner) throw new Error('Server Owner access is required to run the VPS security check.');
  console.log('  Reading SSH, network, and update settings from ' + choice + '…');
  const report = teamCall(vps, ssh, 'security-check', { sshPort: ssh.port }, 60_000);
  if (renderSecurity(choice, report)) process.exitCode = 1;
}
