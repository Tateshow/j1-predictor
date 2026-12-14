#!/usr/bin/env node
/* J1 試合予測ラボ – サーバー側の収集・予測（GitHub Actions から15分ごとに実行）
   使い方: HIGHLIGHTLY_API_KEY=... node server/collect.js <data.json> [--dry]
   - index.html の中の予測エンジンと更新計画（UI より前の部分）をそのまま読み込んで使う。ロジックを二重管理しない
   - 当日の日程取得 → 試合日の更新枠（スタメン・試合前・15分ごと・結果）→ 空き枠で過去データ収集
   - 最後に再学習し、キックオフ前の試合の予測を予測ログに記録（キックオフ後は固定）、終わった試合を答え合わせ
   - data.json に変化があったときだけ書き込み、GitHub Actions の出力 changed=true/false を設定する
   --dry: APIを呼ばずに、再学習と予測ログの更新だけ行う（動作確認用）
   --daemon: その日の更新枠が残っている間は終わらずに待ち、各枠の時刻ちょうどに取得する（試合日用）。
     GitHub の定期起動は数分〜数時間遅れることがあるため、試合中の取得時刻を起動に頼らない。
     変化があるたびに PUSH_CMD を実行して data ブランチへ保存する。上限時間（約5時間40分）に達したら chain=true を出力して次の実行に引き継ぐ */
'use strict';
const fs = require('fs');
const path = require('path');
const toto = require('./toto');

const file = process.argv.find((a, i) => i >= 2 && !a.startsWith('--')) || 'data.json';
const DRY = process.argv.includes('--dry');
const DAEMON = process.argv.includes('--daemon') && !DRY;
const PUSH_CMD = process.env.PUSH_CMD || '';
const LIMIT_MS = Number(process.env.DAEMON_LIMIT_MIN || 340) * 60e3;
// ALWAYS_ON=1: 試合のない時間も終わらずに15分ごとに処理を続け、上限時間で次の実行へ引き継ぐ（GitHub の定期起動に頼らない）
const ALWAYS_ON = process.env.ALWAYS_ON === '1';
const T0 = Date.now();
const KEY = process.env.HIGHLIGHTLY_API_KEY || '';

function setOutput(k, v) { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); }

// ---- index.html から予測エンジン・更新計画を読み込む
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const script = (html.match(/<script data-keep>([\s\S]*?)<\/script>/) || [])[1];
if (!script) throw new Error('index.html にアプリのスクリプトが見つかりません');
const cut = script.indexOf('/* ---------- 6. UI ---------- */');
if (cut < 0) throw new Error('index.html の UI 区切りが見つかりません');
const noDom = () => { throw new Error('サーバーでは画面を使いません'); };
const makeLib = () => new Function('document', 'location', 'window', 'localStorage', 'indexedDB',
  script.slice(0, cut) + '\n;return { App, CFG, Quota, HighlightlyProvider, ensurePlan, runDueSlots, backfill, fetchToday, ensureJ2, recompute, updatePredLog, predictPre, baseProbs, jstDay, quotaDay, log };'
)({ documentElement: { cloneNode: noDom }, createElement: noDom, querySelector: () => null }, { hostname: 'server' }, {}, undefined, undefined);
const lib = makeLib();
const { App, CFG } = lib;

(async () => {
  if (!KEY && !DRY) { console.log('HIGHLIGHTLY_API_KEY が未設定のため、何もせず終了します（リポジトリの Settings → Secrets で設定してください）'); setOutput('changed', 'false'); return; }
  Object.assign(CFG, { mode: 'api', apiKey: KEY, endpoint: 'direct', leagueId: '84182', seasons: '2025,2026,2027', currentSeason: '2027', daily: 100, reserve: 5, perMatchCap: 9, resetHour: 9, slotEarlyMin: DAEMON ? 0 : 3 });   // 待機型は枠の時刻ちょうど、1回きりの起動は少し前倒し

  /* toto の過去の回の予測確率（想定当せん額の推定用）。その回の最初の試合の前日までの結果だけで学習し直したモデルで計算する
     （結果を知ったモデルで計算すると当たりやすく見えるため）。1回の処理で学習し直すのは数回まで */
  function totoHistProbs(limit = 6) {
    const H = store.meta.totoHist; if (!H) return 0;
    const need = new Map();
    for (const R of Object.values(H.rounds)) for (const st of Object.values(R.sets)) if (!st.probs) { const c = st.rows.map(x => x.date).sort()[0]; if (!need.has(c)) need.set(c, []); need.get(c).push(st); }
    let n = 0;
    for (const c of [...need.keys()].sort().slice(0, limit)) {
      const cutAt = Date.parse(c + 'T00:00:00+09:00'), L = makeLib(); Object.assign(L.CFG, CFG, { apiKey: '' });
      const st = JSON.parse(JSON.stringify({ matches: store.matches, meta: { ...store.meta, log: [], plan: null, totoHist: null }, predLog: {} }));
      for (const m of Object.values(st.matches)) if (m.ko >= cutAt && m.status !== 'NS') { m.status = 'NS'; m.hg = m.ag = null; }
      L.App.store = st; L.App.quota = new L.Quota(null); L.recompute(true);
      const ms = Object.values(st.matches);
      for (const set of need.get(c)) set.probs = set.rows.map(x => { const t = Date.parse(x.date + 'T12:00:00+09:00'); const m = ms.find(m => m.homeId === x.hid && m.awayId === x.aid && Math.abs(m.ko - t) < 2 * 86400e3); const row = m && L.App.rowById[m.id]; return (row ? L.predictPre(row).probs : L.baseProbs()).map(v => +v.toFixed(4)); });
      n++;
    }
    if (n) lib.log(`[toto] 過去の回の予測確率を${n}日分計算（残り${Math.max(0, need.size - n)}日分）`);
    return n;
  }

  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}';
  const store = JSON.parse(raw || '{}');
  store.matches = store.matches || {}; store.predLog = store.predLog || {};
  const meta = store.meta = store.meta || {}; meta.listed = meta.listed || {}; meta.log = meta.log || [];
  App.store = store;

  // API の回数（日本時間 9:00 区切り）はデータと一緒に保存して引き継ぐ
  // キーが変わったら（別アカウントなど）回数の記録を引き継がない。キーそのものは保存せず、判別用の短い指紋だけ残す
  const keyFp = KEY ? require('crypto').createHash('sha256').update(KEY).digest('hex').slice(0, 8) : '';
  const q = new lib.Quota(null); let sq = meta.serverQuota;
  // キーが変わっても回数の記録は引き継ぐ（Highlightly の回数はアカウント単位のため、同じアカウントでキーを作り直しても減らない）。
  // 別アカウントのキーで回数が多い場合は、最初の呼び出しで API が返す残り回数（x-ratelimit-requests-remaining）で正しい値に直る
  if (sq && keyFp && sq.keyFp !== keyFp) lib.log('[サーバー] APIキーの変更を検知（回数の記録は引き継ぎ、APIが返す残り回数で補正）');
  if (sq && sq.day === q.day) { q.used = sq.used || 0; q.byKind = sq.byKind || {}; }
  q.blockedUntil = sq?.blockedUntil || 0;
  let calls = 0; const take = q.take.bind(q); q.take = k => { const ok = take(k); if (ok) calls++; return ok; };
  App.quota = q; App.provider = new lib.HighlightlyProvider(q);

  // 1回分の処理: 日程 → 更新枠 → 空き枠で過去データ → 再学習・予測ログ → 保存
  let totalCalls = 0, stop = '';
  async function cycle() {
    calls = 0; stop = '';
    const before = JSON.stringify({ ...store, meta: { ...meta, cloud: undefined, serverQuota: undefined } });
    if (!DRY) { try { await toto.updateToto(meta, { log: m => lib.log(m) }); await toto.updateTotoHist(meta, { log: m => lib.log(m) }); totoHistProbs(); } catch (e) { lib.log('[toto] ' + e.message, 'err'); } }   // toto の対象試合（半日に1回、API回数は使わない）
    if (DRY) stop = '動作確認（APIは呼ばない）';
    else if (q.blocked()) stop = `上限到達のため休止中（${new Date(q.blockedUntil).toISOString()} まで）`;
    else {
      try {
        const now = Date.now(), day = lib.jstDay(now);
        await lib.ensureJ2();                                   // J2（toto 用）のリーグIDを一度だけ調べる
        if (meta.fixturesDay !== day) await lib.fetchToday(day);
        lib.ensurePlan(day);
        await lib.runDueSlots(Date.now());
        for (let k = 0; k < 10; k++) { const u = q.used; await lib.backfill(); if (q.used === u || q.blocked()) break; }
      } catch (e) { lib.log('[サーバー] エラー: ' + e.message, 'err'); stop = e.message; }
    }
    // 再学習 → 予測ログ（キックオフ前は最新の予測で上書き、キックオフ後は固定、終了後に答え合わせ）
    const t0 = Date.now(); lib.recompute(true); lib.updatePredLog(Date.now());
    const trainMs = Date.now() - t0;
    const after = JSON.stringify({ ...store, meta: { ...meta, cloud: undefined, serverQuota: undefined } });
    const changed = after !== before; totalCalls += calls;
    meta.serverQuota = { day: q.day, used: q.used, byKind: q.byKind, blockedUntil: q.blockedUntil || 0, keyFp: keyFp || meta.serverQuota?.keyFp || '' };
    if (changed) meta.cloud = { updatedAt: Date.now(), calls, used: q.used, remaining: q.left(), stop: stop || `${calls}回取得` };
    if (changed || !DRY) fs.writeFileSync(file, JSON.stringify(store));
    if (changed && PUSH_CMD) { try { require('child_process').execSync(PUSH_CMD, { stdio: 'inherit' }); } catch (e) { console.error('保存（push）に失敗: ' + e.message); } }
    const fin = Object.values(store.matches).filter(m => m.status === 'FT');
    console.log(new Date().toISOString(), JSON.stringify({ changed, calls, used: q.used, stop, matches: Object.keys(store.matches).length, finished: fin.length, predLog: Object.keys(store.predLog).length, model: App.model ? App.model.nAll : 0, trainMs }));
    return changed;
  }
  // 今日の計画で、まだ実行していない枠の最も早い予定時刻（なければ null）
  const nextSlotAt = () => { const p = meta.plan; if (!p || p.day !== lib.jstDay(Date.now())) return null; const ats = Object.values(p.slots).flat().filter(x => x.state === 'pending').map(x => x.at); return ats.length ? Math.min(...ats) : null; };

  let anyChanged = await cycle(), chain = false;
  while (DAEMON) {
    const nx = nextSlotAt(), now = Date.now();
    if (!ALWAYS_ON) {
      if (nx == null) break;                                       // 今日の枠がすべて終わった
      if (nx - now > 7 * 3600e3) break;                            // 次の枠がずっと先なら、いったん終える（定期起動に任せる）
    }
    if (now - T0 > LIMIT_MS || (nx != null && nx > T0 + LIMIT_MS + 5 * 60e3 && nx - now < 15 * 60e3)) { chain = true; break; }   // 上限時間 → 次の実行へ引き継ぐ
    // 次の枠の時刻まで待つ。枠がなければ15分（最長15分ごとに過去データ収集・再学習、日付が変われば日程取得と計画作り）
    // 時刻を過ぎても残っている枠（上限到達などで実行できなかったもの）は、15分後に再確認する（空回りしない）
    const target = nx != null && nx > now ? nx : now + 15 * 60e3;
    const wait = Math.min(Math.max(target - now, 5e3), 15 * 60e3, Math.max(5e3, T0 + LIMIT_MS - now + 1e3));
    console.log(nx != null && nx > now ? `次の枠 ${new Date(nx).toISOString()} まで ${Math.round(wait / 1000)} 秒待機` : `${Math.round(wait / 1000)} 秒待機`);
    await new Promise(r => setTimeout(r, wait));
    if (await cycle()) anyChanged = true;
  }
  setOutput('changed', anyChanged && !PUSH_CMD ? 'true' : 'false');
  setOutput('chain', chain ? 'true' : 'false');
  console.log(JSON.stringify({ totalCalls, chain, minutes: Math.round((Date.now() - T0) / 60e3) }));
})().catch(e => { console.error(e); process.exit(1); });
