const axios = require('axios');

async function postSlack(webhookUrl, text) {
  if (!webhookUrl) return { skipped: true, reason: 'webhook not configured' };
  try {
    await axios.post(webhookUrl, { text }, { timeout: 8000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Compact one-line summary of the differential evidence, so a human reading
// the alert can see *why* it fired (which probes RST'd vs completed).
function formatEvidence(ev) {
  if (!ev) return '';
  const part = (label, p) => p ? `${label}=${p.outcome}` : null;
  const bits = [
    part('blockedSNI', ev.realSni),
    part('benignSNI', ev.benignSni),
    part('ctrlPath', ev.controlPath),
    part('SNIonCtrl', ev.sniOnControl),
  ].filter(Boolean);
  return bits.length ? `  Evidence: ${bits.join(', ')}` : '';
}

function formatStatusChange(prev, curr) {
  const time = curr.checked_at || new Date().toISOString().replace('T', ' ').substring(0, 19);
  const arrow = `${prev || 'NEW'} → ${curr.status}`;
  const line1 = `${curr.status === 'BLOCKED' ? '[BLOCKED]' : curr.status === 'OK' ? '[OK]' : '[' + curr.status + ']'} ${curr.domain}`;
  const line2 = `  Change: ${arrow}`;
  const line3 = curr.confidence ? `  Confidence: ${curr.confidence}` : '';
  const line4 = `  Reason: ${curr.reason || '-'}`;
  const line5 = formatEvidence(curr.evidence);
  const line6 = curr.finalUrl ? `  Final URL: ${curr.finalUrl}` : '';
  const line7 = curr.resolvedIp ? `  Resolved IP: ${curr.resolvedIp}` : '';
  const line8 = `  Time: ${time}`;
  return [line1, line2, line3, line4, line5, line6, line7, line8].filter(Boolean).join('\n');
}

// Alerts about the monitor itself (proxy degraded, detector blind), distinct
// from censorship alerts so silence stays meaningful.
function formatMetaAlert(title, detail) {
  const time = new Date().toISOString().replace('T', ' ').substring(0, 19);
  return [`[MONITOR] ${title}`, `  ${detail}`, `  Time: ${time}`].join('\n');
}

function formatStillBlocked(curr) {
  const time = curr.checked_at || new Date().toISOString().replace('T', ' ').substring(0, 19);
  const lines = [
    `[STILL BLOCKED] ${curr.domain}`,
    `  Reason: ${curr.reason || '-'}`,
    curr.finalUrl   ? `  Final URL: ${curr.finalUrl}`   : '',
    curr.resolvedIp ? `  Resolved IP: ${curr.resolvedIp}` : '',
    `  Time: ${time}`,
  ].filter(Boolean);
  return lines.join('\n');
}

function formatTestMessage() {
  return `[TEST] BTK Monitor Slack webhook is working. ${new Date().toISOString()}`;
}

// `cap` bounds how many bullets we render (default 50) so a big block wave
// can't blow Slack's text/block limits; overflow is summarised as "…and M more".
function formatDailySummary(blockedDomains, liveness, cap = 50) {
  const time = new Date().toISOString().replace('T', ' ').substring(0, 16);
  const head = liveness ? `  Monitor: ${liveness}` : '';
  if (blockedDomains.length === 0) {
    return [`[DAILY SUMMARY] ${time}`, '  No domains currently blocked.', head].filter(Boolean).join('\n');
  }
  const lines = [
    `[DAILY SUMMARY] ${time} — ${blockedDomains.length} domain(s) still BLOCKED:`,
  ];
  for (const d of blockedDomains.slice(0, cap)) {
    lines.push(`  • ${d.domain} (${d.last_reason || '-'}, since ${d.last_checked_at || '-'})`);
  }
  if (blockedDomains.length > cap) lines.push(`  …and ${blockedDomains.length - cap} more`);
  if (head) lines.push(head);
  return lines.join('\n');
}

module.exports = { postSlack, formatStatusChange, formatMetaAlert, formatStillBlocked, formatTestMessage, formatDailySummary };
