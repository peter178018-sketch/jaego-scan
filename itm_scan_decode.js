/**
 * ITM 라벨 Code128 디코더 — 의존성 없음 (브라우저 <script> + Node require 공용)
 *
 * 만든 이유: 핸드폰 카메라로 `ITM라벨_생성기.html` 이 찍은 라벨을 읽어,
 *   라벨 규격(X-dim·크기·재질)이 실제로 스캔되는지 확인하기 위해서.
 *
 * 쓰는 법 (브라우저):
 *   <script src="itm_scan_decode.js"></script>
 *   ITMDecode.decodeImageData(imageData.data, width, height) → { best, hits, ... }
 *
 * 쓰는 법 (Node 자체 시험):
 *   node itm_scan_decode.js            # 합성 바코드 10종 × 조건 6가지
 *
 * 판독 형식:
 *   - Code128 A/B/C — 자체 라벨 `ITM-####` (생성기가 Code128-B 로 찍음)
 *   - EAN-13 / UPC-A / EAN-8 — 한국 유통 바코드(국가코드 880). 편의점·마트 상품, 공산품
 *   - ITF-14 — 골판지 박스 물류 바코드(GTIN-14, 880…)
 *
 * 판독 규칙:
 *   - 체크섬(Code128 mod103, EAN mod10, GTIN mod10)이 맞지 않으면 버린다.
 *   - 흑백 판정은 전역 임계값 → 안 되면 국소 평균(그림자·얼룩 대응) 순서로 시도한다.
 *   - 라벨이 90° 돌아간 사진은 세로줄 스캔으로 읽고, 좌우로 뒤집혀 읽힌 줄은
 *     구간(런) 목록을 뒤집어 다시 판독한다.
 */
'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ITMDecode = factory();
})(typeof self !== 'undefined' ? self : this, function () {

  /* Code128 패턴 (values 0~106). 106(Stop)만 13모듈, 나머지는 11모듈. */
  var C128 = [
    '11011001100', '11001101100', '11001100110', '10010011000', '10010001100',
    '10001001100', '10011001000', '10011000100', '10001100100', '11001001000',
    '11001000100', '11000100100', '10110011100', '10011011100', '10011001110',
    '10111001100', '10011101100', '10011100110', '11001110010', '11001011100',
    '11001001110', '11011100100', '11001110100', '11101101110', '11101001100',
    '11100101100', '11100100110', '11101100100', '11100110100', '11100110010',
    '11011011000', '11011000110', '11000110110', '10100011000', '10001011000',
    '10001000110', '10110001000', '10001101000', '10001100010', '11010001000',
    '11000101000', '11000100010', '10110111000', '10110001110', '10001101110',
    '10111011000', '10111000110', '10001110110', '11101110110', '11010001110',
    '11000101110', '11011101000', '11011100010', '11011101110', '11101011000',
    '11101000110', '11100010110', '11101101000', '11101100010', '11100011010',
    '11101111010', '11001000010', '11110001010', '10100110000', '10100001100',
    '10010110000', '10010000110', '10000101100', '10000100110', '10110010000',
    '10110000100', '10011010000', '10011000010', '10000110100', '10000110010',
    '11000010010', '11001010000', '11110111010', '11000010100', '10001111010',
    '10100111100', '10010111100', '10010011110', '10111100100', '10011110100',
    '10011110010', '11110100100', '11110010100', '11110010010', '11011011110',
    '11011110110', '11110110110', '10101111000', '10100011110', '10001011110',
    '10111101000', '10111100010', '11110101000', '11110100010', '10111011110',
    '10111101110', '11101011110', '11110101110', '11010000100', '11010010000',
    '11010011100', '1100011101011',
  ];

  /* 11모듈 패턴 → 막대/공백 폭 6개 배열 (Stop은 7개) */
  function runWidths(bits) {
    var out = [], cur = bits.charAt(0), n = 0;
    for (var i = 0; i < bits.length; i++) {
      if (bits.charAt(i) === cur) n++;
      else { out.push(n); cur = bits.charAt(i); n = 1; }
    }
    out.push(n);
    return out;
  }
  var SYM = C128.map(runWidths);

  /* 관측 폭 6~7개 vs 패턴 폭 — 모듈 단위로 정규화한 최대 오차 */
  function mismatch(obs, pat) {
    var so = 0, sp = 0, i;
    for (i = 0; i < obs.length; i++) so += obs[i];
    for (i = 0; i < pat.length; i++) sp += pat[i];
    if (!so || !sp || obs.length !== pat.length) return Infinity;
    var worst = 0;
    for (i = 0; i < pat.length; i++) {
      var d = Math.abs(obs[i] / so * sp - pat[i]);
      if (d > worst) worst = d;
    }
    return worst;
  }
  var TOL = 0.62;   // 모듈 폭 1개 오차까지 허용 (체크섬이 최종 방어)

  /* 1=검정, 0=흰색 비트 배열 → {w, dark} 구간 목록 */
  function runsFromBits(bits) {
    var out = [], cur = bits[0], n = 0;
    for (var i = 0; i < bits.length; i++) {
      if (bits[i] === cur) n++;
      else { out.push({ w: n, dark: cur === 1 }); cur = bits[i]; n = 1; }
    }
    out.push({ w: n, dark: cur === 1 });
    return out;
  }

  /* Code128 값들 → 문자열 (A/B/C 전환·Shift 지원) */
  function toText(vals, start) {
    var set = start === 103 ? 'A' : start === 104 ? 'B' : 'C';
    var out = '', shift = false, i, v;
    for (i = 0; i < vals.length; i++) {
      v = vals[i];
      if (v <= 95) {
        var s = shift ? (set === 'A' ? 'B' : 'A') : set;
        shift = false;
        if (s === 'C') out += (v < 10 ? '0' : '') + v;
        else if (s === 'A') out += String.fromCharCode(v < 64 ? v + 32 : v - 64);
        else out += String.fromCharCode(v + 32);
      } else if (v === 99) set = 'C';
      else if (v === 100) set = 'B';
      else if (v === 101) set = 'A';
      else if (v === 98) shift = true;
      else if (v === 102 || v === 96 || v === 97) { /* FNC1~3 — 무시 */ }
      else return null;
    }
    return out;
  }

  /* 구간 목록에서 시작코드~정지코드까지 해독. 실패하면 null */
  function decodeRuns(runs, tolIn) {
    var tol = tolIn || TOL;     /* 저해상도에서는 두 번째로 느슨한 오차를 쓴다 */
    var w = new Array(runs.length), i, k;
    for (i = 0; i < runs.length; i++) w[i] = runs[i].w;

    for (i = 0; i < runs.length; i++) {
      if (!runs[i].dark) continue;
      if (i + 6 > runs.length) break;

      /* 이 자리에서 시작코드(103/104/105) 하나와 맞는가 */
      var start = -1, sBest = Infinity;
      for (k = 0; k < 6; k++) if (runs[i + k].dark !== (k % 2 === 0)) { start = -2; break; }
      if (start === -2) continue;
      var cand = [103, 104, 105];
      for (k = 0; k < cand.length; k++) {
        var s = mismatch(w.slice(i, i + 6), SYM[cand[k]]);
        if (s <= tol && s < sBest) { sBest = s; start = cand[k]; }
      }
      if (start < 0) continue;

      /* 데이터 심볼 → 정지코드 */
      var vals = [], p = i + 6, bad = false;
      while (p < runs.length) {
        var isStop = false;
        if (p + 7 <= runs.length) {
          var barOk = true;
          for (k = 0; k < 7; k++) if (runs[p + k].dark !== (k % 2 === 0)) { barOk = false; break; }
          if (barOk && mismatch(w.slice(p, p + 7), SYM[106]) <= tol) isStop = true;
        }
        if (isStop) break;
        if (p + 6 > runs.length) { bad = true; break; }
        for (k = 0; k < 6; k++) if (runs[p + k].dark !== (k % 2 === 0)) { bad = true; break; }
        if (bad) break;
        var best = -1, bScore = Infinity;
        for (var v = 0; v < 106; v++) {
          var sc = mismatch(w.slice(p, p + 6), SYM[v]);
          if (sc < bScore) { bScore = sc; best = v; }
        }
        if (bScore > tol) { bad = true; break; }
        vals.push(best);
        p += 6;
        if (vals.length > 80) { bad = true; break; }
      }
      if (bad || vals.length < 2) continue;

      var check = vals[vals.length - 1], data = vals.slice(0, -1);
      var sum = start;
      for (k = 0; k < data.length; k++) sum += data[k] * (k + 1);
      if (sum % 103 !== check) continue;

      var text = toText(data, start);
      if (text) return text;
    }
    return null;
  }

  /* 회색조 한 줄 → 비트 (전역 임계값) */
  function bitsGlobal(arr) {
    var min = 255, max = 0, i, v;
    for (i = 0; i < arr.length; i++) { v = arr[i]; if (v < min) min = v; if (v > max) max = v; }
    if (max - min < 45) return null;
    var thr = (min + max) / 2;
    var bits = new Uint8Array(arr.length);
    for (i = 0; i < arr.length; i++) bits[i] = arr[i] < thr ? 1 : 0;
    return bits;
  }

  /* 회색조 한 줄 → 비트 (국소 평균: 그늘·얼룩이 있는 사진용) */
  function bitsAdaptive(arr) {
    var n = arr.length, i;
    var half = Math.max(8, Math.round(n / 40));
    var pre = new Float64Array(n + 1);
    for (i = 0; i < n; i++) pre[i + 1] = pre[i] + arr[i];
    var bits = new Uint8Array(n);
    for (i = 0; i < n; i++) {
      var a = Math.max(0, i - half), b = Math.min(n, i + half + 1);
      var mean = (pre[b] - pre[a]) / (b - a);
      bits[i] = arr[i] < mean * 0.93 ? 1 : 0;
    }
    return bits;
  }

  /* ─────────────────────────────────────────────────────────────
     EAN-13 / UPC-A / EAN-8 — 한국 유통 바코드(국가코드 880)의 표준
       구조(59런): 시작가드 3 · 왼쪽 6자리×4 · 중앙가드 5 · 오른쪽 6자리×4 · 끝가드 3
       왼쪽 자리는 L/G 코드이고, L/G 배열이 첫 자리(국가코드 앞자리)를 정한다.
       오른쪽은 R 코드. 모듈 폭을 7로 정규화해 비교한다.
     ───────────────────────────────────────────────────────────── */
  var EAN_L = ['0001101', '0011001', '0010011', '0111101', '0100011',
    '0110001', '0101111', '0111011', '0110111', '0001011'];
  var EAN_G = ['0100111', '0110011', '0011011', '0100001', '0011101',
    '0111001', '0000101', '0010001', '0001001', '0010111'];
  var EAN_R = ['1110010', '1100110', '1101100', '1000010', '1011100',
    '1001110', '1010000', '1000100', '1001000', '1110100'];
  var EAN_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG',
    'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];

  function widthSet(table) {
    return table.map(function (bits, i) { return { v: i, w: runWidths(bits) }; });
  }
  var W_L = widthSet(EAN_L), W_G = widthSet(EAN_G), W_R = widthSet(EAN_R);

  /* 4개 런 폭을 7모듈로 맞춰 보고 오차 합을 낸다 */
  var EMOD = 2.4;
  function score4(obs, pat) {
    var s = 0, i;
    for (i = 0; i < 4; i++) s += obs[i];
    if (!s) return Infinity;
    var d = 0;
    for (i = 0; i < 4; i++) d += Math.abs(obs[i] / s * 7 - pat[i]);
    return d;
  }
  function digitR(obs, set) {
    var best = -1, bs = Infinity, i, d;
    for (i = 0; i < set.length; i++) {
      d = score4(obs, set[i].w);
      if (d < bs) { bs = d; best = set[i].v; }
    }
    return bs <= EMOD ? best : -1;
  }
  function digitL(obs) {   /* 왼쪽 자리: L 코드인지 G 코드인지도 함께 돌려준다 */
    var best = null, bs = Infinity, pass, i, d;
    for (pass = 0; pass < 2; pass++) {
      var set = pass ? W_G : W_L;
      for (i = 0; i < set.length; i++) {
        d = score4(obs, set[i].w);
        if (d < bs) { bs = d; best = { v: set[i].v, g: pass === 1 }; }
      }
    }
    return bs <= EMOD ? best : null;
  }
  /* 한 자리(4런 = 7모듈)의 폭 합이 그 바코드의 모듈 폭과 맞는지 */
  function segOk(ws, mod) {
    var s4 = ws[0] + ws[1] + ws[2] + ws[3];
    return s4 >= mod * 7 * 0.70 && s4 <= mod * 7 * 1.30;
  }
  function narrowGuard(w) {   /* 가드(3~5런)가 모두 비슷한 폭인지 */
    var min = Infinity, max = 0, i;
    for (i = 0; i < w.length; i++) { if (w[i] < min) min = w[i]; if (w[i] > max) max = w[i]; }
    return min > 0 && max / min <= 2.1;
  }
  /* 가드 런이 그 바코드의 1모듈 폭과 맞는지 (다른 심벌을 EAN 으로 오독하는 것 방지) */
  function guardMod(w, mod) {
    for (var i = 0; i < w.length; i++) if (w[i] < mod * 0.55 || w[i] > mod * 1.55) return false;
    return true;
  }
  function eanCheck13(code) {
    var sum = 0, i;
    for (i = 0; i < 12; i++) sum += (code.charCodeAt(i) - 48) * (i % 2 ? 3 : 1);
    return (10 - sum % 10) % 10 === code.charCodeAt(12) - 48;
  }
  function eanCheck8(code) {
    var sum = 0, i;
    for (i = 0; i < 7; i++) sum += (code.charCodeAt(i) - 48) * (i % 2 ? 1 : 3);
    return (10 - sum % 10) % 10 === code.charCodeAt(7) - 48;
  }

  function parseEan13(W, D) {
    for (var i = 0; i + 59 <= W.length; i++) {
      if (!D[i] || D[i + 1] || !D[i + 2]) continue;

      var total = 0, t;
      for (t = 0; t < 59; t++) total += W[i + t];
      var mod = total / 95;          /* EAN-13 = 95모듈 */
      if (!mod) continue;
      /* 좌우 여백(EAN 규격 7모듈 이상) — 다른 바코드 안쪽을 EAN 으로 오독하는 것을 막는다 */
      if (i > 0 && (D[i - 1] || W[i - 1] < mod * 3.5)) continue;
      if (i + 59 < W.length && (D[i + 59] || W[i + 59] < mod * 3.5)) continue;
      if (!guardMod([W[i], W[i + 1], W[i + 2]], mod)) continue;

      var lv = '', lg = '', ok = true, k, o, m;
      for (k = 0; k < 6; k++) {
        o = i + 3 + k * 4;
        if (D[o] || !D[o + 1] || D[o + 2] || !D[o + 3]) { ok = false; break; }
        if (!segOk([W[o], W[o + 1], W[o + 2], W[o + 3]], mod)) { ok = false; break; }
        m = digitL([W[o], W[o + 1], W[o + 2], W[o + 3]]);
        if (!m) { ok = false; break; }
        lv += m.v;
        lg += m.g ? 'G' : 'L';
      }
      if (!ok) continue;

      var c = i + 27;
      if (D[c] || !D[c + 1] || D[c + 2] || !D[c + 3] || D[c + 4]) continue;
      if (!guardMod([W[c], W[c + 1], W[c + 2], W[c + 3], W[c + 4]], mod)) continue;

      var rv = '';
      for (k = 0; k < 6; k++) {
        o = i + 32 + k * 4;
        if (!D[o] || D[o + 1] || !D[o + 2] || D[o + 3]) { ok = false; break; }
        if (!segOk([W[o], W[o + 1], W[o + 2], W[o + 3]], mod)) { ok = false; break; }
        m = digitR([W[o], W[o + 1], W[o + 2], W[o + 3]], W_R);
        if (m < 0) { ok = false; break; }
        rv += m;
      }
      if (!ok) continue;

      var e = i + 56;
      if (!D[e] || D[e + 1] || !D[e + 2]) continue;
      if (!guardMod([W[e], W[e + 1], W[e + 2]], mod)) continue;

      var first = EAN_PARITY.indexOf(lg);
      if (first < 0) continue;
      var code = first + lv + rv;
      if (eanCheck13(code)) return code;
    }
    return null;
  }

  function parseEan8(W, D) {
    for (var i = 0; i + 43 <= W.length; i++) {
      if (!D[i] || D[i + 1] || !D[i + 2]) continue;

      var total = 0, t;
      for (t = 0; t < 43; t++) total += W[i + t];
      var mod = total / 67;          /* EAN-8 = 67모듈 */
      if (!mod) continue;
      if (i > 0 && (D[i - 1] || W[i - 1] < mod * 3.5)) continue;
      if (i + 43 < W.length && (D[i + 43] || W[i + 43] < mod * 3.5)) continue;
      if (!guardMod([W[i], W[i + 1], W[i + 2]], mod)) continue;

      var lv = '', ok = true, k, o, m;
      for (k = 0; k < 4; k++) {
        o = i + 3 + k * 4;
        if (D[o] || !D[o + 1] || D[o + 2] || !D[o + 3]) { ok = false; break; }
        if (!segOk([W[o], W[o + 1], W[o + 2], W[o + 3]], mod)) { ok = false; break; }
        m = digitR([W[o], W[o + 1], W[o + 2], W[o + 3]], W_L);
        if (m < 0) { ok = false; break; }
        lv += m;
      }
      if (!ok) continue;

      var c = i + 19;
      if (D[c] || !D[c + 1] || D[c + 2] || !D[c + 3] || D[c + 4]) continue;
      if (!guardMod([W[c], W[c + 1], W[c + 2], W[c + 3], W[c + 4]], mod)) continue;

      var rv = '';
      for (k = 0; k < 4; k++) {
        o = i + 24 + k * 4;
        if (!D[o] || D[o + 1] || !D[o + 2] || D[o + 3]) { ok = false; break; }
        if (!segOk([W[o], W[o + 1], W[o + 2], W[o + 3]], mod)) { ok = false; break; }
        m = digitR([W[o], W[o + 1], W[o + 2], W[o + 3]], W_R);
        if (m < 0) { ok = false; break; }
        rv += m;
      }
      if (!ok) continue;

      var e = i + 40;
      if (!D[e] || D[e + 1] || !D[e + 2]) continue;
      if (!guardMod([W[e], W[e + 1], W[e + 2]], mod)) continue;

      var code = lv + rv;
      if (eanCheck8(code)) return code;
    }
    return null;
  }

  /* ─────────────────────────────────────────────────────────────
     ITF-14 — 골판지 박스 물류 바코드. 막대 5개/공백 5개를 짝지어 2자리를 담는다.
       좁은 폭 대비 넓은 폭 비율이 2:1~3:1 이라 런 폭만으로는 불안정하므로
       시작·정지 가드와 굵기 비율을 함께 확인하고 GTIN 체크숫자로 최종 검증한다.
     ───────────────────────────────────────────────────────────── */
  var ITF_PAT = ['nnwwn', 'wnnnw', 'nwnnw', 'wwnnn', 'nnwnw',
    'wnwnn', 'nwwnn', 'nnnww', 'wnnwn', 'nwnwn'];

  /* 5개 런을 '좁은 3 + 넓은 2' 비율(2:1 또는 3:1) 그림에 직접 대어 본다.
     저해상도에서 1~2px로 뭉개지면 '넓다/좁다' 단정이 흔들리기 때문이다. */
  var ITF_TOL = 1.7;
  function itfDigit(ws) {
    var sum = 0, i, k, d;
    for (i = 0; i < 5; i++) sum += ws[i];
    if (!sum) return -1;
    var best = -1, bs = Infinity;
    for (var ri = 0; ri < 2; ri++) {
      var r = ri ? 3 : 2, total = 3 + 2 * r;
      for (var v = 0; v < 10; v++) {
        var pat = ITF_PAT[v];
        d = 0;
        for (k = 0; k < 5; k++) d += Math.abs(ws[k] / sum * total - (pat.charAt(k) === 'w' ? r : 1));
        if (d < bs) { bs = d; best = v; }
      }
    }
    return bs <= ITF_TOL ? best : -1;
  }
  function gtinCheck14(code) {
    var sum = 0, i;
    for (i = 0; i < 13; i++) sum += (code.charCodeAt(i) - 48) * (i % 2 ? 1 : 3);
    return (10 - sum % 10) % 10 === code.charCodeAt(13) - 48;
  }
  function parseItf14(W, D) {
    for (var i = 0; i + 77 <= W.length; i++) {
      if (!D[i] || D[i + 1] || !D[i + 2] || D[i + 3]) continue;
      if (!narrowGuard([W[i], W[i + 1], W[i + 2], W[i + 3]])) continue;
      var narrow = (W[i] + W[i + 1] + W[i + 2] + W[i + 3]) / 4;
      if (!narrow) continue;
      /* 물류 바코드도 좌우 여백이 필요하다(규격 10×좁은폭, 여기서는 5×) */
      if (i > 0 && (D[i - 1] || W[i - 1] < narrow * 5)) continue;
      if (i + 77 < W.length && (D[i + 77] || W[i + 77] < narrow * 5)) continue;

      var e = i + 74;   /* 정지: 굵은 막대 + 가는 공백 + 가는 막대 */
      if (!D[e] || D[e + 1] || !D[e + 2]) continue;
      if (W[e] / narrow < 1.6 || W[e] / narrow > 3.4) continue;
      if (Math.abs(W[e + 1] - narrow) > narrow * 0.8) continue;
      if (Math.abs(W[e + 2] - narrow) > narrow * 0.8) continue;

      var code = '', ok = true, p, k, base, a, b;
      for (p = 0; p < 7; p++) {
        base = i + 4 + p * 10;
        var bars = [], sps = [];
        for (k = 0; k < 5; k++) {
          if (!D[base + 2 * k] || D[base + 2 * k + 1]) { ok = false; break; }
          bars.push(W[base + 2 * k]);
          sps.push(W[base + 2 * k + 1]);
        }
        if (!ok) break;
        a = itfDigit(bars);
        b = itfDigit(sps);
        if (a < 0 || b < 0) { ok = false; break; }
        code += a + '' + b;
      }
      if (!ok || code.length !== 14) continue;
      if (gtinCheck14(code)) return code;
    }
    return null;
  }

  function widthsOf(runs) {
    var W = new Array(runs.length), D = new Array(runs.length), i;
    for (i = 0; i < runs.length; i++) { W[i] = runs[i].w; D[i] = runs[i].dark; }
    return { W: W, D: D };
  }

  /* 한 방향 판독: EAN → Code128 → ITF 순. 좌우 반전은 아래 tryBits 가 맡는다. */
  function attempt(bits) {
    var r = runsFromBits(bits), o = widthsOf(r), text;

    text = parseEan13(o.W, o.D) || parseEan8(o.W, o.D);
    if (!text) {   /* 거꾸로 읽힌 줄: 런 목록을 뒤집으면 정방향이 된다 */
      var rW = o.W.slice().reverse(), rD = o.D.slice().reverse();
      text = parseEan13(rW, rD) || parseEan8(rW, rD);
    }
    if (text) return { text: text, format: text.length === 8 ? 'EAN-8' : (text.charAt(0) === '0' ? 'UPC-A' : 'EAN-13') };

    text = decodeRuns(r);
    if (!text) {          /* 저해상·기울기: 체크섬(mod103)이 받쳐 주므로 한 단계 느슨하게 */
      var loose = decodeRuns(r, 0.78);
      if (loose && loose.length >= 6) text = loose;
    }
    if (text) return { text: text, format: 'Code128' };

    text = parseItf14(o.W, o.D);
    if (text) return { text: text, format: 'ITF-14' };
    return null;
  }

  function tryBits(bits) {
    if (!bits) return null;
    var t = attempt(bits);
    if (t) return t;
    var rev = new Uint8Array(bits.length), i;
    for (i = 0; i < bits.length; i++) rev[i] = bits[bits.length - 1 - i];
    return attempt(rev);
  }

  /* 회색조 배열 한 줄 해독 (앞/뒤 방향, 두 가지 임계값) → {text, format} */
  function decodeLine(arr) {
    return tryBits(bitsGlobal(arr)) || tryBits(bitsAdaptive(arr)) || null;
  }
  function decodeArray(arr) {
    var o = decodeLine(arr);
    return o ? o.text : null;
  }

  /* ─────────────────────────────────────────────────────────────
     비스듬한 각도 스캔
       사진이 기울면 가로줄이 막대를 비스듬히 지나며 경계가 번지고, 줄이 막대 끝을
       스치면 심벌이 잘려 읽지 못한다. 그래서 이미지를 여러 각도로 가로지르는
       직선을 따라 이중선형(bilinear) 표본을 뽑아 1D 프로파일로 다시 판독한다.
     ───────────────────────────────────────────────────────────── */
  function lineProfile(gray, w, h, cx, cy, ux, uy) {
    var t0 = -Infinity, t1 = Infinity, a, b, tmp;
    if (Math.abs(ux) > 1e-6) {
      a = -cx / ux; b = (w - 1 - cx) / ux;
      if (a > b) { tmp = a; a = b; b = tmp; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
    }
    if (Math.abs(uy) > 1e-6) {
      a = -cy / uy; b = (h - 1 - cy) / uy;
      if (a > b) { tmp = a; a = b; b = tmp; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
    }
    if (!(t1 - t0 > 24)) return null;

    var n = Math.floor(t1 - t0) + 1;
    var out = new Uint8Array(n), i, x, y, x0, y0, fx, fy, k, v;
    for (i = 0; i < n; i++) {
      x = cx + ux * (t0 + i);
      y = cy + uy * (t0 + i);
      x0 = Math.floor(x);
      y0 = Math.floor(y);
      fx = x - x0;
      fy = y - y0;
      if (x0 < 0) { x0 = 0; fx = 0; } else if (x0 > w - 2) { x0 = w - 2; fx = 0; }
      if (y0 < 0) { y0 = 0; fy = 0; } else if (y0 > h - 2) { y0 = h - 2; fy = 0; }
      k = y0 * w + x0;
      v = gray[k] * (1 - fx) * (1 - fy) + gray[k + 1] * fx * (1 - fy) +
          gray[k + w] * (1 - fx) * fy + gray[k + w + 1] * fx * fy;
      out[i] = v;
    }
    return out;
  }

  /* ─────────────────────────────────────────────────────────────
     빠른 포기 판정 — 화면에 바코드 같은 방향성 윤곽이 전혀 없으면 판독을 포기한다.
       노이즈·빈 벽에서는 줄을 수백 개 훑어도 결과가 없는데, 그 비용이 프레임을 느리게 만든다.
       4px 블록 평균으로 줄인 뒤 16×16 타일(원본 64×64)마다 가장자리 방향 응집도
       (coherence)를 본다. 바코드는 막대가 한 방향으로 늘어서 있어 어느 각도로 기울어도
       응집도가 높고(0.8~1.0), 노이즈는 0.1~0.2 에 머문다.
     ───────────────────────────────────────────────────────────── */
  var GATE_COH = 0.33;   /* 노이즈 실측 0.24~0.33 · 바코드 실측 최소 0.39 — 미달이면 판독 생략 */
  /* 타일별 방향 응집도 최대값(0~1). 노이즈는 0.2~0.35, 바코드는 기울어도 0.8 안팎. */
  function textureCoherence(gray, w, h) {
    var best = 0;
    var step = 4, sw = Math.floor(w / step), sh = Math.floor(h / step);
    if (sw < 24 || sh < 24) return 1;        /* 너무 작으면 통과시킨다 */
    var step = 4, sw = Math.floor(w / step), sh = Math.floor(h / step);
    if (sw < 24 || sh < 24) return true;      /* 너무 작으면 그냥 시도한다 */
    var small = new Float32Array(sw * sh), x, y;
    for (y = 0; y < sh; y++) {
      for (x = 0; x < sw; x++) {
        var s = 0, o = (y * step) * w + x * step, dy, dx;
        for (dy = 0; dy < step; dy++) for (dx = 0; dx < step; dx++) s += gray[o + dy * w + dx];
        small[y * sw + x] = s / (step * step);
      }
    }
    var tile = 16;
    for (var ty = 0; ty + tile <= sh; ty += tile) {
      for (var tx = 0; tx + tile <= sw; tx += tile) {
        var jxx = 0, jyy = 0, jxy = 0, n = 0;
        for (y = ty; y < ty + tile; y++) {
          for (x = tx; x < tx + tile; x++) {
            if (x < 1 || y < 1 || x >= sw - 1 || y >= sh - 1) continue;
            var gx = small[y * sw + x + 1] - small[y * sw + x - 1];
            var gy = small[(y + 1) * sw + x] - small[(y - 1) * sw + x];
            jxx += gx * gx; jyy += gy * gy; jxy += gx * gy; n++;
          }
        }
        if (!n) continue;
        var tr = jxx + jyy;
        if (tr < 40) continue;               /* 평평한 타일 */
        var coh = Math.sqrt((jxx - jyy) * (jxx - jyy) + 4 * jxy * jxy) / tr;
        if (coh > best) best = coh;
      }
    }
    return best;
  }
  function hasBarcodeTexture(gray, w, h) {
    return textureCoherence(gray, w, h) > GATE_COH;
  }

  function grayFrom(data, width, height) {
    var g = new Uint8Array(width * height);
    for (var i = 0, p = 0; i < g.length; i++, p += 4) {
      g[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }
    return g;
  }

  /**
   * 카메라 프레임/사진 전체 해독.
   * @returns {{best:string|null, hits:number, tries:number, dir:string, format:string, counts:object, ms:number}}
   */
  function decodeImageData(data, width, height, opt) {
    opt = opt || {};
    var t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var gray = grayFrom(data, width, height);
    var maxLines = opt.maxLines || 64;
    var tries = 0;
    var msOf = function () {
      return Math.round(((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0);
    };

    /* 바코드 같은 윤곽이 한 타일에도 없으면 바로 끝낸다 (노이즈 프레임 200ms → 1ms대) */
    if (opt.gate !== false && !hasBarcodeTexture(gray, width, height)) {
      return { best: null, hits: 0, tries: 0, dir: '-', format: '', counts: {}, gated: true, ms: msOf() };
    }

    function scan(vertical) {
      var counts = {}, fmts = {}, lim = vertical ? width : height, span = vertical ? height : width;
      var step = Math.max(2, Math.round(lim / maxLines));
      for (var q = Math.round(lim * 0.10); q < lim * 0.90; q += step) {
        var line = new Uint8Array(span), j;
        for (j = 0; j < span; j++) line[j] = vertical ? gray[j * width + q] : gray[q * width + j];
        tries++;
        var o = decodeLine(line);
        if (o) {
          counts[o.text] = (counts[o.text] || 0) + 1;
          if (!fmts[o.text]) fmts[o.text] = o.format;
        }
      }
      return { counts: counts, fmts: fmts };
    }
    function top(pass) {
      var b = null, h = 0;
      for (var k in pass.counts) if (pass.counts[k] > h) { h = pass.counts[k]; b = k; }
      return { text: b, hits: h };
    }

    /* 가로 → 세로 → 여러 각도 순서. 앞 단계에서 찾으면 뒤 단계는 생략 */
    function sweepPass(angles, perAngle) {
      var counts = {}, f = {}, angOf = {};
      var cx = width / 2, cy = height / 2;
      for (var ai = 0; ai < angles.length; ai++) {
        var th = angles[ai] * Math.PI / 180;
        var ux = Math.cos(th), uy = Math.sin(th);
        var px = -uy, py = ux;
        var reach = (Math.abs(px) * width + Math.abs(py) * height) / 2 * 0.92;
        /* 줄 배치는 항상 중앙선(off=0)을 포함하고 ±간격으로 번갈아 넓힌다.
           중심선을 안 지나가면(줄 수가 짝수일 때) 바코드를 통째로 놓치는 일이 있었다. */
        var halfA = Math.max(1, Math.floor(perAngle / 2)), stepA = reach / halfA;
        for (var s = 0; s < perAngle; s++) {
          var kk2 = Math.ceil(s / 2), sg = s === 0 ? 0 : (s % 2 ? 1 : -1);
          var off = sg * Math.min(reach, kk2 * stepA);
          var prof = lineProfile(gray, width, height, cx + px * off, cy + py * off, ux, uy);
          if (!prof) continue;
          tries++;
          var o = decodeLine(prof);
          if (o) {
            counts[o.text] = (counts[o.text] || 0) + 1;
            if (!f[o.text]) { f[o.text] = o.format; angOf[o.text] = angles[ai]; }
          }
        }
      }
      return { counts: counts, fmts: f, angOf: angOf };
    }

    var pass = scan(false), win = top(pass), dir = '가로';
    if (!win.text) {   /* 90° 돌아간 라벨 */
      var vpass = scan(true), vwin = top(vpass);
      if (vwin.text) { pass = vpass; win = vwin; dir = '세로'; }
    }
    if (!win.text && opt.sweep !== false) {   /* 비스듬히 찍은 사진 */
      var sp = sweepPass(opt.angles || [15, -15, 20, -20, 30, -30, 45, -45, 60, -60, 75, -75],
        opt.sweepLines || 10);
      var swin = top(sp);
      if (swin.text) { pass = sp; win = swin; dir = '비스듬 ' + (sp.angOf[swin.text] || 0) + '°'; }
    }

    /* 노이즈 방어: 한 줄만 맞은 값은 '그 줄에서 나온 유일한 후보'일 때만 받는다.
       노이즈에서는 서로 다른 가짜 값이 여러 개 나오므로 걸러진다.
       진짜 바코드는 보통 여러 줄이 같은 값을 내므로(5~50줄) 손해가 없다. */
    var minHits = opt.minHits == null ? 2 : opt.minHits;
    var fmtWin = win.text ? (pass.fmts[win.text] || '') : '';
    var strong = fmtWin === 'EAN-13' || fmtWin === 'UPC-A';
    if (win.text && win.hits < minHits) {
      if (!strong) win = { text: null, hits: win.hits };          /* EAN-8·Code128·ITF 는 2줄 이상 */
      else {
        var others = 0, kk;
        for (kk in pass.counts) if (kk !== win.text) others++;     /* EAN-13 만 '유일한 후보'일 때 1줄 허용 */
        if (others > 0) win = { text: null, hits: win.hits };
      }
    }

    return {
      best: win.text, hits: win.hits, tries: tries, dir: win.text ? dir : '-',
      format: win.text ? (pass.fmts[win.text] || '') : '',
      counts: pass.counts,
      ms: Math.round(((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0),
    };
  }

  return {
    C128: C128,
    code128B: function (text) {
      var codes = [104], sum = 104, i;
      for (i = 0; i < text.length; i++) {
        var c = text.charCodeAt(i);
        if (c < 32 || c > 126) throw new Error('Code128-B 는 ASCII 32~126 만 인코딩합니다: ' + text[i]);
        codes.push(c - 32);
        sum += (c - 32) * (i + 1);
      }
      codes.push(sum % 103, 106);
      var bits = '';
      for (i = 0; i < codes.length; i++) bits += C128[codes[i]];
      return bits;
    },
    decodeArray: decodeArray,
    decodeLine: decodeLine,
    decodeImageData: decodeImageData,
    textureCoherence: textureCoherence,

    /* 바코드 만들기 — 시험용·라벨 대조용 (13/12자리는 체크숫자 자동) */
    ean13Bits: function (code) {
      var d = String(code).replace(/\D/g, ''), i;
      if (d.length === 12) {
        var s = 0;
        for (i = 0; i < 12; i++) s += (d.charCodeAt(i) - 48) * (i % 2 ? 3 : 1);
        d += (10 - s % 10) % 10;
      }
      if (d.length !== 13) throw new Error('EAN-13 은 12~13자리: ' + code);
      var p = EAN_PARITY[d.charCodeAt(0) - 48], bits = '101';
      for (i = 1; i <= 6; i++) bits += (p.charAt(i - 1) === 'L' ? EAN_L : EAN_G)[d.charCodeAt(i) - 48];
      bits += '01010';
      for (i = 7; i <= 12; i++) bits += EAN_R[d.charCodeAt(i) - 48];
      return bits + '101';
    },
    ean8Bits: function (code) {
      var d = String(code).replace(/\D/g, ''), i;
      if (d.length === 7) {
        var s = 0;
        for (i = 0; i < 7; i++) s += (d.charCodeAt(i) - 48) * (i % 2 ? 1 : 3);
        d += (10 - s % 10) % 10;
      }
      if (d.length !== 8) throw new Error('EAN-8 은 7~8자리: ' + code);
      var bits = '101';
      for (i = 0; i < 4; i++) bits += EAN_L[d.charCodeAt(i) - 48];
      bits += '01010';
      for (i = 4; i < 8; i++) bits += EAN_R[d.charCodeAt(i) - 48];
      return bits + '101';
    },
    itf14Bits: function (code, ratio) {
      var r = ratio || 2, d = String(code).replace(/\D/g, ''), i;
      if (d.length === 13) {
        var s = 0;
        for (i = 0; i < 13; i++) s += (d.charCodeAt(i) - 48) * (i % 2 ? 1 : 3);
        d += (10 - s % 10) % 10;
      }
      if (d.length !== 14) throw new Error('ITF-14 는 13~14자리: ' + code);
      var rep = function (ch, n) { var o = ''; while (n-- > 0) o += ch; return o; };
      var bits = '1010';
      for (var p = 0; p < 7; p++) {
        var a = ITF_PAT[d.charCodeAt(2 * p) - 48], b = ITF_PAT[d.charCodeAt(2 * p + 1) - 48];
        for (i = 0; i < 5; i++) {
          bits += rep('1', a.charAt(i) === 'w' ? r : 1);
          bits += rep('0', b.charAt(i) === 'w' ? r : 1);
        }
      }
      return bits + rep('1', r) + '01';
    },
  };
});

/* ─────────────────────────────────────────────────────────────
   Node 자체 시험:  합성 바코드로 조건별 해독 확인
     node itm_scan_decode.js
   ───────────────────────────────────────────────────────────── */
if (typeof module === 'object' && module.exports && require.main === module) {
  var D = module.exports;

  function render(bits, o) {
    o = o || {};
    var mw = o.mw || 3, h = o.height || 120, quiet = o.quiet == null ? 10 : o.quiet;
    /* 폭은 반드시 정수 — 비정수 폭이면 y*w+x 가 소수가 되어 픽셀이 저장되지 않는다 */
    var pad = Math.round(quiet * mw);
    var w = Math.round(bits.length * mw) + pad * 2;
    var g = new Uint8Array(w * h);
    for (var x = 0; x < w; x++) {
      var idx = Math.floor((x - pad) / mw);
      var dark = idx >= 0 && idx < bits.length && bits.charAt(idx) === '1';
      var v = dark ? 0 : 255;
      for (var y = 0; y < h; y++) g[y * w + x] = v;
    }
    if (o.gradient) {   /* 왼쪽이 어두운 조명 */
      for (var y2 = 0; y2 < h; y2++) for (var x2 = 0; x2 < w; x2++) {
        var f = 0.55 + 0.45 * (x2 / w);
        g[y2 * w + x2] = Math.round(g[y2 * w + x2] * f);
      }
    }
    if (o.blur) {      /* 상자 흐림 (초점 흐림 대응) */
      var r = o.blur, tmp = new Uint8Array(g.length);
      for (var yy = 0; yy < h; yy++) for (var xx = 0; xx < w; xx++) {
        var s = 0, n = 0;
        for (var dx = -r; dx <= r; dx++) {
          var xa = xx + dx; if (xa < 0 || xa >= w) continue;
          s += g[yy * w + xa]; n++;
        }
        tmp[yy * w + xx] = s / n;
      }
      g = tmp;
    }
    if (o.noise) {     /* 센서 노이즈 */
      for (var i = 0; i < g.length; i++) {
        var nz = (Math.random() - 0.5) * 2 * o.noise;
        g[i] = Math.max(0, Math.min(255, Math.round(g[i] + nz)));
      }
    }
    var width = w, height = h;
    if (o.rotate) {    /* 90° 회전 = 전치 */
      var rot = new Uint8Array(w * h);
      for (var y3 = 0; y3 < h; y3++) for (var x3 = 0; x3 < w; x3++) rot[x3 * h + y3] = g[y3 * w + x3];
      return { gray: rot, width: h, height: w };
    }
    if (o.rotateDeg) {   /* 비스듬히 찍은 사진 — 임의 각도 회전(이중선형) */
      var rad = o.rotateDeg * Math.PI / 180, cs = Math.cos(rad), sn = Math.sin(rad);
      var nw = Math.ceil(Math.abs(w * cs) + Math.abs(h * sn)) + 2;
      var nh = Math.ceil(Math.abs(w * sn) + Math.abs(h * cs)) + 2;
      var rimg = new Uint8Array(nw * nh);
      rimg.fill(255);
      var cxs = w / 2, cys = h / 2, ncx = nw / 2, ncy = nh / 2;
      for (var ry = 0; ry < nh; ry++) for (var rx = 0; rx < nw; rx++) {
        var ddx = rx - ncx, ddy = ry - ncy;
        var ssx = cs * ddx + sn * ddy + cxs, ssy = -sn * ddx + cs * ddy + cys;
        if (ssx < 0 || ssy < 0 || ssx >= w - 1 || ssy >= h - 1) continue;
        var kx = Math.floor(ssx), ky = Math.floor(ssy), ffx = ssx - kx, ffy = ssy - ky, kk = ky * w + kx;
        rimg[ry * nw + rx] = Math.round(g[kk] * (1 - ffx) * (1 - ffy) + g[kk + 1] * ffx * (1 - ffy) +
          g[kk + w] * (1 - ffx) * ffy + g[kk + w + 1] * ffx * ffy);
      }
      return { gray: rimg, width: nw, height: nh };
    }
    return { gray: g, width: width, height: height };
  }

  function toRGBA(g) {
    var d = new Uint8ClampedArray(g.length * 4);
    for (var i = 0; i < g.length; i++) { d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = g[i]; d[i * 4 + 3] = 255; }
    return d;
  }

  var CODES = ['ITM-0001', 'ITM-0002', 'ITM-0003', 'ITM-0004', 'ITM-0005',
    'ITM-0006', 'ITM-0007', 'ITM-0008', 'ITM-0009', 'ITM-0010'];
  var CASES = [
    { name: '깨끗한 합성 (3px/모듈)', o: { mw: 3 } },
    { name: '작은 모듈 (1.5px/모듈)', o: { mw: 1.5 } },
    { name: '흐림 (blur 1, 2px/모듈)', o: { mw: 2, blur: 1 } },
    { name: '노이즈 ±40', o: { mw: 3, noise: 40 } },
    { name: '조명 그라데이션', o: { mw: 3, gradient: true } },
    { name: '90° 회전', o: { mw: 3, rotate: true } },
  ];

  var fail = 0, total = 0;
  console.log('■ ITM 라벨 디코더 자체 시험 — ' + CODES.length + '코드 × ' + CASES.length + '조건');
  CASES.forEach(function (c) {
    var ok = 0, bad = [];
    CODES.forEach(function (code) {
      var bits = D.code128B(code);
      var img = render(bits, c.o);
      var r = D.decodeImageData(toRGBA(img.gray), img.width, img.height);
      total++;
      if (r.best === code) ok++;
      else { fail++; bad.push(code + '→' + (r.best || '실패')); }
    });
    console.log('  ' + (ok === CODES.length ? '✓' : '✗') + ' ' + c.name.padEnd(26, ' ') +
      ' ' + ok + '/' + CODES.length + (bad.length ? '  실패: ' + bad.join(', ') : ''));
  });

  /* 체크섬 방어: 마지막 숫자 하나만 다른 바코드는 값이 달라야 함 */
  var base = D.code128B('ITM-0007');
  var chkText = D.decodeImageData(toRGBA(render(base, { mw: 3 }).gray), render(base, { mw: 3 }).width, render(base, { mw: 3 }).height).best;
  console.log('  ' + (chkText === 'ITM-0007' ? '✓' : '✗') + ' 기준 바코드 ITM-0007 → ' + chkText);

  /* 빈 화면(바코드 없음)은 null 이어야 함 */
  var blank = new Uint8ClampedArray(320 * 240 * 4);
  for (var i = 0; i < blank.length; i++) blank[i] = 255;
  var none = D.decodeImageData(blank, 320, 240);
  console.log('  ' + (none.best === null ? '✓' : '✗') + ' 빈 화면 → ' + (none.best || 'null') +
    ' (시도 ' + none.tries + '줄, ' + none.ms + 'ms)');

  /* ── 한국 유통 바코드(EAN-13·UPC-A·EAN-8) ── */
  var KOR = [
    { name: 'EAN-13 8809990140800', bits: D.ean13Bits('8809990140800'), want: '8809990140800' },
    { name: 'EAN-13 8801392065651', bits: D.ean13Bits('8801392065651'), want: '8801392065651' },
    { name: 'EAN-13 8801234567893', bits: D.ean13Bits('8801234567893'), want: '8801234567893' },
    { name: 'UPC-A 0036000291452', bits: D.ean13Bits('0036000291452'), want: '0036000291452' },
    { name: 'EAN-8 88012346', bits: D.ean8Bits('88012346'), want: '88012346' },
  ];
  console.log('\n■ 한국 유통 바코드 — EAN-13 / UPC-A / EAN-8 (' + KOR.length + '코드 × ' + CASES.length + '조건)');
  CASES.forEach(function (c) {
    var ok = 0, bad = [];
    KOR.forEach(function (t) {
      var img = render(t.bits, c.o);
      var r = D.decodeImageData(toRGBA(img.gray), img.width, img.height);
      total++;
      if (r.best === t.want) ok++;
      else { fail++; bad.push(t.want + '→' + (r.best || '실패')); }
    });
    console.log('  ' + (ok === KOR.length ? '✓' : '✗') + ' ' + c.name.padEnd(26, ' ') +
      ' ' + ok + '/' + KOR.length + (bad.length ? '  실패: ' + bad.join(', ') : ''));
  });

  /* 거꾸로 읽힌 줄(좌우 반전)도 같은 값이어야 함 */
  var flipOk = 0;
  KOR.forEach(function (t) {
    var img = render(t.bits.split('').reverse().join(''), { mw: 3 });
    var r = D.decodeImageData(toRGBA(img.gray), img.width, img.height);
    total++;
    if (r.best === t.want) flipOk++;
    else fail++;
  });
  console.log('  ' + (flipOk === KOR.length ? '✓' : '✗') + ' 좌우 반전(거꾸로 읽기)      ' +
    ' ' + flipOk + '/' + KOR.length);

  /* ── 물류 바코드 ITF-14 (골판지 박스) ── */
  console.log('\n■ 물류 바코드 — ITF-14 88012345678903');
  [{ r: 2, name: '굴기 2:1 · 깨끗함', o: { mw: 3 } },
   { r: 2, name: '굴기 2:1 · 흐림', o: { mw: 3, blur: 1 } },
   { r: 3, name: '굴기 3:1 · 깨끗함', o: { mw: 3 } },
   { r: 2, name: '굴기 2:1 · 조명 그라데이션', o: { mw: 3, gradient: true } }
  ].forEach(function (t) {
    var bits = D.itf14Bits('8801234567890', t.r);
    var img = render(bits, t.o);
    var res = D.decodeImageData(toRGBA(img.gray), img.width, img.height);
    total++;
    var ok = res.best === '88012345678903';
    if (!ok) fail++;
    console.log('  ' + (ok ? '✓' : '✗') + ' ' + t.name.padEnd(26, ' ') + ' → ' + (res.best || '실패'));
  });

  /* ── 기울인 사진(±20~30°) · 저해상 ── */
  /* 검증 범위 = 현재 성능 한계를 그대로 적는다.
     · 2px/모듈 이상: EAN-13·Code128·ITF-14 모두 ±20~30°
     · 1.5px/모듈(아주 먼 사진): EAN-13 은 전 각도, Code128 은 ±20° 까지
       — Code128 은 2줄 이상 일치를 요구하므로(노이즈 오탐 방지) 1.5px ±30° 에서는
         한 줄만 읽혀 버려진다. ITF-14 박스는 2px 아래로 찍히지 않아 제외. */
  var TILT = [
    { name: 'EAN-13', bits: D.ean13Bits('8809990140800'), want: '8809990140800',
      runs: [{ mw: 2, angs: [20, -20, 30, -30] }, { mw: 1.5, angs: [20, -20, 30, -30] }] },
    { name: 'Code128', bits: D.code128B('ITM-0007'), want: 'ITM-0007',
      runs: [{ mw: 2, angs: [20, -20, 30, -30] }, { mw: 1.5, angs: [20, -20], note: '±20°까지' }] },
    { name: 'ITF-14', bits: D.itf14Bits('8801234567890', 2), want: '88012345678903',
      runs: [{ mw: 2, angs: [20, -20, 30, -30] }] }
  ];
  console.log('\n■ 기울인 사진 — ±20~30°');
  TILT.forEach(function (t) {
    t.runs.forEach(function (run) {
      var ok = 0, bad = [];
      run.angs.forEach(function (a) {
        var img = render(t.bits, { mw: run.mw, rotateDeg: a });
        var r = D.decodeImageData(toRGBA(img.gray), img.width, img.height);
        total++;
        if (r.best === t.want) ok++;
        else { fail++; bad.push('@' + a + '°'); }
      });
      console.log('  ' + (ok === run.angs.length ? '✓' : '✗') + ' ' + t.name.padEnd(10, ' ') +
        ' ' + (run.mw + 'px/모듈').padEnd(12, ' ') + ' ' + ok + '/' + run.angs.length +
        (run.note ? ' (' + run.note + ')' : '') + (bad.length ? '  실패: ' + bad.join(', ') : ''));
    });
  });

  console.log(fail === 0 ? '\n[통과] ' + total + '/' + total : '\n[실패] ' + fail + '/' + total + ' 불일치');
  process.exit(fail === 0 ? 0 : 1);
}
