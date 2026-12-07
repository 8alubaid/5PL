// Runs the hourly scores sync from apps-script-Code.gs on GitHub's servers instead of
// Google's: TheSportsDB rate-limits Apps Script's shared addresses (HTTP 429) and ESPN
// refuses them, while both answer here. Same code and same rules — only the plumbing
// around it differs:
//   - the KV sheet is read through the site's own web app (?key=all), and every row the
//     sync changes is written back through it ({key, value}), the way the site saves;
//   - UrlFetchApp.fetch is done with curl, so the Apps Script code can stay synchronous.
// DRY_RUN=1 prints what would change without writing anything.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const API = /API_URL\s*=\s*'([^']+)'/.exec(fs.readFileSync(path.join(ROOT, 'js/state.js'), 'utf8'))[1];
const DRY_RUN = !!process.env.DRY_RUN;
const LOG_KEY = 'syncLog'; // not 'matchesioSyncLog', which the Apps Script trigger still writes

function curl(args) {
  const out = execFileSync('curl', ['-sS', '-L', '--max-time', '60', '-A', 'Mozilla/5.0 (X11; Linux x86_64)', '-w', '\n%{http_code}'].concat(args),
    { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
  const cut = out.lastIndexOf('\n');
  return { code: Number(out.slice(cut + 1)), body: out.slice(0, cut) };
}
function readKey(key) {
  const r = curl([API + '?key=' + encodeURIComponent(key) + '&cb=' + Date.now()]);
  if (r.code !== 200) throw new Error('reading ' + key + ': HTTP ' + r.code);
  return JSON.parse(r.body).value;
}
function writeKey(key, value) {
  const r = curl(['-H', 'Content-Type: text/plain;charset=utf-8', '--data-binary', JSON.stringify({ key, value }), API]);
  if (r.code !== 200 || !JSON.parse(r.body).ok) throw new Error('writing ' + key + ': HTTP ' + r.code + ' ' + r.body.slice(0, 200));
}

// Google's web app now and then answers with an error page; give it a few tries.
function readAllWithRetry() {
  for (let attempt = 1; ; attempt++) {
    try { return readKey('all'); } catch (e) {
      if (attempt === 3) throw e;
      console.log('read failed (' + e.message + '), retrying');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
    }
  }
}

// The sheet as the sync sees it: a header, then one row per round in site order.
const all = readAllWithRetry();
const rounds = JSON.parse(all.rounds || '[]');
const rows = [['key', 'value']].concat(rounds.map(r => ['round_' + r.id, JSON.stringify(r)]));
const before = rows.map(r => r.slice());

const ctx = {
  console,
  SpreadsheetApp: {
    getActiveSpreadsheet: () => ({
      getSheetByName: () => ({
        getDataRange: () => ({ getValues: () => rows.map(r => r.slice()) }),
        getRange: (row, col) => ({ setValue: v => { rows[row - 1][col - 1] = v; } }),
        appendRow: r => { rows.push(r.slice()); }
      })
    })
  },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  UrlFetchApp: {
    fetch: url => {
      const r = curl([url]);
      return { getResponseCode: () => r.code, getContentText: () => r.body };
    }
  },
  Logger: { log: msg => console.log(msg) }
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'apps-script-Code.gs'), 'utf8'), ctx, { filename: 'apps-script-Code.gs' });
const result = ctx.syncScores_();
const log = JSON.stringify({
  ranAt: new Date().toISOString(), runner: 'github',
  scoresUpdated: result.scoresUpdated, kickoffsUpdated: result.kickoffsUpdated, postponedUpdated: result.postponedUpdated,
  roundImported: result.roundImported, held: result.held, error: result.error
});
console.log(log);

// Rows the sync changed or added. Each is re-read just before writing, and skipped if
// someone else changed it meanwhile — the next run picks it up from the fresh copy.
const changed = rows.filter((r, i) => i > 0 && (!before[i] || before[i][1] !== r[1]));
let failed = 0;
changed.forEach(([key, value]) => {
  const name = JSON.parse(value).name;
  const old = before.find(b => b[0] === key);
  if (DRY_RUN) { console.log('[dry run] would write', key, name); return; }
  try {
    if (old) {
      const now = readKey(key);
      if (now !== null && JSON.stringify(JSON.parse(now)) !== old[1]) { console.log('skipped', key, name, '— changed by someone else during this run'); return; }
    }
    writeKey(key, value);
    console.log('wrote', key, name);
  } catch (e) { failed++; console.log('FAILED', key, name, e.message); }
});
if (!DRY_RUN) {
  try { writeKey(LOG_KEY, log); } catch (e) { failed++; console.log('FAILED writing the log:', e.message); }
}
process.exit(failed ? 1 : 0);
