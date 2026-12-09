/* 스캔재고 — 레시피 · 판매 소모 · 예측 · 재고 경고 (계산만, 저장은 하지 않음)
 *
 * 브라우저(GitHub 모드, gh_backend.js)와 Node(PC 서버 scan_stock_serve.js · 시험)가 같은 파일을 쓴다.
 * 입력은 CSV 를 읽은 표 { head:[열 이름], rows:[{열:값}] } 이고, 결과는 화면·엑셀이 바로 쓰는 모양이다.
 *
 *   usage()     판매 이론 소모 — order_suggest.js 의 usage 와 같은 규칙(일평균 14일 · 커버 3일 · 안전 3일)
 *                 · 구분='취소'는 뺀다. 서비스·직원식·시식은 만들어 나갔으므로 넣는다.
 *                 · 반조리(레시피 안의 레시피)는 펼치고, 순환은 건너뛴다.
 *                 · 수율적용=Y 면 매입량 = 정량 ÷ (수율% ÷ 100). 수율%가 비면 100% 로 계산하고 경고.
 *                 · 레시피 단위 ≠ 품목 기본단위면 '판정 불가'로 표시(소모는 빼지 않음).
 *   recipes()   레시피 목록(메뉴별로 묶음) + 원가(최근 입고 단가 × 정량)
 *   saveRecipe() / deleteRecipe()  14_레시피 새 행 목록을 만든다 (파일 쓰기는 호출한 쪽이)
 *   salesRows() 판매 입력 → 12_사용판매 행
 *   insight()   판매 한눈에(일별·메뉴별·요일별) + 판매 예측 + 재고 예측
 *   warnings()  애매한 재고 — 실사 없음 · 마이너스 · 실사 오래됨 · 단위 불일치 · 수율 빈칸 · 1개당 양 없음 · 기한 지남 · 레시피 없는 판매 메뉴 …
 *
 * 예측 방법(설명 가능하게 단순):
 *   메뉴별 하루 예상 = 같은 요일 평균(최근 4주, 2번 이상 있을 때) × 0.6 + 최근 14일 평균 × 0.4
 *                     (같은 요일 기록이 2번 미만이면 최근 14일 평균만)
 *   재고 예측 = 지금 재고 − Σ(날짜별 메뉴 예상 판매 × 레시피 정량). 판매가 기록된 마지막 날 다음 날부터 뺀다.
 */
(function (root) {
  'use strict';
  const DAY = 86400000;
  const WD = ['일', '월', '화', '수', '목', '금', '토'];
  const CHANNELS = ['홀', '배달', '예약', '포장'];
  const KINDS = ['정상', '취소', '서비스', '직원식', '시식'];
  const UNITS = ['g', 'ml', '개'];

  /* ───────── 작은 도구 ───────── */
  const p2 = n => String(n).padStart(2, '0');
  const iso = d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  const num = v => { const t = String(v == null ? '' : v).replace(/[,\s원]/g, ''); if (!t) return NaN; const n = Number(t); return Number.isFinite(n) ? n : NaN; };
  const r1 = n => Math.round(n * 10) / 10, r2 = n => Math.round(n * 100) / 100, r3 = n => Math.round(n * 1000) / 1000;
  const clean = (v, max = 40) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  function toDay(s) {
    const m = String(s || '').match(/(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
    if (!m) return null;
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const dayMs = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const addD = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  const norm = s => String(s == null ? '' : s).replace(/[\s()_\-[\]{}]/g, '').toLowerCase();
  const menuKey = s => norm(String(s).replace(/\([^)]*\)|\[[^\]]*\]/g, '').replace(/[–—]/g, ''));
  const col = (head, ...names) => { for (const n of names) { const h = head.find(x => x === n); if (h) return h; } for (const n of names) { const h = head.find(x => x.startsWith(n)); if (h) return h; } return names[0]; };

  /* ───────── 품목표 ───────── */
  function itemMap(itemT) {
    const uc = col(itemT.head, '기본단위(g/ml/개)', '기본단위');
    const m = new Map();
    for (const r of itemT.rows) {
      const id = String(r.id || '').trim();
      if (!/^ITM-\d{4}$/.test(id)) continue;
      const y = num(r['수율%']), sf = num(r['안전재고']);
      m.set(id, { id, name: r['이름'] || id, unit: String(r[uc] || '').trim(), yieldPct: Number.isFinite(y) && y > 0 ? y : null, safetyFix: Number.isFinite(sf) && sf >= 0 ? sf : null });
    }
    return m;
  }

  /* ───────── 레시피 표 → 레시피ID별 ───────── */
  function recipeCols(head) {
    return {
      rid: col(head, '레시피ID'), menu: col(head, '메뉴명'), price: col(head, '판매가'), portion: col(head, '1인분중량'),
      trait: col(head, '특성'), method: col(head, '조리법'), active: col(head, '판매중'),
      target: col(head, '대상(item_id 또는 sub_recipe_id)', '대상'), qty: col(head, '정량'), unit: col(head, '단위'), apply: col(head, '수율적용'),
    };
  }
  function parseRecipes(recipeT) {
    const C = recipeCols(recipeT.head);
    const byRid = new Map(), menuToRid = new Map(), keyToRid = new Map(), meta = new Map(), menuDup = new Map();
    for (const r of recipeT.rows) {
      const rid = String(r[C.rid] || '').trim();
      if (!rid) continue;
      if (!byRid.has(rid)) byRid.set(rid, []);
      byRid.get(rid).push({ target: String(r[C.target] || '').trim(), qty: num(r[C.qty]), qtyRaw: r[C.qty], unit: String(r[C.unit] || '').trim(), apply: /^(y|yes|예|적용)$/i.test(String(r[C.apply] || '').trim()) });
      const menu = String(r[C.menu] || '').trim();
      if (!meta.has(rid)) meta.set(rid, { rid, menu, price: num(r[C.price]), portion: num(r[C.portion]), trait: r[C.trait] || '', method: r[C.method] || '', active: !/^n/i.test(String(r[C.active] || 'Y').trim()) });
      if (!menu) continue;
      if (!menuToRid.has(menu)) menuToRid.set(menu, rid);
      const k = menuKey(menu);
      if (!keyToRid.has(k)) keyToRid.set(k, rid);
      else if (keyToRid.get(k) !== rid) { if (!menuDup.has(k)) menuDup.set(k, new Set([keyToRid.get(k)])); menuDup.get(k).add(rid); }
    }
    return { C, byRid, menuToRid, keyToRid, meta, menuDup };
  }
  /** 레시피 1인분이 품목을 얼마나 쓰는지 (반조리 펼침) */
  function exploder(R, items) {
    const cache = new Map(), cycles = new Set(), badLines = new Set(), unknownTargets = new Set(), unitMismatch = new Map(), yieldMissing = new Set();
    function explode(rid, stack) {
      stack = stack || [];
      if (cache.has(rid)) return cache.get(rid);
      const out = new Map(); cache.set(rid, out);
      const lines = R.byRid.get(rid); if (!lines) return out;
      for (const line of lines) {
        const t = line.target;
        if (!t) { badLines.add(`${rid} · 대상 비어 있음`); continue; }
        if (!Number.isFinite(line.qty) || line.qty <= 0) { badLines.add(`${rid} · ${t} 정량 "${line.qtyRaw == null ? '' : line.qtyRaw}"`); continue; }
        const looksRecipe = /^rec/i.test(t) || (!/^itm/i.test(t) && R.byRid.has(t));
        if (looksRecipe) {
          if (t === rid || stack.includes(t)) { cycles.add([...stack, rid, t].join(' → ')); continue; }
          const child = explode(t, [...stack, rid]);
          for (const [k, v] of child) out.set(k, (out.get(k) || 0) + v * line.qty);
          continue;
        }
        const item = items.get(t);
        if (!item) { unknownTargets.add(t); continue; }
        let q = line.qty;
        if (line.apply) { if (item.yieldPct === null) yieldMissing.add(item.id); else if (item.yieldPct !== 100) q = q * 100 / item.yieldPct; }
        if (line.unit && item.unit && norm(line.unit) !== norm(item.unit)) { if (!unitMismatch.has(item.id)) unitMismatch.set(item.id, new Set()); unitMismatch.get(item.id).add(line.unit); }
        out.set(t, (out.get(t) || 0) + q);
      }
      return out;
    }
    return { explode, cycles, badLines, unknownTargets, unitMismatch, yieldMissing };
  }
  const ridOf = (R, menu) => R.menuToRid.get(menu) || R.keyToRid.get(menuKey(menu)) || null;

  /* ───────── 판매 표 → 정리된 판매 줄 ───────── */
  function parseSales(salesT, R) {
    const h = salesT.head;
    const c = { date: col(h, '일자'), ch: col(h, '채널'), menu: col(h, '메뉴'), qty: col(h, '수량'), amt: col(h, '금액'), kind: col(h, '구분') };
    const out = []; let cancelled = 0, blankKind = 0, badQty = 0, badDate = 0;
    for (const r of salesT.rows) {
      const kind = String(r[c.kind] || '').trim();
      if (/^취소/.test(kind)) { cancelled++; continue; }
      if (!kind) blankKind++;
      const q = num(r[c.qty]); if (!Number.isFinite(q) || q <= 0) { badQty++; continue; }
      const d = toDay(r[c.date]); if (!d) { badDate++; continue; }
      const menu = String(r[c.menu] || '').trim();
      const rid = R ? ridOf(R, menu) : null;
      const amt = num(r[c.amt]);
      out.push({ day: dayMs(d), d, menu, rid, show: rid && R.meta.get(rid) && R.meta.get(rid).menu ? R.meta.get(rid).menu : (menu || '(메뉴 비어 있음)'), qty: q, amount: Number.isFinite(amt) ? amt : 0, hasAmt: Number.isFinite(amt), kind: kind || '정상', ch: String(r[c.ch] || '').trim() });
    }
    return { list: out, cancelled, blankKind, badQty, badDate };
  }

  /* ───────── 판매 이론 소모 (order_suggest usage 와 같은 규칙) ───────── */
  function usage(T, opt) {
    opt = opt || {};
    const base = opt.base ? toDay(opt.base) : new Date();
    const days = opt.days || 14, cover = opt.cover == null ? 3 : opt.cover, safetyDays = opt.safetyDays == null ? 3 : opt.safetyDays;
    const items = itemMap(T.item), R = parseRecipes(T.recipe), X = exploder(R, items);
    const S = parseSales(T.sales, R);
    const unmatched = new Map(), emptyRecipes = new Set(), byItem = new Map();
    for (const s of S.list) {
      if (!s.rid) { unmatched.set(s.menu || '(메뉴 비어 있음)', (unmatched.get(s.menu || '(메뉴 비어 있음)') || 0) + s.qty); continue; }
      const parts = X.explode(s.rid);
      if (!parts.size) { emptyRecipes.add(s.rid); continue; }
      for (const [id, q] of parts) {
        let u = byItem.get(id); if (!u) { u = new Map(); byItem.set(id, u); }
        const k = iso(s.d); u.set(k, (u.get(k) || 0) + q * s.qty);
      }
    }
    const from = iso(addD(base, -(days - 1))), to = iso(base);
    const byId = {};
    for (const [id, u] of byItem) {
      const item = items.get(id); if (!item) continue;
      let used = 0; for (const [k, q] of u) if (k >= from && k <= to) used += q;
      const daily = used / days;
      const safety = item.safetyFix !== null ? item.safetyFix : daily * safetyDays;
      byId[id] = { item_id: id, byDay: Object.fromEntries([...u].map(([k, q]) => [k, r3(q)])), daily: r3(daily), safety: r3(safety), target: r3(daily * cover + safety), pending: 0, unitMismatch: X.unitMismatch.has(id), yieldMissing: X.yieldMissing.has(id) };
    }
    return {
      byId,
      meta: { ok: R.byRid.size > 0 && S.list.length > 0, date: to, days, cover, safetyDays, note: !R.byRid.size ? '14_레시피 0행 — 레시피를 등록하면 판매 소모가 계산돼요' : !S.list.length ? '12_사용판매 0행 — 판매를 넣으면 계산돼요' : '',
        unmatched: Object.fromEntries(unmatched), cancelled: S.cancelled, badLines: [...X.badLines], unknownTargets: [...X.unknownTargets], cycles: [...X.cycles], emptyRecipes: [...emptyRecipes],
        unitMismatch: Object.fromEntries([...X.unitMismatch].map(([k, v]) => [k, [...v]])), yieldMissing: [...X.yieldMissing], menuDup: [...R.menuDup].map(([k, v]) => [...v]) },
    };
  }

  /** 스냅샷 품목에 판매 소모·부족 판정을 붙인다 (scan_stock_serve.js snapshot 과 같은 규칙) */
  function applyUsage(x, u, todayIso) {
    x.useQty = 0; x.daily = 0; x.safety = 0; x.target = 0; x.pending = 0; x.level = ''; x.need = 0; x.useWarn = ''; delete x.daysLeft;
    if (u) {
      if (u.unitMismatch) x.useWarn = '레시피 단위가 품목 단위와 달라 판매 소모를 빼지 못했어요';
      else {
        const ts = (x.history || []).map(h => h.t).filter(Number.isFinite);
        const first = ts.length ? iso(new Date(Math.min(...ts))) : null;
        const from = x.count ? String(x.count.at).slice(0, 10) : first;
        for (const [d, q] of Object.entries(u.byDay)) if (from && (x.count ? d > from : d >= from)) x.useQty += q;
        x.useQty = r2(x.useQty);
        x.stock = r2(x.stock - x.useQty);
      }
      x.daily = u.daily; x.safety = u.safety; x.target = u.target; x.pending = u.pending || 0;
    }
    if ((x.history && x.history.length) || x.count) {
      if (x.stock <= 0) x.level = 'out';
      else if (x.daily > 0 && x.stock <= x.safety) x.level = 'low';
      else if (x.daily > 0 && x.stock + x.pending < x.target) x.level = 'order';
      if (x.daily > 0 && x.stock + x.pending < x.target) x.need = Math.ceil(x.target - x.stock - x.pending);
      if (x.daily > 0) x.daysLeft = Math.max(0, Math.floor(x.stock / x.daily * 10) / 10);
    }
    return x;
  }

  /* ───────── 레시피 목록 ───────── */
  function lastPrices(recvT) {
    const m = new Map();
    for (const r of (recvT ? recvT.rows : [])) {
      const id = r.item_id, p = num(r['단가']), q = num(r['정규화수량']);
      if (!id || !(p > 0) || !(q > 0)) continue;
      const t = String(r['등록시각'] || r['입고일'] || '');
      const o = m.get(id); if (!o || t >= o.t) m.set(id, { t, p });
    }
    return m;
  }
  function recipes(T) {
    const items = itemMap(T.item), R = parseRecipes(T.recipe), X = exploder(R, items), price = lastPrices(T.recv);
    const S = parseSales(T.sales || { head: [], rows: [] }, R);
    const sold = new Map(); for (const s of S.list) if (s.rid) sold.set(s.rid, (sold.get(s.rid) || 0) + s.qty);
    const list = [...R.byRid.keys()].map(rid => {
      const m = R.meta.get(rid);
      const lines = R.byRid.get(rid).map(l => {
        const it = items.get(l.target), isRec = !it && (R.byRid.has(l.target) || /^rec/i.test(l.target));
        const warn = [];
        if (!l.target) warn.push('대상 비어 있음');
        else if (!it && !isRec) warn.push('01_품목에 없는 대상');
        if (!(l.qty > 0)) warn.push('정량 이상');
        if (it && l.unit && it.unit && norm(l.unit) !== norm(it.unit)) warn.push('단위가 품목(' + it.unit + ')과 달라요');
        if (it && l.apply && it.yieldPct === null) warn.push('수율% 비어 있음 (100%로 계산)');
        return { target: l.target, name: it ? it.name : isRec ? (R.meta.get(l.target) ? R.meta.get(l.target).menu + ' (반조리)' : l.target) : l.target, qty: Number.isFinite(l.qty) ? l.qty : null, unit: l.unit, itemUnit: it ? it.unit : '', apply: l.apply, sub: isRec, warn };
      });
      let cost = 0, costKnown = true;
      for (const [id, q] of X.explode(rid)) { const p = price.get(id); if (p) cost += p.p * q; else costKnown = false; }
      return Object.assign({}, m, { price: Number.isFinite(m.price) ? m.price : null, portion: Number.isFinite(m.portion) ? m.portion : null, lines, cost: cost ? Math.round(cost) : null, costKnown,
        costRate: cost && m.price > 0 ? r1(cost / m.price * 100) : null, sold: sold.get(rid) || 0, usedBy: [...R.byRid].filter(([k, ls]) => k !== rid && ls.some(l => l.target === rid)).map(([k]) => R.meta.get(k).menu || k),
        warn: lines.some(l => l.warn.length) });
    });
    const unmatched = new Map(); for (const s of S.list) if (!s.rid) unmatched.set(s.menu, (unmatched.get(s.menu) || 0) + s.qty);
    return { recipes: list, unmatchedMenus: [...unmatched].sort((a, b) => b[1] - a[1]).map(([menu, qty]) => ({ menu, qty })),
      items: [...items.values()].map(i => ({ id: i.id, name: i.name, unit: i.unit, yieldPct: i.yieldPct })) };
  }

  /* ───────── 레시피 저장·삭제 (새 행 목록을 돌려준다) ───────── */
  function err(status, msg) { const e = new Error(msg); e.status = status; e.code = status; return e; }
  function saveRecipe(T, b) {
    const C = recipeCols(T.recipe.head), items = itemMap(T.item), R = parseRecipes(T.recipe);
    const menu = clean(b.menu, 40);
    if (!menu) throw err(400, '메뉴 이름을 넣어 주세요');
    let rid = clean(b.rid, 20);
    if (rid && !R.byRid.has(rid)) throw err(404, '없는 레시피예요: ' + rid);
    const other = R.keyToRid.get(menuKey(menu));
    if (other && other !== rid) throw err(409, '같은 이름의 메뉴가 이미 있어요 (' + other + ')');
    const price = b.price === '' || b.price == null ? '' : num(b.price);
    if (price !== '' && !(price >= 0 && price < 1e8)) throw err(400, '판매가는 숫자로 넣어 주세요');
    const portion = b.portion === '' || b.portion == null ? '' : num(b.portion);
    if (portion !== '' && !(portion > 0 && portion < 1e6)) throw err(400, '1인분 중량은 숫자로 넣어 주세요');
    const lines = Array.isArray(b.lines) ? b.lines : [];
    if (!lines.length) throw err(400, '재료를 한 줄 이상 넣어 주세요');
    if (lines.length > 60) throw err(400, '재료는 60줄까지예요');
    if (!rid) { let max = 0; for (const k of R.byRid.keys()) { const m = k.match(/^REC-(\d+)$/i); if (m) max = Math.max(max, +m[1]); } rid = 'REC-' + String(max + 1).padStart(3, '0'); }
    const seen = new Set(), outLines = [];
    for (const l of lines) {
      const t = clean(l.target, 20).toUpperCase();
      const it = items.get(t), isRec = /^REC-/i.test(t) && R.byRid.has(t);
      if (!it && !isRec) throw err(400, '재료 "' + (l.target || '') + '" 를 01_품목·레시피에서 찾지 못했어요');
      if (t === rid) throw err(400, '자기 자신을 재료로 넣을 수 없어요');
      if (isRec && recipeUses(R, t, rid)) throw err(400, t + ' 가 이 메뉴를 다시 쓰고 있어 순환돼요');
      if (seen.has(t)) throw err(400, (it ? it.name : t) + ' 가 두 번 들어 있어요 — 한 줄로 합쳐 주세요');
      seen.add(t);
      const q = num(l.qty);
      if (!(q > 0 && q < 1e7)) throw err(400, (it ? it.name : t) + ' 정량을 0보다 큰 숫자로 넣어 주세요');
      const unit = isRec ? '개' : UNITS.includes(l.unit) ? l.unit : it.unit;
      if (!UNITS.includes(unit)) throw err(400, (it ? it.name : t) + ' 단위를 g · ml · 개 중에서 골라 주세요');
      outLines.push({ t, q, unit, apply: l.apply ? 'Y' : 'N' });
    }
    const active = b.active === false || /^n/i.test(String(b.active || '')) ? 'N' : 'Y';
    const mk = l => ({ [C.rid]: rid, [C.menu]: menu, [C.price]: price, [C.portion]: portion, [C.trait]: clean(b.trait, 40), [C.method]: clean(b.method, 200),
      [C.active]: active, [C.target]: l.t, [C.qty]: l.q, [C.unit]: l.unit, [C.apply]: l.apply });
    const fresh = outLines.map(mk);
    const rows = [], firstIdx = T.recipe.rows.findIndex(r => String(r[C.rid] || '').trim() === rid);
    T.recipe.rows.forEach((r, i) => { if (i === firstIdx) rows.push(...fresh); if (String(r[C.rid] || '').trim() !== rid) rows.push(r); });
    if (firstIdx < 0) rows.push(...fresh);
    return { rid, rows, isNew: firstIdx < 0 };
  }
  function recipeUses(R, from, target, seen) {
    seen = seen || new Set(); if (seen.has(from)) return false; seen.add(from);
    for (const l of R.byRid.get(from) || []) { if (l.target === target) return true; if (R.byRid.has(l.target) && recipeUses(R, l.target, target, seen)) return true; }
    return false;
  }
  function deleteRecipe(T, rid) {
    const C = recipeCols(T.recipe.head), R = parseRecipes(T.recipe);
    rid = clean(rid, 20);
    if (!R.byRid.has(rid)) throw err(404, '없는 레시피예요: ' + rid);
    const users = [...R.byRid].filter(([k, ls]) => k !== rid && ls.some(l => l.target === rid)).map(([k]) => R.meta.get(k).menu || k);
    if (users.length) throw err(409, '다른 메뉴가 이 반조리를 쓰고 있어요: ' + users.join(', '));
    return { rows: T.recipe.rows.filter(r => String(r[C.rid] || '').trim() !== rid), menu: R.meta.get(rid).menu };
  }
  /** 품목 삭제 전 확인 — 레시피가 쓰고 있으면 막는다 */
  function itemInUse(T, id) {
    const R = parseRecipes(T.recipe);
    return [...R.byRid].filter(([, ls]) => ls.some(l => l.target === id)).map(([k]) => R.meta.get(k).menu || k);
  }

  /* ───────── 판매 입력 → 12_사용판매 행 ───────── */
  function salesRows(T, b, todayIso) {
    const h = T.sales.head;
    if (!h.length) throw err(500, '12_사용판매.csv 헤더를 읽지 못했어요');
    const c = { date: col(h, '일자'), ch: col(h, '채널'), menu: col(h, '메뉴'), qty: col(h, '수량'), amt: col(h, '금액'), kind: col(h, '구분') };
    const date = clean(b.date, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !toDay(date)) throw err(400, '날짜는 YYYY-MM-DD 예요');
    if (todayIso && date > todayIso) throw err(400, '오늘보다 뒤 날짜의 판매는 넣을 수 없어요');
    const ch = CHANNELS.includes(b.channel) ? b.channel : '홀';
    const kind = KINDS.includes(b.kind) ? b.kind : '정상';
    const list = (Array.isArray(b.rows) ? b.rows : []).filter(r => r && (num(r.qty) > 0));
    if (!list.length) throw err(400, '수량을 넣은 메뉴가 없어요');
    if (list.length > 200) throw err(400, '한 번에 200줄까지예요');
    return list.map(r => {
      const menu = clean(r.menu, 40); if (!menu) throw err(400, '메뉴 이름이 빈 줄이 있어요');
      const q = num(r.qty); if (!(q > 0 && q < 1e5)) throw err(400, menu + ' 수량이 올바르지 않아요');
      const a = r.amount === '' || r.amount == null ? '' : num(r.amount);
      if (a !== '' && !(a >= 0 && a < 1e10)) throw err(400, menu + ' 금액이 올바르지 않아요');
      return { [c.date]: date, [c.ch]: ch, [c.menu]: menu, [c.qty]: q, [c.amt]: a, [c.kind]: kind };
    });
  }

  /* ───────── 판매 한눈에 + 예측 ───────── */
  function forecastFor(series, lastDay, target) {
    // series: Map(dayMs → qty) 커버 기간 [start, lastDay] 안에서 없는 날 = 0
    const vals = [], start = series.start;
    for (let t = Math.max(start, lastDay - 13 * DAY); t <= lastDay; t += DAY) vals.push(series.get(t) || 0);
    const overall = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
    const wd = new Date(target).getDay(), same = [];
    for (let t = lastDay; t >= Math.max(start, lastDay - 27 * DAY); t -= DAY) if (new Date(t).getDay() === wd) same.push(series.get(t) || 0);
    return same.length >= 2 ? same.reduce((a, b) => a + b, 0) / same.length * 0.6 + overall * 0.4 : overall;
  }
  function insight(T, snapItems, opt) {
    opt = opt || {};
    const today = opt.base ? toDay(opt.base) : new Date();
    const todayMs = dayMs(today);
    const range = Math.max(7, Math.min(90, opt.days || 14));
    const horizon = Math.max(3, Math.min(14, opt.horizon || 7));
    const items = itemMap(T.item), R = parseRecipes(T.recipe), X = exploder(R, items), S = parseSales(T.sales, R);
    const list = S.list.filter(s => s.day <= todayMs);
    const out = { base: iso(today), range, horizon, hasSales: list.length > 0, hasRecipes: R.byRid.size > 0, method: '같은 요일 평균(최근 4주)×0.6 + 최근 14일 평균×0.4 · 같은 요일 기록이 2번 미만이면 최근 14일 평균' };
    if (!list.length) { out.daily = []; out.menus = []; out.weekday = []; out.forecast = { days: [], menus: [] }; out.stock = stockForecast(); out.kpi = null; return out; }
    const first = Math.min(...list.map(s => s.day)), last = Math.max(...list.map(s => s.day));
    const from = Math.max(first, last - (range - 1) * DAY), prevFrom = from - range * DAY;
    // 일별
    const dayQ = new Map(), dayA = new Map();
    for (const s of list) { dayQ.set(s.day, (dayQ.get(s.day) || 0) + s.qty); dayA.set(s.day, (dayA.get(s.day) || 0) + s.amount); }
    const daily = []; for (let t = from; t <= last; t += DAY) daily.push({ d: iso(new Date(t)), wd: WD[new Date(t).getDay()], qty: r1(dayQ.get(t) || 0), amount: Math.round(dayA.get(t) || 0) });
    // 메뉴별 (기간 · 직전 같은 길이 기간)
    const M = new Map();
    for (const s of list) {
      let m = M.get(s.show); if (!m) { m = { menu: s.show, rid: s.rid, qty: 0, amount: 0, prev: 0, series: new Map(), price: null, kinds: {} }; m.series.start = first; M.set(s.show, m); }
      m.series.set(s.day, (m.series.get(s.day) || 0) + s.qty);
      if (s.day >= from) { m.qty += s.qty; m.amount += s.amount; m.kinds[s.kind] = (m.kinds[s.kind] || 0) + s.qty; }
      else if (s.day >= prevFrom) m.prev += s.qty;
    }
    const tot = { qty: 0, amount: 0, prev: 0, prevAmount: 0, svc: 0 };
    for (const s of list) { if (s.day >= from) { tot.qty += s.qty; tot.amount += s.amount; if (s.kind !== '정상') tot.svc += s.qty; } else if (s.day >= prevFrom) { tot.prev += s.qty; tot.prevAmount += s.amount; } }
    const spanDays = Math.round((last - from) / DAY) + 1, prevDays = Math.max(0, Math.min(range, Math.round((from - first) / DAY)));
    // 예측: 마지막 판매일 다음 날 ~ 오늘 + horizon − 1
    const fStart = last + DAY, fEnd = Math.max(todayMs + (horizon - 1) * DAY, fStart + (horizon - 1) * DAY);
    const fDays = []; for (let t = fStart; t <= fEnd && fDays.length < 21; t += DAY) fDays.push(t);
    const menus = [...M.values()].map(m => {
      const avgPrice = m.qty > 0 && m.amount > 0 ? m.amount / m.qty : (m.rid && R.meta.get(m.rid) && R.meta.get(m.rid).price > 0 ? R.meta.get(m.rid).price : 0);
      const f = fDays.map(t => r1(forecastFor(m.series, last, t)));
      return { menu: m.menu, rid: m.rid, qty: r1(m.qty), amount: Math.round(m.amount), share: tot.qty ? r1(m.qty / tot.qty * 100) : 0, perDay: r1(m.qty / spanDays),
        change: prevDays >= range && m.prev > 0 ? r1((m.qty - m.prev) / m.prev * 100) : null, kinds: m.kinds, forecast: f, forecastTotal: r1(f.reduce((a, b) => a + b, 0)),
        forecastAmount: Math.round(f.reduce((a, b) => a + b, 0) * avgPrice), avgPrice: Math.round(avgPrice), noRecipe: !m.rid, series: m.series };
    }).sort((a, b) => b.qty - a.qty || a.menu.localeCompare(b.menu));
    // 요일별 평균 (커버 기간 전체)
    const wdSum = Array(7).fill(0), wdN = Array(7).fill(0);
    for (let t = first; t <= last; t += DAY) { const w = new Date(t).getDay(); wdSum[w] += dayQ.get(t) || 0; wdN[w]++; }
    const weekday = [1, 2, 3, 4, 5, 6, 0].map(w => ({ wd: WD[w], avg: wdN[w] ? r1(wdSum[w] / wdN[w]) : null, n: wdN[w] }));
    // 예측 정확도 — 최근 7일을 그 전 기록만으로 맞혀 봄 (기록이 21일 이상일 때)
    let accuracy = null;
    if ((last - first) / DAY >= 20) {
      const errs = [];
      for (let t = last - 6 * DAY; t <= last; t += DAY) {
        let f = 0; for (const m of M.values()) { const sub = new Map([...m.series].filter(([k]) => k < t)); sub.start = first; f += forecastFor(sub, t - DAY, t); }
        const a = dayQ.get(t) || 0; errs.push(Math.abs(a - f) / Math.max(a, 1));
      }
      accuracy = Math.max(0, Math.round(100 - errs.reduce((x, y) => x + y, 0) / errs.length * 100));
    }
    out.firstDay = iso(new Date(first)); out.lastDay = iso(new Date(last)); out.spanDays = spanDays;
    out.kpi = { qty: r1(tot.qty), amount: Math.round(tot.amount), perDay: r1(tot.qty / spanDays), amountPerDay: Math.round(tot.amount / spanDays), svc: r1(tot.svc), cancelled: S.cancelled,
      change: prevDays >= range && tot.prev > 0 ? r1((tot.qty - tot.prev) / tot.prev * 100) : null, amountChange: prevDays >= range && tot.prevAmount > 0 ? r1((tot.amount - tot.prevAmount) / tot.prevAmount * 100) : null,
      menus: menus.filter(m => m.qty > 0).length, accuracy, staleDays: Math.round((todayMs - last) / DAY) };
    out.daily = daily;
    out.weekday = weekday;
    const fdList = fDays.map((t, i) => ({ d: iso(new Date(t)), wd: WD[new Date(t).getDay()], qty: r1(menus.reduce((a, m) => a + m.forecast[i], 0)), amount: Math.round(menus.reduce((a, m) => a + m.forecast[i] * m.avgPrice, 0)) }));
    out.forecast = { days: fdList, menus: menus.map(m => ({ menu: m.menu, rid: m.rid, total: m.forecastTotal, amount: m.forecastAmount, byDay: m.forecast })) };
    out.menus = menus.map(m => { const o = Object.assign({}, m); delete o.series; delete o.forecast; return o; });
    out.stock = stockForecast(menus, fDays);
    return out;

    function stockForecast(menusF, days) {
      menusF = menusF || []; days = days || [];
      const useBy = new Map();   // item → [day i → qty]
      for (const m of menusF) {
        if (!m.rid) continue;
        for (const [id, q] of X.explode(m.rid)) {
          if (X.unitMismatch.has(id)) continue;
          let a = useBy.get(id); if (!a) { a = days.map(() => 0); useBy.set(id, a); }
          m.forecast.forEach((f, i) => { a[i] += f * q; });
        }
      }
      return (snapItems || []).map(x => {
        const a = useBy.get(x.id) || days.map(() => 0);
        let s = x.stock, outDate = null, lowDate = null; const proj = [];
        days.forEach((t, i) => {
          s -= a[i]; proj.push(r1(s));
          if (outDate === null && s <= 0 && (x.stock > 0)) outDate = iso(new Date(t));
          if (lowDate === null && x.safety > 0 && s <= x.safety && x.stock > x.safety) lowDate = iso(new Date(t));
        });
        const use = a.reduce((p, q) => p + q, 0);
        const perDay = days.length ? use / days.length : 0;
        return { id: x.id, name: x.name, unit: x.unit, stock: x.stock, safety: x.safety || 0, use: r1(use), perDay: r1(perDay), projected: proj, endStock: proj.length ? proj[proj.length - 1] : x.stock,
          outDate, lowDate, daysLeft: perDay > 0 ? Math.max(0, r1(x.stock / perDay)) : null, mismatch: X.unitMismatch.has(x.id), tracked: !!(x.count || x.lastIn || x.inQty || x.useQty) };
      }).filter(r => r.use > 0 || r.tracked).sort((p, q) => (p.daysLeft == null ? 1e9 : p.daysLeft) - (q.daysLeft == null ? 1e9 : q.daysLeft));
    }
  }

  /* ───────── 재고 경고 (애매한 재고) ───────── */
  function warnings(T, snapItems, opt) {
    opt = opt || {};
    const today = opt.base ? toDay(opt.base) : new Date(), todayIso = iso(today);
    const staleDays = opt.staleDays || 14;
    const items = itemMap(T.item), R = parseRecipes(T.recipe), X = exploder(R, items), S = parseSales(T.sales, R);
    const used = new Set(); for (const rid of R.byRid.keys()) for (const id of X.explode(rid).keys()) used.add(id);
    const W = [];
    const add = (lv, kind, x, msg, fix) => W.push({ level: lv, kind, id: x.id, name: x.name, unit: x.unit, msg, fix });
    for (const x of snapItems || []) {
      const active = !!(x.count || x.lastIn || x.inQty || x.wasteQty || x.useQty || (x.history && x.history.length));
      if (x.stock < 0) add('high', 'neg', x, '계산 재고가 마이너스(' + r1(x.stock) + x.unit + ') — 입고 누락이나 레시피 정량을 확인하고 실사로 맞춰 주세요', 'count');
      if (active && !x.count) add('mid', 'nocount', x, '실사 기록이 없어 입고' + (x.useQty ? '·판매' : '') + '만으로 계산한 숫자예요 — 한 번 세어 주세요', 'count');
      if (x.count && x.count.at) {
        const ago = Math.floor((dayMs(today) - dayMs(toDay(x.count.at) || today)) / DAY);
        if (ago >= staleDays && (x.inQty || x.useQty || x.wasteQty)) add('low', 'stale', x, '마지막 실사가 ' + ago + '일 전이에요 — 그 뒤 입고·소모가 쌓였어요', 'count');
      }
      if (x.useWarn || X.unitMismatch.has(x.id)) add('high', 'unit', x, '레시피 단위(' + [...(X.unitMismatch.get(x.id) || [])].join('·') + ')가 품목 단위(' + x.unit + ')와 달라 판매 소모를 못 빼요', 'recipe');
      if (X.yieldMissing.has(x.id)) add('low', 'yield', x, '레시피에 수율적용=Y 인데 품목의 수율%가 비어 있어 100%로 계산했어요', 'recipe');
      if (!(x.perPack > 0) && (used.has(x.id) || x.inQty)) add('low', 'perpack', x, '1개당 양이 없어 스캔 즉시 입고·발주 환산이 안 돼요', 'perpack');
      if (x.expiry && x.expiry < todayIso && x.stock > 0) add('mid', 'expired', x, '유통기한(' + x.expiry + ')이 지난 입고분이 남아 있을 수 있어요 — 폐기했다면 기록해 주세요', 'waste');
      if (used.has(x.id) && !active && x.stock <= 0) add('mid', 'norecord', x, '레시피에 쓰는 재료인데 입고·실사 기록이 없어요', 'count');
    }
    // 레시피 쪽
    for (const t of X.unknownTargets) W.push({ level: 'high', kind: 'target', id: t, name: t, msg: '레시피 재료 "' + t + '" 가 01_품목에 없어요', fix: 'recipe' });
    for (const b of X.badLines) W.push({ level: 'mid', kind: 'badline', id: b.split(' · ')[0], name: b, msg: '레시피 정량·대상이 비었거나 이상해요: ' + b, fix: 'recipe' });
    for (const c of X.cycles) W.push({ level: 'mid', kind: 'cycle', id: c, name: c, msg: '레시피가 서로를 재료로 써서 순환돼요: ' + c, fix: 'recipe' });
    const unmatched = new Map(); for (const s of S.list) if (!s.rid) unmatched.set(s.menu, (unmatched.get(s.menu) || 0) + s.qty);
    for (const [menu, q] of unmatched) W.push({ level: 'mid', kind: 'nomenu', id: menu, name: menu, msg: '판매 ' + r1(q) + '개가 기록됐는데 레시피가 없어 재료 소모를 못 빼요', fix: 'newRecipe' });
    const order = { high: 0, mid: 1, low: 2 };
    return W.sort((a, b) => order[a.level] - order[b.level] || String(a.name).localeCompare(String(b.name)));
  }

  const SL = { usage, applyUsage, recipes, saveRecipe, deleteRecipe, itemInUse, salesRows, insight, warnings, recipeCols, parseRecipes, CHANNELS, KINDS, UNITS, _iso: iso, _toDay: toDay };
  if (typeof module === 'object' && module.exports) module.exports = SL; else root.StockLogic = SL;
})(typeof window !== 'undefined' ? window : globalThis);
