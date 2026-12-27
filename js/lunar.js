// 가족 보드 - 음력(한국 단기력)과 공휴일 (달력이 써요)
// 음력은 브라우저에 들어 있는 한국 달력(Intl 'dangi')으로 계산해요. 지원하지 않는 브라우저면 음력 기능은 숨겨요.
import { dayKey, parseDay } from './ui.js';

let fmt = null;
try {
  const f = new Intl.DateTimeFormat('en-u-ca-dangi', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'numeric', day: 'numeric' });
  if (f.resolvedOptions().calendar === 'dangi') fmt = f;
} catch (e) { /* 음력 못 씀 */ }
export const hasLunar = !!fmt;

/** 양력 'YYYY-MM-DD' → 음력 { y, m, d, leap } */
export function toLunar(k) {
  if (!fmt) return null;
  const p = {};
  fmt.formatToParts(parseDay(k)).forEach((x) => { p[x.type] = x.value; });
  return { y: Number(p.relatedYear || p.year), m: parseInt(p.month, 10), d: Number(p.day), leap: /bis/.test(p.month) };
}

/** 음력 y년 m월 d일(윤달이면 leap) → 양력 'YYYY-MM-DD'. 그런 날이 없으면 null */
export function fromLunar(y, m, d, leap = false) {
  if (!fmt) return null;
  // 음력 날짜는 같은 숫자의 양력보다 약 3주~2달 뒤에 와요 (12월은 다음 해 1·2월)
  const start = new Date(y, m - 1, d, 12);
  for (let i = 0; i < 75; i++) {
    const dt = new Date(start); dt.setDate(dt.getDate() + i);
    const k = dayKey(dt), l = toLunar(k);
    if (l.y === y && l.m === m && l.d === d && l.leap === leap) return k;
    if (l.y > y || (l.y === y && l.m > m)) break;
  }
  return null;
}

/** 해마다 되풀이할 음력 날짜 (생일): 그해 그날이 없으면 29일, 윤달이면 평달로 */
export function lunarYearly(y, m, d) {
  return fromLunar(y, m, d) || (d === 30 ? fromLunar(y, m, 29) : null);
}

/** '음력 3월 15일' / '음력 윤6월 1일' */
export const lunarText = (s) => {
  const r = /^(L?)(\d{2})-(\d{2})$/.exec(s || '');
  return r ? `음력 ${r[1] ? '윤' : ''}${Number(r[2])}월 ${Number(r[3])}일` : '';
};

/* ---------------- 공휴일 ---------------- */

// 선거일처럼 해마다 다른 공휴일은 여기에 적어요
const EXTRA = { '2026-06-03': '지방선거', '2028-04-12': '국회의원 선거' };

const addDays = (k, n) => { const d = parseDay(k); d.setDate(d.getDate() + n); return dayKey(d); };
const dow = (k) => parseDay(k).getDay();
const cache = {};

/** 그해 공휴일 { 'YYYY-MM-DD': '이름' } (대체공휴일 포함) */
export function holidays(y) {
  if (cache[y]) return cache[y];
  const h = {};
  const put = (k, name) => { if (k) h[k] = h[k] ? `${h[k]}·${name}` : name; };
  const fixed = [['01-01', '신정'], ['03-01', '삼일절'], ['05-05', '어린이날'], ['06-06', '현충일'], ['08-15', '광복절'], ['10-03', '개천절'], ['10-09', '한글날'], ['12-25', '성탄절']];
  fixed.forEach(([md, n]) => put(`${y}-${md}`, n));
  const seol = fromLunar(y, 1, 1), chu = fromLunar(y, 8, 15), budda = fromLunar(y, 4, 8);
  const seolDays = seol ? [addDays(seol, -1), seol, addDays(seol, 1)] : [];
  const chuDays = chu ? [addDays(chu, -1), chu, addDays(chu, 1)] : [];
  seolDays.forEach((k, i) => put(k, i === 1 ? '설날' : '설 연휴'));
  chuDays.forEach((k, i) => put(k, i === 1 ? '추석' : '추석 연휴'));
  put(budda, '부처님오신날');
  Object.entries(EXTRA).forEach(([k, n]) => { if (k.startsWith(y + '-')) put(k, n); });

  // 대체공휴일: 설·추석 연휴가 일요일이거나 다른 공휴일과 겹치면 연휴 다음 첫 평일.
  // 삼일절·어린이날·광복절·개천절·한글날·부처님오신날·성탄절이 토·일요일이거나 다른 공휴일과 겹치면 다음 첫 평일.
  const base = { ...h };
  const isOff = (k) => base[k] || h[k] || dow(k) === 0 || dow(k) === 6;
  const subst = (after) => { let k = addDays(after, 1); while (isOff(k)) k = addDays(k, 1); h[k] = '대체공휴일'; };
  [seolDays, chuDays].forEach((days) => {
    if (!days.length) return;
    const n = days.filter((k) => dow(k) === 0 || base[k].includes('·')).length;
    for (let i = 0; i < n; i++) subst(days[2]);
  });
  // 같은 날 두 공휴일(예: 어린이날 = 부처님오신날)은 대체공휴일 하루. 설·추석과 겹친 날은 위에서 셌어요
  const subs = [...new Set([`${y}-03-01`, `${y}-05-05`, `${y}-08-15`, `${y}-10-03`, `${y}-10-09`, `${y}-12-25`, budda])].sort();
  subs.forEach((k) => {
    if (!k || seolDays.includes(k) || chuDays.includes(k)) return;
    if (dow(k) === 0 || dow(k) === 6 || base[k].includes('·')) subst(k);
  });
  return (cache[y] = h);
}

/** 그날 공휴일 이름 (없으면 '') */
export const holidayOf = (k) => holidays(Number(k.slice(0, 4)))[k] || '';
