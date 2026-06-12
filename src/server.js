const express = require('express');
const path = require('path');
const appState = require('./appState');

function startServer(port, onListen) {
  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.get('/api/status', (req, res) => {
    res.json(appState.getSnapshot());
  });

  app.get('/api/domains', (req, res) => {
    res.json(appState.listDomains());
  });

  app.post('/api/domains', (req, res) => {
    const { domain } = req.body || {};
    if (!domain) return res.status(400).json({ error: 'domain required' });
    const r = appState.addDomain(domain);
    res.json(r);
  });

  app.delete('/api/domains/:domain', (req, res) => {
    const r = appState.removeDomain(req.params.domain);
    res.json(r);
  });

  app.post('/api/domains/:domain/check', async (req, res) => {
    try {
      const r = await appState.manualCheck(req.params.domain);
      res.json(r);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/domains/:domain/history', (req, res) => {
    const limit = parseInt(req.query.limit || '20', 10);
    res.json(appState.history(req.params.domain, limit));
  });

  app.post('/api/scheduler/start', (req, res) => {
    const ok = appState.state.scheduler.start();
    res.json({ ok, running: appState.state.scheduler.isRunning() });
  });

  app.post('/api/scheduler/stop', (req, res) => {
    const ok = appState.state.scheduler.stop();
    res.json({ ok, running: appState.state.scheduler.isRunning() });
  });

  app.post('/api/scheduler/run', async (req, res) => {
    try {
      appState.state.scheduler.runOnce();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/scheduler/interval', (req, res) => {
    const { cron } = req.body || {};
    if (!cron) return res.status(400).json({ error: 'cron required' });
    const result = appState.setCronExpr(cron);
    if (!result.ok) return res.status(400).json(result);
    res.json(result);
  });

  app.post('/api/proxy', (req, res) => {
    const { enabled } = req.body || {};
    appState.setUseProxy(!!enabled);
    res.json({ ok: true, enabled: appState.state.useProxy });
  });

  app.post('/api/slack/webhook', (req, res) => {
    const { url } = req.body || {};
    appState.setSlackWebhook(url || '');
    res.json({ ok: true, configured: !!appState.state.slackWebhook });
  });

  app.post('/api/slack/test', async (req, res) => {
    const r = await appState.sendSlackTest();
    res.json(r);
  });

  app.post('/api/reload', (req, res) => {
    const r = appState.reloadFromFile();
    res.json(r);
  });

  app.get('/api/logs', (req, res) => {
    res.json(appState.state.recentLogs);
  });

  app.listen(port, '127.0.0.1', onListen);
}

module.exports = startServer;
