// 채점 - 문제집 사진을 찍으면 AI(Gemini)가 채점해요 (서버: apps-script/Grading.gs)
//
// 아이: 문제집 고르기 → 몇 쪽인지 → 📷 찍기 → 채점하기 → 결과 (틀린 문제는 다시 풀고 다시 찍기)
// 엄마·아빠: 위 + 기록(문항별 정답, O/X 고치기) · 문제집(추가·고치기·미션 연결·정답 등록) · 설정(AI 키·모델)
//
// 사진은 이 화면에서 작게 줄여 서버로 보내고, 기기·서버 어디에도 저장하지 않아요.
// (카메라로 바로 찍으면 갤러리에도 남지 않아요)
import { call } from '../api.js';
import { state } from '../state.js';
import { esc, toast, fail, modal, armed, koDate } from '../ui.js';

const MAX_PHOTOS = 4;
const RESULT_MARK = { O: '⭕', X: '❌', '?': '❓', '-': '➖' };
const RESULT_WORD = { O: '맞음', X: '틀림', '?': '확인 필요', '-': '안 풂' };

/** 사진 고르기·찍기 창 (capture: 카메라로 바로) → 파일 목록 */
function pickImages({ capture = true, multiple = false } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    if (capture) input.setAttribute('capture', 'environment');
    if (multiple) input.multiple = true;
    input.onchange = () => resolve([...(input.files || [])]);
    input.addEventListener('cancel', () => resolve([]));
    input.click();
  });
}

/** 사진을 긴 쪽 2000픽셀 JPEG로 줄이기 (손글씨는 읽히고 보내기는 빠르게) */
async function shrink(file, max = 2000) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, no) => {
      const i = new Image();
      i.onload = () => ok(i);
      i.onerror = () => no(new Error('사진을 열지 못했어요. 다시 찍어 주세요.'));
      i.src = url;
    });
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    let q = 0.85, d = c.toDataURL('image/jpeg', q);
    while (d.length > 3000000 && q > 0.4) { q -= 0.1; d = c.toDataURL('image/jpeg', q); }
    return d;
  } finally { URL.revokeObjectURL(url); }
}

/* ---------- 정답지 PDF (엄마·아빠) ----------
 * PDF를 몇 쪽씩 새 PDF로 잘라 서버(→ Gemini)로 보내요. PDF는 어디에도 저장하지 않고, 뽑은 정답만 시트에 남아요.
 * 자르기는 pdf-lib(js/pdf-lib.min.js, MIT)로 해요. 처음 PDF를 고를 때만 불러와요. */
const PDF_CHUNK = 6;            // 한 번에 보내는 PDF 쪽 수 (정답이 빽빽하면 6쪽이면 본문 수십 쪽 정답)
const PDF_MAX = 7000000;        // 한 묶음 최대 크기 (바이트). 넘으면 쪽을 반으로 줄여요

function pickPdf() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/pdf,.pdf';
    input.onchange = () => resolve((input.files || [])[0] || null);
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

let pdfLibLoading = null;
function loadPdfLib() {
  if (window.PDFLib) return Promise.resolve(window.PDFLib);
  if (!pdfLibLoading) {
    pdfLibLoading = new Promise((ok, no) => {
      const s = document.createElement('script');
      s.src = new URL('../pdf-lib.min.js', import.meta.url).href;
      s.onload = () => (window.PDFLib ? ok(window.PDFLib) : no(new Error('PDF 도구를 불러오지 못했어요.')));
      s.onerror = () => { pdfLibLoading = null; no(new Error('PDF 도구를 불러오지 못했어요. 인터넷 연결을 확인해 주세요.')); };
      document.head.appendChild(s);
    });
  }
  return pdfLibLoading;
}

function bytesToDataUrl(bytes, mime) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(s)}`;
}

/** 원본 PDF의 from~to쪽(1부터)만 담은 새 PDF */
async function pdfSlice(src, from, to) {
  const { PDFDocument } = await loadPdfLib();
  const out = await PDFDocument.create();
  const idx = [];
  for (let i = from; i <= to; i++) idx.push(i - 1);
  (await out.copyPages(src, idx)).forEach((p) => out.addPage(p));
  return out.save();
}

/** 정답 쪽 정렬: 숫자 쪽 먼저(작은 것부터), 그다음 '1회'·'1단원' 같은 이름 */
const pageNum = (p) => { const m = String(p || '').match(/\d+/); return m ? Number(m[0]) : 1e9; };
const byPage = (a, b) => pageNum(a.page) - pageNum(b.page) || (a.page < b.page ? -1 : a.page > b.page ? 1 : 0);

/** 묶음마다 뽑은 정답 합치기 (같은 쪽이 두 묶음에 걸치면 번호를 이어 붙여요) */
function mergeKeyPages(into, pages) {
  pages.forEach((p) => {
    const cur = into.get(p.page);
    if (!cur) { into.set(p.page, { page: p.page, exists: !!p.exists, answers: p.answers.slice() }); return; }
    const have = new Set(cur.answers.map((a) => a.no));
    p.answers.forEach((a) => { if (!have.has(a.no)) cur.answers.push(a); });
    cur.exists = cur.exists || !!p.exists;
  });
}

const scoreText = (l) => `${l.correct} / ${l.total}`;
const pct = (l) => (l.total ? Math.round((l.correct / l.total) * 100) : 0);
const kidName = (id) => (state.people.find((p) => p.id === id) || {}).name || '';
const nextPage = (b) => (b.lastPage ? String(b.lastPage + 1) : '');

/** 문항 칸들 (parent면 정답도) */
function itemsHtml(items, { parent = false, fixLog = null, fixed = [] } = {}) {
  if (!items || !items.length) return '';
  return `<div class="gitems">${items.map((it) => {
    const label = `${it.page ? `${esc(it.page)}쪽 ` : ''}${esc(it.no)}번`;
    const wasFixed = fixed.includes(`${it.page ? `${it.page}쪽 ` : ''}${it.no}번`);
    return `<div class="gi r-${it.result === '?' ? 'q' : it.result === '-' ? 'n' : it.result.toLowerCase()}${wasFixed ? ' fixed' : ''}">
      <span class="gm" aria-label="${RESULT_WORD[it.result] || ''}">${wasFixed ? '🔁' : RESULT_MARK[it.result] || ''}</span>
      <span class="grow"><b>${label}</b> <span class="sub">${it.student ? `쓴 답 ${esc(it.student)}` : '빈칸'}</span>
        ${parent && it.answer ? `<span class="sub"> · 정답 ${esc(it.answer)}${it.byKey ? '' : ' (AI 풀이)'}</span>` : ''}
        ${it.note ? `<span class="note" style="display:block">${esc(it.note)}</span>` : ''}</span>
      ${fixLog ? `<span class="gfix">${['O', 'X'].map((r) => `<button class="small${it.result === r ? ' primary' : ''}" data-fix="${r}" data-page="${esc(it.page)}" data-no="${esc(it.no)}" aria-label="${label} ${RESULT_WORD[r]}로">${r}</button>`).join('')}</span>` : ''}
    </div>`;
  }).join('')}</div>`;
}

/** 기록 한 줄 */
function logRow(l, showKid) {
  return `<button class="item glog" data-log="${esc(l.id)}">
    <span class="gscore-s num${pct(l) >= 90 ? ' good' : pct(l) < 60 ? ' low' : ''}">${l.total ? pct(l) : '-'}</span>
    <span class="grow"><b>${esc(l.bookTitle)}</b>${l.pages ? ` <span class="sub">${esc(l.pages)}쪽</span>` : ''}
      <span class="sub" style="display:block">${showKid ? `${esc(kidName(l.kidId))} · ` : ''}${esc(koDate(l.date))} · ${scoreText(l)}${l.wrong.length ? ` · 틀림 ${l.wrong.length}` : ''}${l.fixed.length ? ` · 다시 풀어 맞힘 ${l.fixed.length}` : ''}${l.unsure.length ? ` · 확인 ${l.unsure.length}` : ''}${l.keyed ? '' : ' · AI 풀이로 채점'}</span></span>
    <span aria-hidden="true">›</span></button>`;
}

/** 정답 글자 ↔ 목록: 한 줄에 "번호 답" */
const keyToText = (answers) => answers.map((a) => `${a.no} ${a.answer}`).join('\n');
function textToKey(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = l.match(/^(\S+?)[.):\s]\s*(.+)$/);
    return m ? { no: m[1], answer: m[2].trim() } : null;
  }).filter(Boolean);
}

export default {
  id: 'grade', label: '채점', icon: 'grade', needsPerson: true,
  mount(root) {
    const parent = state.me.role === '부모';
    let home = null, tab = 'check', book = null, photos = [], page = '', result = null, retryOf = null, replaces = null, running = false;
    const tabs = parent ? [['check', '채점'], ['logs', '기록'], ['books', '문제집'], ['setup', '설정']] : [['check', '채점'], ['logs', '내 기록']];

    root.innerHTML = `${tabs.length > 1 ? `<div class="seg" role="tablist" id="gtabs">${tabs.map(([id, t]) => `<button role="tab" data-tab="${id}">${t}</button>`).join('')}</div>` : ''}
      <div id="gbody" class="view-body"><div class="sub">불러오는 중…</div></div>`;
    const body = root.querySelector('#gbody');

    async function load() {
      try { home = await call('grade.home'); draw(); } catch (e) { body.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
    }

    function draw() {
      root.querySelectorAll('[data-tab]').forEach((b) => { b.classList.toggle('on', b.dataset.tab === tab); b.setAttribute('aria-selected', b.dataset.tab === tab); });
      if (!home) return;
      if (tab === 'check') { if (book) drawBook(); else drawBooks(); }
      else if (tab === 'logs') drawLogs();
      else if (tab === 'books') drawManage();
      else drawSetup();
    }

    /* ---------- 채점: 문제집 고르기 ---------- */
    function drawBooks() {
      const list = home.books.filter((b) => b.active);
      const groups = parent ? home.kids.map((k) => [k, list.filter((b) => b.kidId === k.id)]).filter(([, l]) => l.length) : [[null, list]];
      body.innerHTML = `
        ${parent && home.ai && !home.ai.ready ? '<div class="hint">AI 채점 키가 아직 없어요. 위의 <b>설정</b>을 봐 주세요.</div>' : ''}
        ${!list.length ? `<div class="empty">${parent ? '문제집이 없어요. 위의 "문제집"에서 추가해 주세요.' : '채점할 문제집이 없어요. 엄마·아빠에게 문제집을 넣어 달라고 해요.'}</div>` : ''}
        ${groups.map(([k, l]) => `${k ? `<div class="sec">${esc(k.name)}</div>` : '<div class="sec">어떤 문제집을 풀었어요?</div>'}
          <div class="list">${l.map((b) => `<button class="item gbook" data-book="${esc(b.id)}">
            <span class="gsub">${esc(b.subject || '📘')}</span>
            <span class="grow"><b>${esc(b.title)}</b><span class="sub" style="display:block">${b.last ? `지난번 ${esc(b.last.pages || '')}${b.last.pages ? '쪽 · ' : ''}${b.last.correct}/${b.last.total} (${esc(koDate(b.last.date))})` : '아직 채점 기록이 없어요'}</span></span>
            <span aria-hidden="true">›</span></button>`).join('')}</div>`).join('')}
        <p class="sub">📷 사진은 채점에만 쓰고 바로 버려요. 갤러리에도 남지 않아요.</p>`;
    }

    /* ---------- 채점: 사진 찍고 채점 ---------- */
    function drawBook() {
      if (result) return drawResult();
      body.innerHTML = `<div class="panel">
        <div class="head"><button class="ghost small" data-back>‹ 문제집</button><b class="grow">${esc(book.title)}</b>${parent ? `<span class="chip">${esc(kidName(book.kidId))}</span>` : ''}</div>
        ${retryOf ? '<div class="hint">🔁 틀린 문제를 다시 풀었으면, 그 쪽을 다시 찍어 주세요. 맞힌 문제는 "다시 풀어 맞힘"으로 남아요.</div>' : ''}
        ${replaces ? '<div class="hint">📷 다시 찍어요. 글씨가 작으면 쪽을 위·아래 반씩 나눠 두 장으로 가까이 찍어요. 새로 채점하면 지난 결과는 지워져요.</div>' : ''}
        <label for="gpage">몇 쪽을 풀었어요? <span class="sub">(두 쪽이면 24-25)</span></label>
        <div class="row gpage"><button class="gstep" data-pg="-1" aria-label="한 쪽 앞">−</button>
          <input id="gpage" inputmode="numeric" maxlength="20" value="${esc(page)}" placeholder="예: 24">
          <button class="gstep" data-pg="1" aria-label="한 쪽 뒤">+</button></div>
        <div class="sec">사진 (${photos.length}/${MAX_PHOTOS})</div>
        <div class="gthumbs">${photos.map((p, i) => `<div class="gthumb"><img src="${p}" alt="사진 ${i + 1}"><button class="small" data-rm="${i}" aria-label="사진 ${i + 1} 빼기">✕</button></div>`).join('')}
          ${photos.length < MAX_PHOTOS ? `<button class="gshot" data-shot>📷<span>${photos.length ? '한 장 더 찍기' : '사진 찍기'}</span></button>` : ''}</div>
        <p class="sub">페이지가 다 나오게, 밝은 곳에서 위에서 똑바로 찍어요. 두 쪽이면 한 장에 같이 찍어도 돼요.</p>
        <div class="row end">${photos.length < MAX_PHOTOS ? '<button class="ghost small" data-file>사진 고르기</button>' : ''}
          <button class="primary big" data-run ${photos.length ? '' : 'disabled'}>${retryOf || replaces ? '다시 채점하기' : '채점하기'}</button></div>
        ${running ? '<div class="gwait" role="status"><div class="spin" aria-hidden="true"></div><b>AI가 채점하고 있어요…</b><span class="sub">20~40초쯤 걸려요. 화면을 닫지 말고 기다려 주세요.</span></div>' : ''}
      </div>`;
      const pin = body.querySelector('#gpage');
      pin.oninput = () => { page = pin.value.trim(); };
    }

    function drawResult() {
      const r = result, l = r.log;
      const wrongNow = r.retry ? r.nowItems.filter((it) => it.result === 'X' || it.result === '-') : [];
      body.innerHTML = `<div class="panel">
        <div class="head"><button class="ghost small" data-back>‹ 문제집</button><b class="grow">${esc(l.bookTitle)}</b><span class="sub">${esc(l.pages || '')}${l.pages ? '쪽' : ''}</span></div>
        ${r.retry ? `<div class="gscore"><b class="num">🔁 ${l.fixed.length}</b><span>다시 풀어 맞힌 문제${l.wrong.length ? ` (틀렸던 ${l.wrong.length}개 중)` : ''}</span></div>
            ${l.fixed.length >= l.wrong.length && l.wrong.length ? '<div class="celebrate"><div class="ct">🎉 틀린 문제를 다 고쳤어요!</div></div>' : wrongNow.length ? `<div class="hint">아직 틀린 문제: ${wrongNow.map((it) => `${esc(it.no)}번`).join(', ')}</div>` : ''}`
          : `<div class="gscore${pct(l) >= 90 ? ' good' : ''}"><b class="num">${scoreText(l)}</b><span>${pct(l)}점${pct(l) === 100 ? ' · 다 맞았어요! 🎉' : pct(l) >= 90 ? ' · 아주 잘했어요!' : ''}</span></div>`}
        ${r.mission ? `<div class="banner">${r.mission.already ? `미션 "${esc(r.mission.title)}"은 이미 체크돼 있어요.` : `✅ 미션 "${esc(r.mission.title)}"도 체크했어요! 엄마가 확인하면 포인트가 들어와요.`}</div>` : ''}
        ${r.pageNote ? `<div class="hint">${esc(r.pageNote)}</div>` : ''}
        ${r.problem ? `<div class="hint">📷 ${esc(r.problem)}</div>` : ''}
        ${!r.retry && l.wrong.length ? `<div class="hint">❌ 틀린 문제: ${l.wrong.map(esc).join(', ')}<br>다시 풀고 "틀린 문제 다시 찍기"를 눌러요.</div>` : ''}
        ${!r.retry && l.unsure.length ? `<p class="sub">❓ 확인 필요 ${l.unsure.map(esc).join(', ')} — 글씨가 흐리거나 서술형이라 엄마·아빠가 확인해요.</p>` : ''}
        ${!l.keyed && !r.retry ? '<p class="sub">이 쪽은 정답지가 등록되지 않아서 AI가 직접 풀어서 채점했어요. 틀릴 수도 있어요.</p>' : ''}
        ${r.replaced ? '<p class="sub">지난 결과는 지우고 이번 결과로 바꿨어요.</p>' : ''}
        ${itemsHtml(r.retry ? r.nowItems : l.items, { parent })}
        <div class="row end">
          ${l.wrong.length > l.fixed.length ? '<button data-retry>🔁 틀린 문제 다시 찍기</button>' : ''}
          <button class="primary" data-more>다른 쪽 채점하기</button></div>
        ${r.retry ? '' : `<div class="gwrong">
          <span class="sub">채점이 이상해요?</span>
          <button class="small" data-reshoot>📷 다시 찍기</button>
          <button class="small ghost" data-rmres>🗑 이 결과 지우기</button></div>`}</div>`;
    }

    async function run() {
      if (running || !photos.length) return;
      running = true;
      drawBook();
      const wait = body.querySelector('.gwait');
      if (wait) wait.scrollIntoView({ block: 'center', behavior: 'smooth' });
      try {
        result = await call('grade.check', { bookId: book.id, page, images: photos, retryOf, replaces });
        photos = [];   // 사진은 여기서 버려요
        replaces = null;
        home = await call('grade.home').catch(() => home);
        book = home.books.find((b) => b.id === book.id) || book;
      } catch (e) {
        fail(e);
      }
      running = false;
      draw();
    }

    async function addPhotos(capture) {
      const files = await pickImages({ capture, multiple: !capture });
      if (!files.length) return;
      for (const f of files.slice(0, MAX_PHOTOS - photos.length)) {
        try { photos.push(await shrink(f)); } catch (e) { fail(e); }
      }
      drawBook();
    }

    /* ---------- 기록 ---------- */
    function drawLogs() {
      const list = home.recent;
      body.innerHTML = `${!list.length ? '<div class="empty">아직 채점 기록이 없어요.</div>' : ''}
        <div class="list">${list.map((l) => logRow(l, parent)).join('')}</div>
        ${list.length >= 40 ? '<p class="sub">최근 40개만 보여요. 전체 기록은 구글 시트의 "채점 기록" 탭에 있어요.</p>' : ''}`;
    }

    function openLog(id) {
      const l = home.recent.find((x) => x.id === id);
      if (!l) return;
      const md = modal(`${l.bookTitle} ${l.pages ? `${l.pages}쪽` : ''}`, '<div id="lbody"></div>', { wide: true });
      const lb = md.el.querySelector('#lbody');
      const paint = (x) => {
        lb.innerHTML = `<div class="stack">
          <div class="row"><b class="num" style="font-size:22px">${scoreText(x)}</b><span class="sub">${esc(kidName(x.kidId))} · ${esc(koDate(x.date))} ${esc(String(x.at).slice(11, 16))}${x.tries ? ` · 다시 채점 ${x.tries}번` : ''}</span></div>
          ${x.fixed.length ? `<p class="sub">🔁 다시 풀어 맞힘: ${x.fixed.map(esc).join(', ')}</p>` : ''}
          ${parent ? '<p class="sub">AI가 잘못 채점했으면 오른쪽 O·X를 눌러 고쳐요. 점수도 다시 계산돼요.</p>' : ''}
          ${itemsHtml(x.items, { parent, fixLog: parent ? x : null, fixed: x.fixed })}
          ${parent ? '<div class="row end"><button class="danger small" data-del>이 기록 지우기</button></div>' : ''}</div>`;
      };
      paint(l);
      lb.addEventListener('click', async (e) => {
        const f = e.target.closest('[data-fix]');
        if (f) {
          try {
            const x = await call('grade.fix', l.id, f.dataset.page, f.dataset.no, f.dataset.fix);
            Object.assign(l, x);
            paint(l);
            if (tab === 'logs') drawLogs();
          } catch (err) { fail(err); }
          return;
        }
        const d = e.target.closest('[data-del]');
        if (d && armed(d, '정말 지울까요?')) {
          try {
            const x = await call('grade.logRemove', l.id);
            md.close();
            toast(x && x.mission ? `기록을 지웠어요. 미션 "${x.mission}" 체크도 풀었어요` : x && x.kept ? `기록을 지웠어요. 미션 "${x.kept}"은 이미 확인해서 그대로 뒀어요` : '기록을 지웠어요');
            load();
          } catch (err) { fail(err); }
        }
      });
    }

    /* ---------- 문제집 관리 (엄마·아빠) ---------- */
    function drawManage() {
      body.innerHTML = `<div class="row end"><button class="primary" data-addbook>+ 문제집 추가</button></div>
        ${home.kids.map((k) => {
          const l = home.books.filter((b) => b.kidId === k.id);
          return `<div class="sec">${esc(k.name)}</div><div class="list">${l.length ? l.map((b) => `<div class="item gbook${b.active ? '' : ' off'}">
            <span class="gsub">${esc(b.subject || '📘')}</span>
            <span class="grow"><b>${esc(b.title)}</b>${b.active ? '' : ' <span class="chip small">숨김</span>'}
              <span class="sub" style="display:block">${b.keys.pages ? `정답 ${b.keys.pages}쪽 등록${b.keys.from ? ` (${b.keys.from}~${b.keys.to}쪽)` : ''}` : '정답 없음 → AI가 풀어서 채점'}
                · 미션 ${b.missions.length ? b.missions.map((m) => esc((home.missions.find((x) => x.id === m) || {}).title || m)).join(', ') : '연결 안 함'}</span></span>
            <button class="small" data-keys="${esc(b.id)}">정답</button><button class="small ghost" data-edit="${esc(b.id)}">고치기</button></div>`).join('') : '<div class="empty">문제집이 없어요.</div>'}</div>`;
        }).join('')}
        <p class="sub">정답을 등록해 두면 훨씬 정확해요. 문제집 뒤쪽 정답 페이지를 찍으면 AI가 쪽·번호별 정답을 뽑아 줘요. 저장하기 전에 확인할 수 있어요.</p>`;
    }

    function editBook(b) {
      const cur = b || { kidId: (home.kids[0] || {}).id, title: '', subject: '', publisher: '', missions: [], active: true };
      const md = modal(b ? '문제집 고치기' : '문제집 추가', `<form class="stack" id="bform">
        <label>누구 문제집</label><div class="chips" id="bkid">${home.kids.map((k) => `<button type="button" data-kid="${esc(k.id)}" class="${k.id === cur.kidId ? 'on' : ''}">${esc(k.name)}</button>`).join('')}</div>
        <label for="btitle">문제집 이름</label><input id="btitle" maxlength="40" value="${esc(cur.title)}" placeholder="예: 쎈연산 7권" required>
        <div class="row"><div class="grow stack"><label for="bsub">과목</label><input id="bsub" maxlength="10" value="${esc(cur.subject)}" placeholder="수학"></div>
          <div class="grow stack"><label for="bpub">출판사</label><input id="bpub" maxlength="20" value="${esc(cur.publisher)}" placeholder="신사고"></div></div>
        <label>채점하면 체크할 미션 <span class="sub">(오늘 미션이면 그중 하나를 체크해요)</span></label><div class="chips" id="bmis"></div>
        <label class="chk"><input type="checkbox" id="bact" ${cur.active ? 'checked' : ''}> 아이 화면에 보이기</label>
        <div class="row end">${b ? '<button type="button" class="danger small" id="bdel">문제집 지우기</button>' : ''}<button class="primary">저장</button></div></form>`);
      let kidId = cur.kidId, mis = new Set(cur.missions);
      const mwrap = md.el.querySelector('#bmis');
      const paintMis = () => {
        const list = home.missions.filter((m) => m.kidId === kidId);
        mwrap.innerHTML = list.length ? list.map((m) => `<button type="button" data-mis="${esc(m.id)}" class="${mis.has(m.id) ? 'on' : ''}">${esc(m.title)}</button>`).join('') : '<span class="sub">이 아이의 미션이 없어요.</span>';
      };
      paintMis();
      md.el.querySelector('#bkid').onclick = (e) => {
        const k = e.target.closest('[data-kid]');
        if (!k) return;
        kidId = k.dataset.kid; mis = new Set();
        md.el.querySelectorAll('[data-kid]').forEach((x) => x.classList.toggle('on', x === k));
        paintMis();
      };
      mwrap.onclick = (e) => { const m = e.target.closest('[data-mis]'); if (!m) return; if (mis.has(m.dataset.mis)) mis.delete(m.dataset.mis); else mis.add(m.dataset.mis); paintMis(); };
      md.el.querySelector('#bform').onsubmit = async (e) => {
        e.preventDefault();
        try {
          await call('grade.bookSave', { id: b && b.id, kidId, title: md.el.querySelector('#btitle').value, subject: md.el.querySelector('#bsub').value,
            publisher: md.el.querySelector('#bpub').value, missions: [...mis], active: md.el.querySelector('#bact').checked });
          md.close(); toast('저장했어요'); load();
        } catch (err) { fail(err); }
      };
      const del = md.el.querySelector('#bdel');
      if (del) del.onclick = async () => {
        if (!armed(del, '정답도 같이 지워져요. 지울까요?')) return;
        try { await call('grade.bookRemove', b.id); md.close(); toast('지웠어요. 채점 기록은 남아요'); load(); } catch (err) { fail(err); }
      };
    }

    async function openKeys(b) {
      const md = modal(`정답 · ${b.title}`, '<div id="kbody" class="stack"><div class="sub">불러오는 중…</div></div>', { wide: true });
      const kb = md.el.querySelector('#kbody');
      let list = [], draft = null, busy = false;
      // 정답지 PDF: { name, doc, total, from, to, next, chunk, found: Map, problems: [], running, error }
      let job = null;
      const refresh = async () => { list = await call('grade.keyList', b.id); paint(); };
      const paintJob = () => {
        const n = job.to - job.from + 1, done = Math.max(0, Math.min(n, job.next - job.from));
        const left = Math.ceil((job.to - job.next + 1) / PDF_CHUNK);
        kb.innerHTML = `<div class="panel stack"><b>📄 ${esc(job.name)}</b>
          <span class="sub">PDF ${job.total}쪽. 정답이 있는 쪽만 고르면 빠르고 AI 횟수도 덜 써요. (보통 책 맨 앞 몇 쪽은 표지·차례예요)</span>
          <div class="row"><label for="pf">PDF</label><input id="pf" type="number" min="1" max="${job.total}" value="${job.from}" style="width:90px" ${job.running || job.next > job.from ? 'disabled' : ''}>
            <span>쪽부터</span><input id="pt" type="number" min="1" max="${job.total}" value="${job.to}" style="width:90px" ${job.running || job.next > job.from ? 'disabled' : ''}><span>쪽까지</span></div>
          ${job.running ? `<div class="gwait" role="status"><div class="spin" aria-hidden="true"></div><b>AI가 정답지를 읽고 있어요… ${done} / ${n}쪽</b>
              <span class="sub">${PDF_CHUNK}쪽씩 나눠 읽어요. 한 묶음에 30초~1분, 남은 묶음 ${left}개. 이 창을 닫지 말고 기다려 주세요.</span></div>`
            : job.error ? `<div class="hint warn">${esc(job.error)} (${done} / ${n}쪽까지 읽었어요)</div>` : ''}
          ${job.found.size ? `<span class="sub">지금까지 찾은 정답: 본문 ${job.found.size}쪽</span>` : ''}
          ${job.skipped.length ? `<span class="sub">그림이 커서 건너뛴 PDF 쪽: ${job.skipped.join(', ')}쪽 (이 쪽의 정답은 사진으로 찍어 등록해 주세요)</span>` : ''}
          <div class="row end"><button class="ghost" data-pdfstop>${job.running ? '멈추기' : '그만두기'}</button>
            ${job.running ? '' : job.next > job.from
              ? `${job.next <= job.to ? '<button data-pdfgo>이어서 읽기</button>' : ''}${job.found.size ? '<button class="primary" data-pdfdone>찾은 정답 확인하기</button>' : ''}`
              : `<button class="primary" data-pdfgo>정답 뽑기 시작 (AI ${Math.ceil(n / PDF_CHUNK)}번)</button>`}</div></div>`;
      };
      const runPdf = async () => {
        if (job.next === job.from) {
          const f = Math.max(1, Math.min(job.total, parseInt(kb.querySelector('#pf').value, 10) || 1));
          const t = Math.max(f, Math.min(job.total, parseInt(kb.querySelector('#pt').value, 10) || job.total));
          job.from = job.next = f; job.to = t;
        }
        job.running = true; job.error = ''; job.stop = false; paint();
        while (job.next <= job.to && !job.stop && kb.isConnected) {
          const from = job.next, to = Math.min(job.to, from + job.chunk - 1);
          try {
            const bytes = await pdfSlice(job.doc, from, to);
            if (bytes.length > PDF_MAX && to > from) { job.chunk = Math.max(1, Math.floor(job.chunk / 2)); continue; }
            if (bytes.length > PDF_MAX) {
              // 그림이 커서 한 쪽만으로도 너무 큰 쪽은 건너뛰어요 (그 쪽은 사진으로 찍어 등록)
              job.skipped.push(from);
              job.next = from + 1;
              continue;
            }
            const r = await call('grade.key', b.id, { pdf: bytesToDataUrl(bytes, 'application/pdf') });
            mergeKeyPages(job.found, r.pages || []);
            if (r.problem) job.problems.push(`PDF ${from}~${to}쪽: ${r.problem}`);
            job.next = to + 1;
            job.chunk = Math.min(PDF_CHUNK, job.chunk * 2);
          } catch (e) {
            job.error = e.message || String(e);
            break;
          }
          if (kb.isConnected && !draft) paint();
        }
        job.running = false;
        if (!kb.isConnected) return;
        if (job.next > job.to && !job.error) toPdfDraft();
        else paint();
      };
      const toPdfDraft = () => {
        if (!job.found.size) { job.error = job.error || '정답을 찾지 못했어요. 정답이 있는 쪽을 골랐는지 확인해 주세요.'; return paint(); }
        const notes = job.problems.slice(0, 3);
        if (job.skipped.length) notes.unshift(`그림이 커서 PDF ${job.skipped.join(', ')}쪽은 건너뛰었어요. 그 쪽 정답은 사진으로 등록해 주세요`);
        draft = { pages: [...job.found.values()].sort(byPage), problem: notes.join(' / '), source: 'PDF' };
        job = null;
        paint();
      };
      const paint = () => {
        if (job && !draft) return paintJob();
        if (draft) {
          kb.innerHTML = `<div class="hint">AI가 읽은 정답이에요. 틀린 곳이 있으면 고친 뒤 저장해 주세요. 한 줄에 "번호 답"이에요.</div>
            ${draft.problem ? `<p class="sub">${draft.source === 'PDF' ? '📄' : '📷'} ${esc(draft.problem)}</p>` : ''}
            ${draft.pages.map((p, i) => `<div class="kpage"><div class="row"><label for="kp${i}">쪽</label><input id="kp${i}" class="kpg" value="${esc(p.page)}" maxlength="20" style="width:110px">
                ${p.exists ? '<span class="chip small">이미 있는 쪽 → 바꿔 써요</span>' : ''}<button type="button" class="ghost small" data-drop="${i}">빼기</button></div>
              <textarea id="ka${i}" rows="${Math.min(10, p.answers.length + 1)}">${esc(keyToText(p.answers))}</textarea></div>`).join('')}
            <div class="row end"><button class="ghost" data-cancel>취소</button><button class="primary" data-save>${draft.pages.length}쪽 저장</button></div>`;
          return;
        }
        kb.innerHTML = `<div class="row"><button class="primary" data-kpdf>📄 정답지 PDF 올리기</button><button data-kshot>📷 정답 페이지 찍기</button><button data-kfile>사진 고르기</button><button class="ghost" data-kman>직접 입력</button></div>
          <p class="sub">출판사 자료실에서 받은 "정답과 해설" PDF를 올리면 AI가 쪽마다 정답만 뽑아요. PDF는 저장하지 않고 정답만 남겨요.
          책 뒤 정답 페이지는 사진으로 한 번에 4장까지 찍을 수 있어요.</p>
          ${busy ? '<div class="gwait" role="status"><div class="spin" aria-hidden="true"></div><b>AI가 정답을 읽고 있어요…</b><span class="sub">20~40초쯤 걸려요.</span></div>' : ''}
          ${list.length ? `<div class="sec">등록된 정답 ${list.length}쪽</div><div class="list">${list.map((k) => `<div class="item"><b>${esc(k.page)}쪽</b>
              <span class="grow sub kline">${k.answers.map((a) => `${esc(a.no)}) ${esc(a.answer)}`).join('  ')}</span>
              <button class="small ghost" data-kedit="${esc(k.page)}">고치기</button><button class="small ghost" data-kdel="${esc(k.page)}">지우기</button></div>`).join('')}</div>`
          : '<div class="empty">아직 정답이 없어요. 정답이 없는 쪽은 AI가 직접 풀어서 채점해요.</div>'}`;
      };
      const readDraft = () => draft.pages.map((p, i) => ({ page: kb.querySelector(`#kp${i}`).value.trim(), answers: textToKey(kb.querySelector(`#ka${i}`).value) }));
      const shoot = async (capture) => {
        const files = await pickImages({ capture, multiple: !capture });
        if (!files.length) return;
        const imgs = [];
        for (const f of files.slice(0, MAX_PHOTOS)) { try { imgs.push(await shrink(f, 2400)); } catch (e) { fail(e); } }
        if (!imgs.length) return;
        busy = true; paint();
        try { draft = { ...(await call('grade.key', b.id, imgs)), source: '사진' }; } catch (e) { fail(e); }
        busy = false; paint();
      };
      const openPdf = async () => {
        const file = await pickPdf();
        if (!file) return;
        try {
          const { PDFDocument } = await loadPdfLib();
          const doc = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
          const total = doc.getPageCount();
          job = { name: file.name, doc, total, from: 1, to: total, next: 1, chunk: PDF_CHUNK, found: new Map(), problems: [], skipped: [], running: false, error: '' };
          paint();
        } catch (e) { fail(new Error(e && /PDF 도구/.test(e.message) ? e.message : 'PDF를 열지 못했어요. 다른 PDF로 해 주세요.')); }
      };
      kb.addEventListener('click', async (e) => {
        const t = e.target;
        if (t.closest('[data-kpdf]')) return openPdf();
        if (t.closest('[data-pdfgo]')) return job && !job.running && runPdf();
        if (t.closest('[data-pdfdone]')) return job && toPdfDraft();
        if (t.closest('[data-pdfstop]')) {
          if (!job) return;
          if (job.running) { job.stop = true; job.error = '멈췄어요.'; return; }
          job = null; return paint();
        }
        if (t.closest('[data-kshot]')) return shoot(true);
        if (t.closest('[data-kfile]')) return shoot(false);
        if (t.closest('[data-kman]')) { draft = { pages: [{ page: '', answers: [], exists: false }], problem: '', source: '직접' }; return paint(); }
        const ke = t.closest('[data-kedit]');
        if (ke) { const k = list.find((x) => x.page === ke.dataset.kedit); draft = { pages: [{ page: k.page, answers: k.answers, exists: true }], problem: '', source: '직접' }; return paint(); }
        const kd = t.closest('[data-kdel]');
        if (kd) { if (!armed(kd, '지울까요?')) return; try { await call('grade.keyRemove', b.id, kd.dataset.kdel); await refresh(); load(); } catch (err) { fail(err); } return; }
        const dr = t.closest('[data-drop]');
        if (dr) {
          const idx = Number(dr.dataset.drop);
          draft.pages = readDraft().map((p, i) => ({ ...p, exists: draft.pages[i].exists })).filter((_, i) => i !== idx);
          if (!draft.pages.length) draft = null;
          return paint();
        }
        if (t.closest('[data-cancel]')) { draft = null; return paint(); }
        const sv = t.closest('[data-save]');
        if (sv) {
          if (sv.disabled) return;
          sv.disabled = true;
          // 서버는 한 번에 100쪽까지 받아요 → 80쪽씩 나눠 저장
          const pages = readDraft();
          let saved = 0;
          try {
            for (let i = 0; i < pages.length; i += 80) {
              const part = pages.slice(i, i + 80).filter((p) => p.page && p.answers.length);
              if (!part.length) continue;
              saved += (await call('grade.keySave', b.id, part, draft.source || '직접')).saved;
            }
            if (!saved) throw new Error('저장할 정답이 없어요.');
            toast(`정답 ${saved}쪽을 저장했어요`);
            draft = null; await refresh(); load();
          } catch (err) { sv.disabled = false; fail(saved ? new Error(`${saved}쪽까지 저장하고 멈췄어요: ${err.message}`) : err); }
        }
      });
      refresh().catch((e) => { kb.innerHTML = `<div class="empty">${esc(e.message)}</div>`; });
    }

    /* ---------- 설정 (엄마·아빠) ---------- */
    function drawSetup() {
      const ai = home.ai || {};
      body.innerHTML = `<div class="panel">
        <div class="head"><b>AI 채점 (구글 Gemini)</b><span class="chip ${ai.ready ? '' : 'warnchip'}">${ai.ready ? '키 있음' : '키 없음'}</span></div>
        ${ai.ready ? '' : `<ol class="rules">
          <li>컴퓨터에서 <b>aistudio.google.com</b> → Get API key → 키 만들기</li>
          <li>가족 보드 <b>구글 시트</b> → 위쪽 메뉴 <b>가족 보드 → AI 채점 키 넣기</b> → 붙여 넣기</li>
          <li>이 화면을 다시 열면 "키 있음"으로 바뀌어요</li></ol>`}
        <p class="sub">오늘 AI를 부른 횟수: <b>${ai.used || 0}번</b> (채점 1번 = 1번, 정답 사진 1번 = 1번, 정답지 PDF는 ${PDF_CHUNK}쪽마다 1번). 무료 한도를 넘으면 "오늘 횟수를 다 썼어요"가 떠요.</p>
        <label for="gmodel">채점 모델 (아이가 찍을 때마다)</label>
        <input id="gmodel" value="${esc(ai.model || '')}" maxlength="60">
        <label for="gkmodel">정답 등록 모델 (정답지 PDF·사진 읽기, 한 권에 한 번)</label>
        <input id="gkmodel" value="${esc(ai.keyModel || ai.model || '')}" maxlength="60">
        <div class="row end"><button data-model>모델 저장</button></div>
        <p class="sub">정답을 등록해 둔 문제집은 AI가 아이 글씨만 읽으면 돼서, 채점 모델은 가벼운 모델(예: gemini-3.5-flash-lite)로 바꿔도 잘 될 거예요.
        정답 등록은 정확한 게 중요해서 flash를 권해요. 모델 이름은 aistudio.google.com에서 볼 수 있어요.</p>
      </div>
      <div class="panel"><b>사진은 어디에 남나요?</b>
        <p class="sub">채점할 때 사진을 구글 Gemini에 보내고 끝이에요. 가족 보드 시트·태블릿에는 저장하지 않아요. 결과(점수·틀린 번호·아이가 쓴 답)만 "채점 기록" 탭에 남아요.
        무료 등급 키는 구글이 보낸 내용을 서비스 개선에 쓸 수 있어요.</p></div>`;
    }

    /* ---------- 누르기 ---------- */
    root.addEventListener('click', async (e) => {
      const t = e.target;
      const tb = t.closest('[data-tab]');
      if (tb) { tab = tb.dataset.tab; if (tab === 'check') { book = null; result = null; } draw(); return; }
      const bk = t.closest('[data-book]');
      if (bk) { book = home.books.find((b) => b.id === bk.dataset.book); photos = []; result = null; retryOf = null; replaces = null; page = nextPage(book); draw(); return; }
      if (t.closest('[data-back]')) { if (running) return; book = null; result = null; retryOf = null; replaces = null; photos = []; draw(); return; }
      if (t.closest('[data-shot]')) return addPhotos(true);
      if (t.closest('[data-file]')) return addPhotos(false);
      const rm = t.closest('[data-rm]');
      if (rm) { photos.splice(Number(rm.dataset.rm), 1); drawBook(); return; }
      const pg = t.closest('[data-pg]');
      if (pg) {
        const n = parseInt(page, 10);
        page = String(Math.max(1, (Number.isFinite(n) ? n : (book.lastPage || 0)) + Number(pg.dataset.pg)));
        body.querySelector('#gpage').value = page;
        return;
      }
      if (t.closest('[data-run]')) return run();
      if (t.closest('[data-retry]')) { retryOf = result.log.id; replaces = null; page = result.log.pages || page; result = null; photos = []; drawBook(); return; }
      if (t.closest('[data-more]')) { retryOf = null; replaces = null; result = null; photos = []; page = nextPage(book); drawBook(); return; }
      // 채점이 이상하면: 같은 쪽 다시 찍기 (새로 채점되면 지난 결과는 서버가 지워요)
      if (t.closest('[data-reshoot]')) { replaces = result.log.id; retryOf = null; page = page || result.log.pages || ''; result = null; photos = []; drawBook(); return; }
      // 다른 문제집·잘못 찍은 결과 지우기 → 문제집 고르기로
      const rr = t.closest('[data-rmres]');
      if (rr) {
        if (!armed(rr, '정말 지울까요?')) return;
        try {
          const x = await call('grade.logRemove', result.log.id);
          toast(x && x.mission ? `결과를 지웠어요. 미션 "${x.mission}" 체크도 풀었어요` : '결과를 지웠어요');
          result = null; retryOf = null; replaces = null; photos = []; book = null;
          home = await call('grade.home').catch(() => home);
          draw();
        } catch (err) { fail(err); }
        return;
      }
      const lg = t.closest('[data-log]');
      if (lg) { openLog(lg.dataset.log); return; }
      if (t.closest('[data-addbook]')) { editBook(null); return; }
      const ed = t.closest('[data-edit]');
      if (ed) { editBook(home.books.find((b) => b.id === ed.dataset.edit)); return; }
      const ks = t.closest('[data-keys]');
      if (ks) { openKeys(home.books.find((b) => b.id === ks.dataset.keys)); return; }
      if (t.closest('[data-model]')) {
        try {
          home.ai = await call('grade.settings', { model: body.querySelector('#gmodel').value.trim(), keyModel: body.querySelector('#gkmodel').value.trim() });
          toast('저장했어요'); drawSetup();
        } catch (err) { fail(err); }
      }
    });

    load();
    // 채점하는 중(사진을 찍어 둔 상태)에는 다른 기기 소식으로 화면을 다시 그리지 않아요
    return { onSync: () => { if (!running && !photos.length && !result && !book) load(); } };
  },
};
