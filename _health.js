require('dotenv').config();
const { routeHealth, cleanReachable, certExpiry } = require('./src/health');
const { amp } = { amp: (d) => `https://${d.replace(/-/g, '--').replace(/\./g, '-')}.cdn.ampproject.org/c/s/${d}/amp` };

const proxyConfig = {
  host: process.env.PROXY_HOST, port: process.env.PROXY_PORT,
  user: process.env.PROXY_USER, pass: process.env.PROXY_PASS,
};

(async () => {
  const domain = 'casilotuyelik.xyz';
  const markers = ['casilot'];
  const base = { proxyConfig, useProxy: true, markers };

  console.log('origin  :', await routeHealth(`https://${domain}/`, base));
  console.log('ampCache:', await routeHealth(amp(domain), base));
  console.log('clean   :', await cleanReachable(domain));
  console.log('cert    :', await certExpiry(domain));
})();
