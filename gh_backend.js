/* 스캔재고 — GitHub 저장 모드 (PC 없이)
 *
 * 앱(GitHub Pages)이 PC 서버 대신 GitHub 비공개 "데이터 저장소"의 CSV 를 직접 읽고 한 줄씩 덧붙인다.
 * scan_stock_serve.js 의 API(입고·되돌리기·실사·폐기·새 품목·1개당 양)와 같은 모양의 답을 돌려줘서
 * 앱 화면 코드는 그대로 쓴다. 재고 계산식도 서버와 같다(판매 이론 소모만 빠짐 — PC 의 order_suggest 몫).
 *
 *   저장소 파일: 01_품목.csv · 11_입고.csv · 13_실사.csv · 16_폐기.csv · 17_단위환산.csv (BOM·헤더 그대로 유지)
 *   쓰기 = GitHub Contents API PUT(sha 필요) — 다른 기기와 동시에 쓰면 409 → 새로 읽어 다시 덧붙임(최대 5번)
 *   토큰 = 사용자가 만든 fine-grained 토큰(이 데이터 저장소 Contents 읽기·쓰기만). 이 기기의 localStorage 에만 저장.
 *   원본 불변(A1): 입고·실사·폐기는 덧붙이기만. 되돌리기는 -X 역분개 행. 17_단위환산만 품목당 한 줄로 고쳐 쓴다.
 *
 * 브라우저에서는 window.GHB, Node(시험)에서는 module.exports 로 쓴다.
 */
(function (root) {
  'use strict';
  const KEY = 'scanstock.gh';
  const FILES = { item: '01_품목.csv', recv: '11_입고.csv', count: '13_실사.csv', waste: '16_폐기.csv', conv: '17_단위환산.csv', sales: '12_사용판매.csv', recipe: '14_레시피.csv' };
  const SL = typeof module === 'object' && module.exports ? require('./stock_logic.js') : root.StockLogic;   // 레시피·판매 소모·예측·경고 계산
  const WASTE_REASONS = ['파손', '유통기한', '변질', '조리실패', '기타'];
  let _fetch = typeof fetch === 'function' ? fetch.bind(root) : null;
  let _store = null;   // 시험용 설정 주입
  const cache = {};     // 파일명 → { text, sha, etag }

  /* ───────── 설정 ───────── */
  function cfg() {
    if (_store) return _store;
    try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch (_) { return null; }
  }
  function setCfg(c) { if (_store) { _store = c; return; } try { c ? localStorage.setItem(KEY, JSON.stringify(c)) : localStorage.removeItem(KEY); } catch (_) {} }
  function configured() { const c = cfg(); return !!(c && c.owner && c.repo && c.token); }

  /* ───────── 오류 ───────── */
  function httpErr(status, msg) { const e = new Error(msg); e.status = status; return e; }
  function netErr(msg) { const e = new Error(msg || 'GitHub 에 닿지 않아요'); e.net = true; return e; }

  /* ───────── UTF-8 ↔ base64 (BOM 유지) ───────── */
  function b64e(s) {
    const b = new TextEncoder().encode(s); let bin = '';
    for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function b64d(s) {
    const bin = atob(String(s).replace(/\s/g, '')); const b = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(b);
  }

  /* ───────── GitHub Contents API ───────── */
  function url(c, file) {
    return 'https://api.github.com/repos/' + encodeURIComponent(c.owner) + '/' + encodeURIComponent(c.repo) + '/contents/' + encodeURIComponent(file);
  }
  function hdr(c, extra) {
    return Object.assign({ Authorization: 'Bearer ' + c.token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }, extra || {});
  }
  async function ghFetch(u, opt) {
    let r;
    try { r = await _fetch(u, opt); } catch (_) { throw netErr(); }
    return r;
  }
  async function explain(r) {
    let j = {}; try { j = await r.json(); } catch (_) {}
    if (r.status === 401) return httpErr(401, 'GitHub 토큰이 맞지 않거나 만료됐어요 — 설정에서 다시 넣어 주세요');
    if (r.status === 403 && /rate limit/i.test(j.message || '')) return httpErr(429, 'GitHub 요청 한도를 넘었어요 — 잠시 뒤 다시 해 주세요');
    if (r.status === 403) return httpErr(403, '이 토큰은 데이터 저장소에 쓸 권한이 없어요 (Contents: Read and write 필요)');
    if (r.status === 404) return httpErr(404, '데이터 저장소나 파일을 찾지 못했어요 — 저장소 이름과 토큰의 저장소 선택을 확인해 주세요');
    return httpErr(r.status >= 400 ? r.status : 500, 'GitHub 오류 ' + r.status + (j.message ? ' — ' + j.message : ''));
  }
  /** 파일 읽기 — 같은 내용이면 304(요청 한도 안 씀)로 캐시를 쓴다 */
  async function load(file) {
    const c = cfg(); if (!configured()) throw httpErr(400, 'GitHub 저장소가 설정되지 않았어요');
    const hit = cache[file];
    // 방금(1.5초 안) 읽었거나 내가 쓴 파일은 다시 묻지 않는다 — 한 번 저장에 여러 번 계산해도 핸드폰이 느려지지 않게
    if (hit && hit.at && Date.now() - hit.at < 1500) return hit;
    const r = await ghFetch(url(c, file) + '?ref=' + encodeURIComponent(c.branch || 'main') + '&t=' + Date.now(),
      { headers: hdr(c, hit && hit.etag ? { 'If-None-Match': hit.etag } : {}), cache: 'no-store' });
    if (r.status === 304 && hit) { hit.at = Date.now(); return hit; }
    if (!r.ok) throw await explain(r);
    const j = await r.json();
    let text = j.content != null && j.encoding === 'base64' && j.content !== '' ? b64d(j.content) : null;
    if (text == null) {   // 1MB 넘는 파일 — 원문으로 다시
      const rr = await ghFetch(url(c, file) + '?ref=' + encodeURIComponent(c.branch || 'main'), { headers: hdr(c, { Accept: 'application/vnd.github.raw' }), cache: 'no-store' });
      if (!rr.ok) throw await explain(rr);
      text = await rr.text();
    }
    const v = { text, sha: j.sha, etag: r.headers && r.headers.get ? r.headers.get('ETag') : null, at: Date.now() };
    cache[file] = v;
    return v;
  }
  async function save(file, text, sha, message) {
    const c = cfg();
    const r = await ghFetch(url(c, file), {
      method: 'PUT', headers: hdr(c, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ message, content: b64e(text), sha, branch: c.branch || 'main' }),
    });
    if (r.status === 409 || r.status === 422) { delete cache[file]; const e = httpErr(409, 'conflict'); e.conflict = true; throw e; }
    if (!r.ok) throw await explain(r);
    const j = await r.json();
    cache[file] = { text, sha: j.content && j.content.sha, etag: null, at: Date.now() };
  }

  /* ───────── CSV ───────── */
  function splitCSV(line) {
    const out = []; let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
      else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur);
    return out.map(s => s.trim());
  }
  function table(text) {
    let t = String(text || ''); if (t.charCodeAt(0) === 0xfeff) t = t.slice(1);
    const lines = t.split(/\r?\n/).filter(l => l.trim());
    if (!lines.length) return { head: [], rows: [] };
    const head = splitCSV(lines[0]);
    return { head, rows: lines.slice(1).map(l => { const c = splitCSV(l), o = {}; head.forEach((h, i) => { o[h] = c[i] == null ? '' : c[i]; }); return o; }) };
  }
  function cell(v) {
    let s = v == null ? '' : String(v);
    s = s.replace(/[\r\n]+/g, ' ').trim();
    if (/^[=+\-@]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
    return /[",]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  const eolOf = t => (String(t).includes('\r\n') ? '\r\n' : '\n');

  /** 한 줄 덧붙이기 — build(rows) 가 새 행(또는 {dup}) 을 만든다. 충돌하면 새로 읽고 다시. */
  async function append(key, build, message) {
    const file = FILES[key];
    for (let i = 0; i < 5; i++) {
      if (i) delete cache[file];
      const f = await load(file);
      const t = table(f.text);
      if (!t.head.length) throw httpErr(500, file + ' 헤더를 읽지 못했어요');
      const row = build(t.rows);
      if (row && row.__dup) return row;
      const eol = eolOf(f.text), many = Array.isArray(row) ? row : [row];
      const text = f.text + (f.text.length && !f.text.endsWith('\n') ? eol : '') + many.map(o => t.head.map(h => cell(o[h])).join(',')).join(eol) + eol;
      try { await save(file, text, f.sha, message(row)); return row; }
      catch (e) { if (!e.conflict) throw e; await new Promise(r => setTimeout(r, 300 + Math.random() * 700)); }
    }
    throw httpErr(409, '다른 기기와 동시에 저장하느라 실패했어요 — 다시 눌러 주세요');
  }

  /** 기준표 고쳐 쓰기 — make(table) 가 새 행 목록을 돌려준다. 충돌하면 새로 읽고 다시. BOM·줄바꿈 유지. */
  async function rewrite(key, make, message) {
    const file = FILES[key];
    for (let i = 0; i < 5; i++) {
      if (i) delete cache[file];
      const f = await load(file); const t = table(f.text);
      if (!t.head.length) throw httpErr(500, file + ' 헤더를 읽지 못했어요');
      const res = make(t), rows = res.rows;
      const bom = f.text.charCodeAt(0) === 0xfeff ? '\ufeff' : '', eol = eolOf(f.text);
      const text = bom + [t.head.join(','), ...rows.map(o => t.head.map(h => cell(o[h])).join(','))].join(eol) + eol;
      try { await save(file, text, f.sha, typeof message === 'function' ? message(res) : message); return res; }
      catch (e) { if (!e.conflict) throw e; await new Promise(r => setTimeout(r, 300 + Math.random() * 700)); }
    }
    throw httpErr(409, '다른 기기와 동시에 저장하느라 실패했어요 — 다시 눌러 주세요');
  }

  /* ───────── 날짜·숫자 (서버와 같음) ───────── */
  const p2 = n => String(n).padStart(2, '0');
  const today = (d = new Date()) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  const nowText = (d = new Date()) => `${today(d)} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  function when(s, endOfDay) {
    const m = String(s || '').match(/(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (!m) return NaN;
    if (m[4] != null) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)).getTime();
    return new Date(+m[1], +m[2] - 1, +m[3], endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0).getTime();
  }
  function scanAt(v) {
    const s = String(v || '');
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return nowText();
    const t = when(s), n = Date.now();
    return t > n - 7 * 86400000 && t < n + 5 * 60000 ? s : nowText();
  }
  function addDays(day, n) { const [y, m, d] = day.split('-').map(Number); return today(new Date(y, m - 1, d + n)); }
  function nextNo(rows, col, prefix, day) {
    const base = prefix + '-' + (day || today()).replace(/-/g, '') + '-'; let max = 0;
    for (const r of rows) { const m = String(r[col] || '').match(new RegExp('^' + base + '(\\d+)$')); if (m) max = Math.max(max, +m[1]); }
    return base + p2(max + 1);
  }
  const num = v => { const t = String(v == null ? '' : v).replace(/[,\s원]/g, ''); if (!t) return NaN; const n = Number(t); return Number.isFinite(n) ? n : NaN; };
  const clean = (v, max = 40) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
  const CHO = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
  const chosung = s => String(s).replace(/\(.*?\)/g, '').split('').map(ch => { const c = ch.charCodeAt(0) - 0xac00; return c >= 0 && c < 11172 ? CHO[Math.floor(c / 588)] : ''; }).join('');
  const unitCol = head => head.find(h => h.startsWith('기본단위')) || '기본단위(g/ml/개)';
  const r2 = n => Math.round(n * 100) / 100;

  /* ───────── 재고 계산 (scan_stock_serve.js snapshot 과 같은 규칙, 판매 소모 제외) ───────── */
  async function readAll() {
    const keys = ['item', 'recv', 'count', 'waste', 'conv', 'sales', 'recipe'];
    const got = await Promise.all(keys.map(k => load(FILES[k]).then(f => table(f.text), e => { if (e.status === 404 && k !== 'item') return { head: [], rows: [] }; throw e; })));
    const o = {}; keys.forEach((k, i) => { o[k] = got[i]; }); return o;
  }
  function compute(T) {
    const uc = unitCol(T.item.head);
    const items = T.item.rows.filter(r => /^ITM-\d{4}$/.test(r.id)).map(r => ({
      id: r.id, name: r['이름'], unit: r[uc] || '개', category: r['카테고리'], loc: r['기본 보관위치'],
      abc: r['ABC등급'], barcode: r['바코드'], shelfDays: num(r['보관일수']) > 0 ? num(r['보관일수']) : null,
      expMgmt: String(r['유통기한관리'] || '').toUpperCase() !== 'N', cho: r['초성검색어'] || chosung(r['이름']),
      count: null, stock: 0, inQty: 0, wasteQty: 0, lastIn: null, expiry: null, perPack: null, perPackFrom: '', history: [],
      useQty: 0, daily: 0, safety: 0, target: 0, pending: 0, level: '', need: 0, useWarn: '',
    }));
    const byId = Object.fromEntries(items.map(x => [x.id, x]));
    for (const r of T.conv.rows) { const x = byId[r.item_id], q = num(r['매입단위량']); if (x && q > 0) { x.perPack = q; x.perPackFrom = '17_단위환산' + (r['매입단위'] ? ' · ' + r['매입단위'] : ''); x.packName = r['매입단위'] || ''; } }
    for (const r of T.count.rows) {
      const x = byId[r.item_id]; if (!x) continue;
      const t = when(r['일시'], true), q = num(r['실사 수량']);
      if (!Number.isFinite(t) || !Number.isFinite(q)) continue;
      if (!x.count || t >= x.count.t) x.count = { t, qty: q, at: r['일시'], by: r['담당자'] };
      x.history.push({ t, kind: 'count', no: r['실사번호'], qty: q, at: r['일시'], by: r['담당자'] });
    }
    for (const r of T.recv.rows) {
      const x = byId[r.item_id]; if (!x) continue;
      const t = when(r['등록시각'] || r['입고일'], !r['등록시각']);
      const q = num(r['정규화수량']), packs = num(r['매입수량']);
      if (!Number.isFinite(q)) continue;
      x.history.push({ t, kind: q < 0 ? 'undo' : 'in', no: r['입고번호'], qty: q, packs, at: r['등록시각'] || r['입고일'], by: r['담당자'], expiry: r['유통기한'], note: r['납품서번호'] });
      if (!x.perPack && packs > 0 && q > 0) { x.perPack = q / packs; x.perPackFrom = '최근 입고 비율'; }
      else if (x.perPackFrom === '최근 입고 비율' && packs > 0 && q > 0) x.perPack = q / packs;
    }
    for (const r of T.waste.rows) {
      const x = byId[r.item_id]; if (!x) continue;
      const t = when(r['일시'], true), q = num(r['수량']);
      if (!Number.isFinite(q)) continue;
      x.history.push({ t, kind: q < 0 ? 'wundo' : 'waste', no: r['폐기번호'], qty: -q, at: r['일시'], by: r['담당자'], note: r['사유'] });
    }
    const now = Date.now(), use = SL.usage(T);
    for (const x of items) {
      x.history.sort((a, b) => (b.t || 0) - (a.t || 0));
      const base = x.count ? x.count.t : -Infinity;
      let s = x.count ? x.count.qty : 0;
      const undone = new Set(x.history.filter(h => h.kind === 'undo' || h.kind === 'wundo').map(h => String(h.no).replace(/-X$/, '')));
      for (const h of x.history) {
        if (h.kind === 'count' || !(h.t > base)) continue;
        s += h.qty;
        if (h.kind === 'in') x.inQty += h.qty;
        if (h.kind === 'waste' || h.kind === 'wundo') x.wasteQty += -h.qty;
      }
      x.stock = r2(s);
      SL.applyUsage(x, use.byId[x.id]);   // 판매 이론 소모 · 부족 판정 (PC 와 같은 규칙, 입고 대기는 0)
      const ins = x.history.filter(h => h.kind === 'in' && !undone.has(h.no));
      if (ins.length) x.lastIn = ins[0].at;
      const exps = ins.map(h => when(h.expiry, true)).filter(t => Number.isFinite(t) && t >= now - 86400000).sort((a, b) => a - b);
      if (exps.length) x.expiry = today(new Date(exps[0]));
      x.history = x.history.slice(0, 12).map(h => Object.assign({}, h, { undone: (h.kind === 'in' || h.kind === 'waste') && undone.has(h.no) }));
    }
    const warnings = SL.warnings(T, items);
    return { items, salesRows: T.sales.rows.length, recvRows: T.recv.rows.length, countRows: T.count.rows.length, recipeCount: SL.parseRecipes(T.recipe).byRid.size,
      usage: Object.assign({}, use.meta, { note: use.meta.note || '', github: true }), warnings };
  }
  async function snapshot() { return compute(await readAll()); }
  async function tablesAndSnap() { const T = await readAll(); const s = compute(T); return { T, s }; }
  async function findItem(id) {
    const s = await snapshot(); const x = s.items.find(i => i.id === id);
    if (!x) throw httpErr(404, '01_품목에 없는 품목이에요: ' + id);
    return { s, x };
  }
  const slim = s => Object.assign(s, { items: s.items.map(x => Object.assign({}, x, { history: undefined })), now: nowText() });

  /** 17_단위환산 — 품목당 한 줄로 고쳐 쓰기 (서버 upsertConv 와 같음) */
  async function upsertConv(list) {
    const file = FILES.conv;
    for (let i = 0; i < 5; i++) {
      if (i) delete cache[file];
      const f = await load(file); const t = table(f.text);
      if (!t.head.length) throw httpErr(500, '17_단위환산.csv 헤더를 읽지 못했어요');
      for (const c of list) {
        const r = t.rows.find(o => o.item_id === c.id);
        if (r) { r['매입단위량'] = c.per; if (c.pack) r['매입단위'] = c.pack; }
        else t.rows.push({ item_id: c.id, '매입단위': c.pack || '', '매입단위량': c.per, '발주단위': '', '발주단위량': '', '비고': '스캔재고 앱에서 입력' });
      }
      const bom = f.text.charCodeAt(0) === 0xfeff ? '﻿' : '', eol = eolOf(f.text);
      const text = bom + [t.head.join(','), ...t.rows.map(o => t.head.map(h => cell(o[h])).join(','))].join(eol) + eol;
      try { await save(file, text, f.sha, '1개당 양 ' + list.map(c => c.id).join(' ')); return; }
      catch (e) { if (!e.conflict) throw e; }
    }
    throw httpErr(409, '다른 기기와 동시에 저장하느라 실패했어요 — 다시 눌러 주세요');
  }

  /* ───────── API (서버와 같은 모양) ───────── */
  const API = {
    'GET api/state': async () => slim(await snapshot()),
    'GET api/item': async q => (await findItem(clean(q.get('id'), 9).toUpperCase())).x,

    'POST api/receive': async b => {
      const id = clean(b.item_id, 9).toUpperCase();
      const { x } = await findItem(id);
      const packs = num(b.packs), per = num(b.perPack);
      if (!(packs > 0) || packs > 9999) throw httpErr(400, '수량은 1 이상이어야 해요');
      if (!(per > 0) || per > 1e7) throw httpErr(400, '1개당 ' + x.unit + ' 값을 넣어 주세요');
      let exp = clean(b.expiry, 10);
      if (exp && !/^\d{4}-\d{2}-\d{2}$/.test(exp)) throw httpErr(400, '유통기한 형식은 YYYY-MM-DD 예요');
      const price = b.price === '' || b.price == null ? '' : num(b.price);
      if (price !== '' && !(price >= 0)) throw httpErr(400, '단가가 숫자가 아니에요');
      const at = scanAt(b.at), day = at.slice(0, 10), qty = r2(packs * per);
      let expAuto = false;
      if (!exp && x.expMgmt && x.shelfDays > 0) { exp = addDays(day, x.shelfDays); expAuto = true; }
      let convSaved = false;
      if (!String(x.perPackFrom).startsWith('17_단위환산')) { await upsertConv([{ id, per, pack: clean(b.packName, 10) }]); convSaved = true; }
      const row = await append('recv', rows => {
        // 핸드폰 보관분 재전송(응답을 못 받고 다시 보냄) — 같은 품목·같은 찍은 시각·같은 수량이면 이미 저장된 것
        if (b.client_id) { const d = rows.find(r => r.item_id === id && r['등록시각'] === at && num(r['정규화수량']) === qty); if (d) return { __dup: true, no: d['입고번호'] }; }
        return { '입고번호': nextNo(rows, '입고번호', 'R', day), '입고일': day, '등록시각': at, '공급처': clean(b.supplier), '담당자': clean(b.staff, 20),
          '납품서번호': '', '사진(파일명)': '', '발주서_id': '', 'item_id': id, '매입수량': packs, '정규화수량': qty, '단가': price,
          '유통기한': exp, '배치코드': '', '보관위치': x.loc, '배치 잔량': qty };
      }, r => '입고 ' + r['입고번호'] + ' ' + x.name + ' +' + qty + x.unit);
      const no = row.__dup ? row.no : row['입고번호'];
      return { ok: true, no, qty, expiry: exp, expAuto, convSaved, replay: !!row.__dup, item: (await findItem(id)).x };
    },

    'POST api/waste': async b => {
      const id = clean(b.item_id, 9).toUpperCase();
      const { x } = await findItem(id);
      const q = num(b.qty);
      if (!(q > 0) || q > 1e7) throw httpErr(400, '폐기 수량은 0보다 커야 해요');
      const reason = WASTE_REASONS.includes(b.reason) ? b.reason : '기타', at = scanAt(b.at), qq = r2(q);
      const row = await append('waste', rows => {
        if (b.client_id) { const d = rows.find(r => r.item_id === id && r['일시'] === at && num(r['수량']) === qq); if (d) return { __dup: true, no: d['폐기번호'] }; }
        return { '폐기번호': nextNo(rows, '폐기번호', 'W', at.slice(0, 10)), '일시': at, '담당자': clean(b.staff, 20), 'item_id': id, '수량': qq,
          '단위': x.unit, '사유': reason, '사진(파일명)': '', '메모': clean(b.memo, 60) };
      }, r => '폐기 ' + r['폐기번호'] + ' ' + x.name + ' -' + qq + x.unit);
      return { ok: true, no: row.__dup ? row.no : row['폐기번호'], qty: qq, replay: !!row.__dup, item: (await findItem(id)).x };
    },

    'POST api/undo': async b => {
      const no = clean(b.no, 20);
      if (/^W-\d{8}-\d+$/.test(no)) {
        let src = null;
        const row = await append('waste', rows => {
          src = rows.find(r => r['폐기번호'] === no);
          if (!src) throw httpErr(404, '폐기번호를 찾지 못했어요: ' + no);
          if (rows.some(r => r['폐기번호'] === no + '-X')) throw httpErr(409, '이미 되돌린 폐기예요');
          return { '폐기번호': no + '-X', '일시': src['일시'], '담당자': clean(b.staff, 20) || src['담당자'], 'item_id': src.item_id,
            '수량': -num(src['수량']), '단위': src['단위'], '사유': src['사유'], '사진(파일명)': '', '메모': '되돌림 ' + nowText() };
        }, () => '폐기 되돌림 ' + no);
        return { ok: true, item: (await findItem(row.item_id)).x };
      }
      if (!/^R-\d{8}-\d+$/.test(no)) throw httpErr(400, '되돌릴 입고번호가 올바르지 않아요');
      const row = await append('recv', rows => {
        const src = rows.find(r => r['입고번호'] === no);
        if (!src) throw httpErr(404, '입고번호를 찾지 못했어요: ' + no);
        if (rows.some(r => r['입고번호'] === no + '-X')) throw httpErr(409, '이미 되돌린 입고예요');
        return { '입고번호': no + '-X', '입고일': today(), '등록시각': nowText(), '공급처': src['공급처'], '담당자': clean(b.staff, 20) || src['담당자'],
          '납품서번호': '역분개:' + no, '사진(파일명)': '', '발주서_id': src['발주서_id'], 'item_id': src.item_id,
          '매입수량': -num(src['매입수량']), '정규화수량': -num(src['정규화수량']), '단가': src['단가'], '유통기한': '', '배치코드': '',
          '보관위치': src['보관위치'], '배치 잔량': 0 };
      }, () => '입고 되돌림 ' + no);
      return { ok: true, item: (await findItem(row.item_id)).x };
    },

    'POST api/count': async b => {
      const id = clean(b.item_id, 9).toUpperCase();
      const { x } = await findItem(id);
      const q = num(b.qty);
      if (!(q >= 0) || q > 1e8) throw httpErr(400, '실사 수량은 0 이상 숫자여야 해요');
      const at = scanAt(b.at);
      const row = await append('count', rows => {
        if (b.client_id) { const d = rows.find(r => r.item_id === id && r['일시'] === at && num(r['실사 수량']) === q); if (d) return { __dup: true, no: d['실사번호'] }; }
        return { '실사번호': nextNo(rows, '실사번호', 'C', at.slice(0, 10)), '일시': at, '담당자': clean(b.staff, 20), '대상등급': x.abc,
          'item_id': id, '실사 수량': q, '사유': clean(b.memo) || '스캐너 실사' };
      }, r => '실사 ' + r['실사번호'] + ' ' + x.name + ' ' + q + x.unit);
      return { ok: true, no: row.__dup ? row.no : row['실사번호'], replay: !!row.__dup, item: (await findItem(id)).x };
    },

    'POST api/register': async b => {
      const bc = clean(b.barcode, 20), name = clean(b.name, 40);
      const unit = ['g', 'ml', '개'].includes(b.unit) ? b.unit : '';
      if (!name) throw httpErr(400, '품목 이름을 넣어 주세요');
      if (!unit) throw httpErr(400, '기본단위를 g · ml · 개 중에서 골라 주세요');
      if (bc && !/^(\d{8}|\d{12,14})$/.test(bc)) throw httpErr(400, '바코드는 숫자 8·12·13·14자리예요');
      let head = null;
      const row = await append('item', rows => {
        if (bc && rows.some(r => r['바코드'] === bc)) throw httpErr(409, '이미 등록된 바코드예요');
        let max = 0; for (const r of rows) { const m = String(r.id).match(/^ITM-(\d{4})$/); if (m) max = Math.max(max, +m[1]); }
        return { 'id': 'ITM-' + String(max + 1).padStart(4, '0'), '이름': name, '초성검색어': chosung(name), '__unit': unit,
          '카테고리': clean(b.category, 20), '기본 보관위치': clean(b.loc, 20) || '건창고', 'ABC등급': 'C', '부패성': '',
          '유통기한관리': 'Y', '수율%': 100, '바코드': bc, '보관일수': '' };
      }, r => '새 품목 ' + r.id + ' ' + name);
      return { ok: true, item: (await findItem(row.id)).x };
    },

    'POST api/perpack': async b => {
      const list = Array.isArray(b.items) ? b.items : [];
      if (!list.length || list.length > 500) throw httpErr(400, '저장할 품목이 없어요');
      const items = (await snapshot()).items, out = [];
      for (const c of list) {
        const id = clean(c.item_id, 9).toUpperCase(), x = items.find(i => i.id === id);
        if (!x) throw httpErr(404, '01_품목에 없는 품목이에요: ' + id);
        const per = num(c.perPack);
        if (!(per > 0) || per > 1e7) throw httpErr(400, x.name + ' — 1개당 ' + x.unit + ' 값이 올바르지 않아요');
        out.push({ id, per, pack: clean(c.packName, 10) });
      }
      await upsertConv(out);
      return Object.assign({ ok: true, saved: out.length }, { items: slim(await snapshot()).items });
    },
  };
  Object.assign(API, {
    /* 레시피 */
    'GET api/recipes': async () => SL.recipes(await readAll()),
    'POST api/recipe': async b => {
      const T = await readAll();
      const res = await rewrite('recipe', t => SL.saveRecipe(Object.assign({}, T, { recipe: t }), b), r => (r.isNew ? '레시피 추가 ' : '레시피 고침 ') + r.rid + ' ' + String(b.menu || '').slice(0, 30));
      return Object.assign({ ok: true, rid: res.rid, isNew: res.isNew }, SL.recipes(await readAll()));
    },
    'POST api/recipe/delete': async b => {
      const T = await readAll();
      const res = await rewrite('recipe', t => SL.deleteRecipe(Object.assign({}, T, { recipe: t }), b.rid), r => '레시피 삭제 ' + b.rid + ' ' + r.menu);
      return Object.assign({ ok: true, menu: res.menu }, SL.recipes(await readAll()));
    },
    /* 판매 입력 — 12_사용판매 에 덧붙이기 */
    'POST api/sales': async b => {
      const T = await readAll();
      const rows = SL.salesRows(T, b, today());
      await append('sales', () => rows, () => '판매 ' + b.date + ' ' + rows.length + '줄');
      return { ok: true, saved: rows.length };
    },
    /* 판매 한눈에 · 예측 · 재고 경고 */
    'GET api/insight': async q => {
      const { T, s } = await tablesAndSnap();
      const days = Math.max(7, Math.min(90, +q.get('days') || 14));
      return { insight: SL.insight(T, s.items, { days }), warnings: s.warnings, usage: s.usage, now: nowText() };
    },
    /* 품목 삭제 — 01_품목·17_단위환산 에서만 뺀다. 입고·실사·폐기 기록은 그대로(원본 불변). 레시피가 쓰면 막는다. */
    'POST api/item/delete': async b => {
      const id = clean(b.item_id, 9).toUpperCase();
      const T = await readAll();
      if (!T.item.rows.some(r => r.id === id)) throw httpErr(404, '01_품목에 없는 품목이에요: ' + id);
      const users = SL.itemInUse(T, id);
      if (users.length) throw httpErr(409, '레시피에서 쓰고 있어 지울 수 없어요: ' + users.join(', ') + ' — 레시피에서 먼저 빼 주세요');
      const name = (T.item.rows.find(r => r.id === id) || {})['이름'] || id;
      await rewrite('item', t => ({ rows: t.rows.filter(r => r.id !== id) }), '품목 삭제 ' + id + ' ' + name);
      if (T.conv.rows.some(r => r.item_id === id)) await rewrite('conv', t => ({ rows: t.rows.filter(r => r.item_id !== id) }), '1개당 양 삭제 ' + id);
      return { ok: true, id, name };
    },
  });

  // 새 품목: 기본단위 열 이름이 파일마다 다를 수 있어 append 직전에 맞춘다
  const _append = append;
  append = async function (key, build, message) {
    if (key !== 'item') return _append(key, build, message);
    return _append(key, rows => {
      const r = build(rows); if (r.__dup) return r;
      const f = cache[FILES.item]; const col = unitCol(table(f ? f.text : '').head);
      r[col] = r.__unit; delete r.__unit; return r;
    }, message);
  };

  async function call(method, path, body) {
    const u = new URL(String(path).replace(/^\//, ''), 'http://x/');
    const fn = API[method + ' ' + u.pathname.replace(/^\//, '')];
    if (!fn) throw httpErr(404, '없는 기능: ' + path);
    return method === 'GET' ? fn(u.searchParams) : fn(body || {});
  }
  /** 연결 확인 — 품목 파일을 읽어 본다 */
  async function test(c) {
    const prev = cfg(); setCfg(c);
    try { const f = await load(FILES.item); const t = table(f.text); if (!t.head.includes('id')) throw httpErr(400, '01_품목.csv 형식이 아니에요'); return t.rows.length; }
    catch (e) { setCfg(prev); throw e; }
  }

  const GHB = { configured, cfg, setCfg, call, test, FILES, _inject(o) { if (o.fetch) _fetch = o.fetch; if ('store' in o) _store = o.store; for (const k in cache) delete cache[k]; }, _compute: compute, _table: table };
  if (typeof module === 'object' && module.exports) module.exports = GHB; else root.GHB = GHB;
})(typeof window !== 'undefined' ? window : globalThis);
