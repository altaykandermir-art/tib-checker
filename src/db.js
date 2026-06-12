const Database = require('better-sqlite3');
const path = require('path');

const DB_PATH = path.join(__dirname, '..', 'data.db');
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS domains (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    domain      TEXT NOT NULL UNIQUE,
    active      INTEGER NOT NULL DEFAULT 1,
    last_status TEXT,
    last_reason TEXT,
    last_checked_at TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS checks (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    domain      TEXT NOT NULL,
    status      TEXT NOT NULL,
    reason      TEXT,
    http_status INTEGER,
    final_url   TEXT,
    resolved_ip TEXT,
    via_proxy   INTEGER NOT NULL,
    duration_ms INTEGER,
    error       TEXT,
    checked_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_checks_domain_time ON checks(domain, checked_at DESC);

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
`);

const stmts = {
  addDomain:    db.prepare('INSERT OR IGNORE INTO domains (domain) VALUES (?)'),
  removeDomain: db.prepare('DELETE FROM domains WHERE domain = ?'),
  listDomains:  db.prepare('SELECT * FROM domains ORDER BY domain ASC'),
  getDomain:    db.prepare('SELECT * FROM domains WHERE domain = ?'),
  updateDomainStatus: db.prepare(`
    UPDATE domains
    SET last_status = ?, last_reason = ?, last_checked_at = datetime('now')
    WHERE domain = ?
  `),
  insertCheck: db.prepare(`
    INSERT INTO checks
      (domain, status, reason, http_status, final_url, resolved_ip, via_proxy, duration_ms, error)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  recentChecks: db.prepare(`
    SELECT * FROM checks
    WHERE domain = ?
    ORDER BY checked_at DESC
    LIMIT ?
  `),
  getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
  setSetting: db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `),
};

module.exports = {
  addDomain(domain) {
    return stmts.addDomain.run(domain).changes > 0;
  },
  removeDomain(domain) {
    return stmts.removeDomain.run(domain).changes > 0;
  },
  listDomains() {
    return stmts.listDomains.all();
  },
  getDomain(domain) {
    return stmts.getDomain.get(domain);
  },
  recordCheck(result) {
    stmts.insertCheck.run(
      result.domain,
      result.status,
      result.reason || null,
      result.httpStatus || null,
      result.finalUrl || null,
      result.resolvedIp || null,
      result.viaProxy ? 1 : 0,
      result.durationMs || null,
      result.error || null
    );
    stmts.updateDomainStatus.run(result.status, result.reason || null, result.domain);
  },
  insertCheck(result) {
    stmts.insertCheck.run(
      result.domain,
      result.status,
      result.reason || null,
      result.httpStatus || null,
      result.finalUrl || null,
      result.resolvedIp || null,
      result.viaProxy ? 1 : 0,
      result.durationMs || null,
      result.error || null
    );
  },
  updateDomainStatus(domain, status, reason) {
    stmts.updateDomainStatus.run(status, reason || null, domain);
  },
  recentChecks(domain, limit = 20) {
    return stmts.recentChecks.all(domain, limit);
  },
  getSetting(key, defaultValue = null) {
    const row = stmts.getSetting.get(key);
    return row ? row.value : defaultValue;
  },
  setSetting(key, value) {
    stmts.setSetting.run(key, String(value));
  },
};
