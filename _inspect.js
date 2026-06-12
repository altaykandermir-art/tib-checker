require('dotenv').config();
const { inspectProperty } = require('./src/inspect');

const proxyConfig = {
  host: process.env.PROXY_HOST, port: process.env.PROXY_PORT,
  user: process.env.PROXY_USER, pass: process.env.PROXY_PASS,
};
const opts = { proxyConfig, timeoutMs: 15000, samples: 2,
  controlHost: process.env.CONTROL_HOST, controlSni: process.env.CONTROL_SNI };

(async () => {
  const prop = {
    name: 'casilotuyelik',
    brand: 'casilot',
    routes: ['https://casilotuyelik.com/', 'https://casilotuyelik.xyz/'],
  };
  const r = await inspectProperty(prop, opts);
  console.log(JSON.stringify(r, null, 2));
})();
