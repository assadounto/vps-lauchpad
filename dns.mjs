import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';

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
  console.log('\nDNS setup\n─────────');
  console.log('Open the DNS settings for each hostname and add these records with your provider’s default TTL.');
  const nameWidth = Math.max(4, ...records.map(record => record.domain.length));
  console.log('  ' + 'Name'.padEnd(nameWidth) + '  Type   Value');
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

export async function checkDns(records, vps) {
  const resolver = new Resolver({ timeout: 2500, tries: 2 });
  const expected = canonicalAddress(vps);
  const direct = isIP(vps) !== 0;

  async function lookup(query) {
    try {
      return await query();
    } catch (error) {
      if (['ENODATA', 'ENOTFOUND'].includes(error.code)) return [];
      throw error;
    }
  }

  return Promise.all(records.map(async record => {
    try {
      const [ipv4, ipv6, aliases] = await Promise.all([
        lookup(() => resolver.resolve4(record.domain)),
        lookup(() => resolver.resolve6(record.domain)),
        record.type === 'CNAME' ? lookup(() => resolver.resolveCname(record.domain)) : []
      ]);
      const addresses = [...ipv4, ...ipv6];
      if (record.type === 'CNAME' && !aliases.some(alias => normalizeHostname(alias) === record.value)) {
        return 'Pending: ' + record.domain + ' — expected CNAME to ' + record.value
          + (aliases.length ? ', found ' + aliases.join(', ') : ', no matching alias found');
      }
      if (!addresses.length) {
        return 'Pending: ' + record.domain + ' — no A or AAAA addresses found';
      }
      if (direct && addresses.some(address => canonicalAddress(address) !== expected)) {
        return 'Mismatch: ' + record.domain + ' — expected ' + vps + ', found ' + addresses.join(', ');
      }
      return 'OK: ' + record.domain + ' → ' + addresses.join(', ');
    } catch (error) {
      return 'Could not check ' + record.domain + ' (' + (error.code ?? error.message) + ')';
    }
  }));
}

export async function resolveDeploymentDomain(domain) {
  const resolver = new Resolver({ timeout: 2500, tries: 2 });
  const answers = await Promise.allSettled([resolver.resolve4(domain), resolver.resolve6(domain)]);
  const addresses = answers.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  if (addresses.length) return { addresses };
  const missing = answers.every(result => result.status === 'rejected' && ['ENODATA', 'ENOTFOUND'].includes(result.reason.code));
  return { addresses, missing };
}
