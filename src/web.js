// Express API + static panel. seo-factory talks to this; humans use the panel.
const express = require('express');
const path = require('path');
const properties = require('./properties');
const { inspectProperty } = require('./inspect');

function startWeb({ port, monitor, apiKey, inspectOpts, onLog }) {
  const app = express();
  app.use(express.json());
  app.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'panel.html')));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Auth only when an API key is configured; protects writes + seo-factory reads.
  const auth = (req, res, next) => {
    if (!apiKey) return next();
    if (req.get('X-API-Key') === apiKey) return next();
    return res.status(401).json({ error: 'invalid or missing API key' });
  };

  // Only /api/health and the static panel / `/` may stay open. Every route that
  // returns domain data (the betting-domain portfolio + block statuses) is auth'd.
  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

  // Panel data: properties + last status merged. AUTH: exposes the full portfolio.
  app.get('/api/properties', auth, (req, res) => {
    const st = monitor.getStatus();
    res.json(properties.list().map(p => ({ ...p, last: st[p.name] || null })));
  });

  app.post('/api/properties', auth, (req, res) => {
    const { name, brand, routes } = req.body || {};
    const r = properties.add({ name, brand, routes: parseRoutes(routes) });
    res.status(r.ok ? 200 : 400).json(r);
  });

  app.delete('/api/properties/:name', auth, (req, res) => res.json(properties.remove(req.params.name)));

  // Check one property right now (manual).
  app.post('/api/properties/:name/check', auth, async (req, res) => {
    const prop = properties.get(req.params.name);
    if (!prop) return res.status(404).json({ error: 'not found' });
    try {
      const r = await inspectProperty(prop, inspectOpts());
      // `manual` lets an operator's HEALTHY re-check bypass the recovery streak;
      // `confirmed` keeps a manual PROBLEM eligible to emit a DOWN alert.
      monitor.apply(prop, { ...r, confirmed: true, manual: true });
      monitor.save();
      res.json(r);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // seo-factory integration: only the properties that are currently a PROBLEM.
  app.get('/api/blocked', auth, (req, res) => {
    const st = monitor.getStatus();
    const blocked = Object.entries(st)
      .filter(([, v]) => v.status === 'PROBLEM')
      .map(([name, v]) => ({ name, status: v.status, routes: v.routes, checkedAt: v.checkedAt }));
    res.json({ count: blocked.length, blocked });
  });

  // Full status snapshot (for seo-factory to mirror everything).
  app.get('/api/status', auth, (req, res) => res.json(monitor.getStatus()));

  app.post('/api/run', auth, (req, res) => { monitor.runOnce(); res.json({ ok: true, started: true }); });
  app.post('/api/scheduler/:action', auth, (req, res) => {
    const a = req.params.action;
    if (a === 'start') return res.json({ ok: monitor.start(), running: monitor.isRunning() });
    if (a === 'stop') return res.json({ ok: monitor.stop(), running: monitor.isRunning() });
    res.status(400).json({ error: 'use start|stop' });
  });

  // Default to loopback: never bind a public interface directly. Public exposure
  // must go through an authenticated tunnel/reverse-proxy + firewall (set BIND_HOST).
  const host = process.env.BIND_HOST || '127.0.0.1';
  app.listen(port, host, () => onLog('info', `panel + API on http://${host}:${port}`));
}

function parseRoutes(routes) {
  if (Array.isArray(routes)) return routes;
  if (typeof routes === 'string') return routes.split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
  return [];
}

module.exports = startWeb;
