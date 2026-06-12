const dns = require('dns');

const DOMAINS = [
  '415bahisnow.com',
  'casilot884.com',
  'casinoper555.com',
  'casinoslot537.com',
  'hipercasino349.com',
];

const SERVERS = [
  { name: 'Google',           ip: '8.8.8.8',        tr: false },
  { name: 'Cloudflare',       ip: '1.1.1.1',        tr: false },
  { name: 'Turk Telekom',     ip: '195.175.39.39',  tr: true  },
  { name: 'Turk Telekom alt', ip: '195.175.39.40',  tr: true  },
  { name: 'Vodafone TR',      ip: '213.74.4.4',     tr: true  },
  { name: 'Turkcell',         ip: '212.156.4.4',    tr: true  },
];

const KNOWN_SINKHOLES = new Set([
  '195.175.254.2',
  '193.192.98.42',
  '193.192.98.41',
]);

function resolveVia(server, domain) {
  const r = new dns.promises.Resolver({ timeout: 4000, tries: 1 });
  r.setServers([server]);
  return r.resolve4(domain)
    .then(ips => ({ ok: true, ips }))
    .catch(err => ({ ok: false, error: err.code || err.message }));
}

(async () => {
  for (const domain of DOMAINS) {
    console.log('\n=== ' + domain + ' ===');
    const rows = [];
    for (const s of SERVERS) {
      const r = await resolveVia(s.ip, domain);
      let verdict = '';
      if (r.ok) {
        const ipStr = r.ips.join(', ');
        const looksCloudflare = r.ips.some(ip => /^(104\.21\.|172\.67\.)/.test(ip));
        const looksSinkhole   = r.ips.some(ip => KNOWN_SINKHOLES.has(ip));
        verdict = looksSinkhole ? 'SINKHOLE!'
                : looksCloudflare ? 'Cloudflare (clean)'
                : 'other IP';
        rows.push({ server: s.name + (s.tr ? ' [TR]' : ''), ip: s.ip, result: ipStr, verdict });
      } else {
        rows.push({ server: s.name + (s.tr ? ' [TR]' : ''), ip: s.ip, result: 'FAIL: ' + r.error, verdict: '-' });
      }
    }
    console.table(rows);
  }
})();
