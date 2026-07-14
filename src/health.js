// health.js — beyond block detection. For each domain/route we answer:
//   - CDN/route healthy? (responds, right status, real content, fast enough)
//   - Is it actually the site? (brand markers present → not parked/hijacked/empty)
//   - Block vs dead? (clean abroad probe distinguishes TR-block from server-down)
//   - Cert about to expire? (global, location-independent)
//
// All HTTP fetches that go through the proxy are GETs capped at 2 MB; transient
// failures are surfaced as TIMEOUT/UNREACHABLE so the caller's confirm-retry can
// decide — a single hiccup never becomes a "dead" alert.

const axios = require('axios');
const tls = require('tls');
const { HttpsProxyAgent } = require('https-proxy-agent');

const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36';

function proxyAgent(cfg) {
  const auth = encodeURIComponent(cfg.user) + ':' + encodeURIComponent(cfg.pass);
  return new HttpsProxyAgent(`http://${auth}@${cfg.host}:${cfg.port}`);
}

// GET a route through the TR proxy and grade its health.
//   markers : brand strings expected in the page (content-integrity check)
//   minBytes: pages thinner than this are treated as empty/placeholder
// Enough bytes to judge on-brand content + markers without pulling full pages.
// We stream and abort once this much body has arrived — through the PAID proxy
// full 2 MB GETs cost ~25 GB/mo at 850 domains; a ~64 KB slice answers the same
// questions (status, thin/empty, brand markers, which live near the top).
const CONTENT_SNIFF_BYTES = 64 * 1024;

async function routeHealth(url, opts = {}) {
  const { proxyConfig, useProxy = true, timeoutMs = 20000, markers = [], minBytes = 600,
          sniffBytes = CONTENT_SNIFF_BYTES } = opts;
  const agent = useProxy ? proxyAgent(proxyConfig) : undefined;
  const started = Date.now();
  try {
    const res = await axios.get(url, {
      httpAgent: agent, httpsAgent: agent, proxy: false,
      timeout: timeoutMs, maxRedirects: 5, validateStatus: () => true,
      responseType: 'stream', maxContentLength: 2 * 1024 * 1024,
      headers: { 'User-Agent': UA, 'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8' },
    });
    // Stream-and-abort: collect up to sniffBytes, then tear the socket down. The
    // brand markers on these fronts sit near the top of the doc, so a head slice
    // preserves marker detection while cutting proxy bandwidth ~30x.
    // Accumulate raw Buffer chunks and decode ONCE at the end. Decoding per-chunk
    // (chunk.toString) can split a multibyte UTF-8 char (Turkish ç/ş/ı in brand
    // markers) at a 64KB chunk boundary → spurious OFF_BRAND. sniffBytes is a
    // byte budget, so we still abort the socket once ~64KB of body has arrived.
    const body = await new Promise((resolve, reject) => {
      const chunks = [];
      let bytesReceived = 0;
      let done = false;
      const decode = () => Buffer.concat(chunks).toString('utf8');
      const finish = () => { if (done) return; done = true; res.data.destroy(); resolve(decode()); };
      res.data.on('data', chunk => {
        chunks.push(chunk);
        bytesReceived += chunk.length;
        if (bytesReceived >= sniffBytes) finish();
      });
      res.data.on('end', () => { if (!done) { done = true; resolve(decode()); } });
      res.data.on('close', () => { if (!done) { done = true; resolve(decode()); } });
      res.data.on('error', err => { if (!done) { done = true; reject(err); } });
    });
    const latencyMs = Date.now() - started;
    const finalUrl = res.request?.res?.responseUrl || url;
    const bytes = body.length;
    const lower = body.toLowerCase();
    const onBrand = markers.length ? markers.some(m => lower.includes(String(m).toLowerCase())) : null;

    let status = 'OK';
    let reason = `HTTP ${res.status}, ${bytes}B, ${latencyMs}ms`;
    if (res.status >= 500)      { status = 'CDN_ERROR';  reason = `HTTP ${res.status} (server/CDN error)`; }
    else if (res.status === 404){ status = 'DEAD';       reason = 'HTTP 404 (route dead / no content)'; }
    else if (res.status >= 400) { status = 'HTTP_ERROR'; reason = `HTTP ${res.status}`; }
    else if (bytes < minBytes)  { status = 'EMPTY';      reason = `thin/empty page (${bytes}B)`; }
    else if (onBrand === false) { status = 'OFF_BRAND';  reason = `content present but brand markers missing (parked/hijacked?)`; }
    return { url, status, reason, httpStatus: res.status, finalUrl, latencyMs, bytes, onBrand };
  } catch (e) {
    const code = e.code || e.message || String(e);
    const timeout = /timeout|ETIMEDOUT|ECONNABORTED|ECONNRESET/i.test(code);
    return { url, status: timeout ? 'TIMEOUT' : 'UNREACHABLE', reason: `fetch failed: ${code}`, error: code, latencyMs: Date.now() - started };
  }
}

// Clean (no-proxy) reachability from wherever this runs. On the abroad host
// (Hostinger) this is the "is the server alive at all?" reference that tells a
// TR-only block apart from a globally-dead server.
async function cleanReachable(host, timeoutMs = 12000) {
  const url = host.startsWith('http') ? host : `https://${host}`;
  const tryReq = (method, responseType) =>
    axios({ method, url, timeout: timeoutMs, maxRedirects: 3, validateStatus: () => true,
            responseType, maxContentLength: 65536, headers: { 'User-Agent': UA } });
  try {
    const res = await tryReq('head');
    return { reachable: res.status < 500, httpStatus: res.status };
  } catch {
    try {
      const res = await tryReq('get', 'text');
      return { reachable: res.status < 500, httpStatus: res.status };
    } catch (e2) {
      return { reachable: false, error: e2.code || e2.message };
    }
  }
}

// Cert expiry is location-independent, so we read it directly (no proxy needed).
function certExpiry(host, timeoutMs = 10000) {
  return new Promise(resolve => {
    const s = tls.connect({ host, port: 443, servername: host, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const c = s.getPeerCertificate();
      s.destroy();
      if (!c || !c.valid_to) return resolve({ ok: false, error: 'no cert' });
      const days = Math.floor((new Date(c.valid_to).getTime() - Date.now()) / 86400000);
      resolve({ ok: true, daysToExpiry: days, validTo: c.valid_to, issuer: c.issuer?.O || c.issuer?.CN || null });
    });
    s.once('error', e => { s.destroy(); resolve({ ok: false, error: e.code || e.message }); });
    s.once('timeout', () => { s.destroy(); resolve({ ok: false, error: 'timeout' }); });
  });
}

module.exports = { routeHealth, cleanReachable, certExpiry };
