// pm2 process definition for the tib-check property monitor.
// Runs src/app.js (property model + /api/blocked + X-API-Key auth) — NOT the
// legacy REPL src/index.js. cwd is the repo dir (__dirname) so dotenv finds
// .env and the data/ store resolves correctly wherever the repo is cloned.
module.exports = {
  apps: [{
    name: 'btk-monitor',
    script: 'src/app.js',
    cwd: __dirname,
    autorestart: true,
    max_restarts: 10,
    restart_delay: 5000,    // back off 5s between restarts
    min_uptime: 10000,      // must stay up 10s to count as a clean start
    time: true,             // prefix log lines with timestamps
  }],
};
