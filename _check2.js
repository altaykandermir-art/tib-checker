require('dotenv').config();
const { differentialProbe } = require('./src/probe');
const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');

const proxyConfig = {
  host: process.env.PROXY_HOST, port: process.env.PROXY_PORT,
  user: process.env.PROXY_USER, pass: process.env.PROXY_PASS,
};
const opts = { proxyConfig, useProxy: true, timeoutMs: 15000,
  controlHost: process.env.CONTROL_HOST, controlSni: process.env.CONTROL_SNI };

const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36';

async function quorum(domain, n = 6) {
  const seen = [];
  for (let i = 0; i < n; i++) {
    const r = await differentialProbe(domain, opts);
    seen.push(r.status);
    if (r.status === 'BLOCKED') return { domain, verdict: 'BLOCKED', conf: r.confidence, reason: r.reason, samples: seen };
  }
  return { domain, verdict: 'OK / no block seen', samples: seen };
}

async function httpGet(label, url) {
  const auth = encodeURIComponent(proxyConfig.user) + ':' + encodeURIComponent(proxyConfig.pass);
  const agent = new HttpsProxyAgent(`http://${auth}@${proxyConfig.host}:${proxyConfig.port}`);
  try {
    const res = await axios.get(url, {
      httpsAgent: agent, httpAgent: agent, proxy: false, timeout: 20000,
      maxRedirects: 5, validateStatus: () => true, headers: { 'User-Agent': UA },
    });
    const body = res.data ? String(res.data) : '';
    return { label, status: res.status, finalUrl: res.request?.res?.responseUrl || url, bytes: body.length };
  } catch (e) { return { label, error: e.code || e.message }; }
}

(async () => {
  console.log('--- origin block check (quorum via TR mobile) ---');
  console.log(await quorum('casilotuyelik.com'));
  console.log(await quorum('casilotuyelik.xyz'));
  console.log('\n--- bypass route reachability (HTTP via TR mobile) ---');
  console.log(await httpGet('google-amp-viewer', 'https://www.google.com/amp/s/casilotuyelik.xyz/amp/'));
  console.log(await httpGet('ampproject-cache', 'https://casilotuyelik-xyz.cdn.ampproject.org/c/s/casilotuyelik.xyz/amp'));
})();
