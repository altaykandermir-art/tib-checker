const Scheduler = require('./scheduler');
const cron = require('node-cron');
const { differentialProbe } = require('./probe');
const { postSlack, formatTestMessage } = require('./slack');
const db = require('./db');
const domainsFile = require('./domainsFile');

const state = {
  proxyConfig: null,
  useProxy: true,
  slackWebhook: '',
  cronExpr: '*/10 * * * *',
  timeoutMs: 15000,
  controlHost: 'www.cloudflare.com',
  controlSni: 'www.wikipedia.org',
  canaryDomain: '',
  scheduler: null,
  log: () => {},
  recentLogs: [],
};

const MAX_RECENT_LOGS = 200;

function pushLog(tag, msg) {
  const entry = { time: new Date().toISOString(), tag, msg };
  state.recentLogs.push(entry);
  if (state.recentLogs.length > MAX_RECENT_LOGS) state.recentLogs.shift();
  state.log(tag, msg);
}

function init(opts) {
  state.proxyConfig  = opts.proxyConfig;
  state.useProxy     = opts.useProxy;
  state.slackWebhook = opts.slackWebhook;
  state.cronExpr     = opts.cronExpr;
  state.timeoutMs    = opts.timeoutMs;
  state.controlHost  = opts.controlHost || state.controlHost;
  state.controlSni   = opts.controlSni  || state.controlSni;
  state.canaryDomain = opts.canaryDomain || '';
  state.log          = opts.log || (() => {});

  state.scheduler = new Scheduler({
    cronExpr:     state.cronExpr,
    proxyConfig:  state.proxyConfig,
    useProxy:     state.useProxy,
    timeoutMs:    state.timeoutMs,
    slackWebhook: state.slackWebhook,
    controlHost:  state.controlHost,
    controlSni:   state.controlSni,
    canaryDomain: state.canaryDomain,
    confirmRounds: opts.confirmRounds,
    jitterMs:     opts.jitterMs,
    probeGapMs:   opts.probeGapMs,
    interProbeMs: opts.interProbeMs,
    proxyDownAlertRounds: opts.proxyDownAlertRounds,
    maxExitAttempts: opts.maxExitAttempts,
    sessionMinutes:  opts.sessionMinutes,
    sessionFormat:   opts.sessionFormat,
    quorumSamples:   opts.quorumSamples,
    canarySamples:   opts.canarySamples,
    quorumWindow:    opts.quorumWindow,
    quorumBlockThreshold: opts.quorumBlockThreshold,
    onLog:        pushLog,
  });
}

function setUseProxy(v) {
  state.useProxy = !!v;
  state.scheduler.setUseProxy(state.useProxy);
}

function setSlackWebhook(url) {
  state.slackWebhook = url || '';
  state.scheduler.setSlackWebhook(state.slackWebhook);
}

function setCronExpr(expr) {
  if (!cron.validate(expr)) {
    return { ok: false, error: `invalid cron expression: ${expr}` };
  }
  const wasRunning = state.scheduler.isRunning();
  if (wasRunning) state.scheduler.stop();
  state.cronExpr = expr;
  state.scheduler.cronExpr = expr;
  if (wasRunning) state.scheduler.start();
  return { ok: true, cron: expr, running: state.scheduler.isRunning() };
}

function getSnapshot() {
  return {
    proxy: {
      host: state.proxyConfig.host,
      port: state.proxyConfig.port,
      enabled: state.useProxy,
    },
    slack: {
      configured: !!state.slackWebhook,
      webhook: state.slackWebhook,
    },
    schedule: {
      cron: state.cronExpr,
      running: state.scheduler.isRunning(),
    },
    timeoutMs: state.timeoutMs,
    canaryDomain: state.canaryDomain,
    domainCount: db.listDomains().length,
  };
}

function listDomains() {
  return db.listDomains();
}

function addDomain(domain) {
  const d = String(domain).toLowerCase().trim();
  if (!d) return { ok: false, error: 'empty domain' };
  const inFile = domainsFile.appendDomain(d);
  const inDb   = db.addDomain(d);
  return { ok: true, added: inFile || inDb, domain: d };
}

function removeDomain(domain) {
  const d = String(domain).toLowerCase().trim();
  if (!d) return { ok: false, error: 'empty domain' };
  const fromFile = domainsFile.removeDomain(d);
  const fromDb   = db.removeDomain(d);
  return { ok: true, removed: fromFile || fromDb, domain: d };
}

async function manualCheck(domain) {
  const d = String(domain).toLowerCase().trim();
  if (!d) return { ok: false, error: 'empty domain' };
  const r = await differentialProbe(d, {
    proxyConfig: state.proxyConfig,
    useProxy:    state.useProxy,
    timeoutMs:   state.timeoutMs,
    controlHost: state.controlHost,
    controlSni:  state.controlSni,
  });
  // History only — a single ad-hoc probe must never overwrite the scheduler's
  // debounced last_status (that's what poisoned wasBlocked before).
  db.insertCheck(r);
  return { ok: true, result: r };
}

function history(domain, limit = 20) {
  return db.recentChecks(domain, limit);
}

async function sendSlackTest() {
  return postSlack(state.slackWebhook, formatTestMessage());
}

function reloadFromFile() {
  return domainsFile.syncToDb();
}

module.exports = {
  state,
  init,
  pushLog,
  setUseProxy,
  setSlackWebhook,
  setCronExpr,
  getSnapshot,
  listDomains,
  addDomain,
  removeDomain,
  manualCheck,
  history,
  sendSlackTest,
  reloadFromFile,
};
