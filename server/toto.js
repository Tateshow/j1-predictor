// toto / mini toto の対象試合を、スポーツくじオフィシャルサイト（toto-dream.com）の各回の「くじ情報」ページから読み取る。
// 半日に1回、数ページだけ取得する（robots.txt で許可されたページ。内容は日程の事実だけを保存し、出典をアプリに表示する）。
// API（Highlightly）の回数は使わない。
'use strict';
const URL = n => `https://store.toto-dream.com/dcs/subos/screen/pi01/spin000/PGSPIN00001DisptotoLotInfo.form?holdCntId=${n}`;
const SEED = 1679;            // 調べ始める開催回（以後は data に保存した位置から）
const EVERY = 12 * 3600e3;    // 取得の間隔
const MISS_STOP = 3;          // 「表示できません」が続いたら、まだ発表されていないとみなして止める
const MAX_PAGES = 15;
const GAP_MS = 1500;          // ページ取得の間隔（相手のサーバーに負担をかけない）

// Highlightly のチームID → くじ情報ページでの名前（全角は NFKC で半角にそろえて比べる）。旧名・略称も並べる
const TEAM_JA = {
  247574: ['鹿島アントラーズ'], 245021: ['浦和レッズ', '浦和レッドダイヤモンズ'], 239915: ['柏レイソル'], 249276: ['FC東京'],
  261190: ['東京ヴェルディ'], 258637: ['FC町田ゼルビア'], 250978: ['川崎フロンターレ'], 252680: ['横浜F・マリノス'],
  262041: ['横浜FC'], 242468: ['湘南ベルマーレ'], 241617: ['清水エスパルス'], 245872: ['名古屋グランパス'],
  257786: ['京都サンガF.C.', '京都サンガFC'], 250127: ['ガンバ大阪'], 248425: ['セレッソ大阪'], 246723: ['ヴィッセル神戸'],
  264594: ['ファジアーノ岡山'], 240766: ['サンフレッチェ広島'], 269700: ['アビスパ福岡'], 243319: ['V・ファーレン長崎'],
  256935: ['ジェフユナイテッド千葉', 'ジェフユナイテッド市原・千葉'], 260339: ['水戸ホーリーホック'], 238213: ['北海道コンサドーレ札幌'],
  244170: ['ベガルタ仙台'], 266296: ['モンテディオ山形'], 3672849: ['ブラウブリッツ秋田'], 3682210: ['ヴァンラーレ八戸'],
  6065861: ['いわきFC'], 267147: ['RB大宮アルディージャ', '大宮アルディージャ'], 6081179: ['栃木シティ', '栃木シティFC'],
  268849: ['栃木SC'], 644140: ['ザスパ群馬', 'ザスパクサツ群馬'], 262892: ['ヴァンフォーレ甲府'], 259488: ['松本山雅FC'],
  3679657: ['AC長野パルセイロ'], 265445: ['アルビレックス新潟'], 3678806: ['カターレ富山'], 256084: ['ツエーゲン金沢'],
  239064: ['ジュビロ磐田'], 3674551: ['藤枝MYFC'], 3680508: ['SC相模原'], 253531: ['FC岐阜'], 6057351: ['レイラック滋賀', 'レイラック滋賀FC'],
  6072669: ['奈良クラブ'], 6075222: ['FC大阪'], 3676253: ['ガイナーレ鳥取'], 263743: ['レノファ山口FC'], 255233: ['徳島ヴォルティス'],
  270551: ['カマタマーレ讃岐'], 271402: ['愛媛FC'], 8574609: ['FC今治'], 6067563: ['高知ユナイテッドSC'], 685839: ['ギラヴァンツ北九州'],
  251829: ['サガン鳥栖'], 254382: ['大分トリニータ'], 267998: ['ロアッソ熊本'], 8858843: ['テゲバジャーロ宮崎'],
  1903620: ['鹿児島ユナイテッドFC'], 1902769: ['FC琉球'], 3675402: ['福島ユナイテッドFC'],
};
const key = s => String(s || '').normalize('NFKC').replace(/[\s・.．]/g, '');
const JA2ID = new Map(); for (const [id, ns] of Object.entries(TEAM_JA)) for (const n of ns) JA2ID.set(key(n), String(id));
const teamId = name => JA2ID.get(key(name)) || null;

// くじ情報ページ → { toto: {saleEnd, rows}, miniA: …, miniB: … }（totoGOAL は対象外）
const SETS = { toto: 'toto', minitotoA: 'miniA', minitotoB: 'miniB' };
function parseRound(html) {
  const pos = []; const re = /id="(toto|minitotoA|minitotoB|totoGOAL\d?)"/g; let m;
  while ((m = re.exec(html))) pos.push([m.index, m[1]]);
  const out = {};
  pos.forEach(([i, k], j) => {
    if (!SETS[k]) return;
    const t = html.slice(i, j + 1 < pos.length ? pos[j + 1][0] : html.length)
      .replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, '|').replace(/&nbsp;/g, ' ').replace(/\s*\|\s*/g, '|').replace(/\|+/g, '|');
    const end = t.match(/販売終了日\|\s*(\d{4})年(\d{2})月(\d{2})日/);
    const rows = []; const r = /\|(\d{1,2})\|(\d{2})\/(\d{2})\|(\d{2}):(\d{2})\|([^|]*)\|([^|]+)\|VS\|([^|]+)(?=\|)/g; let x;
    while ((x = r.exec(t))) rows.push({ no: +x[1], md: `${x[2]}-${x[3]}`, ko: `${x[4]}:${x[5]}`, home: x[7].normalize('NFKC').trim(), away: x[8].normalize('NFKC').trim() });
    if (rows.length && end) out[SETS[k]] = { saleEnd: `${end[1]}-${end[2]}-${end[3]}`, rows };
  });
  return out;
}
// 月日に年を付ける（販売終了日の年。年をまたぐ回は翌年）
function withYear(md, saleEnd) {
  const y = +saleEnd.slice(0, 4); let d = `${y}-${md}`;
  if (Date.parse(d) < Date.parse(saleEnd) - 60 * 86400e3) d = `${y + 1}-${md}`;
  return d;
}
// 1回分を保存用の形にする。Jリーグのチームが1つもない組（海外サッカーの回）は捨てる
function toRound(id, parsed) {
  const sets = {}; let saleEnd = null, last = null;
  for (const [k, s] of Object.entries(parsed)) {
    const rows = s.rows.map(r => { const date = withYear(r.md, s.saleEnd); return { no: r.no, date, ko: r.ko, home: r.home, away: r.away, hid: teamId(r.home), aid: teamId(r.away) }; });
    if (!rows.some(r => r.hid || r.aid)) continue;
    sets[k] = rows; saleEnd = s.saleEnd;
    for (const r of rows) if (!last || r.date > last) last = r.date;
  }
  return Object.keys(sets).length ? { id, saleEnd, last, sets } : null;
}

async function getPage(n, fetchFn) {
  const res = await fetchFn(URL(n), { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; personal-toto-helper)', 'Accept-Language': 'ja' }, signal: AbortSignal.timeout(20e3) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const head = buf.subarray(0, 2048).toString('latin1');
  const cs = /charset=["']?(shift_jis|sjis|windows-31j|cp932)/i.test(head) ? 'shift_jis' : 'utf-8';
  return new TextDecoder(cs).decode(buf);
}

// meta.toto を更新する。戻り値: 更新したか
async function updateToto(meta, { now = Date.now(), fetchFn = fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), log = console.log, force = false } = {}) {
  const T = meta.toto = meta.toto || { rounds: [] };
  if (!force && now - (T.at || 0) < EVERY) return false;
  const today = new Date(now + 9 * 3600e3).toISOString().slice(0, 10);
  const keepFrom = new Date(now + 9 * 3600e3 - 7 * 86400e3).toISOString().slice(0, 10);
  let n = T.base || SEED, miss = 0, pages = 0, base = n, contiguousOld = true; const found = [];
  try {
    while (miss < MISS_STOP && pages < MAX_PAGES) {
      if (pages) await sleep(GAP_MS);
      const html = await getPage(n, fetchFn); pages++;
      if (/ご指定のくじ情報は表示できません/.test(html) || !/販売終了日/.test(html)) { miss++; contiguousOld = false; n++; continue; }
      miss = 0;
      const p = parseRound(html), ends = Object.values(p).map(s => s.saleEnd);
      const end = ends.length ? ends.sort().pop() : null;
      // 販売が終わって3日以上たった回は、次からは調べない（調べ始める位置を進める）
      if (contiguousOld && end && end < new Date(now + 9 * 3600e3 - 3 * 86400e3).toISOString().slice(0, 10)) base = n + 1; else contiguousOld = false;
      const r = toRound(n, p); if (r) found.push(r);
      n++;
    }
  } catch (e) { log(`[toto] 対象試合の取得に失敗（第${n}回）: ${e.message}`); if (!found.length) { T.at = now - EVERY + 3600e3; return false; } }   // 失敗したら1時間後に再試行
  const byId = new Map((T.rounds || []).map(r => [r.id, r]));
  for (const r of found) byId.set(r.id, r);
  const rounds = [...byId.values()].filter(r => r.last >= keepFrom).sort((a, b) => a.id - b.id);
  const before = JSON.stringify(T.rounds || []);
  Object.assign(T, { at: now, base, rounds, src: 'スポーツくじオフィシャルサイト（toto-dream.com）' });
  const changed = JSON.stringify(rounds) !== before;
  const unk = new Set(); rounds.forEach(r => Object.values(r.sets).flat().forEach(x => { if (!x.hid) unk.add(x.home); if (!x.aid) unk.add(x.away); }));
  log(`[toto] ${pages}ページ確認、対象の回: ${rounds.map(r => `第${r.id}回(${Object.keys(r.sets).join('/')})`).join(' ') || 'なし'}${unk.size ? `、未対応のチーム名: ${[...unk].join(' ')}` : ''}${changed ? '（更新）' : ''}`);
  return changed;
}

module.exports = { updateToto, parseRound, toRound, teamId, withYear, TEAM_JA };
