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
const { controlHealth } = require('./probe');
const { formatMetaAlert, formatDailySummary } = require('./slack');

const STATUS_FILE = process.env.STATUS_FILE || path.join(__dirname, '..', 'data', 'status.json');
const DAILY_SUMMARY_CRON = '0 9 * * *';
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
    // Recovery hardening: a genuinely blocked domain reads HEALTHY ~half the
    // time (TR enforcement is only 10-15% per exit), so PROBLEM→HEALTHY must be
    // sustained over N consecutive HEALTHY runs before we flip + alert.
    this.recoverConfirmRuns = opts.recoverConfirmRuns || 3;
    // Proxy-death meta-monitoring: if the control path is unhealthy for N runs
    // in a row, detection is BLIND — alert once and skip the sweep.
    this.proxyDownAlertRounds = opts.proxyDownAlertRounds || 3;
    this.proxyDownRounds = 0;      // consecutive runs with an unhealthy control path
    this.degradedNotified = false; // latch so the degraded meta-alert fires once
    this.status = loadStatus();
    this.task = null;
    this.summaryTask = null;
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
      // Meta-monitor: prove the proxy/control path is alive BEFORE the sweep. A
      // dead proxy makes every domain read "unreachable" → mass false-flips, so
      // when it's down we skip the sweep and (after N runs) alert that detection
      // is blind. Silence must never mean "all healthy" when we can't see.
      const controlOpts = {
        proxyConfig: this.opts.proxyConfig, useProxy: true, timeoutMs: this.opts.timeoutMs,
        controlHost: this.opts.controlHost, controlSni: this.opts.controlSni,
      };
      // One transient RST on the control host must not skip a whole 12h sweep, so
      // retry once after a short delay; only a double-fail counts as proxy-down.
      let health = await controlHealth(controlOpts);
      if (!health.healthy) {
        this.onLog('info', `control path unhealthy (${health.reason}) — retrying once before skipping`);
        await sleep(5000);
        health = await controlHealth(controlOpts);
      }
      if (!health.healthy) {
        this.proxyDownRounds++;
        this.onLog('warn', `control path unhealthy → skipping sweep (${health.reason}) [${this.proxyDownRounds} in a row]`);
        if (this.proxyDownRounds >= this.proxyDownAlertRounds && !this.degradedNotified) {
          this.degradedNotified = true;
          await this.notifyMeta('MONITOR DEGRADED',
            `proxy/path unhealthy for ${this.proxyDownRounds} consecutive runs — detection is BLIND. (${health.reason})`);
        }
        return; // dead proxy can't be allowed to mass-flip domains
      }
      if (this.proxyDownRounds > 0) {
        this.onLog('info', 'detection healthy again (control path recovered)');
        this.proxyDownRounds = 0;
        this.degradedNotified = false;
      }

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
        // Only mark a recheck confirmed if it is STILL PROBLEM. A pass-2 HEALTHY
        // (blocked domain reading OK by luck ~half the time) must carry no confirm
        // flag so it feeds the recovery streak (+1) instead of bypassing it.
        problemIdx.forEach((idx, k) => { if (rechecked[k].status === 'PROBLEM') rechecked[k].confirmed = true; results[idx] = rechecked[k]; });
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
  //
  // DOWN is protected by the two-pass confirm in runOnce (a PROBLEM must survive
  // a re-check). RECOVERY is protected here by a sustained-HEALTHY streak: a
  // blocked domain reads HEALTHY by luck ~half the time, so a single HEALTHY run
  // is not trusted. We only flip PROBLEM→HEALTHY + alert `recovered` after
  // recoverConfirmRuns consecutive HEALTHY runs; a single PROBLEM resets it.
  apply(prop, r) {
    const prev = this.status[prop.name];
    const was = prev ? prev.status : null;
    // Carry the recovery streak across runs (each runOnce is a fresh pass, so it
    // must live in the persisted status object, not in memory).
    let recoverStreak = (prev && prev.recoverStreak) || 0;
    const history = [...((prev && prev.history) || []), { t: r.checkedAt, status: r.status }].slice(-60);

    // Manual single checks from the panel come in flagged `manual`; an operator
    // explicitly re-checking a domain is trusted to bypass the recovery streak.
    // NOTE: this keys off `manual`, NOT `confirmed` — the internal pass-2 recheck
    // also sets `confirmed`, and a pass-2 HEALTHY-by-luck must NOT bypass here.
    const manualConfirmedHealthy = r.status === 'HEALTHY' && r.manual === true;

    if (r.status === 'HEALTHY' && was === 'PROBLEM' && !manualConfirmedHealthy) {
      // Recovering: accumulate the streak but stay PROBLEM until it's sustained.
      recoverStreak += 1;
      if (recoverStreak < this.recoverConfirmRuns) {
        this.onLog('info', `${prop.name} -> HEALTHY pending recovery (${recoverStreak}/${this.recoverConfirmRuns}) — holding PROBLEM`);
        // We are persisting a PROBLEM verdict, so do NOT store this run's HEALTHY
        // routes (that would render a PROBLEM domain WITH usable routes in the
        // panel). Keep the internally-consistent PROBLEM view: no usable routes,
        // carry the previous PROBLEM run's route detail if we have it.
        this.status[prop.name] = {
          status: 'PROBLEM', alert: true, usableRoutes: [], bestRoute: null,
          cert: r.cert, routes: (prev && prev.routes) || r.routes, checkedAt: r.checkedAt,
          recoverStreak, history,
        };
        return null; // do NOT emit recovered yet
      }
      // Streak satisfied → confirmed recovery below (recoverStreak reset to 0).
      recoverStreak = 0;
    } else if (r.status === 'PROBLEM') {
      // Any PROBLEM run breaks a recovery streak.
      recoverStreak = 0;
    }

    this.status[prop.name] = {
      status: r.status, alert: r.alert, usableRoutes: r.usableRoutes,
      bestRoute: r.bestRoute, cert: r.cert, routes: r.routes, checkedAt: r.checkedAt,
      recoverStreak, history,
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
    // Slack (human) + webhook (seo-factory / relay). Best-effort. BTK blocks by
    // court-order lists, so dozens of mirrors go DOWN in the same round — batch
    // them into ONE post and lead with a count header when there are several.
    const down = alerts.filter(a => a.type === 'down');
    const recovered = alerts.filter(a => a.type === 'recovered');
    const lines = [];
    // A court-order wave can put hundreds DOWN in one round; cap the rendered
    // lines (header count stays the TRUE total) so we never exceed Slack's ~40k
    // text limit and get the biggest alert of the year rejected wholesale.
    const DOWN_CAP = 50;
    if (down.length) {
      if (down.length > 1) lines.push(`🔴 ${down.length} sites DOWN this round:`);
      for (const a of down.slice(0, DOWN_CAP)) lines.push(`🔴 DOWN: ${a.name} — no usable route (all blocked/dead)`);
      if (down.length > DOWN_CAP) lines.push(`  …and ${down.length - DOWN_CAP} more`);
    }
    for (const a of recovered) lines.push(`🟢 RECOVERED: ${a.name} — ${a.bestRoute}`);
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

  // Meta-alert about the monitor itself (proxy degraded / detection blind),
  // distinct from censorship alerts so silence stays meaningful.
  async notifyMeta(title, detail) {
    if (!this.slackWebhook) { this.onLog('info', 'meta-alert skipped (no webhook)'); return; }
    const text = formatMetaAlert(title, detail);
    try { await axios.post(this.slackWebhook, { text }, { timeout: 10000 }); this.onLog('warn', `meta-alert: ${title}`); }
    catch (e) { this.onLog('warn', `slack meta-alert failed: ${e.message}`); }
  }

  // 09:00 digest: the current PROBLEM list + a one-line liveness note. Capped so
  // a big block wave can't blow Slack's text limits.
  async sendDailySummary() {
    if (!this.slackWebhook) { this.onLog('info', 'daily summary skipped (no webhook)'); return; }
    try {
      const problems = Object.entries(this.status)
        .filter(([, s]) => s.status === 'PROBLEM')
        .map(([name, s]) => {
          // No top-level reason on the status object; surface the first route's
          // detail (e.g. "BLOCKED in TR …", "dead everywhere …") when present.
          const reason = s.reason || (Array.isArray(s.routes) && s.routes[0] && s.routes[0].detail) || null;
          const p = { domain: name, last_checked_at: s.checkedAt };
          if (reason) p.last_reason = reason; // omit cleanly so it won't render "-"
          return p;
        });
      const liveness = this.proxyDownRounds > 0 ? `proxy DOWN (${this.proxyDownRounds} rounds)` : 'monitor healthy';
      const text = formatDailySummary(problems, liveness); // formatter caps at 50 + "…and M more"
      await axios.post(this.slackWebhook, { text }, { timeout: 10000 });
      this.onLog('info', `daily summary sent (${problems.length} PROBLEM)`);
    } catch (e) {
      this.onLog('warn', `daily summary failed: ${e.message}`);
    }
  }

  save() { saveStatus(this.status); }
  fire() { const d = this.jitterMs ? Math.floor(Math.random() * this.jitterMs) : 0; setTimeout(() => this.runOnce(), d); }
  start() {
    if (this.task) return false;
    if (!cron.validate(this.cronExpr)) { this.onLog('error', `invalid cron: ${this.cronExpr}`); return false; }
    this.task = cron.schedule(this.cronExpr, () => this.fire());
    this.summaryTask = cron.schedule(DAILY_SUMMARY_CRON, () => this.sendDailySummary());
    this.onLog('info', `scheduler started (${this.cronExpr}${this.jitterMs ? ` ±${Math.round(this.jitterMs / 1000)}s` : ''}, summary: ${DAILY_SUMMARY_CRON})`);
    return true;
  }
  stop() {
    if (!this.task) return false;
    this.task.stop(); this.task = null;
    if (this.summaryTask) { this.summaryTask.stop(); this.summaryTask = null; }
    this.onLog('info', 'scheduler stopped');
    return true;
  }
  isRunning() { return !!this.task; }
  getStatus() { return this.status; }
}

module.exports = Monitor;
