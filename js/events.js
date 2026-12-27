// 가족 보드 - 일정 계산 (홈과 달력이 같이 써요)
import { state, personById } from './state.js';
import { esc, parseDay, DOW } from './ui.js';
import { peek } from './api.js';
import { TONES, toneOf } from './theme.js';
import { icon } from './icons.js';
import { lunarText } from './lunar.js';

let cache = null;
export const eventsCache = {
  // 아직 안 받았으면 지난번에 기억해 둔 일정을 먼저 (앱을 열자마자 오늘 일정이 보이게)
  get: () => cache || peek('events.list'),
  set: (list) => { cache = list; },
};

/** 이 일정이 그 날짜에 있는지 (매주·매년 반복 포함) */
export function occurs(ev, k) {
  if (ev.repeat === '매년') {
    if (k < ev.date) return false;
    // 음력 생일·기념일: 저장할 때 미리 계산해 둔 해마다의 양력 날짜
    if (ev.ldates && ev.ldates.length) return ev.ldates.includes(k);
    const md = ev.date.slice(5);
    // 2월 29일 기념일은 평년에는 2월 28일에 보여요
    if (md === '02-29' && !isLeap(Number(k.slice(0, 4)))) return k.slice(5) === '02-28';
    return k.slice(5) === md;
  }
  if (ev.repeat === '매주') {
    if (k < ev.date) return false;
    if (ev.until && k > ev.until) return false;
    return (ev.days || []).includes(parseDay(k).getDay());
  }
  return ev.date === k;
}
export const eventsOn = (list, k) => list.filter((e) => occurs(e, k)).sort((a, b) => (a.time || '99').localeCompare(b.time || '99'));

/** 그 사람의 메인 색 (설정 → 화면 색과 같아요) */
export function personColor(id) {
  const p = personById(id);
  return p ? TONES.find((t) => t.id === toneOf(p)).color : 'var(--muted)';
}
// 한 사람 일정은 그 사람 색, 여러 명·가족 모두는 회색
export const evColor = (e) => (e.people && e.people.length === 1 ? personColor(e.people[0]) : 'var(--muted)');
/** 일정 앞 그림: 학원·방과후는 책, 매년(생일·기념일)은 케이크 */
export const evMark = (e, size = 13) => (e.academy ? icon('book', size) : e.repeat === '매년' ? icon('cake', size) : '');
export const whoText = (e) => (e.people || []).map((id) => personById(id)?.name).filter(Boolean).join(', ') || '가족 모두';
export const timeText = (e) => (e.time ? (e.end ? `${e.time}–${e.end}` : e.time) : '하루 종일');
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
export const repText = (e) => (e.repeat === '매주'
  ? `매주 ${(e.days || []).slice().sort().map((d) => DOW[d]).join('·')}${e.until ? ` (${e.until.slice(5).replace('-', '/')}까지)` : ''}`
  : e.repeat === '매년' ? `매년 ${e.lunar ? lunarText(e.lunar) : `${Number(e.date.slice(5, 7))}월 ${Number(e.date.slice(8))}일`}`
  : e.lunar ? lunarText(e.lunar) : '');

/** 일정 한 줄 */
export function evRow(e, { actions = false } = {}) {
  return `<div class="evrow${e.academy ? ' academy' : ''}" style="--c:${evColor(e)}">
    <span class="t num">${esc(timeText(e))}</span>
    <div class="grow"><div class="title">${evMark(e, 15)}${esc(e.title)}</div>
      <div class="tag">${esc(whoText(e))}${e.academy ? ' · 학원·방과후' : ''}${repText(e) ? ' · ' + esc(repText(e)) : ''}${e.memo ? ' · ' + esc(e.memo) : ''}</div></div>
    ${actions ? `<button class="ghost small" data-evedit="${esc(e.id)}">고치기</button>` : ''}
  </div>`;
}
