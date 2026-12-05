import { heading, status } from './terminal.mjs';
import { teamCall, teamServers } from './team-ssh.mjs';

const printable = value => String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
const serverLabel = ({ vps, ssh }) => ssh.user + '@' + (vps.includes(':') ? '[' + vps + ']' : vps) + ':' + ssh.port;

export async function alertsMenu({ ask, pick, secret, yes, task }) {
  const servers = teamServers();
  if (!servers.length) throw new Error('No team VPS connections saved. Use access → Set up or upgrade a team server first.');
  const labels = servers.map(serverLabel);
  const choice = await pick('VPS', [...labels, 'Back'], labels[0]);
  if (choice === 'Back') return;
  const { vps, ssh } = servers[labels.indexOf(choice)];
  const identity = teamCall(vps, ssh, 'whoami');
  if (!identity.alerts) throw new Error('Install the latest VPS helper through access → Set up or upgrade a team server.');
  if (!identity.owner) throw new Error('Server Owner access is required to manage VPS alerts.');
  const call = (action, data) => teamCall(vps, ssh, 'alerts-' + action, data, 55_000);

  async function selectEntry(label, entries, display) {
    const options = entries.map(display);
    if (options.length === 0) {
      console.log('  No entries available.');
      return null;
    }
    const selected = await pick(label, [...options, 'Back'], 'Back');
    return selected === 'Back' ? null : entries[options.indexOf(selected)];
  }

  async function setup() {
    heading('Set up Telegram alerts', 'In Telegram, open @BotFather and use /newbot to create a dedicated alerts bot.');
    for (;;) {
      const token = (await secret('Telegram bot token (hidden, blank cancels)')).trim();
      if (!token) return false;
      if (!/^\d{4,20}:[A-Za-z0-9_-]{20,100}$/.test(token)) {
        status('warn', 'Paste the bot token from BotFather.');
        continue;
      }
      const result = call('setup', { token });
      status('ok', 'Telegram bot @' + printable(result.bot) + ' is configured.');
      return true;
    }
  }

  const selectChat = data => selectEntry('Telegram recipient', Object.entries(data.chats),
    ([id, entry]) => printable(entry.name) + ' · ' + id);
  const selectScope = (scopes, keys = Object.keys(scopes)) =>
    selectEntry('Alert scope', keys, key => key === 'host' ? scopes[key] : key + ' · ' + printable(scopes[key] ?? 'removed'));

  async function pair() {
    const data = call('status');
    const scope = await selectScope(data.scopes);
    if (!scope) return;
    const { code, bot } = call('pair-start', { scope });
    console.log('  Send this to the teammate. It expires in 10 minutes.');
    console.log('  https://t.me/' + bot + '?start=' + code);
    console.log('  For a group, add @' + bot + ' and send /start@' + bot + ' ' + code);
    const actions = ['Check Telegram', 'Cancel'];
    for (;;) {
      const action = await pick('After they tap Start or send the group command', actions, 'Check Telegram');
      if (action === 'Cancel') return;
      const recipient = call('pair-read', { code });
      if (!recipient) {
        status('info', 'Pairing message is still pending.');
        continue;
      }
      if (await yes('Approve ' + printable(recipient.name) + ' · ' + recipient.id, 'n',
        'Verify the intended chat before approving this subscription.')) {
        call('pair-approve', { code, chat: recipient.id });
        status('ok', 'Recipient subscribed to ' + scope + '.');
        if (await yes('Send a test alert to this chat', 'y')) {
          call('test', { chat: recipient.id });
          status('ok', 'Test alert accepted by Telegram.');
        }
      }
      return;
    }
  }

  async function test(data) {
    const chat = await selectChat(data);
    if (!chat) return;
    call('test', { chat: chat[0] });
    status('ok', 'Test alert accepted by Telegram.');
  }

  function show(data) {
    heading('Alerts status', choice);
    console.log('  Bot             ' + (data.bot ? '@' + printable(data.bot) : 'Configure Telegram first'));
    console.log('  Checks          ' + (data.running ? 'active' : 'paused or not configured'));
    console.log('  Last check      ' + printable(data.lastCheck ?? 'pending'));
    console.log('  Active alerts   ' + data.incidents);
    console.log('  Queued alerts   ' + data.pending);
    for (const [id, entry] of Object.entries(data.chats)) {
      console.log('  ' + printable(entry.name) + ' · ' + id + ' · ' + (entry.scopes.join(', ') || 'no subscriptions'));
    }
    for (const [key, url] of Object.entries(data.watches)) console.log('  ' + key + ' · ' + printable(url));
    if (data.deliveryIssue) status('warn', 'Last delivery issue · ' + printable(data.deliveryIssue));
  }

  if (task === 'status') return show(call('status'));
  if (task === 'test') return await test(call('status'));
  if (task === 'setup') {
    if (await setup()) await pair();
    return;
  }
  for (;;) {
    const data = call('status');
    const menu = data.bot
      ? ['Pair a Telegram chat', 'Subscribe an existing chat', 'Remove a subscription', 'Remove a chat',
        'Add external uptime watch', 'Remove external uptime watch', 'Send test alert', 'View status',
        data.running ? 'Pause checks' : 'Resume checks', 'Set up Telegram', 'Back']
      : ['Set up Telegram', 'View status', 'Back'];
    const action = await pick('Alerts', menu, menu[0]);
    if (action === 'Back') return;
    if (action === 'Set up Telegram') {
      if (await setup()) await pair();
    } else if (action === 'View status') show(data);
    else if (action === 'Pair a Telegram chat') await pair();
    else if (action === 'Send test alert') await test(data);
    else if (action === 'Add external uptime watch') {
      const url = await ask('Public health URL', '', value =>
        /^https:\/\/[A-Za-z0-9.-]+(?:\/[A-Za-z0-9_./~-]*)?$/.test(value),
      { hint: 'Select a VPS separate from the app, then enter its public HTTPS health endpoint.' });
      const result = call('watch-add', { url });
      status('ok', 'Uptime watch saved. Pair or subscribe a chat to receive alerts.');
      const chat = await selectChat(data);
      if (chat) call('subscribe', { scope: result.scope, chat: chat[0] });
    } else if (action === 'Remove external uptime watch') {
      const scope = await selectScope(data.scopes, Object.keys(data.watches));
      if (scope && await yes('Remove this uptime watch', 'n')) call('watch-remove', { scope });
    } else if (action === 'Pause checks' || action === 'Resume checks') {
      call(action === 'Pause checks' ? 'pause' : 'resume');
    } else {
      const chat = await selectChat(data);
      if (!chat) continue;
      if (action === 'Remove a chat') {
        if (await yes('Remove all subscriptions for ' + printable(chat[1].name), 'n')) {
          call('forget', { chat: chat[0] });
        }
        continue;
      }
      const removing = action === 'Remove a subscription';
      const scope = await selectScope(data.scopes, removing ? chat[1].scopes : undefined);
      if (scope) {
        call(removing ? 'unsubscribe' : 'subscribe', { scope, chat: chat[0] });
        status('ok', 'Subscription updated.');
      }
    }
  }
}
