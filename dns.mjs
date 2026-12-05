import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { heading, style } from './terminal.mjs';

export function normalizeHostname(value) {
  return value.toLowerCase().replace(/\.$/, '');
}

export function isHostname(value) {
  const hostname = normalizeHostname(value);
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const labels = hostname.split('.');
  return hostname.length <= 253 && labels.length >= 2
    && /^[a-z]/.test(labels.at(-1)) && labels.every(part => label.test(part));
}

export function dnsRecords(plan) {
  return plan.environments.map(env => {
    const family = isIP(plan.vps);
    const alias = env.dnsAlias;
    return {
      domain: env.domain,
      type: alias || !family ? 'CNAME' : family === 4 ? 'A' : 'AAAA',
      value: alias || plan.vps
    };
  });
}

export function showDns(records) {
  heading('DNS setup');
  console.log('Open the DNS settings for each hostname and add these records with your provider’s default TTL.');
  const nameWidth = Math.max(4, ...records.map(record => record.domain.length));
  console.log('  ' + style('Name'.padEnd(nameWidth) + '  Type   Value', '1'));
  for (const { domain, type, value } of records) {
    console.log('  ' + domain.padEnd(nameWidth) + '  ' + type.padEnd(5) + '  ' + value);
  }
  console.log('If your provider appends the zone name, enter only the part before the zone, or @ for the zone itself.');
  if (records.some(record => record.type === 'CNAME')) {
    console.log('Use CNAME on a subdomain. For a zone apex, enter the VPS public IP in the wizard to get an A or AAAA record.');
    console.log('A CNAME replaces other records at that name. Review existing records before changing them.');
  }
}

function canonicalAddress(address) {
  return isIP(address) === 6 ? new URL('http://[' + address + ']/').hostname : address;
}

export async function inspectDns(record, vps) {
  const resolver = new Resolver({ timeout: 2500, tries: 2 });
  async function lookup(query) {
    try {
      return await query();
    } catch (error) {
      if (['ENODATA', 'ENOTFOUND'].includes(error.code)) return [];
      throw error;
    }
  }

  let addresses = [];
  try {
    const [ipv4, ipv6] = await Promise.all([
      lookup(() => resolver.resolve4(record.domain)),
      lookup(() => resolver.resolve6(record.domain))
    ]);
    addresses = [...ipv4, ...ipv6];
    if (!addresses.length) {
      return { state: 'missing', addresses, message: 'Pending: ' + record.domain + ' has no A or AAAA record.' };
    }

    const aliases = record.type === 'CNAME' ? await lookup(() => resolver.resolveCname(record.domain)) : [];
    const expected = isIP(vps) ? [vps] : [
      ...await lookup(() => resolver.resolve4(vps)),
      ...await lookup(() => resolver.resolve6(vps))
    ];
    const expectedSet = new Set(expected.map(canonicalAddress));
    const matchesVps = expectedSet.size > 0 && addresses.every(address => expectedSet.has(canonicalAddress(address)));
    const matchesAlias = record.type !== 'CNAME'
      || (aliases.length === 1 && normalizeHostname(aliases[0]) === normalizeHostname(record.value));
    if (!matchesVps || !matchesAlias) {
      const expectedResult = record.type === 'CNAME' ? 'CNAME to ' + record.value + '; VPS ' + vps : 'VPS ' + vps;
      return { state: 'mismatch', addresses, message: 'Mismatch: ' + record.domain + ' resolves to '
        + addresses.join(', ') + (aliases.length ? ' via ' + aliases.join(', ') : '')
        + '. Expected ' + expectedResult + '.' };
    }
    return { state: 'verified', addresses, message: 'Verified: ' + record.domain + ' → ' + addresses.join(', ') };
  } catch (error) {
    return { state: 'error', addresses, message: 'DNS lookup could not be completed for '
      + record.domain + ' (' + (error.code ?? 'resolver error') + ').' };
  }
}

export async function checkDns(records, vps) {
  return Promise.all(records.map(record => inspectDns(record, vps)));
}
