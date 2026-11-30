/* test_teamabbr.js — ESPN says "WSH", the league and the bundled player
 * database say "WAS" (Tj, 2026-11-30: a rostered Washington D/ST read "yet to
 * play" with no points although the game was final). The defense is matched
 * by the key 'DEF:'+abbr, so the abbreviation read off the feed has to be the
 * league's own. This drives the real espn.js on a fake WSH @ ARI final.
 * Named test: confirmed to FAIL against the pre-fix espn.js. */
'use strict';
var fs = require('fs'), path = require('path'), fails = 0;
function ok(c, m) { if (!c) { fails++; console.log('  FAIL ' + m); } else console.log('  OK   ' + m); }
var root = { window: null }; root.window = root;
function load(f) { new Function('window', fs.readFileSync(path.join(__dirname, '..', 'app/assets', f), 'utf8'))(root); }
load('scoring.js'); load('espn.js');
var Espn = root.Espn;

var BOARD = { events: [{ id: '401', date: '2026-11-29T18:00Z', week: { number: 12 },
  status: { type: { state: 'post', shortDetail: 'Final' } },
  competitions: [{ competitors: [
    { homeAway: 'away', score: '27', team: { abbreviation: 'WSH', id: '28' } },
    { homeAway: 'home', score: '10', team: { abbreviation: 'ARI', id: '22' } }] }] }] };
var SUM = {
  header: { competitions: [{ competitors: [
    { score: '27', team: { abbreviation: 'WSH', id: '28' } },
    { score: '10', team: { abbreviation: 'ARI', id: '22' } }] }] },
  boxscore: { players: [
    { team: { abbreviation: 'WSH' }, statistics: [
      { name: 'defensive', labels: ['TOT', 'SOLO', 'SACKS', 'TD'], totals: ['50', '30', '4', '0'], athletes: [] },
      { name: 'interceptions', labels: ['INT', 'YDS', 'TD'], totals: ['1', '0', '0'], athletes: [] },
      { name: 'fumbles', labels: ['FUM', 'LOST', 'REC'], totals: ['0', '0', '0'], athletes: [] }] },
    { team: { abbreviation: 'ARI' }, statistics: [
      { name: 'fumbles', labels: ['FUM', 'LOST', 'REC'], totals: ['1', '1', '0'], athletes: [] },
      { name: 'defensive', labels: ['TOT', 'SOLO', 'SACKS', 'TD'], totals: ['40', '20', '1', '0'], athletes: [] },
      { name: 'interceptions', labels: ['INT', 'YDS', 'TD'], totals: ['0', '0', '0'], athletes: [] }] }] },
  scoringPlays: [], drives: { previous: [] }
};

ok(Espn.teamAbbr && Espn.teamAbbr('WSH') === 'WAS', "teamAbbr maps ESPN's WSH to the league's WAS");
ok(Espn.teamAbbr && Espn.teamAbbr('ARI') === 'ARI' && Espn.teamAbbr('') === '', 'every other abbreviation passes through untouched');

root.Native = { httpGet: function (u) { return JSON.stringify(/scoreboard/.test(u) ? BOARD : SUM); } };
Espn.weekGames(2026, 12, 2).then(function (games) {
  var ab = games[0].teams.map(function (t) { return t.abbr; });
  ok(ab.indexOf('WAS') >= 0 && ab.indexOf('WSH') < 0, 'the scoreboard hands the app WAS, so schedule badges find Washington players (got ' + ab + ')');
  return Espn.gameStats('401', 'post');
}).then(function (r) {
  ok(!!r.teamAgg.WAS && !r.teamAgg.WSH, "the Washington D/ST aggregate is keyed 'WAS' — the key the roster matches on");
  ok(r.teamScore.WAS === 27 && r.teamAgg.ARI.pointsAllowed === 27, 'scores follow the same key (ARI allowed 27)');
  ok(r.teamAgg.WAS.pointsAllowed === 10, 'Washington D/ST points allowed = ARI score (10)');
  var pts = root.Scoring.score(Espn.dstLine(r.teamAgg.WAS)).total;
  /* 4 sacks 8 + 1 INT 2 + 1 FR(ARI lost 1) 2 + PA 10 -> 4 pts bracket */
  ok(pts > 0, 'a final Washington D/ST game produces points (got ' + pts + ')');
  return null;
}).then(function () {
  /* the stored week: "synced, final" is never fetched again, so the fix alone
     would leave this week's Washington D/ST at nothing until a manual sync */
  var vm = require('vm'), A = path.join(__dirname, '..', 'app', 'assets');
  var disk = {};
  var native = { load: function (k) { return Object.prototype.hasOwnProperty.call(disk, k) ? disk[k] : null; },
                 save: function (k, s) { disk[k] = s; return true; }, backupAuto: function () { return true; } };
  function boot() {
    var sb = { console: console, window: null, Date: Date, Math: Math, JSON: JSON, Native: native,
               setTimeout: setTimeout, clearTimeout: clearTimeout };
    sb.window = sb; vm.createContext(sb);
    ['version.js', 'seed.js', 'players.js', 'scoring.js', 'names.js', 'espn.js', 'store.js'].forEach(function (f) {
      vm.runInContext(fs.readFileSync(path.join(A, f), 'utf8'), sb, { filename: f });
    });
    return sb;
  }
  var sb = boot();
  var S = sb.Store.init(sb.SEED);
  var cw = String(S.settings.currentWeek || 1);
  S.weekMeta[cw] = S.weekMeta[cw] || {};
  S.weekMeta[cw].synced = true; S.weekMeta[cw].allFinal = true;
  delete S.settings.abbrFix1;                  /* a save written before the fix */
  sb.Store.save();
  sb = boot(); S = sb.Store.init(sb.SEED);
  ok(!S.weekMeta[cw].synced, 'a current week stored synced+final is reopened once, so the closing sync re-reads Washington');
  S.weekMeta[cw].synced = true; sb.Store.save();
  sb = boot(); S = sb.Store.init(sb.SEED);
  ok(S.weekMeta[cw].synced === true, 'and only once: the next launch leaves a re-synced week alone');
  console.log(fails ? '\n' + fails + ' FAILED' : '\nall teamabbr tests passed');
  process.exit(fails ? 1 : 0);
});
