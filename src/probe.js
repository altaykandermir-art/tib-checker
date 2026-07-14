// probe.js — SNI-differential censorship prober.
//
// The whole point: never infer a block from a single ambiguous socket error.
// Instead run a *controlled experiment* — the same destination is probed with
// the real (suspect) SNI and with a benign control SNI, plus a control host is
// probed to prove the proxy/path is healthy *at that instant*. A real BTK
// SNI-RST block is the only thing that makes the destination reset on the
// blocked SNI while completing on a benign SNI with the control path up.
//
// Transport (Froxy/network) noise is SNI-blind: it kills both SNIs or neither,
// so it can never produce the differential pattern. That asymmetry is what
// drives false positives toward zero.
//
// All probes are *bare TLS handshakes* tunneled through the proxy via raw
// CONNECT. We decouple the TCP destination (connectHost) from the SNI
// (servername) — axios cannot do this, which is why this module talks to
// net/tls directly. We tear the socket down the instant the handshake resolves
// (ServerHello or RST); we never send an HTTP request or download a body, so a
// blocked probe costs ~1 KB and an OK probe ~4-5 KB.

const net = require('net');
const tls = require('tls');

const BTK_INDICATORS = [
  'bilgilendirme.btk.gov.tr',
  'btk.gov.tr',
  'kararlar.btk.gov.tr',
  'uyari.turktelekom.com.tr',
];

// Defaults — overridable per call so they can come from env.
const DEFAULTS = {
  controlHost: 'www.cloudflare.com', // known-good TR-reachable host (path health)
  controlSni:  'www.wikipedia.org',  // benign SNI no Turkish court order touches
  probeGapMs:  300,                  // spacing between escalation probes
  timeoutMs:   15000,
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Distinguishing a middlebox-injected RST from a server-side TLS alert is the
// single most important call this code makes — it's what separates a real
// SNI-RST block from a server simply rejecting an unrecognized SNI.
//   RST       = ECONNRESET/EPIPE — middlebox killed the flow, server never saw it.
//   TLS_ALERT = server responded with a TLS alert (handshake_failure,
//               unrecognized_name, ...) — i.e. the packet REACHED the server.
//               This counts as "not blocked", because censorship doesn't reply
//               with well-formed TLS alerts; it injects resets.
// Order matters: alert patterns are tested before the reset patterns, because
// OpenSSL sometimes surfaces an alert as EPROTO.
function classifyConnError(info) {
  const s = String(info).toLowerCase();
  if (/(self_signed|unable_to_verify|altname|cert_has_expired|cert_untrusted)/.test(s)) return 'CERT_ANOMALY';
  if (/alert|err_ssl|ssl routines|unrecognized_name|handshake_failure|tlsv1|sslv3|wrong_version|decode_error|no_protocols/.test(s)) return 'TLS_ALERT';
  if (/econnreset|epipe|eproto/.test(s)) return 'RST';
  if (/etimedout|esockettimedout|timeout/.test(s)) return 'TIMEOUT';
  if (/enotfound|eai_again/.test(s)) return 'DNS_FAIL';
  if (/eproxy|econnrefused/.test(s)) return 'PROXY_FAIL';
  return 'ERROR';
}

// A flow "reached the server" if it completed (OK) or the server answered with
// a TLS alert. Either way no middlebox reset the connection on that SNI.
const reachedServer = p => p.outcome === 'OK' || p.outcome === 'TLS_ALERT';

// Open a raw TCP stream to connectHost:port. Through the proxy this is an HTTP
// CONNECT tunnel; direct mode connects straight (used only when proxy disabled).
function openTunnel({ proxyConfig, connectHost, port, timeoutMs, useProxy }) {
  if (!useProxy) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: connectHost, port });
      const to = setTimeout(() => {
        socket.destroy();
        reject(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' }));
      }, timeoutMs);
      socket.once('connect', () => { clearTimeout(to); resolve(socket); });
      socket.once('error', err => { clearTimeout(to); reject(err); });
    });
  }

  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxyConfig.host, port: Number(proxyConfig.port) });
    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };
    const to = setTimeout(
      () => fail(Object.assign(new Error('tunnel timeout'), { code: 'ETIMEDOUT' })),
      timeoutMs,
    );

    socket.once('error', fail);
    socket.once('connect', () => {
      const auth = Buffer.from(`${proxyConfig.user}:${proxyConfig.pass}`).toString('base64');
      socket.write(
        `CONNECT ${connectHost}:${port} HTTP/1.1\r\n` +
        `Host: ${connectHost}:${port}\r\n` +
        `Proxy-Authorization: Basic ${auth}\r\n` +
        `Proxy-Connection: keep-alive\r\n\r\n`,
      );
    });

    let buf = Buffer.alloc(0);
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return; // wait for full proxy response head
      clearTimeout(to);
      socket.removeListener('data', onData);
      const statusLine = buf.slice(0, idx).toString('utf8').split('\r\n')[0];
      const m = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
      if (m && m[1] === '200') {
        settled = true;
        socket.removeListener('error', fail);
        resolve(socket);
      } else {
        fail(Object.assign(new Error(`proxy CONNECT rejected: ${statusLine}`), { code: 'EPROXY' }));
      }
    };
    socket.on('data', onData);
  });
}

function certIsBtk(cert) {
  if (!cert || !Object.keys(cert).length) return false;
  const hay = JSON.stringify([cert.subject, cert.issuer, cert.subjectaltname]).toLowerCase();
  return BTK_INDICATORS.some(s => hay.includes(s));
}

// Issuer fragments that mark a sinkhole / self-signed MITM cert rather than a
// real public CA. Seen in the wild: "localhost.localdomain", "MyCompany".
const SUSPECT_ISSUERS = [
  'localhost', 'snakeoil', 'default', 'mycompany', 'example', 'self-signed',
];

function certNames(cert) {
  const names = new Set();
  if (cert?.subject?.CN) names.add(String(cert.subject.CN).toLowerCase());
  if (cert?.subjectaltname) {
    for (const part of String(cert.subjectaltname).split(',')) {
      const m = part.trim().match(/^DNS:(.+)$/i);
      if (m) names.add(m[1].toLowerCase());
    }
  }
  return names;
}

function nameCovers(names, host) {
  host = host.toLowerCase();
  for (const n of names) {
    if (n === host) return true;
    if (n.startsWith('*.')) {
      const suffix = n.slice(1); // ".example.com"
      if (host.endsWith(suffix) && host.split('.').length === n.split('.').length) return true;
    }
  }
  return false;
}

// Decide whether a served cert betrays interception. The handshake completed
// (we got a cert) but if it's a BTK cert, self-signed/sinkhole, or simply does
// not cover the requested host, the connection is being MITM'd.
function certSuspect(cert, host) {
  if (!cert || !Object.keys(cert).length) return { suspect: false };
  if (certIsBtk(cert)) {
    return { suspect: true, reason: 'TLS cert served is a BTK sinkhole/MITM cert', confidence: 'certain' };
  }
  const issuer = JSON.stringify(cert.issuer || {}).toLowerCase();
  const subject = JSON.stringify(cert.subject || {}).toLowerCase();
  const selfSigned = issuer === subject;
  const suspectIssuer = SUSPECT_ISSUERS.some(s => issuer.includes(s));
  const covers = nameCovers(certNames(cert), host);

  if (!covers && (selfSigned || suspectIssuer)) {
    const cn = cert.issuer?.CN || cert.issuer?.O || 'unknown';
    return { suspect: true, reason: `TLS cert served is a sinkhole/self-signed MITM cert (issuer=${cn})`, confidence: 'certain' };
  }
  if (!covers) {
    // Pure name-mismatch: real public CA, not self-signed, no BTK indicator — the
    // cert just doesn't cover the host. On cheap .xyz/.cfd mirrors on shared
    // hosting/CDNs this is a provisioning misconfig, NOT censorship. Flag it as a
    // cert misconfig so the caller reports a site/cert problem, not a BTK block.
    const got = [...certNames(cert)].join(', ') || '(none)';
    return { suspect: true, misconfig: true, reason: `TLS cert does not cover ${host} (cert names: ${got})`, confidence: 'high' };
  }
  return { suspect: false };
}

// Drive the TLS handshake over an established socket, abort the moment it
// resolves. stage='tls' on any error here means the reset happened *after*
// ClientHello — i.e. it could be SNI-triggered.
function tlsHandshake({ socket, servername, timeoutMs }) {
  return new Promise(resolve => {
    const started = Date.now();
    let settled = false;
    let hardTimer = null;

    const finish = (outcome, extra = {}) => {
      if (settled) return;
      settled = true;
      if (hardTimer) clearTimeout(hardTimer);
      try { tlsSock.destroy(); } catch { /* already gone */ }
      resolve({ outcome, stage: 'tls', durationMs: Date.now() - started, ...extra });
    };

    const tlsSock = tls.connect({
      socket,
      servername,
      rejectUnauthorized: false, // we inspect the cert ourselves; never auto-fail
      ALPNProtocols: ['h2', 'http/1.1'], // look like a browser, not a scanner
      timeout: timeoutMs,
    });

    hardTimer = setTimeout(() => finish('TIMEOUT', { error: 'handshake hard timeout' }), timeoutMs + 2000);

    tlsSock.once('secureConnect', () => {
      const cert = tlsSock.getPeerCertificate(false);
      finish('OK', {
        cert,
        certBtk: certIsBtk(cert),
        alpn: tlsSock.alpnProtocol || null,
      });
    });
    tlsSock.once('timeout', () => finish('TIMEOUT', { error: 'handshake idle timeout' }));
    tlsSock.once('error', err => {
      const detail = `${err.code || ''} ${err.message || ''}`.trim() || String(err);
      finish(classifyConnError(detail), { error: err.code || detail });
    });
  });
}

// One probe = tunnel + bare TLS handshake to connectHost while presenting `servername`.
async function probe({ connectHost, servername, proxyConfig, useProxy = true, timeoutMs = DEFAULTS.timeoutMs }) {
  const started = Date.now();
  let socket;
  try {
    socket = await openTunnel({ proxyConfig, connectHost, port: 443, timeoutMs, useProxy });
  } catch (err) {
    const code = err.code || err.message || String(err);
    return { outcome: classifyConnError(code), stage: 'tunnel', error: code, durationMs: Date.now() - started };
  }
  const r = await tlsHandshake({ socket, servername, timeoutMs });
  return { ...r, durationMs: Date.now() - started };
}

const isTlsRst = p => p.outcome === 'RST' && p.stage === 'tls';
// A TLS-stage "cut" — either an injected RST or a silent drop (timeout) after
// ClientHello. Both are how BTK enforces SNI filtering across different ISPs.
const isTlsCut = p => p.stage === 'tls' && (p.outcome === 'RST' || p.outcome === 'TIMEOUT');

// The differential. Tiered: a single liveness handshake settles the common OK
// case for ~5 KB; only an RST-suspect pays for the confirmation matrix.
async function differentialProbe(domain, opts = {}) {
  const cfg = {
    proxyConfig: opts.proxyConfig,
    useProxy:    opts.useProxy !== false,
    timeoutMs:   opts.timeoutMs || DEFAULTS.timeoutMs,
  };
  const controlHost = opts.controlHost || DEFAULTS.controlHost;
  const controlSni  = opts.controlSni  || DEFAULTS.controlSni;
  const gap         = opts.probeGapMs != null ? opts.probeGapMs : DEFAULTS.probeGapMs;
  const started     = Date.now();

  const evidence = {};
  const done = (status, reason, confidence, extra = {}) => ({
    domain,
    status,
    reason,
    confidence: confidence || null,
    evidence,
    httpStatus: null,
    finalUrl:   null,
    resolvedIp: null,
    viaProxy:   cfg.useProxy,
    durationMs: Date.now() - started,
    error:      extra.error || null,
  });

  // Tier 0 — liveness: one handshake with the real SNI.
  const p1 = await probe({ connectHost: domain, servername: domain, ...cfg });
  evidence.realSni = { outcome: p1.outcome, stage: p1.stage, error: p1.error || null };

  if (p1.outcome === 'OK') {
    // Handshake completed — inspect the served cert. A BTK cert, a self-signed
    // sinkhole cert, or a cert that doesn't cover the host = interception.
    const cs = certSuspect(p1.cert, domain);
    evidence.realSni.cert = p1.cert
      ? { subjectCN: p1.cert.subject?.CN || null, issuerCN: p1.cert.issuer?.CN || null }
      : null;
    // Pure cert name-mismatch (misconfig) is a site/cert health issue, not a BTK
    // block — return CERT_MISCONFIG so inspect.js reports it as such and it does
    // not sail through the block debounce as "BLOCKED in TR".
    if (cs.suspect && cs.misconfig) return done('CERT_MISCONFIG', cs.reason, cs.confidence);
    // BTK-cert and self-signed/sinkhole MITM stay high-confidence BLOCKED.
    if (cs.suspect) return done('BLOCKED', cs.reason, cs.confidence);
    return done('OK', 'TLS ServerHello received (valid cert)', null);
  }
  if (p1.outcome === 'TLS_ALERT') {
    // The server itself answered with a TLS alert — the flow reached the origin,
    // nothing reset it. Not blocked.
    return done('OK', `Server reached (TLS alert: ${p1.error})`, null);
  }

  // A TLS-stage RST *or* a TLS-stage timeout (silent drop) is a candidate for
  // SNI filtering — BTK enforces with both. Everything else (DNS, tunnel-level
  // failure) is too ambiguous to alert on — stays silent SUSPICIOUS.
  if (!isTlsCut(p1)) {
    return done('SUSPICIOUS', `Non-cut anomaly: ${p1.outcome} at ${p1.stage} (${p1.error || '-'})`, null, { error: p1.error });
  }
  const cutKind = p1.outcome === 'RST' ? 'RST' : 'timeout/silent-drop';

  // Tier 1 — confirmation matrix. Pin the same proxy session for the whole
  // matrix via the caller-supplied proxyConfig (session id baked in upstream).
  // p4 probes the control host WITH ITS OWN SNI — a mismatched SNI would draw a
  // TLS alert and falsely look unhealthy.
  await sleep(gap);
  const p4 = await probe({ connectHost: controlHost, servername: controlHost, ...cfg }); // path health
  evidence.controlPath = { outcome: p4.outcome, stage: p4.stage, error: p4.error || null };
  if (!reachedServer(p4)) {
    // The proxy/path itself is down right now — the p1 RST tells us nothing.
    return done('TRANSPORT_FAIL', `Control path unhealthy (${controlHost}: ${p4.outcome}) — RST not attributable`, null, { error: p4.error });
  }

  await sleep(gap);
  const p2 = await probe({ connectHost: domain, servername: controlSni, ...cfg }); // same dest, benign SNI
  evidence.benignSni = { outcome: p2.outcome, stage: p2.stage, error: p2.error || null };
  if (!reachedServer(p2)) {
    // The destination dies regardless of SNI → not SNI-specific. Could be an
    // IP-level block or a flaky route; not a clean SNI filter, so we don't alert.
    return done('SUSPICIOUS', `Cut not SNI-specific (benign SNI also ${p2.outcome}) — IP/transport, not SNI filter`, null);
  }

  // p1=cut(tls) ∧ p2=OK ∧ p4=OK → SNI-specific cut confirmed.
  // Bonus p3: blocked SNI toward an unrelated healthy host. If it also cuts,
  // the injector fires on the SNI alone, path-independent → highest confidence.
  await sleep(gap);
  const p3 = await probe({ connectHost: controlHost, servername: domain, ...cfg });
  evidence.sniOnControl = { outcome: p3.outcome, stage: p3.stage, error: p3.error || null };

  // BLOCK RULE — post-rotation.
  //   Originally an injected RST (p1=RST) was trusted on its own: the differential
  //   assumed all 4 arms share ONE exit, so transport noise (SNI-blind) could not
  //   fake an SNI-specific cut. But DataImpulse rotates the exit PER REQUEST and
  //   sessionFormat pinning is unused in production, so each probe() lands on a
  //   different exit. The shared-path invariant is broken: an arm-specific RST on
  //   one flaky exit can now produce a false SNI-specific pattern.
  //   Fix: since we cannot pin the exit, an RST needs the SAME path-independent
  //   corroboration a TIMEOUT already needed — the blocked SNI must ALSO cut
  //   toward an unrelated healthy host (p3=isTlsCut). A lone p1 cut (RST or
  //   TIMEOUT) that p3 does not reproduce is downgraded to SUSPICIOUS (silent),
  //   not BLOCKED. (certSuspect BTK/self-signed MITM certs above are exempt —
  //   they are a definitive censorship signature and never reach this path.)
  if (!isTlsCut(p3)) {
    return done(
      'SUSPICIOUS',
      `SNI ${cutKind} not corroborated path-independently under rotating exits `
      + `(real SNI→${p1.outcome}, benign SNI→OK, but SNI-on-control→${p3.outcome}) `
      + `— treating as transport noise, not a confirmed block`,
      null,
    );
  }

  return done(
    'BLOCKED',
    `SNI-specific TLS ${cutKind} (blocked SNI→${p1.outcome}, benign SNI→OK, control path→OK, SNI-on-control→${p3.outcome})`,
    'certain',
  );
}

// Cheap round-level health gate — one control handshake. Skips a whole round
// when the proxy is plainly down, before we probe any real domain.
async function controlHealth(opts = {}) {
  const cfg = {
    proxyConfig: opts.proxyConfig,
    useProxy:    opts.useProxy !== false,
    timeoutMs:   Math.min(opts.timeoutMs || DEFAULTS.timeoutMs, 10000),
  };
  if (!cfg.useProxy) return { healthy: true, reason: 'proxy disabled' };
  const controlHost = opts.controlHost || DEFAULTS.controlHost;
  const r = await probe({ connectHost: controlHost, servername: controlHost, ...cfg });
  return {
    healthy: reachedServer(r),
    outcome: r.outcome,
    reason: reachedServer(r)
      ? `control ${controlHost} ${r.outcome}`
      : `control ${controlHost} ${r.outcome} (${r.error || '-'})`,
  };
}

module.exports = { probe, differentialProbe, controlHealth, certIsBtk, DEFAULTS };
