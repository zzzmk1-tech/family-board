// 가족 보드 - 서버(Apps Script)와 주고받는 곳
//
// 화면 코드는 모두 call('요청 이름', 인자...)로 서버를 불러요.
// 요청 이름 목록은 apps-script/Main.gs 의 routes_() 에 있어요.
import { API_URL, IS_DEMO } from './config.js';

const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) { /* 저장 못 해도 계속 */ } },
};

// 기기 토큰과 공용 기기에서 고른 사람은 기기에 기억해요. PIN은 기억하지 않아요(화면을 닫으면 사라짐).
export const session = {
  token: store.get('fb.token'),
  as: store.get('fb.as'),
  pin: null,
};
export function setToken(t) { if (!t) forgetAll(); session.token = t; store.set('fb.token', t); }
export function setAs(id, pin) { session.as = id || null; session.pin = pin || null; store.set('fb.as', id || null); }
export { store };

export class ApiError extends Error {
  constructor(message, code) { super(message); this.code = code || ''; }
}

let mock = null;

/* ---------- 빠르게 느껴지게 ----------
 * 1) 누른 버튼에 바로 '돌아가는 표시'를 붙여요 (서버는 2~3초 걸려요)
 * 2) 화면 위쪽 얇은 막대로 '저장 중'을 보여줘요
 * 3) 받은 답을 기억해 두고(peek), 화면을 다시 열 때 먼저 보여줘요
 */
let pressed = null, pressedAt = 0, inFlight = 0;
if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', (e) => { pressed = e.target.closest('button, [role=button], label.chk'); pressedAt = Date.now(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { pressed = document.activeElement; pressedAt = Date.now(); } }, true);
}
function netBar(on) {
  let bar = document.getElementById('netbar');
  if (!bar) { bar = document.createElement('div'); bar.id = 'netbar'; bar.setAttribute('aria-hidden', 'true'); document.body.append(bar); }
  inFlight += on ? 1 : -1;
  bar.classList.toggle('on', inFlight > 0);
}
const memo = new Map();
const memoKey = (fn, args) => `${session.token}|${session.as || ''}|${fn}|${JSON.stringify(args)}`;
/** 같은 요청의 지난 답 (없으면 null). 화면을 먼저 그릴 때 써요 */
export function peek(fn, ...args) { return memo.get(memoKey(fn, args)) ?? null; }
// 읽기만 하는 요청은 답을 기억해 둬요
const REMEMBER = /^(boot|missions\.(today|parent|week|defs|payouts|month)|stamps\.(view|parent)|budget\.(init|list|summary|settings|settleView)|events\.list|wiki\.list|chat\.rooms|devices\.list|push\.state)$/;

/* 기억한 답은 기기에도 남겨서, 앱을 새로 열 때 서버를 기다리지 않고 바로 그려요.
 * PIN을 넣고 쓰는 사람(공용 기기의 엄마·아빠 등)의 답은 남기지 않아요 → 아이가 태블릿을 열어도 안 보여요 */
const MEMO_KEY = 'fb.memo', MEMO_MAX = 1500000;   // 글자 수 (약 1.5MB). 넘으면 오래된 것부터 빼요
const kept = new Set();                          // 기기에 남겨도 되는 키
try {
  const saved = JSON.parse(store.get(MEMO_KEY) || '[]');
  if (Array.isArray(saved)) saved.forEach(([k, v]) => { if (k.startsWith(`${session.token}|`)) { memo.set(k, v); kept.add(k); } });
} catch (e) { /* 깨졌으면 무시 */ }
let saveTimer = null;
function keepOnDevice() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const out = [];
    let size = 0;
    for (const k of [...memo.keys()].reverse()) {      // 최근 것부터
      if (!kept.has(k)) continue;
      const s = JSON.stringify(memo.get(k));
      if (size + s.length > MEMO_MAX) continue;
      size += s.length;
      out.push([k, memo.get(k)]);
    }
    try { localStorage.setItem(MEMO_KEY, JSON.stringify(out.reverse())); } catch (e) { try { localStorage.removeItem(MEMO_KEY); } catch (e2) { /* 괜찮아요 */ } }
  }, 500);
}
export function remember(fn, args, data) {
  const k = memoKey(fn, args);
  memo.delete(k);              // 맨 뒤(최근)로 옮기기
  memo.set(k, data);
  if (!session.pin) { kept.add(k); keepOnDevice(); }
}
/** 기기 연결이 끊기면 기억한 것도 지워요 */
export function forgetAll() { memo.clear(); kept.clear(); store.set(MEMO_KEY, null); }

export async function call(fn, ...args) {
  const btn = fn !== 'sync' && pressed && Date.now() - pressedAt < 800 && pressed.isConnected ? pressed : null;
  if (btn) pressed = null;
  if (btn) btn.classList.add('busy');
  netBar(true);
  try {
    const data = await send(fn, args);
    if (REMEMBER.test(fn)) remember(fn, args, data);
    return data;
  } finally {
    netBar(false);
    if (btn) btn.classList.remove('busy');
  }
}

async function send(fn, args) {
  const body = { fn, args, token: session.token, as: session.as, pin: session.pin };
  let res;
  if (IS_DEMO) {
    if (!mock) mock = await import('./mock.js');
    res = await mock.handle(JSON.parse(JSON.stringify(body)));
  } else {
    let r;
    try {
      // text/plain 으로 보내야 Apps Script가 추가 확인 요청 없이 받아요
      // credentials: 'omit' - 쿠키 없이 불러야 만 13세 미만 아이 구글 계정으로 로그인된 기기에서도 열려요 (예전 미션 앱과 같은 이유)
      r = await fetch(API_URL, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) });
    } catch (e) {
      throw new ApiError('인터넷 연결을 확인해 주세요.', 'network');
    }
    try { res = await r.json(); } catch (e) { throw new ApiError('서버 답을 읽지 못했어요. 잠시 후 다시 해 주세요.', 'bad_response'); }
  }
  if (!res || !res.ok) throw new ApiError((res && res.error) || '문제가 생겼어요.', res && res.code);
  return res.data;
}
