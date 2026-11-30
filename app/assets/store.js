/* store.js — data model + persistence. ES2018 only.
 * Persists through the Native bridge when present, localStorage otherwise.
 */
(function (root) {
  'use strict';
  var KEY = 'fftracker_state_v1';
  /* THE ARCHIVE — the two big, rarely-changing halves of the state (v4.7).
   *
   * Store.save() used to serialise the ENTIRE state and hand it to
   * Native.save, which is a SYNCHRONOUS bridge call doing a write, an fsync
   * and two renames on the renderer's JS thread — the blocking-bridge pattern
   * BRIEF.md forbids. And it grew all season. Measured on the real roster at
   * 14 scored weeks:
   *
   *     whole state ........ 1,969,809 chars   (~1.9 MB, written EVERY save)
   *       league book ......   849 KB   44%    changes only on a sync
   *       weekly stat lines  1,046 KB   54%    changes only on a sync
   *       everything else ..    25 KB    1.3%  ALL a lineup edit touches
   *
   * Callers include setSlot on every dropdown change, applyAuto across all ten
   * teams, and Schedule.ingest whenever a game changes state during a Sunday.
   * So changing one dropdown in November wrote 1.9 MB, of which 25 KB could
   * possibly have differed.
   *
   * book and stats now live in their own file and are written only when a sync
   * actually changes them. In memory S is unchanged — it still carries both,
   * so every reader, the auto-backup and the export are untouched. A lineup
   * edit now writes ~25 KB instead of ~1.9 MB.
   *
   * WHY TWO FILES AND NOT THREE. The archive can be a sync behind the main
   * state if the app dies between the two writes, and that is recoverable: the
   * dirty flag survives in memory, the next save retries, and a re-sync of the
   * week rebuilds both halves. Splitting further only multiplies the windows.
   * The main file keeps its own .bak in Java, and so does this one.
   *
   * Alerts.java reads teams, lineups, weekMeta, byes and settings out of the
   * main file. None of those moved. */
  var ARCHIVE_KEY = 'fftracker_archive_v1';
  var S = null;
  var archiveDirty = false;

  function nowISO() { return new Date().toISOString(); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function readKey(k) {
    try {
      if (root.Native && root.Native.load) { var s = root.Native.load(k); return s ? JSON.parse(s) : null; }
      var t = root.localStorage.getItem(k); return t ? JSON.parse(t) : null;
    } catch (e) { return null; }
  }
  /* Returns TRUE only if the write actually landed. Native.save returns a
     boolean and catches its own exceptions; this used to call it, throw the
     result away and return true unconditionally — so a full disk or a failed
     rename was reported as a successful save, and save()'s
     `if (ok && saveCount % 10)` auto-backup gate was testing a constant. */
  function writeKey(k, obj) {
    try {
      var s = JSON.stringify(obj);
      if (root.Native && root.Native.save) return root.Native.save(k, s) !== false;
      root.localStorage.setItem(k, s); return true;
    } catch (e) { return false; }
  }

  function rawLoad() {
    var main = readKey(KEY);
    if (!main) return null;
    var arch = readKey(ARCHIVE_KEY);
    if (arch && typeof arch === 'object') {
      /* the archive is authoritative when present */
      if (arch.book) main.book = arch.book;
      if (arch.stats) main.stats = arch.stats;
    }
    /* ≤v4.6 wrote book and stats inside the main file. Nothing to do — they
       are already on `main`, and the first save writes the archive out. */
    if (!main.book) main.book = {};
    if (!main.stats) main.stats = {};
    return main;
  }
  /* The main file carries everything EXCEPT the two archive halves. They are
     spliced out for the write and put straight back, so `S` is never observed
     without them by anything else on this thread. */
  function rawSave(obj) {
    var book = obj.book, stats = obj.stats, ok;
    try {
      obj.book = undefined; obj.stats = undefined;
      ok = writeKey(KEY, obj);
    } finally {
      obj.book = book; obj.stats = stats;
    }
    if (ok && archiveDirty) {
      if (writeKey(ARCHIVE_KEY, { book: book, stats: stats })) { archiveDirty = false; clearLazy(); }
      else ok = false;   /* retried on the next save; the flag stays set */
    }
    return ok;
  }
  /* Every path that changes a scored week or the league book calls this. */
  function markArchive() { archiveDirty = true; clearLazy(); }
  /* ---- the live poll's archive writes (full test 2026-09-24) --------------
   * A quiet in-progress sync — the 45-second Sunday poll — replaces the week's
   * book and stat lines every tick, and used to mark the archive dirty each
   * time: the WHOLE archive (every scored week: ~200 KB after week 2, ~1.5-1.9
   * MB late season) serialised and fsynced on the JS thread per tick, all
   * afternoon. Those in-progress numbers are refetched by the next sync anyway
   * (a cold start does a full one), so they only need to reach disk
   * eventually: at most ARCH_LAZY_MS later, or when flush() runs from
   * __appPause, or at once when anything marks the archive properly (the
   * closing sync of a final week, a manual sync, an adjustment, an import). */
  var ARCH_LAZY_MS = 5 * 60000, archLazy = false, archLazyTimer = null;
  function clearLazy() {
    archLazy = false;
    if (archLazyTimer !== null) { clearTimeout(archLazyTimer); archLazyTimer = null; }
  }
  function markArchiveLazy() {
    if (archiveDirty) return;            /* a full write is already owed */
    archLazy = true;
    if (archLazyTimer !== null) return;
    archLazyTimer = setTimeout(function () {
      archLazyTimer = null;
      if (archLazy && !archiveDirty && S) {
        archLazy = false;
        if (!writeKey(ARCHIVE_KEY, { book: S.book, stats: S.stats })) markArchive();
      }
    }, ARCH_LAZY_MS);
  }

  function fromSeed(seed) {
    return {
      schema: 1,
      league: seed.league,
      byes: seed.byes,
      teams: clone(seed.teams),
      lineups: {},      /* week -> teamId -> {slotKey: playerId} */
      matchups: {},     /* week -> [[teamIdA, teamIdB], ...] */
      stats: {},        /* week -> playerId -> stat line */
      weekMeta: {},     /* week -> {synced, games, flags} */
      lineupManual: {},  /* week -> teamId -> {slotKey: 1} — slots Tj set himself */
      manualScores: {},  /* week -> teamId -> a hand-entered final point total,
                            for a team whose lineup is not tracked in this app
                            (see Store.setManualScore) */
      book: {},         /* week -> normName -> compact line for EVERY player (see setBook) */
      transactions: [],
      released: [],     /* {teamId, player, from} - dropped players, kept so past weeks still score */
      settings: defaults(seed)
    };
  }
  function defaults(seed) {
    return {
      season: seed.league.season, currentWeek: 1, lastSync: null,
      autoFill: true,          /* default every roster to its likely starters */
      liveRefresh: true,       /* poll while games are in progress */
      liveEvery: 45,           /* seconds between polls */
      aiKey: '', aiModel: '',
      /* how the advice sync spends money (see recommend.js TRIAGE):
         'smart'  — research only players whose answer could move  (default)
         'full'   — every player every time, the pre-v2.4 behaviour
         'cheap'  — smart, on the cheap model */
      aiDepth: 'smart',
      aiFreshDays: 3,          /* a clear verdict stays good this long */
      /* ESPN's own current-week calendar (see Espn.currentWeek in espn.js
         and syncCurrentWeek in ui.js) -- {week, seasonType, at}. Cached
         rather than fetched on every boot so a cold start with no network
         still opens on whatever week it last knew, and refetched at most a
         few times a day once online. */
      nflWeek: null,
      /* the tab open when boot() last ran, so a resume/cold-relaunch can
         reopen on it instead of always landing on Live — see boot()/goTab()
         in ui.js. null on a fresh install; boot() already treats a missing
         or no-longer-valid tab name as "no preference", so this default is
         only here for defaults() to stay a complete list of settings. */
      lastTab: null,
      /* league snapshot restore (applySnapshot): when it was applied / whether
         the first-launch offer was already answered */
      snapAppliedAt: null, snapAsked: false
      /* individualReturnTD was here until v4.7. Tj settled the rules-sheet
         ambiguity ("a defense touchdown is only scored one time") and the
         setting is gone, not defaulted — see the note in scoring.js. An old
         saved state may still carry the key; nothing reads it. */
    };
  }

  function init(seed) {
    S = rawLoad();
    if (!S || !S.teams || !S.teams.length) { S = fromSeed(seed); markArchive(); save(); }
    /* A state loaded from a ≤v4.6 save still has book and stats inside the
       MAIN file. Writing the archive once on the next save splits them out;
       until then rawLoad's fallback keeps reading them from where they are. */
    if (!readKey(ARCHIVE_KEY)) markArchive();
    if (!S.byes) S.byes = seed.byes;
    if (!S.league) S.league = seed.league;
    if (!S.lineupManual) S.lineupManual = {};
    if (!S.manualScores) S.manualScores = {};
    if (!S.book) S.book = {};
    /* v5.4: weekMeta[week].games used to collide with schedule.js's
       per-team kickoff map (see schedule.js's ingest()) — a save written
       before that fix (v5.3) can still be carrying an object there instead
       of doSync's integer game count, and the Data tab would print
       "[object Object] games" forever until the next full sync happened to
       overwrite it. Renaming the WRITE site only stops the collision going
       forward; a save already on disk needs this one-time rescue: recover
       the map into `.kickoffs` if nothing has ingested one already, then
       clear `.games` so the count reads as "not synced" instead of an
       object until the next real sync fills it in. */
    var wmKey;
    for (wmKey in S.weekMeta) {
      if (!Object.prototype.hasOwnProperty.call(S.weekMeta, wmKey)) continue;
      var wm = S.weekMeta[wmKey];
      if (wm && wm.games !== undefined && typeof wm.games !== 'number') {
        if (!wm.kickoffs) wm.kickoffs = wm.games;
        /* `.games` is a display-only counter (never read for scoring), so a
           reconstructed count is fine here: every entry in the kickoff map
           is one team, and a normal game has two, so half the entry count
           is the game count doSync would have written. Better than leaving
           the sync-status line reading "undefined games" once the corrupted
           value is gone. */
        var teamCount = 0, tk;
        for (tk in wm.kickoffs) {
          if (Object.prototype.hasOwnProperty.call(wm.kickoffs, tk)) teamCount++;
        }
        wm.games = Math.round(teamCount / 2);
      }
    }
    /* migration: fill in settings added after this save was written */
    var d = defaults(seed), k;
    if (!S.settings) S.settings = d;
    for (k in d) {
      if (Object.prototype.hasOwnProperty.call(d, k) && S.settings[k] === undefined) {
        S.settings[k] = d[k];
      }
    }
    /* v10.1 (2026-11-30): ESPN's 'WSH' never matched the league's 'WAS', so a
       rostered Washington D/ST got no line from any sync — and a week already
       stored "synced, final" is never fetched again. Once per save, reopen the
       current week so the closing sync re-reads it with the fixed abbreviation
       (earlier weeks: Data tab -> Sync week). */
    if (!S.settings.abbrFix1) {
      S.settings.abbrFix1 = 1;
      var cwm = S.weekMeta && S.weekMeta[String(S.settings.currentWeek || 0)];
      if (cwm && cwm.synced) cwm.synced = false;
    }
    /* v4.7: nothing to configure any more — the scoring rules are fixed at
       load and cannot be changed at runtime, which is what makes score()'s
       memo safe. A stale `individualReturnTD` key on an old save is inert. */
    return S;
  }
  function get() { return S; }
  function save() {
    bumpGen();   /* rosters may have changed — see playerById */
    return persist();
  }
  /* ---- saveSoon(): a write nothing is waiting on (2026-09-23 speed pass) --
   * Opening a tab used to call save() just to remember which tab was open
   * (settings.lastTab). save() is a SYNCHRONOUS bridge call that serialises
   * the main state and fsyncs it to flash on the renderer's thread, so every
   * tab tap paid a disk flush before the new tab could paint — and every
   * tenth tap also paid autoBackup()'s full ~1.3 MB snapshot. Worse, save()
   * bumps the store generation, which is the key every downstream memo
   * (free agents, ROS rates, defence profiles, schedule badges) checks, so
   * each tap also threw away all of that work and the next tab recomputed it
   * from scratch. Measured in throttled Chromium: one full save per tap.
   *
   * saveSoon() persists the same state, later, coalesced, WITHOUT bumping the
   * generation (it is only for writes that change no roster, lineup or
   * score). Nothing is lost on the way out: ui.js's __appPause (which the
   * Java shell calls from onPause, before Android may kill the process)
   * calls flush(), and any ordinary save() in between writes it anyway. */
  var SOON_MS = 1500, soonTimer = null;
  function saveSoon() {
    if (soonTimer !== null) return;
    soonTimer = setTimeout(function () { soonTimer = null; persist(); }, SOON_MS);
  }
  function flush() {
    var ok = true;
    if (soonTimer !== null) ok = persist();
    /* and the live poll's deferred archive write (see markArchiveLazy) — this
       runs from __appPause, the last moment Android guarantees us */
    if (archLazy && S) {
      clearLazy();
      if (!writeKey(ARCHIVE_KEY, { book: S.book, stats: S.stats })) { markArchive(); ok = false; }
    }
    return ok;
  }
  /* `live`: a quiet in-progress sync's save (saveLive). It is not an EDIT, so
     it does not count toward the every-tenth-edit snapshot below — an hour of
     45-second polling used to take ~8 full snapshots and rotate every older
     one out of the 8 kept (full test 2026-09-24). */
  /* Whether the most recent write actually landed. A lineup edit reads it so a
     failed write (full storage) is said out loud instead of looking saved and
     quietly vanishing at the next restart (2026-09-27). */
  var lastSaveOk = true;
  function persist(live) {
    if (soonTimer !== null) { clearTimeout(soonTimer); soonTimer = null; }
    S.settings.savedAt = nowISO();
    if (!live) S.settings.saveCount = (S.settings.saveCount || 0) + 1;
    var ok = rawSave(S);
    lastSaveOk = ok;
    /* Every tenth edit, drop a snapshot into the invisible auto-backup store.
     * The phone is the only place this data exists; a corrupt save or a bad
     * import would otherwise take the season with it. Silent — it must never
     * interrupt what the user is doing, and (since v4.2) it never shows up in
     * Downloads either — see NativeBridge.backupAuto. */
    if (ok && !live && S.settings.saveCount % 10 === 0) autoBackup(false);
    return ok;
  }
  /* The save for a quiet live-poll sync of a week still in progress: same
     write of the main state, not counted as an edit (see persist). */
  function saveLive() {
    bumpGen();
    return persist(true);
  }
  function autoBackup(force) {
    try {
      if (!(root.Native && root.Native.backupAuto)) return false;
      /* The whole state object — teams, lineups, every week's matchups and
       * stat lines, transactions, settings — so a restore is never partial. */
      var ok = root.Native.backupAuto(JSON.stringify(S));
      /* The timestamp is recorded in memory and rides out on the NEXT ordinary
         save. It used to call rawSave() right here, so every auto-backup was
         two full serialisations and two writes back to back — the snapshot,
         then the whole state again, to store one date string. */
      if (ok) S.settings.autoBackupAt = nowISO();
      return ok;
    } catch (e) { return false; }
  }

  /* --- slots ------------------------------------------------------- */
  /* Turns ['QB','RB','RB',...] into unique keys QB, RB1, RB2, WR1..3, TE, FLEX, K, DEF */
  function slotKeys() {
    var raw = S.league.slots, counts = {}, i, out = [];
    for (i = 0; i < raw.length; i++) counts[raw[i]] = (counts[raw[i]] || 0) + 1;
    var seen = {};
    for (i = 0; i < raw.length; i++) {
      var p = raw[i];
      if (counts[p] === 1) { out.push({ key: p, pos: p, label: p }); }
      else { seen[p] = (seen[p] || 0) + 1; out.push({ key: p + seen[p], pos: p, label: p + seen[p] }); }
    }
    return out;
  }
  /* A week that is over: its lineup is history, so players the team has since
     dropped belong in its drop-downs (Tj, 2026-10-22b). */
  function isHistorical(week) {
    var w = Number(week);
    return weekIsScored(w) || w < (Number(S.settings.currentWeek) || 1);
  }
  function eligible(teamId, slotPos, week) {
    var t = team(teamId); if (!t) return [];
    var ok = slotPos === 'FLEX' ? S.league.flexEligible : [slotPos];
    var out = t.players.filter(function (p) { return ok.indexOf(p.pos) >= 0; });
    if (week && isHistorical(week) && S.released) {
      S.released.forEach(function (r) {
        if (r.teamId === teamId && r.player && ok.indexOf(r.player.pos) >= 0) out.push(r.player);
      });
    }
    return out;
  }
  /* Players dropped BEFORE v9.1 were erased outright: only the 'drop'
     transaction (name, pos, team, week) survived. Rebuild a released-player
     record from each so history can be restored. NFL team comes from the
     league book (every player ESPN ever reported); stats and points then
     resolve by name like any other player. Idempotent. */
  function backfillReleased() {
    if (!S.released) S.released = [];
    var added = 0, tx = S.transactions || [], i, j;
    for (i = tx.length - 1; i >= 0; i--) {
      var x = tx[i]; if (!x || x.type !== 'drop' || !x.player) continue;
      var tm = null;
      for (j = 0; j < S.teams.length; j++) if (S.teams[j].name === x.team) tm = S.teams[j];
      if (!tm) continue;
      var key = root.Names ? root.Names.canon(x.player) : x.player.toLowerCase();
      var have = false;
      tm.players.forEach(function (p) { if ((root.Names ? root.Names.canon(p.name) : p.name.toLowerCase()) === key) have = true; });
      S.released.forEach(function (r) {
        if (r.teamId === tm.id && (root.Names ? root.Names.canon(r.player.name) : r.player.name.toLowerCase()) === key) have = true;
      });
      if (have) continue;
      var nfl = '', w, row;
      for (w in S.book) {
        row = (root.Names && root.Names.hit) ? root.Names.hit(S.book[w], x.player) : null;
        if (row && row.t) nfl = row.t;
      }
      S.released.push({ teamId: tm.id, from: Number(x.week) || 1, restored: true,
        player: { id: nextPid(), name: x.player, pos: x.pos, nfl: nfl,
                  bye: nfl ? (S.byes[nfl] || 0) : 0, espnId: '' } });
      added++;
    }
    if (added) save();
    return added;
  }

  /* --- teams / rosters --------------------------------------------- */
  function team(id) {
    for (var i = 0; i < S.teams.length; i++) if (S.teams[i].id === id) return S.teams[i];
    return null;
  }
  function allPlayers() {
    var out = [], i, j;
    for (i = 0; i < S.teams.length; i++)
      for (j = 0; j < S.teams[i].players.length; j++)
        out.push({ team: S.teams[i], player: S.teams[i].players[j] });
    return out;
  }
  /* playerById used to call allPlayers() — which allocates ~170 wrapper
     objects — and then linear-scan it. teamWeekPoints() calls it once per slot
     and lineFor() three times per slot, so ONE team-week costs ~1,700
     allocations; the League tab, which runs teamWeekPoints ~560 times, cost
     close to a million. It is now an index rebuilt only when the rosters
     actually change. Every mutating path calls save(), so bumping the
     generation there catches all of them. */
  var _pidIndex = null, _pidGen = -1, _gen = 0;
  function playerById(pid) {
    if (_pidIndex === null || _pidGen !== _gen) {
      _pidIndex = {};
      var a = allPlayers(), i;
      for (i = 0; i < a.length; i++) _pidIndex[a[i].player.id] = a[i];
      /* released players resolve too, so past weeks keep their points; a
         current roster entry always wins */
      var rel = S.released || [];
      for (i = 0; i < rel.length; i++) {
        var rp = rel[i].player;
        if (rp && !_pidIndex[rp.id]) _pidIndex[rp.id] = { team: team(rel[i].teamId), player: rp, released: true };
      }
      _pidGen = _gen;
    }
    var hit = _pidIndex[pid];
    return hit ? hit : null;
  }
  function bumpGen() { _gen++; }
  /* A dropped player's id must never be handed to somebody else: S.stats is
     keyed by pid and is NOT cleaned on a drop, so a reused id inherits the old
     man's scored weeks and silently corrupts standings, recaps and bench
     regret. The high-water mark is therefore persisted rather than derived
     from who happens to be on a roster right now. */
  function nextPid() {
    var max = 0;
    allPlayers().forEach(function (x) {
      var m = /^p(\d+)$/.exec(x.player.id); if (m && +m[1] > max) max = +m[1];
    });
    if (S.settings && typeof S.settings.pidHigh === 'number' && S.settings.pidHigh > max) {
      max = S.settings.pidHigh;
    }
    if (S.settings) S.settings.pidHigh = max + 1;
    return 'p' + String(max + 1);
  }
  function addPlayer(teamId, obj) {
    var t = team(teamId); if (!t) return null;
    var p = { id: nextPid(), name: obj.name, pos: obj.pos, nfl: obj.nfl || '',
              bye: obj.bye || (S.byes[obj.nfl] || 0), espnId: obj.espnId || '' };
    t.players.push(p);
    S.transactions.unshift({ at: nowISO(), type: 'add', team: t.name, player: p.name,
                             pos: p.pos, week: S.settings.currentWeek });
    save(); return p;
  }
  /* A drop is HISTORY-SAFE (Tj, 2026-10-22: "if I remove players from my team
   * it removes them from the team for prior weeks and deducts the points they
   * made. If a week is already final, those players are locked in and their
   * points stay"). The old version stripped the man from EVERY stored lineup
   * and he vanished from the roster, so playerById could no longer resolve him
   * and every past week he started in lost his points. Now:
   *  - the drop takes effect from `effectiveWeek` forward: this week, or next
   *    week when this one is already final;
   *  - lineups for earlier weeks (and this week, if the man has already played
   *    or kicked off) keep him;
   *  - he is parked in S.released so playerById still resolves him for those
   *    weeks. test_history.js. */
  function effectiveWeek() {
    var w = Number(S.settings.currentWeek) || 1;
    return weekIsScored(w) ? w + 1 : w;
  }
  function removePlayer(teamId, pid) {
    var t = team(teamId); if (!t) return false;
    var i, gone = null;
    for (i = 0; i < t.players.length; i++) if (t.players[i].id === pid) { gone = t.players[i]; break; }
    if (!gone) return false;
    var eff = effectiveWeek(), cur = Number(S.settings.currentWeek) || 1;
    /* decide which weeks keep him BEFORE he leaves the roster (isLocked
       resolves him through playerById) */
    var keepWeek = {};
    for (var w in S.lineups) {
      if (!Object.prototype.hasOwnProperty.call(S.lineups, w)) continue;
      var wn = Number(w);
      if (wn < eff || (wn === cur && isLocked(wn, pid))) keepWeek[w] = true;
    }
    t.players.splice(i, 1);
    if (!S.released) S.released = [];
    S.released.push({ teamId: teamId, player: gone, from: eff });
    /* pull him out of the lineups that are still open so nothing dangles */
    for (var w2 in S.lineups) {
      if (!Object.prototype.hasOwnProperty.call(S.lineups, w2) || keepWeek[w2]) continue;
      var L = S.lineups[w2][teamId]; if (!L) continue;
      for (var k in L) {
        if (L[k] !== pid) continue;
        delete L[k];
        /* and forget that the slot was hand-picked, or auto-fill would keep
           leaving it empty out of respect for a player who is gone */
        if (S.lineupManual && S.lineupManual[w2] && S.lineupManual[w2][teamId]) {
          delete S.lineupManual[w2][teamId][k];
        }
      }
    }
    S.transactions.unshift({ at: nowISO(), type: 'drop', team: t.name, player: gone.name,
                             pos: gone.pos, week: S.settings.currentWeek });
    save(); return true;
  }

  /* --- lineups ------------------------------------------------------ */
  function getLineup(week, teamId) {
    var w = String(week);
    if (!S.lineups[w]) S.lineups[w] = {};
    if (!S.lineups[w][teamId]) S.lineups[w][teamId] = {};
    return S.lineups[w][teamId];
  }
  /* Which slots Tj set himself. Auto-fill may create and update slots it owns,
   * and must never touch one of these — that is the whole contract that makes
   * an auto-defaulted lineup safe to leave switched on. */
  function manualMap(week, teamId) {
    var w = String(week);
    if (!S.lineupManual) S.lineupManual = {};
    if (!S.lineupManual[w]) S.lineupManual[w] = {};
    if (!S.lineupManual[w][teamId]) S.lineupManual[w][teamId] = {};
    return S.lineupManual[w][teamId];
  }
  /* THE WHOLE LINEUP IS HIS THE MOMENT HE TOUCHES ANY OF IT (Tj, 2026-09-27:
   * "if I adjust my weekly lineup or my opponent's weekly lineup, it saves
   * it. I think I changed it then closed the app and when I went back to the
   * app it defaulted back to a different lineup. Every time I alter any part
   * of my lineup it should auto save and persist even after app restart.")
   *
   * The edit itself always reached disk — setSlot saves synchronously, and
   * test_locks.js has proved a single slot survives a restart since v4.7. What
   * did NOT survive was the REST of the lineup. Only the one slot he changed
   * was marked his; the other nine stayed "auto", and autoFillWeek re-derives
   * every auto slot from scratch on each boot (and after every sync, and
   * every live poll). A projection refresh or an injury update between
   * closing and reopening the app, and those nine re-picked themselves —
   * worse, bestLineup does not know which players he placed by hand, so an
   * auto slot whose new favourite was already sitting in one of his slots
   * was not re-picked but EMPTIED (applyAuto's `taken` check). Choosing
   * "— empty —" also un-marked the slot, so boot quietly refilled it, and
   * "Copy wk N-1" marked nothing at all, so the copied lineup was auto-filled
   * straight back over on the next start.
   *
   * So a hand edit now pins every slot of that team's lineup for that week —
   * filled or deliberately empty — exactly as he is looking at it. Auto-fill
   * never touches a pinned slot; "Reset to auto" / "Re-default" (clearManual)
   * hand the lineup back. Dropping a player still un-pins just his old slot
   * (dropPlayer) so the gap can be refilled. test_lineupsave.js. */
  function pinLineup(week, teamId) {
    var M = manualMap(week, teamId), keys = slotKeys(), i;
    for (i = 0; i < keys.length; i++) M[keys[i].key] = 1;
    return M;
  }
  function setSlot(week, teamId, slotKey, pid, manual) {
    var L = getLineup(week, teamId), M = manualMap(week, teamId);
    /* a player can only occupy one slot */
    for (var k in L) {
      if (L[k] === pid && k !== slotKey) { delete L[k]; if (!manual) delete M[k]; }
    }
    if (pid) L[slotKey] = pid; else delete L[slotKey];
    if (manual) pinLineup(week, teamId);
    save(); return L;
  }
  function isManual(week, teamId, slotKey) { return !!manualMap(week, teamId)[slotKey]; }
  function clearManual(week, teamId) {
    var w = String(week);
    if (S.lineupManual && S.lineupManual[w]) delete S.lineupManual[w][teamId];
    save();
  }
  /* --- KICKOFF LOCKS (v4.7) -------------------------------------------
   * THE BUG THIS EXISTS TO STOP. autoLineup ranks a roster on PROJECTIONS and
   * has no concept of time, so a player who had already played and banked 33
   * real points was compared on his 6.2 preseason number and lost his slot to
   * somebody who had not kicked off yet. applyAuto then overwrote him, because
   * the only thing it protected was a slot set by hand — and a slot the app
   * filled itself is not one of those.
   *
   * That was not a rare path. autoFillWeek runs on boot, on every week change,
   * and after EVERY sync including the quiet 45-second live poll, for all ten
   * teams. So it fired repeatedly, on its own, all Sunday afternoon, and the
   * team total silently dropped by whatever the benched player had scored —
   * carrying the live matchup, the head-to-head result, the weekly most-points
   * book and the season points title with it.
   *
   * Real lock semantics, both directions: once a player's game has started he
   * can neither be REMOVED from a slot nor ADDED to one.
   *
   * A MANUAL edit is still allowed through — deliberately. This app mirrors a
   * league actually run on RTSports, so Tj sometimes has to correct a slot
   * after the fact to match what RTSports really had. The lock binds the
   * AUTOMATION, which is the thing that was silently wrong; his own hands are
   * his business, and the UI marks the slot so he can see what he is doing. */
  function gameStarted(week, player) {
    if (!player || !player.nfl) return false;
    var m = S.weekMeta[String(week)];
    /* weekMeta[week].kickoffs — schedule.js's per-NFL-team kickoff map. NOT
       `.games`: that key belongs to doSync's plain game COUNT, and the two
       used to collide on the same field (see schedule.js's ingest()). */
    var g = (m && m.kickoffs) ? m.kickoffs[String(player.nfl).toUpperCase()] : null;
    if (!g) return false;                       /* no schedule stored: never guess */
    if (g.state && g.state !== 'pre') return true;
    var t = Date.parse(g.kick);                 /* 'pre' but the clock has passed */
    return isFinite(t) && t <= Date.now();
  }
  /* Locked = he has produced stats, or his game has started. The stat line is
     checked first because it is the one signal that cannot be wrong: if the
     feed gave him a line, he played. */
  function isLocked(week, pid) {
    if (!pid) return false;
    var l = lineFor(week, pid);
    if (l && l.played) return true;
    var rec = playerById(pid);
    return gameStarted(week, rec ? rec.player : null);
  }
  /* slotKey -> true, for the UI's padlock. */
  function lockedSlots(week, teamId) {
    var L = getLineup(week, teamId), out = {}, k;
    for (k in L) {
      if (Object.prototype.hasOwnProperty.call(L, k) && isLocked(week, L[k])) out[k] = true;
    }
    return out;
  }

  /* Write an auto-generated lineup in, leaving every hand-picked slot alone —
     and every slot whose player has already kicked off.
     Returns how many slots it actually changed. */
  /* `deferSave`: the caller is filling several teams in one pass and will
     call save() ONCE afterwards (ui.js autoFillWeek). Without it a boot that
     re-defaulted all ten lineups did ten back-to-back synchronous disk
     writes before the first screen could paint (2026-09-23 speed pass). */
  function applyAuto(week, teamId, slots, deferSave) {
    var L = getLineup(week, teamId), M = manualMap(week, teamId);
    var keys = slotKeys(), i, changed = 0, taken = {};
    for (i = 0; i < keys.length; i++) {
      var k = keys[i].key;
      /* manual picks AND started players hold their player: neither can be
         moved, so the man in the slot is unavailable to every other slot */
      if (L[k] && (M[k] || isLocked(week, L[k]))) taken[L[k]] = 1;
    }
    for (i = 0; i < keys.length; i++) {
      var key = keys[i].key;
      if (M[key]) continue;                    /* his choice, not ours */
      if (L[key] && isLocked(week, L[key])) continue;   /* kicked off — untouchable */
      var want = slots[key] || null;
      if (want && taken[want]) want = null;    /* already held by another slot */
      if (want && isLocked(week, want)) want = null;    /* cannot start him now */
      if ((L[key] || null) === want) { if (want) taken[want] = 1; continue; }
      if (want) { L[key] = want; taken[want] = 1; } else delete L[key];
      changed++;
    }
    if (changed && !deferSave) save();
    return changed;
  }
  /* Copy last week's lineup forward — the single most-used convenience.
   * A copy is his edit like any other, so it pins (see pinLineup): it used to
   * mark nothing, and the next boot's auto-fill put the default straight back.
   * It is also an exact copy now — slots empty last week are emptied here —
   * because copying only the filled ones could leave one player in two slots
   * (last week's FLEX on top of this week's WR1). Players no longer on the
   * roster are skipped, and a slot whose player has already kicked off this
   * week keeps him, the same way auto-fill leaves a started slot alone. */
  function copyLineup(fromWeek, toWeek, teamId) {
    var src = getLineup(fromWeek, teamId), dst = getLineup(toWeek, teamId);
    var t = team(teamId), onRoster = {}, keys = slotKeys(), taken = {}, i, k;
    if (t) for (i = 0; i < t.players.length; i++) onRoster[t.players[i].id] = 1;
    for (i = 0; i < keys.length; i++) {
      k = keys[i].key;
      if (dst[k] && isLocked(toWeek, dst[k])) taken[dst[k]] = 1;
    }
    for (i = 0; i < keys.length; i++) {
      k = keys[i].key;
      if (dst[k] && isLocked(toWeek, dst[k])) continue;
      var want = src[k] || null;
      if (want && (!onRoster[want] || taken[want])) want = null;
      if (want) { dst[k] = want; taken[want] = 1; } else delete dst[k];
    }
    pinLineup(toWeek, teamId);
    save(); return dst;
  }

  /* --- matchups ----------------------------------------------------- */
  function getMatchups(week) {
    var w = String(week); if (!S.matchups[w]) S.matchups[w] = [];
    return S.matchups[w];
  }
  function setMatchups(week, pairs) { S.matchups[String(week)] = pairs; save(); }
  function addMatchup(week, a, b) {
    var m = getMatchups(week);
    /* a team appears at most once per week */
    for (var i = m.length - 1; i >= 0; i--)
      if (m[i][0] === a || m[i][1] === a || m[i][0] === b || m[i][1] === b) m.splice(i, 1);
    m.push([a, b]); save(); return m;
  }

  /* --- stats -------------------------------------------------------- */
  /* NOT markArchive() here (found in the 2026-09-15e sweep) — getStats is
   * reached from plain READS (lineFor -> playerPoints -> teamWeekPoints ->
   * standings/seasonTotals, and the Live tab's matchup card), not just from
   * writers, and this file's own header above states the archive split's
   * whole contract: "Every path that changes a scored week... calls
   * markArchive()." Lazily allocating an EMPTY bucket for a week nobody has
   * synced yet is not a change. Before this fix, simply opening the Live tab
   * for an unsynced week (the common case right after boot, before any sync
   * has run) silently dirtied the archive, so the NEXT unrelated save (one
   * lineup dropdown) paid the full ~1.9MB archive write the split exists to
   * avoid, instead of the ~25KB main-file-only write. Real writers
   * (setLine, setBook below) already call markArchive() themselves — this
   * never depended on the lazy-init doing it too. */
  function getStats(week) {
    var w = String(week);
    if (!S.stats[w]) { S.stats[w] = {}; }
    return S.stats[w];
  }
  function setLine(week, pid, line) { getStats(week)[pid] = line; markArchive(); }
  /* A hand adjustment to one stat line — the Live tab's player card. The line
     lives in the ARCHIVE file, so the write must mark it: the card used to set
     line.manualAdj and call save(), which wrote only the main file, and on a
     finished week (no later sync to mark the archive) the adjustment was gone
     at the next cold start (full test 2026-09-24, test_retention.js). */
  function setAdj(week, pid, pts) {
    var l = lineFor(week, pid);
    if (!l) return false;
    l.manualAdj = Number(pts) || 0;
    markArchive();
    return save();
  }
  function lineFor(week, pid) {
    var st = getStats(week);
    return st[pid] ? st[pid] : null;
  }

  /* --- byes ---------------------------------------------------------
   * ONE ANSWER, because there were three. Alerts.java falls back to the
   * league's bye table when a player's own `bye` is 0; teamWeekPoints and
   * recommend.js read `p.bye` alone. A player added mid-season without a bye
   * therefore scored normally in the app and was flagged by the notification —
   * two parts of the same app disagreeing about whether he plays. */
  function isOnBye(player, week) {
    if (!player) return false;
    var b = Number(player.bye);
    if (!b && S.byes && player.nfl) b = Number(S.byes[String(player.nfl).toUpperCase()]) || 0;
    return !!b && b === Number(week);
  }

  /* --- scoring roll-ups --------------------------------------------- */
  function playerPoints(week, pid) {
    var l = lineFor(week, pid);
    if (l) return root.Scoring.score(l).total;
    var b = bookPointsFor(week, pid);
    return b === null ? 0 : b;
  }
  /* A player in a finished week's lineup with no stat line of his own (he was
     dropped before v9.1 and his line went with him, or he was added later)
     still scored: the league book holds this league's points for every player
     ESPN reported that week. Only for finished weeks, so a live week never
     borrows a half-played number. */
  function bookRowFor(week, pid) {
    if (!isHistorical(week)) return null;
    var rec = playerById(pid), p = rec ? rec.player : null; if (!p) return null;
    var bw = bookWeek(week);
    var row = p.pos === 'DEF' ? bw['DEF:' + String(p.nfl || '').toUpperCase()]
              : ((root.Names && root.Names.hit) ? root.Names.hit(bw, p.name) : bw[p.name]);
    return row || null;
  }
  function bookPointsFor(week, pid) {
    var row = bookRowFor(week, pid);
    return row ? (Number(row.p) || 0) : null;
  }
  /* Points for a team in a week, counting ONLY the players in starting slots.
   * A blank slot or a bye-week starter scores 0, per the rules. */
  function teamWeekPoints(week, teamId) {
    var L = getLineup(week, teamId), keys = slotKeys(), i, total = 0, detail = [];
    for (i = 0; i < keys.length; i++) {
      var pid = L[keys[i].key], pts = 0, p = null, onBye = false;
      if (pid) {
        var rec = playerById(pid);
        p = rec ? rec.player : null;
        if (isOnBye(p, week)) onBye = true;
        pts = onBye ? 0 : playerPoints(week, pid);
      }
      total += pts;
      detail.push({ slot: keys[i].label, pid: pid || null, player: p,
                    pts: Math.round(pts * 100) / 100, onBye: onBye,
                    played: !!(pid && ((lineFor(week, pid) && lineFor(week, pid).played) || (!lineFor(week, pid) && bookRowFor(week, pid)))) });
    }
    return { total: Math.round(total * 100) / 100, detail: detail };
  }
  /* --- manual weekly scores -------------------------------------------
   * Tj enters a full starting lineup for his own team every week, but for
   * an opponent he does not manage in this app the lineup grind is not worth
   * it — he reads one number off the league site instead. This is that
   * number: a per-team, per-week override that stands in for the
   * lineup-computed total wherever one is not being tracked. */
  function getManualScore(week, teamId) {
    var wk = S.manualScores[String(week)];
    return (wk && Object.prototype.hasOwnProperty.call(wk, teamId)) ? wk[teamId] : null;
  }
  function setManualScore(week, teamId, pts) {
    var w = String(week);
    if (!S.manualScores[w]) S.manualScores[w] = {};
    if (pts === null || pts === '' || pts === undefined || isNaN(Number(pts))) {
      delete S.manualScores[w][teamId];
    } else {
      S.manualScores[w][teamId] = Math.round(Number(pts) * 100) / 100;
    }
    save();
  }
  /* The one function standings, win/loss and the live matchup card should
   * all read a team's weekly score through: a manual entry wins when one is
   * on file, otherwise it falls back to the computed lineup total — so
   * entering (or clearing) one number updates every one of those places at
   * once, with nothing else to keep in sync by hand. */
  function teamWeekScore(week, teamId) {
    var m = getManualScore(week, teamId);
    if (m !== null) return { total: m, manual: true, detail: [] };
    var r = teamWeekPoints(week, teamId);
    r.manual = false;
    return r;
  }
  /* --- inferred lineups for untracked teams -----------------------------
   * Tj tracks a real, hand-set lineup only for his own team and that week's
   * opponent (see setSlot above); every other team in the league is scored
   * by a single manual number read off the league site (getManualScore).
   * This works backward from that number: which combination of the team's
   * OWN roster, at this week's real per-player points, sums to it.
   *
   * Slot-constrained backtracking, one slot at a time in `slotKeys()`
   * order. Results are deduplicated by the underlying SET of players, not
   * by which interchangeable slot label (WR1 vs WR2 vs FLEX-when-WR) each
   * one landed in — swapping two same-position players never changes the
   * total, so that is not a real ambiguity, only a labeling one.
   *
   * Stress-tested against 30 realistic team-weeks (3 seeds x all 10 teams,
   * fabricated but scoring-engine-real stat lines, ~20% bye rate): 29/30
   * landed on exactly one possible lineup, 1/30 was genuinely ambiguous
   * (2 valid combinations), 0 failed to find the real one at all. A single
   * combination is trusted; anything else is reported as such rather than
   * guessed — see confidence below. */
  var INFER_MAXNODES = 300000, INFER_MAXSETS = 2000, INFER_EPS = 0.05;
  function inferLineup(week, teamId) {
    var target = getManualScore(week, teamId);
    if (target === null) return { ok: false, reason: 'no-score' };
    var t = team(teamId);
    if (!t || !t.players.length) return { ok: false, reason: 'no-roster' };
    var keys = slotKeys();
    var flexOK = S.league.flexEligible || ['RB', 'WR', 'TE'];
    var players = t.players.map(function (p) {
      var pts = isOnBye(p, week) ? 0 : playerPoints(week, p.id);
      return { id: p.id, pos: p.pos, pts: Math.round(pts * 100) / 100 };
    });
    var used = {}, sets = [], seen = {}, nodes = 0, capped = false;
    function eligibleIdx(slotPos) {
      var ok = slotPos === 'FLEX' ? flexOK : [slotPos], out = [], j;
      for (j = 0; j < players.length; j++) {
        if (!used[players[j].id] && ok.indexOf(players[j].pos) >= 0) out.push(j);
      }
      return out;
    }
    function rec(slotIdx, running, chosenIds) {
      if (capped || sets.length >= INFER_MAXSETS) return;
      nodes++;
      if (nodes > INFER_MAXNODES) { capped = true; return; }
      if (slotIdx === keys.length) {
        if (Math.abs(running - target) <= INFER_EPS) {
          var key = chosenIds.slice().sort().join(',');
          if (!seen[key]) { seen[key] = true; sets.push(chosenIds.slice()); }
        }
        return;
      }
      var cand = eligibleIdx(keys[slotIdx].pos), ci;
      for (ci = 0; ci < cand.length; ci++) {
        var p = players[cand[ci]];
        used[p.id] = 1; chosenIds.push(p.id);
        rec(slotIdx + 1, running + p.pts, chosenIds);
        chosenIds.pop(); delete used[p.id];
        if (capped || sets.length >= INFER_MAXSETS) return;
      }
    }
    rec(0, 0, []);
    if (capped) return { ok: false, reason: 'too-complex', target: target };
    if (!sets.length) return { ok: false, reason: 'no-match', target: target };
    if (sets.length === 1) {
      var slotMap = {}, si;
      for (si = 0; si < keys.length; si++) slotMap[keys[si].key] = sets[0][si];
      return { ok: true, confidence: 'unique', target: target, slots: slotMap };
    }
    /* genuinely ambiguous: report it rather than pick one and imply we know */
    return { ok: true, confidence: 'ambiguous', target: target, sets: sets };
  }
  function seasonTotals(throughWeek) {
    var last = throughWeek || S.league.regularSeasonWeeks;
    var out = {}, i, w;
    for (i = 0; i < S.teams.length; i++) out[S.teams[i].id] = { pts: 0, w: 0, l: 0, t: 0, weeks: {} };
    for (w = 1; w <= last; w++) {
      var mus = getMatchups(w), got = {};
      for (i = 0; i < S.teams.length; i++) {
        var tid = S.teams[i].id, r = teamWeekScore(w, tid);
        got[tid] = r.total;
        out[tid].pts += r.total; out[tid].weeks[w] = r.total;
      }
      for (i = 0; i < mus.length; i++) {
        var a = mus[i][0], b = mus[i][1];
        if (!out[a] || !out[b]) continue;
        if (!weekIsScored(w)) continue;
        if (got[a] > got[b]) { out[a].w++; out[b].l++; }
        else if (got[b] > got[a]) { out[b].w++; out[a].l++; }
        else { out[a].t++; out[b].t++; }
      }
    }
    for (i = 0; i < S.teams.length; i++) out[S.teams[i].id].pts = Math.round(out[S.teams[i].id].pts * 100) / 100;
    return out;
  }
  function weekIsScored(week) {
    var m = S.weekMeta[String(week)];
    return !!(m && m.synced && m.allFinal);
  }
  function standings(throughWeek) {
    var t = seasonTotals(throughWeek), rows = [], i;
    for (i = 0; i < S.teams.length; i++) {
      var id = S.teams[i].id;
      rows.push({ id: id, name: S.teams[i].name, pts: t[id].pts, w: t[id].w, l: t[id].l, t: t[id].t });
    }
    /* WIN PERCENTAGE, not raw wins. Every team plays every week, so these are
       the same number — right up until a week's matchups were never entered
       for one pair, at which point two teams have played a different number of
       games and sorting on wins alone silently ranks the team with fewer
       losses below the team with more. Ties broken on points, which is also
       the league's own tiebreak (there is a points title with money on it). */
    rows.sort(function (x, y) {
      var gx = x.w + x.l + x.t, gy = y.w + y.l + y.t;
      var px = gx ? (x.w + x.t / 2) / gx : 0;
      var py = gy ? (y.w + y.t / 2) / gy : 0;
      if (py !== px) return py - px;
      if (y.w !== x.w) return y.w - x.w;
      return y.pts - x.pts;
    });
    for (i = 0; i < rows.length; i++) rows[i].rankWL = i + 1;
    var byPts = rows.slice().sort(function (x, y) { return y.pts - x.pts; });
    for (i = 0; i < byPts.length; i++) byPts[i].rankPts = i + 1;
    return { byRecord: rows, byPoints: byPts };
  }

  /* --- backup ------------------------------------------------------- */
  /* THE API KEY NEVER LEAVES IN A BACKUP (v4.7).
   *
   * This serialised the whole state, aiKey and all, and the Export backup
   * button hands that straight to NativeBridge.export, which writes it to the
   * PUBLIC Downloads folder — readable by any app with media access, and the
   * one file you would move to a PC or send to somebody. A live
   * sk-ant-... key in cleartext, in Downloads, forever.
   *
   * Redacted here rather than at the button, so every future caller of
   * exportJSON is safe by construction. importJSON keeps whatever key is
   * already on the phone (see below), so a redacted backup restores cleanly
   * and the key simply is not part of what travels. */
  function exportJSON() {
    var keep = S.settings ? S.settings.aiKey : undefined;
    var out;
    try {
      if (S.settings) S.settings.aiKey = '';
      out = JSON.stringify(S, null, 1);
    } finally {
      if (S.settings) S.settings.aiKey = keep;
    }
    return out;
  }
  /* FULL CLONE BACKUP (Tj, 2026-10-22: "export and import full data backup of
   * all data in the app ... my tablet is weeks behind my phone"). exportJSON
   * is the season state; this wraps it with every other cache the app keeps
   * (game logs, player db, projections, usage, waivers, news, team analysis)
   * so a tablet restored from a phone export is indistinguishable from it.
   * importJSON accepts both shapes. The API key is never included. */
  var EXTRA_KEYS = ['fftracker_gamelog_v1', 'fftracker_playerdb_v1', 'fftracker_proj_v2',
                    'fftracker_seasonproj_v1', 'fftracker_news_v1', 'fftracker_ai_v1',
                    'fftracker_teamanalysis_v1', 'fftracker_usage_v1', 'fftracker_waivers_v1'];
  function rawGet(k) {
    try {
      if (root.Native && root.Native.load) return root.Native.load(k) || null;
      return root.localStorage.getItem(k);
    } catch (e) { return null; }
  }
  function rawSet(k, v) {
    try {
      if (root.Native && root.Native.save) root.Native.save(k, v);
      else root.localStorage.setItem(k, v);
      return true;
    } catch (e) { return false; }
  }
  function exportAll() {
    var extras = {}, i, v;
    for (i = 0; i < EXTRA_KEYS.length; i++) {
      v = rawGet(EXTRA_KEYS[i]);
      if (v) extras[EXTRA_KEYS[i]] = v;
    }
    return JSON.stringify({ fftBackup: 2, exportedAt: nowISO(), state: JSON.parse(exportJSON()),
                            extras: extras });
  }
  /* v3.7: this used to assign S = o and THEN call save(), which touches
     S.settings.savedAt — so a backup with no settings key threw a TypeError
     *after* the live season had already been replaced in memory. The catch
     reported failure while the damage was done. It also skipped init()'s
     settings migration, so an old backup came back missing keys added since.
     Validate everything first, migrate onto a copy, and only then swap. */
  function importJSON(txt) {
    var o = JSON.parse(txt), extras = null;
    if (o && typeof o === 'object' && o.fftBackup && o.state) { extras = o.extras || null; o = o.state; }
    if (!o || typeof o !== 'object') throw new Error('not a tracker backup');
    if (!o.teams || !o.teams.length) throw new Error('no teams in that file');
    var i;
    for (i = 0; i < o.teams.length; i++) {
      if (!o.teams[i] || !o.teams[i].id || !o.teams[i].players) {
        throw new Error('team ' + (i + 1) + ' is malformed');
      }
    }
    if (!o.league) throw new Error('no league settings in that file');
    /* fill in anything this build expects and that save is missing, on the
       CANDIDATE, so a half-migrated object is never the live one */
    if (!o.byes) o.byes = S.byes;
    if (!o.lineups) o.lineups = {};
    if (!o.lineupManual) o.lineupManual = {};
    if (!o.manualScores) o.manualScores = {};
    if (!o.stats) o.stats = {};
    if (!o.book) o.book = {};
    if (!o.weekMeta) o.weekMeta = {};
    if (!o.transactions) o.transactions = [];
    if (!o.released) o.released = [];
    if (!o.settings) o.settings = {};
    var cur = S.settings || {}, k;
    for (k in cur) {
      if (Object.prototype.hasOwnProperty.call(cur, k) && o.settings[k] === undefined) {
        o.settings[k] = cur[k];
      }
    }
    /* Backups no longer carry the API key (see exportJSON), so a restore must
       not wipe the one already on this phone. An empty key in the file means
       "not included", never "clear it". */
    if (!o.settings.aiKey && cur.aiKey) o.settings.aiKey = cur.aiKey;
    S = o; bumpGen(); markArchive(); save();
    /* the other caches come along only after the season itself validated */
    if (extras) for (k in extras) {
      if (Object.prototype.hasOwnProperty.call(extras, k) && EXTRA_KEYS.indexOf(k) >= 0 &&
          typeof extras[k] === 'string') rawSet(k, extras[k]);
    }
    return extras ? 'full' : true;
  }

  /* ---- LEAGUE SNAPSHOT IMPORT (Tj, 2026-10-29: lost his phone and every score
   * and roster; supplied the league site's ten Team Capsule pages + the season
   * schedule instead of re-typing them). tools/mkleaguesnap.py turns those
   * files into window.LEAGUE_SNAPSHOT (leaguesnap.js); this applies it.
   *
   * What it restores: team names, current rosters, the week-by-week schedule
   * (all 14 weeks), every played week's final score per team (as manual week
   * scores, so standings / W-L / points-for are exactly the league's), the
   * current week's real starting lineups, and each team's add/drop history -
   * dropped players are parked in S.released so the completed-week lineup
   * drop-downs offer them (v9.2). What it does NOT touch: settings, API key,
   * stat lines, the league book, weeks beyond the snapshot's current week.
   *
   * Team matching: the league site's names are close to, not equal to, the
   * app's ("Moe"/"Mo", "Tugboat/Eric"/"Tugdude", "Shea"/"My team"). Exact name
   * first, then the owner's own team (snap.me <-> league.me), then closest
   * spelling, one-to-one. The pairing is returned so the UI can show it and
   * the test pins it. Everything is built on a COPY and swapped in only when
   * it has all validated, like importJSON. */
  function snapNorm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
  function snapDist(a, b) {
    var m = a.length, n = b.length, i, j, prev = [], cur;
    for (j = 0; j <= n; j++) prev[j] = j;
    for (i = 1; i <= m; i++) {
      cur = [i];
      for (j = 1; j <= n; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1));
      }
      prev = cur;
    }
    return prev[n];
  }
  function snapSim(a, b) {
    a = snapNorm(a); b = snapNorm(b);
    if (!a || !b) return 0;
    var pre = 0; while (pre < a.length && pre < b.length && a.charAt(pre) === b.charAt(pre)) pre++;
    var lev = 1 - snapDist(a, b) / Math.max(a.length, b.length);
    return lev + pre / Math.max(a.length, b.length) + (a.indexOf(b) >= 0 || b.indexOf(a) >= 0 ? 0.5 : 0);
  }
  /* -> [{snap: <index into snapTeams>, team: <app team>, how}] or throws */
  function matchSnapshotTeams(snapTeams, teams, meId, meName) {
    if (snapTeams.length !== teams.length) {
      throw new Error('the snapshot has ' + snapTeams.length + ' teams but this app has ' + teams.length);
    }
    var out = [], usedS = {}, usedT = {}, i, j;
    function take(si, ti, how) { usedS[si] = 1; usedT[ti] = 1; out.push({ snap: si, team: teams[ti], how: how }); }
    for (i = 0; i < snapTeams.length; i++) for (j = 0; j < teams.length; j++) {
      if (!usedS[i] && !usedT[j] && snapNorm(snapTeams[i].name) === snapNorm(teams[j].name)) take(i, j, 'exact');
    }
    if (meName && meId) {
      for (i = 0; i < snapTeams.length; i++) if (!usedS[i] && snapNorm(snapTeams[i].name) === snapNorm(meName)) {
        for (j = 0; j < teams.length; j++) if (!usedT[j] && teams[j].id === meId) take(i, j, 'yours');
      }
    }
    var pairs = [];
    for (i = 0; i < snapTeams.length; i++) if (!usedS[i]) for (j = 0; j < teams.length; j++) if (!usedT[j]) {
      pairs.push({ i: i, j: j, s: snapSim(snapTeams[i].name, teams[j].name) });
    }
    pairs.sort(function (x, y) { return y.s - x.s; });
    for (var k = 0; k < pairs.length; k++) if (!usedS[pairs[k].i] && !usedT[pairs[k].j]) take(pairs[k].i, pairs[k].j, 'close');
    return out;
  }
  function applySnapshot(snap, opts) {
    opts = opts || {};
    if (!snap || !snap.teams || !snap.teams.length) throw new Error('not a league snapshot');
    var o = clone(S), Nm = root.Names, i, j, k, w;
    var canon = function (n) { return Nm && Nm.canon ? Nm.canon(n) : snapNorm(n); };
    var pairs = matchSnapshotTeams(snap.teams, o.teams, o.league.me, snap.me);
    if (opts.dryRun) return { ok: true, pairs: pairs.map(function (p) { return { from: p.team.name, to: snap.teams[p.snap].name, how: p.how }; }) };
    var idOf = {}, renamed = {};
    pairs.forEach(function (p) { idOf[snap.teams[p.snap].name] = p.team.id; renamed[p.team.name] = snap.teams[p.snap].name; });
    /* every player the app already knows about, so ids, projections and the
       stat lines keyed by them survive; a player who changed teams moves */
    var known = {};
    function keyOf(name, pos) { return canon(name) + '|' + pos; }
    o.teams.forEach(function (t) { t.players.forEach(function (p) { known[keyOf(p.name, p.pos)] = p; }); });
    (o.released || []).forEach(function (r) { if (r.player && !known[keyOf(r.player.name, r.player.pos)]) known[keyOf(r.player.name, r.player.pos)] = r.player; });
    var pool = null;
    function poolHit(name, pos) {
      if (pool === null) {
        pool = {};
        var db = root.PLAYERDB && root.PLAYERDB.players || [];
        for (var q = 0; q < db.length; q++) pool[canon(db[q].n) + '|' + db[q].p] = db[q];
      }
      return pool[keyOf(name, pos)] || null;
    }
    var maxPid = 0;
    function trackPid(p) { var m = /^p(\d+)$/.exec(p.id || ''); if (m && +m[1] > maxPid) maxPid = +m[1]; }
    o.teams.forEach(function (t) { t.players.forEach(trackPid); });
    (o.released || []).forEach(function (r) { if (r.player) trackPid(r.player); });
    if (o.settings && typeof o.settings.pidHigh === 'number' && o.settings.pidHigh > maxPid) maxPid = o.settings.pidHigh;
    function mk(row) {
      var hit = known[keyOf(row.name, row.pos)];
      if (hit) {
        if (row.nfl && hit.nfl !== row.nfl) { hit.nfl = row.nfl; hit.bye = row.bye || o.byes[row.nfl] || hit.bye; }
        return hit;
      }
      var pl = poolHit(row.name, row.pos);
      maxPid++;
      var p = { id: 'p' + maxPid, name: row.name, pos: row.pos, nfl: row.nfl || (pl && pl.t) || '',
                bye: row.bye || (pl && pl.b) || (o.byes[row.nfl] || 0), espnId: (pl && pl.e) || '' };
      known[keyOf(row.name, row.pos)] = p;
      return p;
    }
    /* names first, then rosters */
    pairs.forEach(function (p) {
      var t = p.team, sn = snap.teams[p.snap];
      p.old = t.name; t.name = sn.name; t.owner = sn.name;
    });
    (o.transactions || []).forEach(function (x) { if (renamed[x.team]) x.team = renamed[x.team]; });
    var rosterKeys = {};
    pairs.forEach(function (p) {
      var sn = snap.teams[p.snap]; p.team.players = [];
      sn.roster.forEach(function (row) {
        var pl = mk(row); p.team.players.push(pl); rosterKeys[keyOf(pl.name, pl.pos)] = p.team.id;
      });
    });
    /* add/drop history: transactions list, and every dropped player who is not
       on that team now goes to S.released so past weeks can still use him */
    if (!o.released) o.released = [];
    if (!o.transactions) o.transactions = [];
    var txHave = {}, relHave = {};
    o.transactions.forEach(function (x) { txHave[[x.team, x.type, x.player, x.week].join('|')] = 1; });
    o.released.forEach(function (r) { if (r.player) relHave[r.teamId + '|' + keyOf(r.player.name, r.player.pos)] = 1; });
    var newTx = [], relAdded = 0;
    pairs.forEach(function (p) {
      var sn = snap.teams[p.snap];
      sn.activity.forEach(function (a) {
        if (a.type === 'drop' && rosterKeys[keyOf(a.name, a.pos)] !== p.team.id) {
          var rk = p.team.id + '|' + keyOf(a.name, a.pos);
          if (!relHave[rk]) {
            relHave[rk] = 1; relAdded++;
            o.released.push({ teamId: p.team.id, from: a.week, restored: true,
                              player: mk({ name: a.name, pos: a.pos, nfl: a.nfl, bye: 0 }) });
          }
        }
        if (a.draft) return;
        var tk = [sn.name, a.type, a.name, a.week].join('|');
        if (txHave[tk]) return;
        txHave[tk] = 1;
        newTx.push({ at: a.at || nowISO(), type: a.type, team: sn.name, player: a.name, pos: a.pos,
                     week: a.week, imported: true });
      });
    });
    newTx.sort(function (x, y) { return x.at < y.at ? 1 : x.at > y.at ? -1 : 0; });
    o.transactions = newTx.concat(o.transactions);
    o.settings.pidHigh = maxPid;
    /* the schedule, then every played week's final scores */
    var nWeeks = 0, nScores = 0;
    Object.keys(snap.schedule || {}).forEach(function (wk) {
      var prs = [];
      snap.schedule[wk].forEach(function (pr) { if (idOf[pr[0]] && idOf[pr[1]]) prs.push([idOf[pr[0]], idOf[pr[1]]]); });
      if (prs.length) { o.matchups[wk] = prs; nWeeks++; }
    });
    var thru = Number(snap.thru) || 0;
    pairs.forEach(function (p) {
      var sn = snap.teams[p.snap];
      Object.keys(sn.results).forEach(function (wk) {
        var r = sn.results[wk];
        if (!o.manualScores[wk]) o.manualScores[wk] = {};
        o.manualScores[wk][p.team.id] = Math.round(r.pts * 100) / 100; nScores++;
        if (!o.matchups[wk]) o.matchups[wk] = [];
        if (idOf[r.opp]) {
          var have = o.matchups[wk].some(function (m) { return m[0] === p.team.id || m[1] === p.team.id; });
          if (!have) o.matchups[wk].push([p.team.id, idOf[r.opp]]);
        }
      });
    });
    /* played weeks count as final (so standings get their W-L) but are marked
       `imported`: no stat lines yet. A real sync of that week replaces the flag. */
    for (w = 1; w <= thru; w++) {
      var wm = o.weekMeta[String(w)] || (o.weekMeta[String(w)] = {});
      if (!wm.synced) { wm.synced = true; wm.allFinal = true; wm.imported = true; wm.games = 0; wm.at = nowISO(); }
    }
    /* the current week's lineups exactly as the league site has them */
    var cw = Number(snap.week) || thru + 1;
    var keys = []; (function () {
      var raw = o.league.slots, counts = {}, seen = {};
      raw.forEach(function (x) { counts[x] = (counts[x] || 0) + 1; });
      raw.forEach(function (x) { if (counts[x] === 1) keys.push({ key: x, pos: x }); else { seen[x] = (seen[x] || 0) + 1; keys.push({ key: x + seen[x], pos: x }); } });
    })();
    var flexOK = o.league.flexEligible || ['RB', 'WR', 'TE'], lineupsSet = 0;
    pairs.forEach(function (p) {
      var starters = snap.teams[p.snap].roster.filter(function (r) { return r.starter; }).map(function (r) { return mk(r); });
      if (starters.length < keys.length - 1) return;
      var L = {}, left = starters.slice();
      keys.forEach(function (sk) {
        if (sk.pos === 'FLEX') return;
        for (var a = 0; a < left.length; a++) if (left[a].pos === sk.pos) { L[sk.key] = left[a].id; left.splice(a, 1); return; }
      });
      keys.forEach(function (sk) {
        if (sk.pos !== 'FLEX') return;
        for (var a = 0; a < left.length; a++) if (flexOK.indexOf(left[a].pos) >= 0) { L[sk.key] = left[a].id; left.splice(a, 1); return; }
      });
      if (!o.lineups[String(cw)]) o.lineups[String(cw)] = {};
      o.lineups[String(cw)][p.team.id] = L;
      if (!o.lineupManual[String(cw)]) o.lineupManual[String(cw)] = {};
      var M = {}; keys.forEach(function (sk) { M[sk.key] = 1; });
      o.lineupManual[String(cw)][p.team.id] = M; lineupsSet++;
    });
    o.settings.currentWeek = cw;
    o.settings.snapAppliedAt = nowISO();
    if (snap.league && o.league.name !== snap.league) o.league.name = snap.league;
    S = o; bumpGen(); markArchive(); save();
    return { ok: true, pairs: pairs.map(function (p) { return { from: p.old, to: p.team.name, how: p.how }; }),
             weeks: nWeeks, scores: nScores, released: relAdded, transactions: newTx.length,
             lineups: lineupsSet, thru: thru, week: cw };
  }
  function resetToSeed(seed) { S = fromSeed(seed); markArchive(); save(); return S; }

  /* ---- THE LEAGUE BOOK ---------------------------------------------------
   * Every player ESPN reported in a week, not just the ~170 who are rostered.
   * The free-agent board, the usage trend and the trade valuer all need
   * production for players nobody in this league owns, and refetching sixteen
   * box scores to get it would be absurd. Deliberately COMPACT: full stat
   * lines for 500 players would be ~150KB a week and the entire state is
   * rewritten on every save.
   *   key = Espn.normName(displayName)
   *   row = { n:name, t:teamAbbr, p:leaguePoints, pa:passAtt, cr:carries, tg:targets }
   * Points are ALWAYS this league's points — the row is written from
   * Scoring.score(), never from anyone else's total. */
  /* bumpGen, added 2026-09-18. The generation is what every downstream cache
     keys on (see `generation:` in the exports — "the store exposes a
     generation for downstream caches"), and the league book is downstream
     data: value.js's free-agent memo and ros.js's per-opportunity rate table
     are both computed FROM it. Without this, a sync that wrote a fresh week
     of stats left every one of those caches serving numbers computed before
     those stats existed — until Tj happened to add or drop a player, which
     was the only thing that ever moved the generation. It was survivable
     while the board leaned mostly on projections; it is not now that a
     player's own scored games are half the estimate. */
  /* `lazy`: a quiet live-poll sync of a week still in progress — see
     markArchiveLazy for why that one is written later rather than now. */
  function setBook(week, rows, lazy) {
    S.book[String(week)] = rows; bumpGen();
    if (lazy) markArchiveLazy(); else markArchive();
  }
  function bookWeek(week) { var w = String(week); return S.book[w] || {}; }
  /* playerAvg(player, throughWeek) — his season average per game PLAYED, in
   * this league's scoring (the Roster tab's AVG column, 2026-09-23b; ESPN's
   * roster shows the same figure). His own stored stat line for a week wins
   * when there is one — it is what his fantasy team was actually credited,
   * weekly bonuses and hand adjustments included; otherwise the league book,
   * which carries every player ESPN reported, so a man picked up in week 5
   * still has weeks 1-4. A bye, a week with no line and no book row, or a
   * line he never played in (inactive) is not a game and does not count.
   * null when he has not played a scored game yet. */
  function playerAvg(p, throughWeek) {
    if (!p) return null;
    var tot = 0, gp = 0, w;
    for (w = 1; w <= throughWeek; w++) {
      if (isOnBye(p, w)) continue;
      var pts = null, l = p.id ? lineFor(w, p.id) : null;
      if (l && l.played) pts = root.Scoring.score(l).total;
      else if (!l) {
        var bw = bookWeek(w), row = null;
        if (p.pos === 'DEF') row = bw['DEF:' + String(p.nfl || '').toUpperCase()] || null;
        else row = (root.Names && root.Names.hit) ? root.Names.hit(bw, p.name) : (bw[p.name] || null);
        if (row) pts = Number(row.p) || 0;
      }
      if (pts === null) continue;
      tot += pts; gp++;
    }
    return gp ? { avg: tot / gp, games: gp, total: tot } : null;
  }
  /* the last n scored weeks for one player, most recent first.
   * `name` is a PLAIN display name — any spelling. Found in the 2026-09-15e
   * sweep: this used to require an exact `Espn.normName(...)` key and every
   * one of its three real callers (value.js's perGame/usage, recommend.js's
   * usageSwing) passed one straight in, bypassing Names.hit — the tolerant
   * lookup this exact class of mismatch exists for (see names.js's own
   * header: the book is keyed by however ESPN spelled a box score, "Kenny
   * Gainwell" say, while a caller's roster/DB copy says "Kenneth Gainwell").
   * A mismatch here does not error, it just returns nothing — so every
   * affected player silently fell back to a season-pace number or a flat
   * "no data, treat as a guess" floor everywhere his real recent production
   * should have counted: the free-agent board, usage trends shown on the
   * Wire tab, and recommend.js's "opportunities rose/fell" news line. Fixed
   * at the one place all three callers share, rather than patching each
   * separately — a fourth caller making the same mistake was exactly how
   * this was found (recommend.js's usageSwing had it too). Names.hit
   * already re-normalises internally, so an already-normalised string
   * still matches — no caller needs to change what it passes. */
  function bookTrend(name, throughWeek, n) {
    var out = [], w;
    for (w = throughWeek; w >= 1 && out.length < (n || 3); w--) {
      var bw = bookWeek(w);
      var row = (root.Names && root.Names.hit) ? root.Names.hit(bw, name) : bw[name];
      if (row) out.push({ week: w, row: row });
      else if (weekIsScored(w)) out.push({ week: w, row: null });
    }
    return out;
  }
  /* every name the book has ever seen, with its most recent team abbr */

  /* NOT dead code, despite a review saying so: tools/test_engine.js is the
     caller, which is exactly the sort of caller a grep over app/assets/ misses.
     Kept, and this comment exists so it does not get deleted a second time. */
  function bookNames(throughWeek) {
    var seen = {}, w, k;
    for (w = 1; w <= throughWeek; w++) {
      var bw = bookWeek(w);
      for (k in bw) {
        if (!Object.prototype.hasOwnProperty.call(bw, k)) continue;
        if (!seen[k]) seen[k] = { name: bw[k].n, abbr: bw[k].t, weeks: 0, pts: 0 };
        seen[k].abbr = bw[k].t;
        seen[k].weeks++; seen[k].pts += (bw[k].p || 0);
      }
    }
    return seen;
  }
  root.Store = { generation: function () { return _gen; },
    init: init, get: get, save: save, saveSoon: saveSoon, saveLive: saveLive, flush: flush,
    lastSaveOk: function () { return lastSaveOk; },
    team: team, allPlayers: allPlayers,
    exportAll: exportAll, playerById: playerById, addPlayer: addPlayer, removePlayer: removePlayer,
    slotKeys: slotKeys, eligible: eligible, backfillReleased: backfillReleased, isHistorical: isHistorical,
    getLineup: getLineup, setSlot: setSlot, copyLineup: copyLineup,
    isManual: isManual, clearManual: clearManual, applyAuto: applyAuto,
    isLocked: isLocked, lockedSlots: lockedSlots, gameStarted: gameStarted,
    getMatchups: getMatchups, setMatchups: setMatchups, addMatchup: addMatchup,
    getStats: getStats, setLine: setLine, setAdj: setAdj, lineFor: lineFor,
    playerPoints: playerPoints, teamWeekPoints: teamWeekPoints, isOnBye: isOnBye,
    getManualScore: getManualScore, setManualScore: setManualScore, teamWeekScore: teamWeekScore,
    inferLineup: inferLineup,
    seasonTotals: seasonTotals, standings: standings, weekIsScored: weekIsScored,
    exportJSON: exportJSON, importJSON: importJSON, resetToSeed: resetToSeed,
    applySnapshot: applySnapshot,
    autoBackup: autoBackup,
    setBook: setBook, bookWeek: bookWeek, bookTrend: bookTrend, bookNames: bookNames,
    playerAvg: playerAvg
  };
})(typeof window !== 'undefined' ? window : this);
