// monitor.js — runs the composite property check on a schedule, with a
// two-pass confirmation (a PROBLEM is re-inspected after a delay; only a
// still-PROBLEM result alerts). Alerts ONLY on PROBLEM (no usable route) and on
// recovery. HEALTHY properties stay silent.
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const properties = require('./properties');
const { inspectProperty } = require('./inspect');

const STATUS_FILE = process.env.STATUS_FILE || path.join(__dirname, '..', 'data', 'status.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function loadStatus() { try { return JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')); } catch { return {}; } }
function saveStatus(s) {
  fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
  fs.writeFileSync(STATUS_FILE, JSON.stringify(s, null, 2));
}

// Run `fn` over items with at most `n` in flight.
async function mapPool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  }));
  return out;
}

class Monitor {
  constructor(opts) {
    this.opts = opts;
    this.cronExpr = opts.cronExpr;
    this.concurrency = opts.concurrency || 4;
    this.confirmDelayMs = opts.confirmDelayMs != null ? opts.confirmDelayMs : 120000;
    this.jitterMs = opts.jitterMs || 0;
    this.slackWebhook = opts.slackWebhook || '';
    this.alertWebhook = opts.alertWebhook || ''; // seo-factory or relay
    this.onLog = opts.onLog || (() => {});
    this.status = loadStatus();
    this.task = null;
    this.running = false;
  }

  baseOpts() {
    return {
      proxyConfig: this.opts.proxyConfig, timeoutMs: this.opts.timeoutMs,
      samples: this.opts.samples, controlHost: this.opts.controlHost, controlSni: this.opts.controlSni,
    };
  }

  inspectOne(prop) { return inspectProperty(prop, this.baseOpts()); }

  async runOnce() {
    if (this.running) { this.onLog('skip', 'previous run still in progress'); return; }
    this.running = true;
    const t0 = Date.now();
    try {
      const props = properties.list();
      if (!props.length) { this.onLog('info', 'no properties to check'); return; }
      this.onLog('info', `checking ${props.length} properties (concurrency ${this.concurrency})`);

      // Pass 1
      let results = await mapPool(props, this.concurrency, p => this.inspectOne(p));

      // Pass 2 — confirm only the PROBLEM ones after a delay.
      const problemIdx = results.map((r, i) => (r.status === 'PROBLEM' ? i : -1)).filter(i => i >= 0);
      if (problemIdx.length && this.confirmDelayMs > 0) {
        this.onLog('info', `${problemIdx.length} PROBLEM → re-checking in ${Math.round(this.confirmDelayMs / 1000)}s to confirm`);
        await sleep(this.confirmDelayMs);
        const rechecked = await mapPool(problemIdx.map(i => props[i]), this.concurrency, p => this.inspectOne(p));
        problemIdx.forEach((idx, k) => { rechecked[k].confirmed = true; results[idx] = rechecked[k]; });
      }

      // Apply + alert
      const alerts = [];
      results.forEach((r, i) => { const a = this.apply(props[i], r); if (a) alerts.push(a); });
      saveStatus(this.status);
      if (alerts.length) await this.notify(alerts);

      const blocked = results.filter(r => r.status === 'PROBLEM').length;
      this.onLog('info', `done in ${Math.round((Date.now() - t0) / 1000)}s — ${results.length} checked, ${blocked} PROBLEM, ${alerts.length} alert(s)`);
    } catch (err) {
      this.onLog('error', `run failed: ${err.message}`);
    } finally {
      this.running = false;
    }
  }

  // Returns an alert object if this result should notify, else null.
  apply(prop, r) {
    const prev = this.status[prop.name];
    const was = prev ? prev.status : null;
    const history = [...((prev && prev.history) || []), { t: r.checkedAt, status: r.status }].slice(-60);
    this.status[prop.name] = {
      status: r.status, alert: r.alert, usableRoutes: r.usableRoutes,
      bestRoute: r.bestRoute, cert: r.cert, routes: r.routes, checkedAt: r.checkedAt,
      history,
    };
    if (r.status === 'PROBLEM' && r.confirmed) {
      this.onLog('blocked', `${prop.name} -> PROBLEM (no usable route)`);
      if (was !== 'PROBLEM') return { type: 'down', name: prop.name, routes: r.routes, checkedAt: r.checkedAt };
    } else if (r.status === 'HEALTHY') {
      this.onLog('ok', `${prop.name} -> HEALTHY (${r.usableRoutes.length} usable route(s))`);
      if (was === 'PROBLEM') return { type: 'recovered', name: prop.name, bestRoute: r.bestRoute, checkedAt: r.checkedAt };
    }
    return null;
  }

  async notify(alerts) {
    // Slack (human) + webhook (seo-factory / relay). Best-effort.
    const lines = alerts.map(a => a.type === 'down'
      ? `🔴 DOWN: ${a.name} — no usable route (all blocked/dead)`
      : `🟢 RECOVERED: ${a.name} — ${a.bestRoute}`);
    const text = lines.join('\n');
    if (this.slackWebhook) {
      try { await axios.post(this.slackWebhook, { text }, { timeout: 10000 }); }
      catch (e) { this.onLog('warn', `slack failed: ${e.message}`); }
    }
    if (this.alertWebhook) {
      try { await axios.post(this.alertWebhook, { alerts }, { timeout: 10000 }); }
      catch (e) { this.onLog('warn', `alert webhook failed: ${e.message}`); }
    }
  }

  save() { saveStatus(this.status); }
  fire() { const d = this.jitterMs ? Math.floor(Math.random() * this.jitterMs) : 0; setTimeout(() => this.runOnce(), d); }
  start() {
    if (this.task) return false;
    if (!cron.validate(this.cronExpr)) { this.onLog('error', `invalid cron: ${this.cronExpr}`); return false; }
    this.task = cron.schedule(this.cronExpr, () => this.fire());
    this.onLog('info', `scheduler started (${this.cronExpr}${this.jitterMs ? ` ±${Math.round(this.jitterMs / 1000)}s` : ''})`);
    return true;
  }
  stop() { if (this.task) { this.task.stop(); this.task = null; this.onLog('info', 'scheduler stopped'); return true; } return false; }
  isRunning() { return !!this.task; }
  getStatus() { return this.status; }
}

module.exports = Monitor;
