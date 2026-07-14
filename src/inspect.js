// inspect.js — composite per-property checker.
//
// A "property" here is a single mirror domain (.xyz/.cfd/...) judged STANDALONE.
// The rule (strict, flat — one domain, no AMP-cache fallback):
//   HEALTHY  if the domain actually opens in TR with real, on-brand content.
//   PROBLEM  if it is BTK-blocked OR it does not open (timeout/dead/empty/parked).
// i.e. anything other than "opens cleanly in TR" is unhealthy.
//
// Block decision uses the SNI-differential with QUORUM sampling: TR ISPs enforce
// a block on only some exits, so we sample several rotating exits — one confirmed
// block (the gate is ~zero-false-positive) = blocked, even if other exits reach
// it. This is what stops a lucky non-enforcing exit from faking "healthy".

const { differentialProbe } = require('./probe');
const { routeHealth, cleanReachable, certExpiry } = require('./health');

const hostOf = url => {
  try { return new URL(url.startsWith('http') ? url : `https://${url}`).hostname; }
  catch { return url; }
};

function expandRoutes(routes) {
  const urls = []; const seen = new Set();
  const add = u => { if (!seen.has(u)) { seen.add(u); urls.push(u); } };
  // Each submitted domain is checked on its own — no Google AMP-cache route is
  // derived, so a dead/blocked mirror can never be rescued to "healthy" by its
  // AMP cache. (Same-host /amp paths are still tried in contentCandidates.)
  for (const r of routes) add(r.startsWith('http') ? r : `https://${r}/`);
  return urls;
}

// If a route is given as a bare root, also try the AMP page paths (these fronts
// are often empty at "/" but serve content at /amp). A full URL with a path is
// used as-is.
function contentCandidates(url) {
  let u;
  try { u = new URL(url); } catch { return [url]; }
  if (u.pathname === '/' || u.pathname === '') {
    return [url, u.origin + '/amp', u.origin + '/amp/'];
  }
  return [url];
}

function lightLabel(last) {
  if (!last) return 'unreachable';
  if (last.status === 'TIMEOUT') return 'unreachable in TR (timeout)';
  if (last.status === 'DEAD') return 'no content (404)';
  if (last.status === 'EMPTY') return 'thin/empty page';
  if (last.status === 'OFF_BRAND') return 'wrong content (parked/hijacked?)';
  return last.reason || last.status;
}

// One route: is it blocked, and if not, does it serve on-brand content?
async function checkRoute(url, opts) {
  const { proxyConfig, timeoutMs = 12000, samples = 4, markers = [], controlHost, controlSni } = opts;
  const host = hostOf(url);
  const diffOpts = { proxyConfig, useProxy: true, timeoutMs, controlHost, controlSni };

  // 1) Block check (quorum). One confirmed SNI-RST/MITM on any sampled exit ⇒
  //    BLOCKED ⇒ unhealthy, regardless of whether content would load.
  let certMisconfig = null;
  for (let i = 0; i < samples; i++) {
    const d = await differentialProbe(host, diffOpts);
    if (d.status === 'BLOCKED') {
      return { url, usable: false, status: 'BLOCKED', blockStatus: 'BLOCKED',
               detail: `BLOCKED in TR — ${d.reason}`, confidence: d.confidence };
    }
    // CERT_MISCONFIG is a site/cert health issue (cert doesn't cover host), NOT a
    // BTK block. Remember it but keep sampling for a real block on another exit.
    if (d.status === 'CERT_MISCONFIG' && !certMisconfig) certMisconfig = d;
    // OK / SUSPICIOUS on this exit → not a confirmed block; keep sampling.
  }
  // Not BTK-blocked, but the cert doesn't cover the host on every sample ⇒ the
  // site is not usable/healthy. Report it as a cert issue, never "BTK blocked".
  if (certMisconfig) {
    return { url, usable: false, status: 'CERT_MISCONFIG', blockStatus: 'CERT_MISCONFIG',
             detail: `cert/site issue — ${certMisconfig.reason} (not a BTK block)`,
             confidence: certMisconfig.confidence };
  }

  // 2) Not blocked → confirm the domain actually opens with content. Many
  //    .cfd/.xyz fronts are EMPTY at "/" but serve the page at /amp on the SAME
  //    host, so when a bare root is given we also try /amp and /amp/ (same
  //    domain, not the Google AMP cache) before declaring it dead.
  const candidates = contentCandidates(url);
  let last;
  for (let i = 0; i < Math.max(1, samples); i++) {
    for (const cand of candidates) {
      last = await routeHealth(cand, { proxyConfig, useProxy: true, timeoutMs, markers });
      if (last.status === 'OK') {
        return { url: cand, usable: true, status: 'OK', detail: last.reason,
                 bytes: last.bytes, latencyMs: last.latencyMs, finalUrl: last.finalUrl };
      }
    }
  }
  // Not blocked but no usable content → still PROBLEM. Note whether it's dead
  // everywhere vs just unreachable in TR, to aid debugging.
  let detail = lightLabel(last);
  if (last && (last.status === 'TIMEOUT' || last.status === 'UNREACHABLE')) {
    const clean = await cleanReachable(host);
    detail = clean.reachable ? `${lightLabel(last)} (reachable abroad)` : `dead everywhere (${last.status})`;
  }
  return { url, usable: false, status: last ? last.status : 'ERROR', detail };
}

async function inspectProperty(prop, opts = {}) {
  const markers = prop.brand ? [prop.brand] : [];
  const urls = expandRoutes(prop.routes || []);
  const routes = [];
  for (const url of urls) routes.push(await checkRoute(url, { ...opts, markers }));

  const usable = routes.filter(r => r.usable);
  const status = usable.length ? 'HEALTHY' : 'PROBLEM';

  let cert = null;
  for (const r of routes) { const c = await certExpiry(hostOf(r.url)); if (c.ok) { cert = c; break; } }

  return {
    name: prop.name,
    status,
    alert: status === 'PROBLEM',
    usableRoutes: usable.map(r => r.url),
    bestRoute: usable[0]?.url || null,
    cert,
    routes: routes.map(r => ({ url: r.url, usable: r.usable, status: r.status, detail: r.detail,
                               bytes: r.bytes, latencyMs: r.latencyMs, finalUrl: r.finalUrl })),
    checkedAt: new Date().toISOString(),
  };
}

module.exports = { inspectProperty, checkRoute, expandRoutes, hostOf };
