#!/usr/bin/env node
/* J1 試合予測ラボ – サーバー側の収集・予測（GitHub Actions から15分ごとに実行）
   使い方: HIGHLIGHTLY_API_KEY=... node server/collect.js <data.json> [--dry]
   - index.html の中の予測エンジンと更新計画（UI より前の部分）をそのまま読み込んで使う。ロジックを二重管理しない
   - 当日の日程取得 → 試合日の更新枠（スタメン・試合前・15分ごと・結果）→ 空き枠で過去データ収集
   - 最後に再学習し、キックオフ前の試合の予測を予測ログに記録（キックオフ後は固定）、終わった試合を答え合わせ
   - data.json に変化があったときだけ書き込み、GitHub Actions の出力 changed=true/false を設定する
   --dry: APIを呼ばずに、再学習と予測ログの更新だけ行う（動作確認用） */
'use strict';
const fs = require('fs');
const path = require('path');

const file = process.argv.find((a, i) => i >= 2 && !a.startsWith('--')) || 'data.json';
const DRY = process.argv.includes('--dry');
const KEY = process.env.HIGHLIGHTLY_API_KEY || '';

function setOutput(k, v) { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); }

// ---- index.html から予測エンジン・更新計画を読み込む
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const script = (html.match(/<script data-keep>([\s\S]*?)<\/script>/) || [])[1];
if (!script) throw new Error('index.html にアプリのスクリプトが見つかりません');
const cut = script.indexOf('/* ---------- 6. UI ---------- */');
if (cut < 0) throw new Error('index.html の UI 区切りが見つかりません');
const noDom = () => { throw new Error('サーバーでは画面を使いません'); };
const lib = new Function('document', 'location', 'window', 'localStorage', 'indexedDB',
  script.slice(0, cut) + '\n;return { App, CFG, Quota, HighlightlyProvider, ensurePlan, runDueSlots, backfill, fetchToday, recompute, updatePredLog, jstDay, quotaDay, log };'
)({ documentElement: { cloneNode: noDom }, createElement: noDom, querySelector: () => null }, { hostname: 'server' }, {}, undefined, undefined);
const { App, CFG } = lib;

(async () => {
  if (!KEY && !DRY) { console.log('HIGHLIGHTLY_API_KEY が未設定のため、何もせず終了します（リポジトリの Settings → Secrets で設定してください）'); setOutput('changed', 'false'); return; }
  Object.assign(CFG, { mode: 'api', apiKey: KEY, endpoint: 'direct', leagueId: '84182', seasons: '2025,2026,2027', currentSeason: '2027', daily: 100, reserve: 2, perMatchCap: 9, resetHour: 9, slotEarlyMin: 7 });

  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}';
  const store = JSON.parse(raw || '{}');
  store.matches = store.matches || {}; store.predLog = store.predLog || {};
  const meta = store.meta = store.meta || {}; meta.listed = meta.listed || {}; meta.log = meta.log || [];
  const before = JSON.stringify({ ...store, meta: { ...meta, cloud: undefined, serverQuota: undefined } });
  App.store = store;

  // API の回数（日本時間 9:00 区切り）はデータと一緒に保存して引き継ぐ
  // キーが変わったら（別アカウントなど）回数の記録を引き継がない。キーそのものは保存せず、判別用の短い指紋だけ残す
  const keyFp = KEY ? require('crypto').createHash('sha256').update(KEY).digest('hex').slice(0, 8) : '';
  const q = new lib.Quota(null); let sq = meta.serverQuota;
  if (sq && keyFp && sq.keyFp !== keyFp) { lib.log('[サーバー] APIキーの変更を検知したため、使用回数の記録をリセット'); sq = null; }
  if (sq && sq.day === q.day) { q.used = sq.used || 0; q.byKind = sq.byKind || {}; }
  q.blockedUntil = sq?.blockedUntil || 0;
  let calls = 0; const take = q.take.bind(q); q.take = k => { const ok = take(k); if (ok) calls++; return ok; };
  App.quota = q; App.provider = new lib.HighlightlyProvider(q);

  let stop = '';
  if (DRY) stop = '動作確認（APIは呼ばない）';
  else if (q.blocked()) stop = `上限到達のため休止中（${new Date(q.blockedUntil).toISOString()} まで）`;
  else {
    try {
      const now = Date.now(), day = lib.jstDay(now);
      if (meta.fixturesDay !== day) await lib.fetchToday(day);
      lib.ensurePlan(day);
      await lib.runDueSlots(now);
      for (let k = 0; k < 10; k++) { const u = q.used; await lib.backfill(); if (q.used === u || q.blocked()) break; }
    } catch (e) { lib.log('[サーバー] エラー: ' + e.message, 'err'); stop = e.message; }
  }

  // 再学習 → 予測ログ（キックオフ前は最新の予測で上書き、キックオフ後は固定、終了後に答え合わせ）
  const t0 = Date.now(); lib.recompute(true); lib.updatePredLog(Date.now());
  const trainMs = Date.now() - t0;

  const after = JSON.stringify({ ...store, meta: { ...meta, cloud: undefined, serverQuota: undefined } });
  const changed = after !== before;
  meta.serverQuota = { day: q.day, used: q.used, byKind: q.byKind, blockedUntil: q.blockedUntil || 0, keyFp: keyFp || meta.serverQuota?.keyFp || '' };
  if (changed) meta.cloud = { updatedAt: Date.now(), calls, used: q.used, remaining: q.left(), stop: stop || `${calls}回取得` };
  if (changed || !DRY) fs.writeFileSync(file, JSON.stringify(store));
  setOutput('changed', changed ? 'true' : 'false');
  const fin = Object.values(store.matches).filter(m => m.status === 'FT');
  console.log(JSON.stringify({ changed, calls, used: q.used, stop, matches: Object.keys(store.matches).length, finished: fin.length, detail: fin.filter(m => m.detail).length, lineup: fin.filter(m => m.lineup?.home).length, predLog: Object.keys(store.predLog).length, model: App.model ? App.model.nAll : 0, trainMs }));
})().catch(e => { console.error(e); process.exit(1); });
