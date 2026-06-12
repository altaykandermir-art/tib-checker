require('dotenv').config();
const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');
const dns = require('dns').promises;

const TARGET = 'casinoper555.com';

function buildAgent() {
  const auth = encodeURIComponent(process.env.PROXY_USER) + ':' + encodeURIComponent(process.env.PROXY_PASS);
  const url  = `http://${auth}@${process.env.PROXY_HOST}:${process.env.PROXY_PORT}`;
  return new HttpsProxyAgent(url);
}

async function fetchVia(label, useProxy) {
  console.log(`\n========== ${label} ==========`);
  const agent = useProxy ? buildAgent() : null;
  const cfg = {
    method: 'get',
    url: `https://${TARGET}`,
    timeout: 20000,
    maxRedirects: 0,
    validateStatus: () => true,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8',
    },
  };
  if (agent) { cfg.httpAgent = agent; cfg.httpsAgent = agent; cfg.proxy = false; }

  let chain = [];
  let current = cfg;
  for (let i = 0; i < 6; i++) {
    try {
      const r = await axios(current);
      const loc = r.headers['location'];
      const server = r.headers['server'];
      const ct = r.headers['content-type'];
      const cfRay = r.headers['cf-ray'];
      const body = typeof r.data === 'string' ? r.data : String(r.data || '');
      const bodyPreview = body.substring(0, 400).replace(/\s+/g, ' ');
      const btkHit = /btk\.gov\.tr|bilgilendirme|erişim engellendi|access.*denied|tib\.gov/i.test(body) ? 'YES' : 'no';

      chain.push({
        step: i,
        url: current.url,
        status: r.status,
        location: loc || '-',
        server: server || '-',
        cf_ray: cfRay || '-',
        content_type: ct || '-',
        body_len: body.length,
        btk_signature_in_body: btkHit,
      });
      console.log(`Step ${i}: ${current.url}`);
      console.log(`  status: ${r.status}`);
      console.log(`  server: ${server || '-'}`);
      console.log(`  cf-ray: ${cfRay || '-'}`);
      console.log(`  location: ${loc || '-'}`);
      console.log(`  body[0..400]: ${bodyPreview}`);
      console.log(`  BTK signature in body: ${btkHit}`);

      if (r.status >= 300 && r.status < 400 && loc) {
        const nextUrl = loc.startsWith('http') ? loc : new URL(loc, current.url).href;
        current = { ...current, url: nextUrl };
        continue;
      }
      break;
    } catch (err) {
      console.log(`Step ${i}: FAIL ${current.url} -> ${err.code || err.message}`);
      chain.push({ step: i, url: current.url, status: 'FAIL', error: err.code || err.message });
      break;
    }
  }
  return chain;
}

(async () => {
  console.log(`Local DNS resolution for ${TARGET}:`);
  try { console.log('  ', (await dns.resolve4(TARGET)).join(', ')); } catch(e){ console.log('  FAIL', e.code); }

  await fetchVia('VIA FROXY (TR proxy)', true);
  await fetchVia('DIRECT (no proxy)',     false);
})();
