import { env, stdout, stderr } from 'node:process';

export function style(text, code, stream = stdout) {
  if (!stream.isTTY || Object.hasOwn(env, 'NO_COLOR') || env.TERM === 'dumb') return text;
  return '\x1b[' + code + 'm' + text + '\x1b[0m';
}

const statuses = {
  ok: ['✓', 'PASS', '32'],
  warn: ['!', 'WARN', '33'],
  error: ['×', 'FAIL', '31'],
  step: ['›', 'STEP', '36'],
  info: ['•', 'INFO', '36']
};

export function status(kind, message, { stream = stdout } = {}) {
  const [mark, label, color] = statuses[kind];
  const compact = stream.isTTY && !Object.hasOwn(env, 'NO_COLOR') && env.TERM !== 'dumb';
  stream.write('  ' + style(compact ? mark : label, color, stream) + ' ' + message + '\n');
}

export function heading(title, hint) {
  const width = Math.min(Math.max(12, title.length), Math.max(12, (stdout.columns ?? 80) - 2));
  stdout.write('\n  ' + style(title, '1;36') + '\n  ' + style('─'.repeat(width), '2') + '\n');
  if (hint) stdout.write('  ' + hint + '\n');
}

export function banner(title) {
  stdout.write('\n  ' + style('VPS Launchpad', '1;36') + '  ' + style('│', '2') + '  ' + title + '\n');
}

export function menuRow(index, value, isDefault) {
  const marker = isDefault ? style('›', '36') : ' ';
  stdout.write('  ' + marker + ' ' + style(String(index) + ')', '36') + ' ' + value + '\n');
}

export function deploymentCheck(number, message) {
  status('step', '[' + number + '/4] ' + message);
}

export function diagnostic(line) {
  const marker = /^(PASS|WARN|FAIL|INFO) (.*)$/.exec(line);
  if (!marker) {
    stdout.write('  ' + line + '\n');
    return;
  }
  status({ PASS: 'ok', WARN: 'warn', FAIL: 'error', INFO: 'info' }[marker[1]], marker[2]);
}
