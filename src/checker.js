const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');

const BTK_INDICATORS = [
  'bilgilendirme.btk.gov.tr',
  'btk.gov.tr',
  'kararlar.btk.gov.tr',
  'uyari.turktelekom.com.tr',
];

// Reuse a single proxy agent per (host:port:user:pass) tuple — yeni agent her
// istekte yeni CONNECT tunnel açar, Froxy sticky session'ını da bozar.
const agentCache = new Map();

function getProxyAgent(cfg) {
  if (!cfg || !cfg.host) return null;
  const key = `${cfg.user}@${cfg.host}:${cfg.port}`;
  let agent = agentCache.get(key);
  if (!agent) {
    const auth = encodeURIComponent(cfg.user) + ':' + encodeURIComponent(cfg.pass);
    const url  = `http://${auth}@${cfg.host}:${cfg.port}`;
    agent = new HttpsProxyAgent(url, { keepAlive: true });
    agentCache.set(key, agent);
  }
  return agent;
}

function classify({ httpStatus, finalUrl, error, locationHeader }) {
  if (locationHeader) {
    const lower = locationHeader.toLowerCase();
    for (const sig of BTK_INDICATORS) {
      if (lower.includes(sig)) {
        return { status: 'BLOCKED', reason: `Redirect Location → ${sig}` };
      }
    }
  }
  if (finalUrl) {
    const lower = finalUrl.toLowerCase();
    for (const sig of BTK_INDICATORS) {
      if (lower.includes(sig)) {
        return { status: 'BLOCKED', reason: `Final URL contains ${sig}` };
      }
    }
  }
  if (httpStatus === 451) {
    return { status: 'BLOCKED', reason: 'HTTP 451 Unavailable For Legal Reasons' };
  }
  if (error) {
    // TLS cert anomaly — BTK MITM/sinkhole'da sahte cert sunuyor. Bu kesin
    // BTK sinyali çünkü meşru sitede cert düzgün olur.
    if (/SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME_INVALID|CERT_HAS_EXPIRED|CERT_UNTRUSTED|ERR_TLS/i.test(error)) {
      return { status: 'BLOCKED', reason: `TLS cert anomaly (BTK MITM/sinkhole: ${error})` };
    }
    // TLS RST (EPROTO/ECONNRESET/EPIPE) artık SUSPICIOUS — Froxy session
    // rotation ve geçici proxy gürültüsü %100 bu kodla geliyor, gerçek BTK
    // kararı değil. Gerçek BTK engellemesi cert anomaly veya bilgilendirme
    // sayfasına redirect olarak gelir, ikisi de ayrı sınıflandırılıyor.
    if (/ECONNRESET|EPROTO|EPIPE/i.test(error)) {
      return { status: 'SUSPICIOUS', reason: `TLS RST (likely Froxy noise: ${error})` };
    }
    if (/ETIMEDOUT|ECONNABORTED|timeout/i.test(error)) {
      return { status: 'SUSPICIOUS', reason: `Timeout (${error})` };
    }
    if (/ENOTFOUND|EAI_AGAIN/i.test(error)) {
      return { status: 'DNS_FAIL', reason: `DNS failure (${error})` };
    }
    return { status: 'ERROR', reason: error };
  }
  if (httpStatus && httpStatus >= 200 && httpStatus < 400) {
    return { status: 'OK', reason: `HTTP ${httpStatus}` };
  }
  return { status: 'UNKNOWN', reason: `HTTP ${httpStatus || '?'}` };
}

async function checkDomain(domain, opts = {}) {
  const { proxyConfig = null, timeoutMs = 15000, useProxy = true } = opts;
  const started = Date.now();
  const url = domain.startsWith('http') ? domain : `https://${domain}`;
  const agent = useProxy ? getProxyAgent(proxyConfig) : null;

  const axiosCfg = {
    method: 'head',
    url,
    timeout: timeoutMs,
    maxRedirects: 0,
    validateStatus: () => true,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8',
    },
  };
  if (agent) {
    axiosCfg.httpAgent  = agent;
    axiosCfg.httpsAgent = agent;
    axiosCfg.proxy      = false;
  }

  let httpStatus     = null;
  let finalUrl       = null;
  let locationHeader = null;
  let errorMsg       = null;

  try {
    const res = await axios(axiosCfg);
    httpStatus     = res.status;
    locationHeader = res.headers?.location || null;
    finalUrl       = res.request?.res?.responseUrl || res.config?.url || url;
  } catch (err) {
    errorMsg = err.code || err.message || String(err);
  }

  const verdict = classify({ httpStatus, finalUrl, error: errorMsg, locationHeader });
  return {
    domain,
    status: verdict.status,
    reason: verdict.reason,
    httpStatus,
    finalUrl,
    resolvedIp: null,
    viaProxy: !!agent,
    durationMs: Date.now() - started,
    error: errorMsg,
  };
}

// Same-turn double-probe: BLOCKED tek bir probe'a güvenmez. İlk probe BLOCKED
// görürse 500 ms bekleyip ikinci kez dener. İkisi de BLOCKED ise tur-BLOCKED
// kabul edilir; ikincisi farklı sonuç verirse Froxy session gürültüsü olarak
// elenir ve ikinci probe sonucu döndürülür.
const SECOND_PROBE_DELAY_MS = 500;

async function checkDomainConfirmed(domain, opts = {}) {
  const first = await checkDomain(domain, opts);
  if (first.status !== 'BLOCKED') return first;

  await new Promise(r => setTimeout(r, SECOND_PROBE_DELAY_MS));
  const second = await checkDomain(domain, opts);
  const totalMs = first.durationMs + second.durationMs;

  if (second.status === 'BLOCKED') {
    return { ...second, reason: `${second.reason} [2/2 probes BLOCKED]`, durationMs: totalMs };
  }
  return {
    ...second,
    reason: `${second.reason} [first probe was ${first.status}: ${first.reason} — dismissed as Froxy noise]`,
    durationMs: totalMs,
  };
}

// Proxy-health probe: turun başında nötr hedeflere HEAD probe yapar. Bu hedefler
// TR'den engellenmediği için, başarısızlık proxy/network seviyesinde bir sorun
// anlamına gelir. 2/2 hedef de fail ederse proxy "unhealthy" sayılır → o tur
// skip edilir, false BLOCKED sinyalleri DB'ye/Slack'e geçmez.
const HEALTH_TARGETS = ['https://www.cloudflare.com/', 'https://www.google.com/'];

async function checkProxyHealth(opts = {}) {
  const { proxyConfig, useProxy = true, timeoutMs = 10000 } = opts;
  if (!useProxy) return { healthy: true, reason: 'proxy disabled' };

  const results = await Promise.all(HEALTH_TARGETS.map(async target => {
    const r = await checkDomain(target, { proxyConfig, useProxy, timeoutMs });
    return { target, ok: r.status === 'OK', status: r.status, reason: r.reason };
  }));
  const okCount = results.filter(r => r.ok).length;
  return {
    healthy: okCount > 0,
    okCount,
    total: results.length,
    targets: results,
    reason: okCount > 0
      ? `${okCount}/${results.length} health targets OK`
      : `0/${results.length} health targets OK — proxy/network problem (${results.map(r => `${r.target}: ${r.status}`).join('; ')})`,
  };
}

module.exports = { checkDomain, checkDomainConfirmed, checkProxyHealth };
