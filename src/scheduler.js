const cron = require('node-cron');
const db = require('./db');
const { differentialProbe, controlHealth } = require('./probe');
const { postSlack, formatStatusChange, formatMetaAlert, formatDailySummary } = require('./slack');

const DAILY_SUMMARY_CRON = '0 9 * * *';

const shuffle = arr => {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

class Scheduler {
  constructor(opts) {
    this.cronExpr      = opts.cronExpr;
    this.proxyConfig   = opts.proxyConfig;
    this.useProxy      = opts.useProxy;
    this.timeoutMs     = opts.timeoutMs;
    this.slackWebhook  = opts.slackWebhook;
    this.onLog         = opts.onLog || (() => {});

    // Detection tuning (all overridable from env via appState).
    this.controlHost   = opts.controlHost || 'www.cloudflare.com';
    this.controlSni    = opts.controlSni  || 'www.wikipedia.org';
    this.canaryDomain  = opts.canaryDomain || '';     // known-blocked sentinel; '' disables
    this.confirmRounds = opts.confirmRounds || 2;      // consecutive rounds to confirm a transition
    this.jitterMs      = opts.jitterMs != null ? opts.jitterMs : 120000;
    this.probeGapMs    = opts.probeGapMs != null ? opts.probeGapMs : 300;
    this.interProbeMs  = opts.interProbeMs != null ? opts.interProbeMs : 400; // spacing between domains
    this.proxyDownAlertRounds = opts.proxyDownAlertRounds || 3;
    // Canary-gated exit selection: each round we rotate Froxy sticky sessions
    // until the canary (known-blocked) reads BLOCKED, then pin that verified-
    // enforcing exit for the round's domain probes. TR ISPs enforce blocks
    // inconsistently, so a random exit reads a real block correctly only ~10-15%
    // of the time — this selects a vantage where detection actually works.
    this.maxExitAttempts = opts.maxExitAttempts || 15;
    this.sessionMinutes  = opts.sessionMinutes || 5;
    // Froxy sticky-session string format, e.g. ';tr;;;{sid};{min}'. Sticky
    // sessions are what let canary-gating pin one exit across probes. This
    // endpoint rejected every password-based session format we tried (500), so
    // it stays OFF until the correct format/endpoint is supplied. When empty,
    // sessionProxyConfig returns the rotating base config (no pinning) and the
    // scheduler runs in quorum mode instead.
    this.sessionFormat = opts.sessionFormat || '';

    // Quorum mode (used when sticky sessions aren't available): we can't pin an
    // enforcing exit, so we sample several rotating exits per domain per round
    // and accumulate over a rolling window. Because the differential gate is
    // zero-FP, a single observed SNI-RST means the domain is blocked on at least
    // one enforcing TR ISP. A domain is BLOCKED once it shows positive in
    // >= blockThreshold rounds within the window; RECOVERED once the full window
    // is positive-free.
    this.quorumSamples   = opts.quorumSamples || 5;   // probes per domain per round
    this.canarySamples   = opts.canarySamples || 10;  // probes for the canary (liveness anchor — more, to avoid false-blind)
    this.quorumWindow    = opts.quorumWindow || 12;   // rounds in rolling window
    this.quorumBlockThreshold = opts.quorumBlockThreshold || 2; // positive rounds to confirm
    this.domainWindows   = new Map(); // domain -> boolean[] (positive per round)
    this.canaryWindow    = [];        // canary positive per round

    this.task          = null;
    this.summaryTask   = null;
    this.running       = false;

    // Cross-round debounce counters (domain -> consecutive count).
    this.blockStreak   = new Map(); // consecutive confirmed-BLOCKED probes
    this.recoverStreak = new Map(); // consecutive OK probes while domain is BLOCKED
    this.proxyDownRounds = 0;       // consecutive skipped rounds (proxy unhealthy)
    this.canaryMissRounds = 0;      // consecutive rounds canary failed to read BLOCKED
    this.degradedNotified = false;  // avoid spamming the degraded meta-alert
  }

  setUseProxy(v) { this.useProxy = !!v; }
  setSlackWebhook(url) { this.slackWebhook = url; }

  // Build a proxy config pinned to one Froxy sticky session. Froxy password
  // convention: connType;country;region;city;session;sessionMinutes. We keep
  // the first 4 structural fields from the configured pass and append a fresh
  // session id + lifetime, so the same residential exit serves every probe for
  // up to sessionMinutes.
  sessionProxyConfig(sid) {
    const base = this.proxyConfig;
    // No confirmed sticky-session format → return rotating base (no pinning).
    if (!this.sessionFormat || !base || !base.pass) return base;
    const pass = this.sessionFormat
      .replace('{sid}', sid)
      .replace('{min}', String(this.sessionMinutes));
    return { ...base, pass };
  }

  get canPinExit() { return !!this.sessionFormat; }

  newSessionId() {
    return 's' + Math.random().toString(36).slice(2, 10);
  }

  // Rotate sticky sessions until the canary reads BLOCKED. Returns the pinned
  // proxy config for that enforcing exit, or null if none found within
  // maxExitAttempts (distinguishing a dead proxy from a vantage with no
  // enforcement / a lifted block via the counters).
  async selectEnforcingExit() {
    let okCount = 0, failCount = 0, lastCanary = null;
    for (let attempt = 1; attempt <= this.maxExitAttempts; attempt++) {
      const proxy = this.sessionProxyConfig(this.newSessionId());
      const cr = await this.probeOne(this.canaryDomain, proxy);
      lastCanary = cr;
      db.insertCheck({ ...cr, domain: `canary:${this.canaryDomain}` });
      if (cr.status === 'BLOCKED') {
        return { proxy, canary: cr, attempts: attempt, okCount, failCount };
      }
      if (cr.status === 'TRANSPORT_FAIL' || cr.status === 'SUSPICIOUS') failCount++;
      else okCount++; // canary reachable but not enforcing on this exit
      await sleep(this.probeGapMs);
    }
    return { proxy: null, canary: lastCanary, attempts: this.maxExitAttempts, okCount, failCount };
  }

  async probeOne(domain, roundProxy) {
    return differentialProbe(domain, {
      proxyConfig: roundProxy,
      useProxy:    this.useProxy,
      timeoutMs:   this.timeoutMs,
      controlHost: this.controlHost,
      controlSni:  this.controlSni,
      probeGapMs:  this.probeGapMs,
    });
  }

  async maybeSlack(msg, label, domain) {
    if (!msg) return;
    const result = await postSlack(this.slackWebhook, msg);
    if (result.skipped) this.onLog('info', 'slack skipped (no webhook)');
    else if (result.ok)  this.onLog('info', `slack notified: ${domain} (${label})`);
    else                 this.onLog('warn', `slack failed: ${result.error}`);
  }

  async runOnce() {
    if (this.running) {
      this.onLog('skip', 'previous run still in progress');
      return;
    }
    this.running = true;
    try {
      const domains = db.listDomains().filter(d => d.active);
      if (domains.length === 0 && !this.canaryDomain) {
        this.onLog('info', 'no domains to check');
        return;
      }
      if (this.canPinExit) await this.runPinnedRound(domains);
      else await this.runQuorumRound(domains);
    } catch (err) {
      this.onLog('error', `run failed: ${err.message}`);
    } finally {
      this.running = false;
    }
  }

  // Pinned mode (requires sticky sessions): select one verified-enforcing exit
  // for the round, then probe every domain through it with cross-round debounce.
  async runPinnedRound(domains) {
      let roundProxy = this.proxyConfig;

      if (this.canaryDomain) {
        // Canary-gated exit selection: find a verified-enforcing TR exit before
        // probing real domains, so every verdict comes from a vantage where
        // SNI-RST filtering is actually applied.
        const sel = await this.selectEnforcingExit();
        if (!sel.proxy) {
          // No enforcing exit in maxExitAttempts. Two very different causes:
          if (sel.okCount === 0 && sel.failCount > 0) {
            // Every attempt failed at the proxy/transport layer → Froxy is down.
            this.proxyDownRounds++;
            this.onLog('warn', `no usable Froxy exit (${sel.failCount}/${sel.attempts} failed) → skipping round [${this.proxyDownRounds} in a row]`);
            if (this.proxyDownRounds === this.proxyDownAlertRounds && !this.degradedNotified) {
              this.degradedNotified = true;
              await this.maybeSlack(
                formatMetaAlert('MONITOR DEGRADED', `Froxy returned no usable exit for ${this.proxyDownRounds} consecutive rounds — detection is currently BLIND.`),
                'monitor-degraded', '-');
            }
          } else {
            // Exits worked but none enforced the canary block → method changed,
            // block lifted, or vantage wrong. This is the real "blind" signal.
            this.canaryMissRounds++;
            // Log-only: the canary never posts to Slack (Slack is reserved for
            // the user's monitored domains). Internal liveness signal only.
            this.onLog('warn', `canary not BLOCKED on any of ${sel.attempts} exits (${sel.okCount} reachable) [${this.canaryMissRounds} in a row, detector may be blind — log only]`);
          }
          return; // no trustworthy vantage → no domain probing this round
        }

        // Found an enforcing exit.
        if (this.canaryMissRounds > 0 || this.proxyDownRounds > 0) {
          this.onLog('info', `detection healthy again (enforcing exit found)`);
        }
        this.canaryMissRounds = 0;
        this.proxyDownRounds = 0;
        this.degradedNotified = false;
        roundProxy = sel.proxy;
        this.onLog('info', `enforcing exit selected after ${sel.attempts} attempt(s); probing ${domains.length} domain(s) through it`);
      } else {
        // No canary configured — fall back to a single health gate on a random
        // exit. Detection is UNVERIFIED (may sit on a non-enforcing ISP).
        const health = await controlHealth({
          proxyConfig: roundProxy, useProxy: this.useProxy, timeoutMs: this.timeoutMs,
          controlHost: this.controlHost, controlSni: this.controlSni,
        });
        if (!health.healthy) {
          this.proxyDownRounds++;
          this.onLog('warn', `proxy unhealthy → skipping round (${health.reason}) [${this.proxyDownRounds} in a row]`);
          if (this.proxyDownRounds === this.proxyDownAlertRounds && !this.degradedNotified) {
            this.degradedNotified = true;
            await this.maybeSlack(
              formatMetaAlert('MONITOR DEGRADED', `Proxy/path unhealthy for ${this.proxyDownRounds} consecutive rounds — detection is currently BLIND. (${health.reason})`),
              'monitor-degraded', '-');
          }
          return;
        }
        if (this.proxyDownRounds > 0) { this.proxyDownRounds = 0; this.degradedNotified = false; }
        this.onLog('warn', 'no CANARY_DOMAIN set — detection vantage is UNVERIFIED (set a canary for reliable results)');
      }

      for (const d of shuffle(domains)) {
        const r = await this.probeOne(d.domain, roundProxy);
        await this.applyResult(r, d.domain);
        await sleep(this.interProbeMs);
      }
  }

  // --- Quorum mode ---------------------------------------------------------

  pushWindow(win, positive) {
    win.push(!!positive);
    while (win.length > this.quorumWindow) win.shift();
  }

  // Sample up to `samples` rotating exits for one domain; stop early on the
  // first BLOCKED verdict. Returns whether a block was observed this round.
  async quorumProbe(domain, samples) {
    let reachable = 0, failures = 0, blockedResult = null, last = null;
    for (let i = 0; i < samples; i++) {
      const r = await this.probeOne(domain, this.sessionProxyConfig(this.newSessionId()));
      last = r;
      if (r.status === 'BLOCKED') { blockedResult = r; break; } // one enforcing exit is enough
      if (r.status === 'TRANSPORT_FAIL' || r.status === 'SUSPICIOUS') failures++;
      else reachable++;
      if (i < samples - 1) await sleep(this.probeGapMs);
    }
    return { blocked: !!blockedResult, blockedResult, reachable, failures, samples, last };
  }

  async runQuorumRound(domains) {
    // Canary liveness: sample the known-blocked sentinel. Over a full window
    // with zero positives, enforcement has vanished from every exit we tried →
    // detector blind. All-transport-failure → proxy degraded.
    if (this.canaryDomain) {
      const cr = await this.quorumProbe(this.canaryDomain, this.canarySamples);
      db.insertCheck({ ...(cr.blockedResult || cr.last), domain: `canary:${this.canaryDomain}` });
      if (cr.reachable === 0 && cr.failures > 0) {
        this.proxyDownRounds++;
        this.onLog('warn', `canary unreachable on all ${cr.samples} exits → proxy degraded [${this.proxyDownRounds} in a row]`);
        if (this.proxyDownRounds === this.proxyDownAlertRounds && !this.degradedNotified) {
          this.degradedNotified = true;
          await this.maybeSlack(formatMetaAlert('MONITOR DEGRADED', `Froxy unreachable for ${this.proxyDownRounds} consecutive rounds — detection is currently BLIND.`), 'monitor-degraded', '-');
        }
        return; // don't pollute domain windows on a dead-proxy round
      }
      this.proxyDownRounds = 0; this.degradedNotified = false;
      this.pushWindow(this.canaryWindow, cr.blocked);
      const canaryPositives = this.canaryWindow.filter(Boolean).length;
      if (this.canaryWindow.length >= this.quorumWindow && canaryPositives === 0) {
        this.canaryMissRounds++;
        // Log-only: canary never posts to Slack — that's reserved for the
        // user's monitored domains. This is an internal liveness signal.
        this.onLog('warn', `canary found no enforcing exit across full ${this.quorumWindow}-round window [detector may be blind — log only]`);
      } else if (cr.blocked) {
        if (this.canaryMissRounds > 0) this.onLog('info', 'canary detecting blocks again');
        this.canaryMissRounds = 0;
      }
      this.onLog('info', `canary ${cr.blocked ? 'BLOCKED' : 'not-blocked'} this round (window ${canaryPositives}/${this.canaryWindow})`);
      await sleep(this.interProbeMs);
    }

    for (const d of shuffle(domains)) {
      const res = await this.quorumProbe(d.domain, this.quorumSamples);
      await this.applyQuorumResult(d.domain, res);
      await sleep(this.interProbeMs);
    }
  }

  async applyQuorumResult(domain, res) {
    const prev = db.getDomain(domain);
    const wasBlocked = (prev?.last_status || null) === 'BLOCKED';

    db.insertCheck({ ...(res.blockedResult || res.last), domain });

    // Whole round failed at transport → quarantine, don't move the window.
    if (res.reachable === 0 && res.failures > 0 && !res.blocked) {
      this.onLog('warn', `${domain} -> unreachable on all ${res.samples} exits [discarded]`);
      return;
    }

    const win = this.domainWindows.get(domain) || [];
    this.pushWindow(win, res.blocked);
    this.domainWindows.set(domain, win);
    const positives = win.filter(Boolean).length;

    if (!wasBlocked) {
      if (positives >= this.quorumBlockThreshold) {
        const r = res.blockedResult || res.last;
        db.updateDomainStatus(domain, 'BLOCKED', r.reason);
        this.onLog('blocked', `${domain} -> BLOCKED (quorum ${positives}/${this.quorumWindow} rounds) (${r.reason})`);
        await this.maybeSlack(formatStatusChange(prev?.last_status || null, r), `${prev?.last_status || 'NEW'}->BLOCKED (quorum)`, domain);
      } else if (res.blocked) {
        this.onLog('warn', `${domain} -> BLOCKED sample, pending quorum (${positives}/${this.quorumBlockThreshold})`);
      } else {
        db.updateDomainStatus(domain, 'OK', res.last?.reason || 'no block observed');
        this.onLog('ok', `${domain} -> OK (0 blocks in ${win.length} rounds)`);
      }
      return;
    }

    // Currently BLOCKED → recovery requires a full, positive-free window.
    if (win.length >= this.quorumWindow && positives === 0) {
      db.updateDomainStatus(domain, 'OK', 'recovered (no block in full window)');
      this.onLog('ok', `${domain} -> OK recovered (0 blocks across ${this.quorumWindow} rounds)`);
      await this.maybeSlack(formatStatusChange('BLOCKED', { domain, status: 'OK', reason: `recovered — no SNI-RST across ${this.quorumWindow} rounds` }), 'BLOCKED->OK (quorum)', domain);
    } else {
      db.updateDomainStatus(domain, 'BLOCKED', (res.blockedResult || res.last)?.reason || prev.last_reason);
      this.onLog('blocked', `${domain} -> still BLOCKED (window ${positives}/${this.quorumWindow})`);
    }
  }

  // Zero-FP state machine. The differential already proved SNI-specificity for
  // a BLOCKED verdict this round; here we add temporal debounce (confirmRounds)
  // and ensure transport noise never mutates persisted state.
  async applyResult(r, domain) {
    const prev = db.getDomain(domain);
    const prevStatus = prev?.last_status || null;
    const wasBlocked = prevStatus === 'BLOCKED';

    // Always record the raw signal to history.
    db.insertCheck(r);

    // TRANSPORT_FAIL: proxy/path failed mid-probe. Quarantine — no state change,
    // no streak movement, no alert. (Health gate already passed, but a single
    // domain's path can still flap.)
    if (r.status === 'TRANSPORT_FAIL') {
      this.onLog('warn', `${domain} -> TRANSPORT_FAIL (${r.reason}) [discarded]`);
      return;
    }

    // SUSPICIOUS / UNKNOWN / DNS_FAIL etc. — ambiguous. Stay silent, don't move
    // streaks (uncertainty: could still be blocked).
    if (r.status !== 'BLOCKED' && r.status !== 'OK') {
      this.onLog('warn', `${domain} -> ${r.status} (${r.reason}) [${r.durationMs}ms]`);
      return;
    }

    if (r.status === 'BLOCKED') {
      this.recoverStreak.delete(domain);
      if (wasBlocked) {
        // Already blocked → silent (README: still-blocked only in 09:00 summary).
        this.blockStreak.delete(domain);
        db.updateDomainStatus(domain, 'BLOCKED', r.reason);
        this.onLog('blocked', `${domain} -> BLOCKED (${r.reason}) [${r.durationMs}ms, still blocked]`);
        return;
      }
      const streak = (this.blockStreak.get(domain) || 0) + 1;
      this.blockStreak.set(domain, streak);
      if (streak < this.confirmRounds) {
        this.onLog('warn', `${domain} -> BLOCKED pending (${streak}/${this.confirmRounds}) (${r.reason}) [${r.durationMs}ms]`);
        return; // last_status unchanged until confirmed
      }
      // Confirmed transition into BLOCKED.
      this.blockStreak.delete(domain);
      db.updateDomainStatus(domain, 'BLOCKED', r.reason);
      this.onLog('blocked', `${domain} -> BLOCKED confirmed (${streak}/${this.confirmRounds}) (${r.reason}) [${r.durationMs}ms]`);
      await this.maybeSlack(
        formatStatusChange(prevStatus, r),
        `${prevStatus || 'NEW'}->BLOCKED (${r.confidence || 'confirmed'})`,
        domain);
      return;
    }

    // r.status === 'OK'
    this.blockStreak.delete(domain);
    if (wasBlocked) {
      const streak = (this.recoverStreak.get(domain) || 0) + 1;
      this.recoverStreak.set(domain, streak);
      if (streak < this.confirmRounds) {
        this.onLog('info', `${domain} -> OK pending recovery (${streak}/${this.confirmRounds}) [${r.durationMs}ms]`);
        return; // stay BLOCKED until recovery confirmed
      }
      this.recoverStreak.delete(domain);
      db.updateDomainStatus(domain, 'OK', r.reason);
      this.onLog('ok', `${domain} -> OK recovered (${streak}/${this.confirmRounds}) [${r.durationMs}ms]`);
      await this.maybeSlack(formatStatusChange(prevStatus, r), 'BLOCKED->OK', domain);
      return;
    }
    this.recoverStreak.delete(domain);
    db.updateDomainStatus(domain, 'OK', r.reason);
    this.onLog('ok', `${domain} -> OK (${r.reason}) [${r.durationMs}ms${r.viaProxy ? ', via proxy' : ', direct'}]`);
  }

  async sendDailySummary() {
    try {
      const blocked = db.listDomains().filter(d => d.last_status === 'BLOCKED');
      // Liveness line: generic monitor health only — never references the
      // canary (Slack mentions only the user's own domains).
      const liveness = this.proxyDownRounds > 0
        ? `proxy DOWN (${this.proxyDownRounds} rounds)`
        : (this.canaryDomain && this.canaryMissRounds > 0)
          ? 'detection check degraded'
          : 'monitor healthy';
      const msg = formatDailySummary(blocked, liveness);
      const result = await postSlack(this.slackWebhook, msg);
      if (result.skipped) this.onLog('info', 'daily summary skipped (no webhook)');
      else if (result.ok)  this.onLog('info', `daily summary sent (${blocked.length} blocked)`);
      else                 this.onLog('warn', `daily summary failed: ${result.error}`);
    } catch (err) {
      this.onLog('error', `daily summary failed: ${err.message}`);
    }
  }

  // Wrap each scheduled fire in random jitter so probes don't hit on a robotic
  // wall-clock boundary (a scanner tell). runOnce()'s own guard prevents overlap.
  fireJittered() {
    const delay = this.jitterMs > 0 ? Math.floor(Math.random() * this.jitterMs) : 0;
    setTimeout(() => this.runOnce(), delay);
  }

  start() {
    if (this.task) return false;
    if (!cron.validate(this.cronExpr)) {
      this.onLog('error', `invalid cron: ${this.cronExpr}`);
      return false;
    }
    this.task = cron.schedule(this.cronExpr, () => this.fireJittered());
    this.summaryTask = cron.schedule(DAILY_SUMMARY_CRON, () => this.sendDailySummary());
    this.onLog('info', `scheduler started (check: ${this.cronExpr} ±${Math.round(this.jitterMs / 1000)}s jitter, summary: ${DAILY_SUMMARY_CRON})`);
    return true;
  }

  stop() {
    if (!this.task) return false;
    this.task.stop();
    this.task = null;
    if (this.summaryTask) { this.summaryTask.stop(); this.summaryTask = null; }
    this.onLog('info', 'scheduler stopped');
    return true;
  }

  isRunning() { return !!this.task; }
}

module.exports = Scheduler;
