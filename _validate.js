// Quick validation: run the SNI-differential probe through DataImpulse against
// a known-blocked domain, the live mirror, and a control. Run: node _validate.js
require('dotenv').config();
const { differentialProbe, controlHealth } = require('./src/probe');

const proxyConfig = {
  host: process.env.PROXY_HOST,
  port: process.env.PROXY_PORT,
  user: process.env.PROXY_USER,
  pass: process.env.PROXY_PASS,
};
const opts = {
  proxyConfig,
  useProxy: true,
  timeoutMs: 15000,
  controlHost: process.env.CONTROL_HOST,
  controlSni: process.env.CONTROL_SNI,
};

(async () => {
  const health = await controlHealth(opts);
  console.log(`proxy health: ${health.healthy ? 'OK' : 'DOWN'} — ${health.reason}`);

  for (const d of ['837bahisnow.com', '896bahisnow.com', 'google.com']) {
    const r = await differentialProbe(d, opts);
    console.log(`\n[${r.status}] ${d}  (confidence=${r.confidence || '-'})`);
    console.log(`   reason: ${r.reason}`);
    console.log(`   evidence: ${JSON.stringify(r.evidence)}`);
  }
})();
