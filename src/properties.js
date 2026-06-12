// JSON-file-backed store of monitored "properties" (brand + routes).
const fs = require('fs');
const path = require('path');

const FILE = process.env.PROPERTIES_FILE || path.join(__dirname, '..', 'data', 'properties.json');

function ensure() {
  const dir = path.dirname(FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(FILE)) fs.writeFileSync(FILE, '[]');
}
function load() { ensure(); try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) || []; } catch { return []; } }
function save(list) { ensure(); fs.writeFileSync(FILE, JSON.stringify(list, null, 2)); }

function normalizeName(p) {
  const raw = (p.name || (p.routes && p.routes[0]) || '').toString().toLowerCase();
  return raw.replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim();
}
function deriveBrand(name) {
  return (name.split('.')[0] || name).replace(/[0-9]+$/, '');
}

function list() { return load(); }

function add(p) {
  const list = load();
  const name = normalizeName(p);
  if (!name) return { ok: false, error: 'name or at least one route required' };
  if (list.find(x => x.name === name)) return { ok: false, error: 'already exists', name };
  const item = {
    name,
    brand: (p.brand || deriveBrand(name)).toLowerCase().trim(),
    routes: (p.routes || []).map(r => String(r).trim()).filter(Boolean),
    addedAt: new Date().toISOString(),
  };
  if (item.routes.length === 0) item.routes = [`https://${name}/`];
  list.push(item);
  save(list);
  return { ok: true, property: item };
}

function remove(name) {
  let list = load();
  const before = list.length;
  list = list.filter(x => x.name !== String(name).toLowerCase());
  save(list);
  return { ok: true, removed: before - list.length };
}

function update(name, patch) {
  const list = load();
  const it = list.find(x => x.name === String(name).toLowerCase());
  if (!it) return { ok: false, error: 'not found' };
  Object.assign(it, patch);
  save(list);
  return { ok: true, property: it };
}

function get(name) { return load().find(x => x.name === String(name).toLowerCase()) || null; }

module.exports = { list, add, remove, update, get, normalizeName, deriveBrand, FILE };
