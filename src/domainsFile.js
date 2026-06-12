const fs = require('fs');
const path = require('path');
const db = require('./db');

const FILE_PATH = path.join(__dirname, '..', 'domains.txt');

const HEADER = `# BTK Monitor — domains to watch
# One domain per line. Lines starting with # are comments.
# Edit this file and run "reload" in the REPL, OR restart the program.
`;

function ensureFile() {
  if (!fs.existsSync(FILE_PATH)) fs.writeFileSync(FILE_PATH, HEADER, 'utf8');
}

function parseLine(line) {
  const stripped = line.replace(/#.*$/, '').trim();
  return stripped || null;
}

function readDomains() {
  ensureFile();
  const raw = fs.readFileSync(FILE_PATH, 'utf8');
  const seen = new Set();
  for (const line of raw.split(/\r?\n/)) {
    const d = parseLine(line);
    if (d) seen.add(d.toLowerCase());
  }
  return [...seen];
}

function writeRawLines(lines) {
  fs.writeFileSync(FILE_PATH, lines.join('\n').replace(/\n+$/, '') + '\n', 'utf8');
}

function appendDomain(domain) {
  ensureFile();
  const existing = readDomains();
  if (existing.includes(domain.toLowerCase())) return false;
  fs.appendFileSync(FILE_PATH, `${domain}\n`, 'utf8');
  return true;
}

function removeDomain(domain) {
  ensureFile();
  const raw = fs.readFileSync(FILE_PATH, 'utf8');
  const target = domain.toLowerCase();
  let removed = false;
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const parsed = parseLine(line);
    if (parsed && parsed.toLowerCase() === target) { removed = true; continue; }
    out.push(line);
  }
  if (removed) writeRawLines(out);
  return removed;
}

function syncToDb() {
  const fromFile = new Set(readDomains());
  const inDb     = new Set(db.listDomains().map(d => d.domain.toLowerCase()));

  // Bootstrap: file has no domains but DB has some → write DB to file (avoid wiping existing data)
  if (fromFile.size === 0 && inDb.size > 0) {
    for (const d of inDb) appendDomain(d);
    return { added: 0, removed: 0, total: inDb.size, bootstrapped: true };
  }

  let added = 0, removed = 0;
  for (const d of fromFile) {
    if (!inDb.has(d) && db.addDomain(d)) added++;
  }
  for (const d of inDb) {
    if (!fromFile.has(d) && db.removeDomain(d)) removed++;
  }
  return { added, removed, total: fromFile.size, bootstrapped: false };
}

module.exports = {
  FILE_PATH,
  readDomains,
  appendDomain,
  removeDomain,
  syncToDb,
};
