require('dotenv').config();
const readline = require('readline');
const chalk    = require('chalk');
const Table    = require('cli-table3');
const appState = require('./appState');
const startServer = require('./server');

const proxyConfig = {
  host: process.env.PROXY_HOST,
  port: process.env.PROXY_PORT,
  user: process.env.PROXY_USER,
  pass: process.env.PROXY_PASS,
};

// Created only when attached to a TTY. Under a daemon/supervisor (pm2, Task
// Scheduler) there is no TTY, so we skip the REPL — otherwise readline's stdin
// would emit 'close' immediately and exit the process into a restart loop.
let rl = null;

function log(tag, msg) {
  const time = new Date().toTimeString().substring(0, 8);
  const colors = {
    ok:      chalk.green,
    blocked: chalk.red.bold,
    warn:    chalk.yellow,
    error:   chalk.red,
    info:    chalk.gray,
    skip:    chalk.gray,
  };
  const c = colors[tag] || chalk.white;
  if (rl) {
    process.stdout.write('\r\x1b[K');
    console.log(`${chalk.gray(time)} ${c(`[${tag}]`)} ${msg}`);
    rl.prompt(true);
  } else {
    console.log(`${time} [${tag}] ${msg}`); // plain line for log files
  }
}

appState.init({
  proxyConfig,
  useProxy:     (process.env.USE_PROXY || 'true').toLowerCase() !== 'false',
  slackWebhook: process.env.SLACK_WEBHOOK_URL || '',
  cronExpr:     process.env.SCHEDULE_CRON || '*/10 * * * *',
  timeoutMs:    parseInt(process.env.REQUEST_TIMEOUT_MS || '15000', 10),
  controlHost:  process.env.CONTROL_HOST || 'www.cloudflare.com',
  controlSni:   process.env.CONTROL_SNI  || 'www.wikipedia.org',
  canaryDomain: process.env.CANARY_DOMAIN || '',
  confirmRounds: parseInt(process.env.CONFIRM_ROUNDS || '2', 10),
  jitterMs:     parseInt(process.env.SCHEDULE_JITTER_MS || '120000', 10),
  probeGapMs:   parseInt(process.env.PROBE_GAP_MS || '300', 10),
  interProbeMs: parseInt(process.env.INTER_PROBE_MS || '400', 10),
  proxyDownAlertRounds: parseInt(process.env.PROXY_DOWN_ALERT_ROUNDS || '3', 10),
  maxExitAttempts: parseInt(process.env.MAX_EXIT_ATTEMPTS || '15', 10),
  sessionMinutes:  parseInt(process.env.PROXY_SESSION_MINUTES || '5', 10),
  sessionFormat:   process.env.PROXY_SESSION_FORMAT || '',
  quorumSamples:   parseInt(process.env.QUORUM_SAMPLES || '5', 10),
  canarySamples:   parseInt(process.env.CANARY_SAMPLES || '10', 10),
  quorumWindow:    parseInt(process.env.QUORUM_WINDOW || '12', 10),
  quorumBlockThreshold: parseInt(process.env.QUORUM_BLOCK_THRESHOLD || '2', 10),
  log,
});

const PORT = parseInt(process.env.WEB_PORT || '3000', 10);

function printBanner() {
  const s = appState.getSnapshot();
  console.log(chalk.bold.cyan('\nBTK Monitor v2.0 (SNI-differential)'));
  console.log(chalk.gray(`Probe: bare-TLS SNI-differential via Froxy (${s.proxy.enabled ? 'ON' : 'OFF'})  |  Slack: ${s.slack.configured ? 'configured' : 'not set'}  |  Schedule: ${s.schedule.cron}`));
  console.log(chalk.gray(`Web panel: ${chalk.cyan(`http://127.0.0.1:${PORT}`)}  |  REPL: type "help"\n`));
}

function cmdHelp() {
  console.log(chalk.bold('\nCommands:'));
  const rows = [
    ['add <domain>',       'add a domain (writes to domains.txt + DB)'],
    ['remove <domain>',    'stop monitoring (removes from domains.txt + DB)'],
    ['reload',             're-sync DB from domains.txt (use after editing file)'],
    ['list',               'show all monitored domains and last status'],
    ['check <domain>',     'manual HEAD probe via Froxy'],
    ['checkall',           'run HEAD probe on all domains right now'],
    ['history <domain>',   'show last 20 check results for a domain'],
    ['start',              'start the scheduler'],
    ['stop',               'stop the scheduler'],
    ['proxy on|off',       'toggle proxy usage'],
    ['interval <cron>',    'change schedule (e.g. */15 * * * *)'],
    ['slack set <url>',    'set Slack webhook URL'],
    ['slack test',         'send a test message to Slack'],
    ['status',             'show current settings'],
    ['quit / exit',        'exit'],
  ];
  for (const [c, d] of rows) console.log(`  ${chalk.cyan(c.padEnd(22))} ${chalk.gray(d)}`);
  console.log();
}

function cmdList() {
  const rows = appState.listDomains();
  if (rows.length === 0) { console.log(chalk.gray('  (no domains yet — use "add <domain>")')); return; }
  const t = new Table({
    head: ['#', 'Domain', 'Status', 'Reason', 'Last checked'],
    style: { head: ['cyan'] },
  });
  rows.forEach((r, i) => {
    const statusColor = r.last_status === 'OK' ? chalk.green
      : r.last_status === 'BLOCKED' ? chalk.red.bold
      : r.last_status ? chalk.yellow
      : chalk.gray;
    t.push([
      i + 1,
      r.domain,
      statusColor(r.last_status || '-'),
      r.last_reason || '-',
      r.last_checked_at || '-',
    ]);
  });
  console.log(t.toString());
}

async function cmdCheck(domain) {
  if (!domain) { console.log(chalk.yellow('usage: check <domain>')); return; }
  log('info', `checking ${domain}...`);
  const { result: r } = await appState.manualCheck(domain);
  const tag = r.status === 'OK' ? 'ok' : r.status === 'BLOCKED' ? 'blocked' : 'warn';
  log(tag, `${r.domain} -> ${r.status} (${r.reason}) [${r.durationMs}ms]`);
  if (r.finalUrl) log('info', `  finalUrl: ${r.finalUrl}`);
}

function cmdHistory(domain) {
  if (!domain) { console.log(chalk.yellow('usage: history <domain>')); return; }
  const rows = appState.history(domain, 20);
  if (rows.length === 0) { console.log(chalk.gray('  (no history)')); return; }
  const t = new Table({
    head: ['Time', 'Status', 'Reason', 'HTTP', 'Proxy'],
    style: { head: ['cyan'] },
    wordWrap: true,
    colWidths: [22, 12, 50, 8, 8],
  });
  for (const r of rows) {
    const statusColor = r.status === 'OK' ? chalk.green
      : r.status === 'BLOCKED' ? chalk.red.bold
      : chalk.yellow;
    t.push([r.checked_at, statusColor(r.status), r.reason || '-', r.http_status || '-', r.via_proxy ? 'yes' : 'no']);
  }
  console.log(t.toString());
}

function cmdStatus() {
  const s = appState.getSnapshot();
  console.log(chalk.bold('\nCurrent settings:'));
  console.log(`  Probe:       HEAD via Froxy ${s.proxy.enabled ? chalk.green('ON') : chalk.gray('OFF')}  (${s.proxy.host}:${s.proxy.port})`);
  console.log(`  Schedule:    ${s.schedule.cron}  (${s.schedule.running ? chalk.green('running') : chalk.gray('stopped')})`);
  console.log(`  Slack:       ${s.slack.configured ? chalk.green('configured') : chalk.gray('not set')}  (daily summary 09:00)`);
  console.log(`  Canary:      ${s.canaryDomain ? chalk.cyan(s.canaryDomain) : chalk.gray('disabled (set CANARY_DOMAIN)')}`);
  console.log(`  Domains:     ${s.domainCount}`);
  console.log(`  Web panel:   ${chalk.cyan(`http://127.0.0.1:${PORT}`)}`);
  console.log();
}

async function handleLine(line) {
  const parts = line.trim().split(/\s+/);
  const cmd   = (parts[0] || '').toLowerCase();
  const arg   = parts.slice(1);

  try {
    switch (cmd) {
      case '': break;
      case 'help': case '?': cmdHelp(); break;

      case 'add': {
        if (!arg[0]) { console.log(chalk.yellow('usage: add <domain>')); break; }
        const r = appState.addDomain(arg[0]);
        if (r.ok && r.added) console.log(chalk.green(`✓ added ${r.domain}`));
        else                 console.log(chalk.gray(`already exists: ${r.domain}`));
        break;
      }
      case 'remove': case 'rm': {
        if (!arg[0]) { console.log(chalk.yellow('usage: remove <domain>')); break; }
        const r = appState.removeDomain(arg[0]);
        if (r.ok && r.removed) console.log(chalk.green(`✓ removed ${r.domain}`));
        else                   console.log(chalk.gray(`not found: ${r.domain}`));
        break;
      }
      case 'reload': {
        const r = appState.reloadFromFile();
        console.log(chalk.green(`✓ synced from domains.txt — total: ${r.total}, added: ${r.added}, removed: ${r.removed}`));
        break;
      }
      case 'list': case 'ls': cmdList(); break;
      case 'check':    await cmdCheck(arg[0]); break;
      case 'checkall': await appState.state.scheduler.runOnce(); break;
      case 'history':  cmdHistory(arg[0]); break;

      case 'start': appState.state.scheduler.start(); break;
      case 'stop':  appState.state.scheduler.stop();  break;

      case 'proxy': {
        const v = (arg[0] || '').toLowerCase();
        if (v === 'on')       { appState.setUseProxy(true);  console.log(chalk.green('✓ proxy ON')); }
        else if (v === 'off') { appState.setUseProxy(false); console.log(chalk.gray('✓ proxy OFF')); }
        else console.log(chalk.yellow('usage: proxy on|off'));
        break;
      }

      case 'interval': {
        const newCron = arg.join(' ');
        if (!newCron) { console.log(chalk.yellow('usage: interval <cron-expression>')); break; }
        const res = appState.setCronExpr(newCron);
        if (res.ok) console.log(chalk.green(`✓ interval set to ${newCron}${res.running ? ' (scheduler restarted)' : ''}`));
        else        console.log(chalk.red(`✗ ${res.error}`));
        break;
      }

      case 'slack': {
        const sub = (arg[0] || '').toLowerCase();
        if (sub === 'set') {
          appState.setSlackWebhook(arg[1] || '');
          console.log(arg[1] ? chalk.green('✓ slack webhook set') : chalk.gray('✓ slack webhook cleared'));
        } else if (sub === 'test') {
          const r = await appState.sendSlackTest();
          if (r.skipped) console.log(chalk.yellow('slack webhook not set'));
          else if (r.ok) console.log(chalk.green('✓ test message sent'));
          else           console.log(chalk.red(`✗ failed: ${r.error}`));
        } else {
          console.log(chalk.yellow('usage: slack set <url>  |  slack test'));
        }
        break;
      }

      case 'status': cmdStatus(); break;
      case 'quit': case 'exit': case 'q':
        appState.state.scheduler.stop();
        if (rl) rl.close(); else process.exit(0);
        return;

      default: console.log(chalk.yellow(`unknown command: ${cmd}  (type "help")`));
    }
  } catch (err) {
    console.log(chalk.red(`error: ${err.message}`));
  }
  rl.prompt();
}

const syncResult = appState.reloadFromFile();

startServer(PORT, () => {
  appState.pushLog('info', `web panel listening on http://127.0.0.1:${PORT}`);
});

printBanner();
console.log(chalk.gray(`Loaded ${syncResult.total} domain(s) from domains.txt (added ${syncResult.added}, removed ${syncResult.removed} from DB)`));

// Auto-start so an unattended restart resumes monitoring without manual `start`.
if ((process.env.AUTO_START || 'false').toLowerCase() === 'true') {
  appState.state.scheduler.start();
} else {
  console.log(chalk.gray('Scheduler idle — type "start" (or set AUTO_START=true to resume on boot).'));
}
console.log();

if (process.stdin.isTTY) {
  rl = readline.createInterface({
    input:  process.stdin,
    output: process.stdout,
    prompt: chalk.cyan('btk> '),
  });
  rl.prompt();
  rl.on('line', handleLine);
  rl.on('close', () => { console.log(chalk.gray('\nbye.')); process.exit(0); });
} else {
  // Detached (pm2 / service): no REPL. The web panel + scheduler keep the
  // process alive; control it via http://127.0.0.1:PORT or pm2.
  console.log('No TTY detected — REPL disabled (running detached). Web panel + scheduler active.');
}
