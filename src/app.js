// Entry point for the property monitor + panel.
//   node src/app.js
require('dotenv').config();
const Monitor = require('./monitor');
const startWeb = require('./web');

const proxyConfig = {
  host: process.env.PROXY_HOST, port: process.env.PROXY_PORT,
  user: process.env.PROXY_USER, pass: process.env.PROXY_PASS,
};

function log(tag, msg) { console.log(`${new Date().toISOString()} [${tag}] ${msg}`); }

const inspectOpts = () => ({
  proxyConfig,
  timeoutMs: parseInt(process.env.REQUEST_TIMEOUT_MS || '15000', 10),
  samples: parseInt(process.env.QUORUM_SAMPLES || '5', 10),
  controlHost: process.env.CONTROL_HOST || 'www.cloudflare.com',
  controlSni: process.env.CONTROL_SNI || 'www.wikipedia.org',
});

const monitor = new Monitor({
  ...inspectOpts(),
  cronExpr: process.env.SCHEDULE_CRON || '0 7,19 * * *',
  jitterMs: parseInt(process.env.SCHEDULE_JITTER_MS || '120000', 10),
  concurrency: parseInt(process.env.CONCURRENCY || '4', 10),
  confirmDelayMs: parseInt(process.env.CONFIRM_DELAY_MS || '120000', 10),
  slackWebhook: process.env.SLACK_WEBHOOK_URL || '',
  alertWebhook: process.env.ALERT_WEBHOOK || '',
  onLog: log,
});

startWeb({
  port: parseInt(process.env.WEB_PORT || '3000', 10),
  monitor,
  apiKey: process.env.API_KEY || '',
  inspectOpts,
  onLog: log,
});

if ((process.env.AUTO_START || 'false').toLowerCase() === 'true') monitor.start();
else log('info', 'scheduler idle — set AUTO_START=true or POST /api/scheduler/start');
