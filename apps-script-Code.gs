/**
 * الباك إند المجاني لموقع "دوري الخيمة" — يخزن البيانات في Google Sheet.
 */

function getSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('KV');
  if (!sheet) {
    sheet = ss.insertSheet('KV');
    sheet.appendRow(['key', 'value']);
  }
  return sheet;
}

function stripAdminPin_(rawValue) {
  try {
    var obj = JSON.parse(rawValue);
    delete obj.adminPin;
    return JSON.stringify(obj);
  } catch (err) {
    return rawValue;
  }
}

// 'predictions' and 'rounds' used to each live in a single KV cell holding one big
// JSON blob for literally everyone/every round. That has a hard ceiling — Google
// Sheets caps a single cell at 50,000 characters — and 'predictions' (one player's
// picks for one round × every round × every player, all in one string) hit that
// wall exactly: every write silently failed once the cell was full, which is why
// predictions stopped saving. Both are now sharded — one row per player
// ('predictions_<playerId>') and one row per round ('round_<id>') — so each row
// only has to hold one player's or one round's worth of data, however long the
// season runs. doGet still answers '?key=predictions' and '?key=rounds' (and
// folds both into '?key=all') exactly as before by reassembling the shards, so
// nothing on the frontend has to change.
function predictionRowKey_(playerId) { return 'predictions_' + playerId; }
function roundRowKey_(roundId) { return 'round_' + roundId; }

function readShardedPredictions_(data) {
  var byPlayer = {};
  for (var i = 1; i < data.length; i++) {
    var k = String(data[i][0]);
    if (k.indexOf('predictions_') === 0) {
      var playerId = k.substring('predictions_'.length);
      try { byPlayer[playerId] = JSON.parse(data[i][1]); } catch (err) { /* skip a corrupt row rather than fail the whole read */ }
    }
  }
  return byPlayer;
}

function readShardedRounds_(data) {
  var rounds = [];
  for (var i = 1; i < data.length; i++) {
    var k = String(data[i][0]);
    if (k.indexOf('round_') === 0) {
      try { rounds.push(JSON.parse(data[i][1])); } catch (err) { /* skip a corrupt row */ }
    }
  }
  return rounds;
}

function doGet(e) {
  var key = e.parameter.key;
  var sheet = getSheet_();
  var data = sheet.getDataRange().getValues();

  if (key === 'all') {
    var all = {};
    for (var i = 1; i < data.length; i++) {
      var k = data[i][0];
      var v = data[i][1];
      if (k === 'config') v = stripAdminPin_(v);
      // Sharded rows are assembled below, not echoed as individual raw keys.
      if (String(k).indexOf('predictions_') === 0 || String(k).indexOf('round_') === 0) continue;
      all[k] = v;
    }
    all.predictions = JSON.stringify(readShardedPredictions_(data));
    all.rounds = JSON.stringify(readShardedRounds_(data));
    return ContentService.createTextOutput(JSON.stringify({ value: all }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  if (key === 'predictions') {
    return ContentService.createTextOutput(JSON.stringify({ value: JSON.stringify(readShardedPredictions_(data)) }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  if (key === 'rounds') {
    return ContentService.createTextOutput(JSON.stringify({ value: JSON.stringify(readShardedRounds_(data)) }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  for (var i = 1; i < data.length; i++) {
    if (data[i][0] === key) {
      var value = data[i][1];
      if (key === 'config') value = stripAdminPin_(value);
      return ContentService.createTextOutput(JSON.stringify({ value: value }))
        .setMimeType(ContentService.MimeType.JSON);
    }
  }
  return ContentService.createTextOutput(JSON.stringify({ value: null }))
    .setMimeType(ContentService.MimeType.JSON);
}

function verifyAdminPin_(pin) {
  var sheet = getSheet_();
  var data = sheet.getDataRange().getValues();
  for (var i = 1; i < data.length; i++) {
    if (data[i][0] === 'config') {
      try {
        var cfg = JSON.parse(data[i][1]);
        return String(cfg.adminPin) === String(pin);
      } catch (err) {
        return false;
      }
    }
  }
  return false;
}

function changeAdminPin_(currentPin, newPin) {
  var sheet = getSheet_();
  var data = sheet.getDataRange().getValues();
  for (var i = 1; i < data.length; i++) {
    if (data[i][0] === 'config') {
      var cfg;
      try {
        cfg = JSON.parse(data[i][1]);
      } catch (err) {
        return { ok: false };
      }
      if (String(cfg.adminPin) !== String(currentPin)) {
        return { ok: false, reason: 'wrong_pin' };
      }
      cfg.adminPin = newPin;
      sheet.getRange(i + 1, 2).setValue(JSON.stringify(cfg));
      return { ok: true };
    }
  }
  return { ok: false };
}

function logVisit_(playerId) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet_();
    var data = sheet.getDataRange().getValues();
    for (var i = 1; i < data.length; i++) {
      if (data[i][0] === 'players') {
        var players = [];
        try { players = JSON.parse(data[i][1]) || []; } catch (err) { players = []; }
        var player = null;
        for (var j = 0; j < players.length; j++) {
          if (players[j].id === playerId) { player = players[j]; break; }
        }
        if (!player) return { ok: false, reason: 'not_found' };
        player.visitCount = (player.visitCount || 0) + 1;
        player.lastVisitAt = new Date().toISOString();
        sheet.getRange(i + 1, 2).setValue(JSON.stringify(players));
        return { ok: true, visitCount: player.visitCount };
      }
    }
    return { ok: false, reason: 'not_found' };
  } finally {
    lock.releaseLock();
  }
}

var AVATAR_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

function setPlayerAvatar_(playerId, avatarTeam) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet_();
    var data = sheet.getDataRange().getValues();
    for (var i = 1; i < data.length; i++) {
      if (data[i][0] === 'players') {
        var players = [];
        try { players = JSON.parse(data[i][1]) || []; } catch (err) { players = []; }
        var player = null;
        for (var j = 0; j < players.length; j++) {
          if (players[j].id === playerId) { player = players[j]; break; }
        }
        if (!player) return { ok: false, reason: 'not_found' };
        var now = new Date();
        if (player.avatarChangedAt) {
          var elapsed = now.getTime() - new Date(player.avatarChangedAt).getTime();
          if (elapsed < AVATAR_COOLDOWN_MS) {
            return { ok: false, reason: 'cooldown', nextAllowedAt: new Date(new Date(player.avatarChangedAt).getTime() + AVATAR_COOLDOWN_MS).toISOString() };
          }
        }
        player.avatarTeam = avatarTeam || null;
        player.avatarChangedAt = now.toISOString();
        sheet.getRange(i + 1, 2).setValue(JSON.stringify(players));
        return { ok: true, avatarChangedAt: player.avatarChangedAt };
      }
    }
    return { ok: false, reason: 'not_found' };
  } finally {
    lock.releaseLock();
  }
}

function saveHankaGuess_(playerId, guess) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet_();
    var data = sheet.getDataRange().getValues();
    for (var i = 1; i < data.length; i++) {
      if (data[i][0] === 'hanka') {
        var hanka = {};
        try { hanka = JSON.parse(data[i][1]) || {}; } catch (err) { hanka = {}; }
        if (!hanka.guesses) hanka.guesses = {};
        // Locking happens here, not just in the UI — a request replayed after the
        // organizer locks shouldn't be able to sneak a change in underneath it.
        if (hanka.locked) return { ok: false, reason: 'locked' };
        hanka.guesses[playerId] = guess;
        sheet.getRange(i + 1, 2).setValue(JSON.stringify(hanka));
        return { ok: true };
      }
    }
    var fresh = { locked: false, guesses: {}, answers: null };
    fresh.guesses[playerId] = guess;
    sheet.appendRow(['hanka', JSON.stringify(fresh)]);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function savePrediction_(playerId, matchPredictions) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet_();
    var data = sheet.getDataRange().getValues();
    var rowKey = predictionRowKey_(playerId);
    for (var i = 1; i < data.length; i++) {
      if (data[i][0] === rowKey) {
        var mine = {};
        try { mine = JSON.parse(data[i][1]) || {}; } catch (err) { mine = {}; }
        for (var matchId in matchPredictions) {
          mine[matchId] = matchPredictions[matchId];
        }
        sheet.getRange(i + 1, 2).setValue(JSON.stringify(mine));
        return { ok: true };
      }
    }
    sheet.appendRow([rowKey, JSON.stringify(matchPredictions)]);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function doPost(e) {
  var body = JSON.parse(e.postData.contents);

  if (body.action === 'savePrediction') {
    var saveResult = savePrediction_(body.playerId, body.matchPredictions);
    return ContentService.createTextOutput(JSON.stringify(saveResult))
      .setMimeType(ContentService.MimeType.JSON);
  }

  if (body.action === 'saveHankaGuess') {
    var hankaResult = saveHankaGuess_(body.playerId, body.guess);
    return ContentService.createTextOutput(JSON.stringify(hankaResult))
      .setMimeType(ContentService.MimeType.JSON);
  }

  if (body.action === 'logVisit') {
    var visitResult = logVisit_(body.playerId);
    return ContentService.createTextOutput(JSON.stringify(visitResult))
      .setMimeType(ContentService.MimeType.JSON);
  }

  if (body.action === 'setPlayerAvatar') {
    var avatarResult = setPlayerAvatar_(body.playerId, body.avatarTeam);
    return ContentService.createTextOutput(JSON.stringify(avatarResult))
      .setMimeType(ContentService.MimeType.JSON);
  }

  if (body.action === 'verifyAdminPin') {
    var ok = verifyAdminPin_(body.pin);
    return ContentService.createTextOutput(JSON.stringify({ ok: ok }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  if (body.action === 'changeAdminPin') {
    var result = changeAdminPin_(body.currentPin, body.newPin);
    return ContentService.createTextOutput(JSON.stringify(result))
      .setMimeType(ContentService.MimeType.JSON);
  }

  var key = body.key;
  var value = body.value;
  if (!key) {
    // An unrecognized action (or a request meant for an action this deployment
    // doesn't know about yet) has no "key" — refuse rather than silently appending
    // a garbage row keyed "undefined".
    return ContentService.createTextOutput(JSON.stringify({ ok: false, reason: 'unknown_request' }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  // The frontend still calls sSet('rounds', wholeArray) exactly like before — this
  // just shards that array across per-round rows on the way in, for the same reason
  // savePrediction_ shards by player: one growing shared blob for the whole season
  // was headed for the same 50,000-character cell limit that already broke
  // 'predictions' (~1,630 chars/round × 34 rounds ≈ 55,000, past the ceiling).
  if (key === 'rounds') {
    var saveRoundsResult = saveRounds_(value);
    return ContentService.createTextOutput(JSON.stringify(saveRoundsResult))
      .setMimeType(ContentService.MimeType.JSON);
  }

  var sheet = getSheet_();
  var data = sheet.getDataRange().getValues();
  var found = false;
  for (var i = 1; i < data.length; i++) {
    if (data[i][0] === key) {
      sheet.getRange(i + 1, 2).setValue(value);
      found = true;
      break;
    }
  }
  if (!found) {
    sheet.appendRow([key, value]);
  }
  return ContentService.createTextOutput(JSON.stringify({ ok: true }))
    .setMimeType(ContentService.MimeType.JSON);
}

function saveRounds_(roundsJson) {
  var roundsArr;
  try { roundsArr = JSON.parse(roundsJson) || []; } catch (err) { return { ok: false, reason: 'bad_json' }; }
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet_();
    var data = sheet.getDataRange().getValues();
    var rowByRoundId = {};
    for (var i = 1; i < data.length; i++) {
      var k = String(data[i][0]);
      if (k.indexOf('round_') === 0) rowByRoundId[k.substring('round_'.length)] = i;
    }
    var seenIds = {};
    for (var j = 0; j < roundsArr.length; j++) {
      var rnd = roundsArr[j];
      seenIds[rnd.id] = true;
      var rowIdx = rowByRoundId[rnd.id];
      if (rowIdx != null) {
        sheet.getRange(rowIdx + 1, 2).setValue(JSON.stringify(rnd));
      } else {
        sheet.appendRow([roundRowKey_(rnd.id), JSON.stringify(rnd)]);
      }
    }
    // A round_<id> row whose id is no longer in the incoming array was deleted
    // (prDeleteRound) — blank it out rather than leaving stale data behind.
    for (var id in rowByRoundId) {
      if (!seenIds[id]) sheet.getRange(rowByRoundId[id] + 1, 1, 1, 2).clearContent();
    }
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

/**
 * تشغيلها مرة وحدة فقط — تفكّك الخليتين القديمتين الكبيرتين (predictions و rounds)
 * إلى صف مستقل لكل لاعب/جولة. تكتب البيانات الجديدة بس ما تمسح القديمة أبدًا — تضل
 * موجودة بس محد يقرأها بعد كذا (الكود الجديد يبني predictions/rounds من الصفوف
 * المجزّأة فقط ويتجاهل الخليتين القديمتين تمامًا). السبب: بين ما تشغّل هذي الدالة
 * وبين ما تسوي Deploy لنسخة جديدة فعليًا يطلع منها رابط /exec، الكود القديم المنشور
 * لسا شغال — ولو مسحنا القديم قبل ما الكود الجديد يطلع فعليًا، أي لاعب يفتح الموقع
 * بهذي الفترة بيشوف الموقع فاضي تمامًا. تركها زي ما هي يخلي الكود القديم يشتغل عادي
 * لين تسوي Deploy، وبعدها الكود الجديد يتجاهلها بنفسه — آمنة مئة بالمئة بدون أي فجوة.
 * آمنة التكرار أيضًا: أي صف انكتب قبل كذا يتجاهله ثاني مرة، ما يكرره.
 */
function migrateToShardedStorage() {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = getSheet_();
    var data = sheet.getDataRange().getValues();
    var oldPredictions = {}, oldRounds = [];
    var existingShardKeys = {};
    for (var i = 1; i < data.length; i++) {
      var k = String(data[i][0]);
      if (k === 'predictions') { try { oldPredictions = JSON.parse(data[i][1]) || {}; } catch (e) { oldPredictions = {}; } }
      else if (k === 'rounds') { try { oldRounds = JSON.parse(data[i][1]) || []; } catch (e) { oldRounds = []; } }
      else if (k.indexOf('predictions_') === 0 || k.indexOf('round_') === 0) { existingShardKeys[k] = true; }
    }

    var playerIds = Object.keys(oldPredictions);
    var playersWritten = 0, playersSkipped = 0;
    playerIds.forEach(function (playerId) {
      var rowKey = predictionRowKey_(playerId);
      if (existingShardKeys[rowKey]) { playersSkipped++; return; }
      sheet.appendRow([rowKey, JSON.stringify(oldPredictions[playerId])]);
      playersWritten++;
    });

    var roundsWritten = 0, roundsSkipped = 0;
    oldRounds.forEach(function (rnd) {
      var rowKey = roundRowKey_(rnd.id);
      if (existingShardKeys[rowKey]) { roundsSkipped++; return; }
      sheet.appendRow([rowKey, JSON.stringify(rnd)]);
      roundsWritten++;
    });

    var summary = {
      playersFoundInOldBlob: playerIds.length,
      playersWrittenThisRun: playersWritten,
      playersAlreadyShardedFromBefore: playersSkipped,
      roundsFoundInOldBlob: oldRounds.length,
      roundsWrittenThisRun: roundsWritten,
      roundsAlreadyShardedFromBefore: roundsSkipped
    };
    Logger.log(JSON.stringify(summary, null, 2));
    return summary;
  } finally {
    lock.releaseLock();
  }
}

/**
 * مزامنة تلقائية كل ساعة: تعبّي نتيجة أي مباراة خلصت، تحدّث موعد أي مباراة تغيّر وقتها
 * أو تأجلت، وتضيف الجولة الجاية أول ما تخلص كل مباريات آخر جولة عندنا.
 *
 * المصادر — مجانية وما تحتاج حساب ولا مفتاح:
 *   - TheSportsDB: الجولات كاملة برقمها (مين يلعب مع مين، الوقت، الحالة، النتيجة).
 *   - ESPN: نفس المباريات حسب اليوم — مصدر ثاني نتأكد فيه.
 * (matchesio.com، المصدر الأول، قفل نهائيًا في نوفمبر ٢٠٢٦.)
 *
 * القواعد:
 *   - النتيجة تنكتب أول ما المباراة تخلص بأي مصدر من الاثنين. ولو الاثنين عندهم نتيجة
 *     ومختلفين، ما تنكتب وتطلع في السجل تحت "held" عشان تتأكد منها بنفسك.
 *   - وقت المباراة ما يتغير إلا إذا المصدرين اتفقوا على الوقت الجديد.
 *   - المؤجلة بدون موعد جديد تضل مفتوحة للتوقع لين ينحدد موعدها، وما ترجع أبدًا
 *     لتاريخها القديم.
 *   - أي مباراة يقول مصدر إنها قاعدة تنلعب الحين تتقفل فورًا.
 *
 * الـ trigger اللي يشغّل المزامنة كل ساعة مركّب من قبل على runMatchesioSync — الاسم
 * من أيام matchesio وخليناه زي ما هو عشان ما تحتاج تركّب شي من جديد. بعد ما تلصق
 * الكود وتحفظ، شغّل runMatchesioSync مرة وحدة يدويًا من قائمة Run وشوف السجل.
 */

var TSDB_ROUND_URL = 'https://www.thesportsdb.com/api/v1/json/123/eventsround.php?id=4668'; // + &s=<season>&r=<round>
// site.web.api: the same data as site.api.espn.com, which refuses Apps Script's User-Agent (403).
var ESPN_DAY_URL = 'https://site.web.api.espn.com/apis/site/v2/sports/soccer/ksa.1/scoreboard?dates='; // + YYYYMMDD
var DAY_MS = 24 * 60 * 60 * 1000;
var RECENT_MS = 3 * DAY_MS;      // finished games stay checked this long, for late corrections
var ESPN_MAX_DAYS_PER_RUN = 25;

// Every spelling the feeds use for each club → the Arabic name stored on the site (SATEAMS).
var TEAM_FEED_NAMES = {
  'الهلال': ['Al-Hilal', 'Al Hilal', 'Al-Hilal Saudi FC'],
  'النصر': ['Al-Nassr', 'Al Nassr'],
  'الاتحاد': ['Al-Ittihad', 'Al Ittihad', 'Al-Ittihad FC'],
  'الأهلي': ['Al-Ahli', 'Al Ahli', 'Al-Ahli Jeddah'],
  'القادسية': ['Al-Qadsiah', 'Al Qadsiah', 'Al-Qadisiyah FC'],
  'الشباب': ['Al-Shabab', 'Al Shabab'],
  'الفتح': ['Al-Fateh', 'Al Fateh'],
  'الخليج': ['Al-Khaleej', 'Al Khaleej', 'Al Khaleej Saihat'],
  'التعاون': ['Al-Taawoun', 'Al Taawoun', 'Al Taawon'],
  'أبها': ['Abha'],
  'نيوم': ['Neom', 'Neom SC'],
  'الفيحاء': ['Al-Fayha', 'Al Fayha'],
  'الاتفاق': ['Al-Ettifaq', 'Al Ettifaq'],
  'الحزم': ['Al-Hazem', 'Al Hazem', 'Al-Hazm'],
  'الرياض': ['Al-Riyadh', 'Al Riyadh'],
  'الدرعية': ['Al-Diriyah', 'Al Diriyah'],
  'الخلود': ['Al-Kholood', 'Al Kholood'],
  'الفيصلي': ['Al-Faisaly', 'Al Faisaly', 'Al-Faisaly FC']
};

// نفس TEAM_STADIUM في js/data.js — ملعب الفريق المضيف الافتراضي، عشان يطابق نفس
// الأسلوب اللي الجولات الحالية متخزنة فيه أصلًا.
var HOME_STADIUM = {
  'الهلال': 'ملعب الهلال', 'النصر': 'ملعب النصر',
  'الاتحاد': 'ملعب الاتحاد', 'الأهلي': 'ملعب الأهلي',
  'القادسية': 'ملعب القادسية', 'الشباب': 'ملعب الشباب',
  'الفتح': 'ملعب الفتح', 'الخليج': 'ملعب الخليج',
  'التعاون': 'ملعب التعاون', 'أبها': 'ملعب أبها',
  'نيوم': 'ملعب نيوم', 'الفيحاء': 'ملعب الفيحاء',
  'الاتفاق': 'ملعب الاتفاق', 'الحزم': 'ملعب نادي الحزم',
  'الرياض': 'ملعب الرياض', 'الدرعية': 'ملعب الدرعية',
  'الخلود': 'ملعب الخلود', 'الفيصلي': 'ملعب الفيصلي'
};

function uid_(prefix) {
  return prefix + '_' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
}

function roundMatchday_(name) {
  var m = /الجولة\s*(\d+)/.exec(name || '');
  return m ? Number(m[1]) : null;
}

var teamByFeedName_ = null;
function feedNameKey_(name) { return String(name || '').toLowerCase().replace(/[^a-z]/g, ''); }
function teamAr_(feedName) {
  if (!teamByFeedName_) {
    teamByFeedName_ = {};
    Object.keys(TEAM_FEED_NAMES).forEach(function (ar) {
      TEAM_FEED_NAMES[ar].forEach(function (n) { teamByFeedName_[feedNameKey_(n)] = ar; });
    });
  }
  return teamByFeedName_[feedNameKey_(feedName)] || null;
}

// TheSportsDB gives UTC with no zone marker ("2026-12-03T17:30:00"), ESPN "2026-12-03T17:30Z".
// Parsed by hand so it doesn't depend on how the script runtime's Date parser reads either.
function parseUtc_(s) {
  var m = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?(?:\.\d+)?(Z|([+-])(\d\d):?(\d\d))?$/.exec(String(s || '').trim());
  if (!m) return null;
  var t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0));
  if (m[8]) t -= (m[8] === '+' ? 1 : -1) * (Number(m[9]) * 60 + Number(m[10])) * 60000;
  return new Date(t).toISOString();
}

function utcDay_(iso) { return iso ? iso.slice(0, 10).replace(/-/g, '') : null; }

// The Saudi season runs August to May.
function seasonLabel_(date) {
  var y = date.getUTCFullYear();
  return date.getUTCMonth() >= 6 ? y + '-' + (y + 1) : (y - 1) + '-' + y;
}

function fetchJson_(url) {
  var resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (resp.getResponseCode() !== 200) throw new Error('HTTP ' + resp.getResponseCode());
  return JSON.parse(resp.getContentText());
}

function scoreNum_(v) {
  if (v && typeof v === 'object') v = v.value != null ? v.value : v.displayValue;
  if (v === null || v === undefined || v === '') return null;
  var n = Number(v);
  return isNaN(n) ? null : n;
}

// Both feeds are turned into the same shape:
// { home, away (Arabic, null if unknown), kickoff (ISO), status, homeScore, awayScore }
// status: 'scheduled' | 'live' | 'played' | 'postponed' | 'cancelled'
function tsdbStatus_(s) {
  s = String(s || '').toUpperCase();
  if (s === 'FT' || s === 'AET' || s === 'PEN' || s === 'MATCH FINISHED' || s === 'AWD' || s === 'WO') return 'played';
  if (s === 'PST' || s === 'POSTPONED') return 'postponed';
  if (s === 'CANC' || s === 'ABD' || s === 'CANCELLED' || s === 'ABANDONED') return 'cancelled';
  if (['1H', 'HT', '2H', 'ET', 'BT', 'P', 'LIVE', 'INT', 'SUSP', 'BREAK', 'IN PLAY'].indexOf(s) !== -1) return 'live';
  return 'scheduled';
}

function fetchTsdbRound_(season, md) {
  var j = fetchJson_(TSDB_ROUND_URL + '&s=' + season + '&r=' + md);
  return (j.events || []).map(function (e) {
    return {
      home: teamAr_(e.strHomeTeam), away: teamAr_(e.strAwayTeam),
      feedNames: e.strHomeTeam + ' v ' + e.strAwayTeam,
      kickoff: parseUtc_(e.strTimestamp || (e.dateEvent + 'T' + e.strTime)),
      status: tsdbStatus_(e.strStatus),
      homeScore: scoreNum_(e.intHomeScore), awayScore: scoreNum_(e.intAwayScore)
    };
  });
}

function espnStatus_(type) {
  type = type || {};
  if (type.completed) return 'played';
  if (type.name === 'STATUS_POSTPONED') return 'postponed';
  if (type.name === 'STATUS_CANCELED' || type.name === 'STATUS_ABANDONED') return 'cancelled';
  return type.state === 'in' ? 'live' : 'scheduled';
}

function fetchEspnDay_(day) {
  var j = fetchJson_(ESPN_DAY_URL + day);
  var out = [];
  (j.events || []).forEach(function (e) {
    var c = e.competitions && e.competitions[0];
    if (!c || !c.competitors) return;
    var h = c.competitors.filter(function (x) { return x.homeAway === 'home'; })[0];
    var a = c.competitors.filter(function (x) { return x.homeAway === 'away'; })[0];
    if (!h || !a || !h.team || !a.team) return;
    out.push({
      home: teamAr_(h.team.displayName), away: teamAr_(a.team.displayName),
      kickoff: parseUtc_(e.date),
      status: espnStatus_(e.status && e.status.type),
      homeScore: scoreNum_(h.score), awayScore: scoreNum_(a.score)
    });
  });
  return out;
}

// ESPN may list the same pairing more than once (e.g. its old and new date): a result
// wins, then a game in progress, then whichever date is nearest the one we expect.
function pickEspn_(list, nearMs) {
  if (!list || !list.length) return null;
  var first = function (st) { return list.filter(function (x) { return x.status === st; })[0]; };
  return first('played') || first('live') || list.slice().sort(function (a, b) {
    return Math.abs(new Date(a.kickoff).getTime() - nearMs) - Math.abs(new Date(b.kickoff).getTime() - nearMs);
  })[0];
}

// A game's kickoff only follows the feeds where they agree, so one stale or wrong source
// can't close a game early — or keep it open while it's being played:
//   - a source says it's being played right now → closed now, whatever we had;
//   - one source says postponed and the other doesn't show it going ahead at our time →
//     postponed, open for predictions until it has a new date (house rule);
//   - both list it at the same future time we haven't acted on yet → that's its kickoff
//     (a day or more later than we had → it also gets the postponed badge);
//   - postponed with no date yet → the first future date either source gives that isn't
//     the old one.
// m.feedKickoff is the agreed time last taken from the feeds, so a time later set by hand
// is only overridden once the feeds move again — never by that same old value.
// espnDayOk says which days ESPN's list was really read: missing from it means "not on
// that day", whereas a day that failed to load says nothing.
// Returns '' (nothing changed), 'recorded', 'kickoff' or 'postponed'.
function applyFeedKickoff_(m, t, e, espnDayOk, now) {
  var live = [t, e].filter(function (x) {
    return x && x.status === 'live' && (!x.kickoff || Math.abs(new Date(x.kickoff).getTime() - now) < 6 * 60 * 60 * 1000);
  })[0];
  if (live && (!m.kickoff || new Date(m.kickoff).getTime() > now)) {
    m.kickoff = new Date(Math.min(now, live.kickoff ? new Date(live.kickoff).getTime() : now)).toISOString();
    delete m.kickoffTimeTBD;
    return 'kickoff';
  }

  var result = '';
  var goingAhead = function (x) { return !!x && x.status !== 'postponed' && x.status !== 'cancelled' && x.kickoff === m.kickoff; };
  var espnLooked = !!e || (!!m.kickoff && !!espnDayOk[utcDay_(m.kickoff)]);
  var tPost = !!t && t.status === 'postponed', ePost = !!e && e.status === 'postponed';
  if (!m.postponed && m.kickoff && ((tPost && espnLooked && !goingAhead(e)) || (ePost && !goingAhead(t)))) {
    m.postponed = true;
    m.postponedFrom = m.kickoff;
    m.kickoff = null; // no new date yet → open until it gets one
    delete m.kickoffTimeTBD;
    result = 'postponed';
  }

  var tSched = t && t.status === 'scheduled' ? t.kickoff : null;
  var eSched = e && e.status === 'scheduled' ? e.kickoff : null;
  var candidate = null;
  if (tSched && tSched === eSched && tSched !== m.feedKickoff) {
    m.feedKickoff = tSched;
    if (!result) result = 'recorded';
    candidate = tSched;
  } else if (m.postponed && !m.kickoff) {
    [tSched, eSched].forEach(function (x) {
      if (x && x !== m.postponedFrom && new Date(x).getTime() > now && (!candidate || x < candidate)) candidate = x;
    });
  }
  if (!candidate || candidate === m.kickoff || new Date(candidate).getTime() <= now) return result;
  if (m.postponed && candidate === m.postponedFrom) return result; // a feed still showing the old date

  var movedLaterBy = m.kickoff ? new Date(candidate).getTime() - new Date(m.kickoff).getTime() : 0;
  if (!m.postponed && movedLaterBy >= DAY_MS) {
    m.postponed = true;
    m.postponedFrom = m.kickoff;
    result = 'postponed';
  } else if (result !== 'postponed') {
    result = 'kickoff';
  }
  m.kickoff = candidate;
  delete m.kickoffTimeTBD;
  return result;
}

function syncScores_() {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  var result = { changed: false, scoresUpdated: 0, kickoffsUpdated: 0, postponedUpdated: 0, roundImported: null, held: [], error: null };
  var errors = [];
  try {
    // Rounds live one per row ('round_<id>', see saveRounds_). Each row's position is
    // kept so a changed round can be rewritten in place.
    var sheet = getSheet_();
    var data = sheet.getDataRange().getValues();
    var entries = [];
    for (var i = 1; i < data.length; i++) {
      if (String(data[i][0]).indexOf('round_') !== 0) continue;
      try {
        var rnd = JSON.parse(data[i][1]);
        entries.push({ rowIndex: i, round: rnd, md: roundMatchday_(rnd.name), dirty: false });
      } catch (e) { /* skip a corrupt row */ }
    }
    if (!entries.length) { result.error = 'no rounds yet'; return result; }

    var now = Date.now();
    var season = seasonLabel_(new Date(now));
    var isRecent = function (m) { return m.finished && !!m.kickoff && now - new Date(m.kickoff).getTime() < RECENT_MS; };

    var maxMd = null;
    entries.forEach(function (en) { if (en.md != null && (maxMd == null || en.md > maxMd)) maxMd = en.md; });
    var latest = entries.filter(function (en) { return en.md === maxMd; })[0];
    var nextMd = maxMd != null ? maxMd + 1 : null;
    var nextExists = entries.some(function (en) { return en.md === nextMd; });

    // ١) TheSportsDB: every round with a game still to finish (or just finished), plus the
    // next one once nothing in the newest round is still to kick off.
    var mds = {};
    entries.forEach(function (en) {
      if (en.md == null) return;
      if (en.round.matches.some(function (m) { return !m.finished || isRecent(m); })) mds[en.md] = true;
    });
    var latestUnderway = !!latest && latest.round.matches.every(function (m) {
      return m.finished || m.postponed || (!!m.kickoff && new Date(m.kickoff).getTime() <= now);
    });
    if (nextMd != null && !nextExists && latestUnderway) mds[nextMd] = true;

    var tsdb = {};
    Object.keys(mds).forEach(function (md) {
      try { tsdb[md] = fetchTsdbRound_(season, md); }
      catch (err) { errors.push('TheSportsDB round ' + md + ': ' + err.message); }
    });
    var tsdbFor = function (md, home, away) {
      return (tsdb[md] || []).filter(function (f) { return f.home === home && f.away === away; })[0] || null;
    };

    // ٢) ESPN: the days those games are (or were) on, nearest first.
    var dayDistance = {};
    var wantDay = function (iso) {
      if (!iso) return;
      var ms = new Date(iso).getTime();
      if (ms < now - 10 * DAY_MS || ms > now + 120 * DAY_MS) return;
      dayDistance[utcDay_(iso)] = Math.abs(ms - now);
    };
    entries.forEach(function (en) {
      en.round.matches.forEach(function (m) {
        if (m.finished && !isRecent(m)) return;
        wantDay(m.kickoff);
        var t = tsdbFor(en.md, m.home, m.away);
        if (t) wantDay(t.kickoff);
      });
    });
    (tsdb[nextMd] || []).forEach(function (f) { wantDay(f.kickoff); });
    var espnByPair = {}, espnDayOk = {};
    Object.keys(dayDistance)
      .sort(function (a, b) { return dayDistance[a] - dayDistance[b]; })
      .slice(0, ESPN_MAX_DAYS_PER_RUN)
      .forEach(function (day) {
        try {
          fetchEspnDay_(day).forEach(function (ev) {
            if (!ev.home || !ev.away) return;
            var k = ev.home + '|' + ev.away;
            (espnByPair[k] = espnByPair[k] || []).push(ev);
          });
          espnDayOk[day] = true;
        } catch (err) { errors.push('ESPN ' + day + ': ' + err.message); }
      });
    var espnFor = function (home, away, nearIso) {
      return pickEspn_(espnByPair[home + '|' + away], nearIso ? new Date(nearIso).getTime() : now);
    };

    // ٣) كل مباراة: النتيجة أول، وإذا ما خلصت، موعدها.
    entries.forEach(function (en) {
      if (en.md == null) return;
      en.round.matches.forEach(function (m) {
        if (m.finished && !isRecent(m)) return;
        var t = tsdbFor(en.md, m.home, m.away);
        var e = espnFor(m.home, m.away, (t && t.kickoff) || m.kickoff);
        var tr = t && t.status === 'played' && t.homeScore != null && t.awayScore != null ? t : null;
        var er = e && e.status === 'played' && e.homeScore != null && e.awayScore != null ? e : null;

        if (tr && er && (tr.homeScore !== er.homeScore || tr.awayScore !== er.awayScore)) {
          result.held.push(en.round.name + ': ' + m.home + ' × ' + m.away + ' — TheSportsDB ' +
            tr.homeScore + '-' + tr.awayScore + ' / ESPN ' + er.homeScore + '-' + er.awayScore);
          return;
        }
        if (m.finished) {
          // Already has a result: only a correction both sources agree on replaces it.
          if (tr && er && (m.homeScore !== tr.homeScore || m.awayScore !== tr.awayScore)) {
            m.homeScore = tr.homeScore; m.awayScore = tr.awayScore;
            en.dirty = true; result.scoresUpdated++;
          }
          return;
        }
        var r = tr || er;
        if (r) {
          m.homeScore = r.homeScore; m.awayScore = r.awayScore; m.finished = true;
          // A postponed game may have no kickoff on file, or only a day — record when it was played.
          if ((!m.kickoff || m.kickoffTimeTBD) && r.kickoff) m.kickoff = r.kickoff;
          delete m.kickoffTimeTBD;
          en.dirty = true; result.scoresUpdated++;
          return;
        }

        var change = applyFeedKickoff_(m, t, e, espnDayOk, now);
        if (change) en.dirty = true;
        if (change === 'kickoff') result.kickoffsUpdated++;
        if (change === 'postponed') result.postponedUpdated++;
      });
    });

    // ٤) إذا كل مباريات آخر جولة عندنا خلصت، أضف الجولة اللي بعدها. مباراة تأجلت (أو
    // انلغت) ما تلعب مع جولتها، فما توقف الجولة الجاية — غيرها لازم يكون خلص.
    var newRound = null;
    if (latest && nextMd != null && !nextExists && tsdb[nextMd] && tsdb[nextMd].length) {
      var finishedCount = 0, allSettled = true;
      latest.round.matches.forEach(function (m) {
        if (m.finished) { finishedCount++; return; }
        if (m.postponed) return;
        var t = tsdbFor(maxMd, m.home, m.away);
        if (!(t && (t.status === 'postponed' || t.status === 'cancelled'))) allSettled = false;
      });
      if (finishedCount > 0 && allSettled) {
        var fixtures = tsdb[nextMd];
        var unknown = fixtures.filter(function (f) { return !f.home || !f.away; });
        if (unknown.length) {
          errors.push('round ' + nextMd + ' has a team name we don\'t know (' +
            unknown.map(function (f) { return f.feedNames; }).join(', ') + ') — not added this run');
        } else {
          var matches = fixtures.slice()
            .sort(function (a, b) { return String(a.kickoff).localeCompare(String(b.kickoff)); })
            .map(function (f) {
              var match = {
                id: uid_('mt'),
                home: f.home, away: f.away,
                kickoff: f.kickoff,
                stadium: HOME_STADIUM[f.home] || '',
                predictOpen: true,
                homeScore: null, awayScore: null, finished: false
              };
              // Same rules as for games already on the site (e.g. arrives already postponed).
              applyFeedKickoff_(match, f, espnFor(f.home, f.away, f.kickoff), espnDayOk, now);
              return match;
            });
          newRound = { id: uid_('rd'), name: 'الجولة ' + nextMd, matches: matches };
          result.roundImported = nextMd;
        }
      }
    }

    entries.forEach(function (en) {
      if (en.dirty) { sheet.getRange(en.rowIndex + 1, 2).setValue(JSON.stringify(en.round)); result.changed = true; }
    });
    if (newRound) { sheet.appendRow([roundRowKey_(newRound.id), JSON.stringify(newRound)]); result.changed = true; }
    if (result.held.length > 10) result.held = result.held.slice(0, 10);
    result.error = errors.length ? errors.join(' | ') : null;
    return result;
  } finally {
    lock.releaseLock();
  }
}

// The hourly trigger calls this by name — kept from when the source was matchesio.
function runMatchesioSync() {
  var result = syncScores_();
  var sheet = getSheet_();
  var data = sheet.getDataRange().getValues();
  var logRow = -1;
  for (var i = 1; i < data.length; i++) {
    if (data[i][0] === 'matchesioSyncLog') { logRow = i; break; }
  }
  var logEntry = JSON.stringify({
    ranAt: new Date().toISOString(),
    scoresUpdated: result.scoresUpdated,
    kickoffsUpdated: result.kickoffsUpdated,
    postponedUpdated: result.postponedUpdated,
    roundImported: result.roundImported,
    held: result.held,
    error: result.error
  });
  if (logRow === -1) sheet.appendRow(['matchesioSyncLog', logEntry]);
  else sheet.getRange(logRow + 1, 2).setValue(logEntry);
  Logger.log(logEntry);
  return result;
}

function installMatchesioTrigger() {
  var existing = ScriptApp.getProjectTriggers().filter(function (t) {
    return t.getHandlerFunction() === 'runMatchesioSync';
  });
  existing.forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('runMatchesioSync').timeBased().everyHours(1).create();
  Logger.log('Installed hourly sync trigger.');
}
