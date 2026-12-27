// 📅 가족 달력: 한 달 보기, 날짜별 일정, 일정 추가·고치기 (학원처럼 매주 반복)
import { call } from '../api.js';
import { state } from '../state.js';
import { esc, avatar, modal, armed, toast, fail, dayKey, parseDay, koDate, DOW } from '../ui.js';
import { eventsCache, eventsOn, evColor, evMark, evRow } from '../events.js';
import { hasLunar, toLunar, fromLunar, lunarYearly, holidayOf } from '../lunar.js';

export default {
  id: 'calendar', label: '달력', icon: 'calendar',
  mount(root) {
    const now = new Date();
    let y = now.getFullYear(), m = now.getMonth(), sel = dayKey();

    root.innerHTML = `<section class="panel">
      <div class="head"><h2 id="calTitle"></h2>
        <div class="row"><button id="prev" aria-label="이전 달">◀</button><button id="todayBtn">오늘</button><button id="next" aria-label="다음 달">▶</button>
        <button class="primary" id="addBtn">+ 일정</button></div></div>
      <div class="cal">
        <div class="month" id="month"></div>
        <div class="agenda"><h3 id="agTitle"></h3><div class="list" id="agList"></div></div>
      </div></section>`;

    const list = () => eventsCache.get() || [];

    function draw() {
      root.querySelector('#calTitle').textContent = `${y}년 ${m + 1}월`;
      const start = new Date(y, m, 1).getDay(), dim = new Date(y, m + 1, 0).getDate(), weeks = Math.ceil((start + dim) / 7), today = dayKey();
      let h = [...DOW].map((d, i) => `<div class="dow${i === 0 ? ' sun' : i === 6 ? ' sat' : ''}">${d}</div>`).join('');
      for (let i = 0; i < weeks * 7; i++) {
        const dt = new Date(y, m, 1 - start + i), k = dayKey(dt), evs = eventsOn(list(), k), hol = holidayOf(k);
        // 토요일 파랑, 일요일·공휴일 빨강
        const wk = dt.getDay() === 0 || hol ? ' sun' : dt.getDay() === 6 ? ' sat' : '';
        h += `<button class="day${wk}${dt.getMonth() !== m ? ' out' : ''}${k === today ? ' today' : ''}${k === sel ? ' sel' : ''}" data-day="${k}"
          aria-label="${dt.getMonth() + 1}월 ${dt.getDate()}일${hol ? ' ' + hol : ''}, 일정 ${evs.length}개">
          <span class="n num">${dt.getDate()}</span>${hol ? `<span class="hol">${esc(hol)}</span>` : ''}
          ${evs.slice(0, 3).map((e) => `<span class="ev ${e.academy ? 'academy' : 'one'}" style="--c:${evColor(e)}">${evMark(e, 12)}${esc(e.time || '')} ${esc(e.title)}</span>`).join('')}
          ${evs.length > 3 ? `<span class="more">+${evs.length - 3}</span>` : ''}
          <span class="dots">${evs.slice(0, 4).map((e) => `<i class="dot${evMark(e) ? ' mark' : ''}" style="--c:${evColor(e)}">${evMark(e, 13)}</i>`).join('')}</span></button>`;
      }
      root.querySelector('#month').innerHTML = h;
      const lu = toLunar(sel), hol = holidayOf(sel);
      root.querySelector('#agTitle').innerHTML = `${esc(koDate(sel))}${hol ? ` <span class="hol">${esc(hol)}</span>` : ''}`
        + (lu ? ` <span class="sub lunar">음력 ${lu.leap ? '윤' : ''}${lu.m}월 ${lu.d}일</span>` : '');
      const evs = eventsOn(list(), sel);
      root.querySelector('#agList').innerHTML = evs.length ? evs.map((e) => evRow(e, { actions: true })).join('') : '<div class="empty">이날은 일정이 없어요.</div>';
    }

    root.querySelector('#prev').onclick = () => { m--; if (m < 0) { m = 11; y--; } draw(); };
    root.querySelector('#next').onclick = () => { m++; if (m > 11) { m = 0; y++; } draw(); };
    root.querySelector('#todayBtn').onclick = () => { y = now.getFullYear(); m = now.getMonth(); sel = dayKey(); draw(); };
    root.querySelector('#addBtn').onclick = () => editEvent({ date: sel });
    root.querySelector('#month').onclick = (e) => {
      const b = e.target.closest('[data-day]');
      if (!b) return;
      sel = b.dataset.day;
      const d = parseDay(sel);
      if (d.getMonth() !== m) { y = d.getFullYear(); m = d.getMonth(); }
      draw();
      if (matchMedia('(max-width:860px)').matches) root.querySelector('#agTitle').scrollIntoView({ block: 'nearest' });
    };
    root.querySelector('#agList').onclick = (e) => {
      const b = e.target.closest('[data-evedit]');
      if (b) editEvent(list().find((x) => x.id === b.dataset.evedit));
    };

    /** 일정 추가·고치기 팝업 */
    function editEvent(ev) {
      if (!state.me) { toast('맨 위에서 누가 쓰는지 먼저 골라 주세요.'); return; }
      const isNew = !ev.id;
      const md = modal(isNew ? '일정 추가' : '일정 고치기', `<form class="stack" id="evForm">
        <label for="evTitle">일정</label><input id="evTitle" maxlength="40" required placeholder="예: 피아노 학원, 가족 외식" value="${esc(ev.title || '')}">
        <span class="label">누구 일정인가요? <span class="sub">(안 고르면 가족 모두)</span></span>
        <div class="chips" id="evWho">${state.people.map((p) => `<label class="chk"><input type="checkbox" value="${esc(p.id)}" ${(ev.people || []).includes(p.id) ? 'checked' : ''}>${avatar(p, 20)} ${esc(p.name)}</label>`).join('')}</div>
        <div class="row"><span class="label grow">날짜</span>${hasLunar ? `<div class="seg cal-seg" id="evCal"><button type="button" data-cal="solar">양력</button><button type="button" data-cal="lunar">음력</button></div>` : ''}</div>
        <input type="date" id="evDate" value="${esc(ev.date || dayKey())}" aria-label="양력 날짜">
        <div id="evLunarBox" class="stack" hidden>
          <div class="row lunar-row"><input type="number" id="evLy" inputmode="numeric" min="1900" max="2100" aria-label="음력 해">년
            <select id="evLm" aria-label="음력 월">${Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}">${i + 1}월</option>`).join('')}</select>
            <select id="evLd" aria-label="음력 일">${Array.from({ length: 30 }, (_, i) => `<option value="${i + 1}">${i + 1}일</option>`).join('')}</select>
            <label class="chk"><input type="checkbox" id="evLeap">윤달</label></div>
          <p class="sub" id="evLunarOut"></p>
        </div>
        <div class="row"><label for="evTime" class="grow">시작 <input type="time" id="evTime" value="${esc(ev.time || '')}"></label>
          <label for="evEnd" class="grow">끝 <input type="time" id="evEnd" value="${esc(ev.end || '')}"></label></div>
        <label for="evRepeat">반복</label><select id="evRepeat"><option value="없음">한 번</option>
          <option value="매주" ${ev.repeat === '매주' ? 'selected' : ''}>매주 (학원처럼)</option>
          <option value="매년" ${ev.repeat === '매년' ? 'selected' : ''}>매년 (생일·기념일)</option></select>
        <p class="sub" id="evYearNote" ${ev.repeat === '매년' ? '' : 'hidden'}>위 날짜의 월·일에 해마다 보여요. 생일은 태어난 해 날짜로 넣어도 돼요.</p>
        <div id="evDaysBox" class="stack" ${ev.repeat === '매주' ? '' : 'hidden'}>
          <div class="chips">${[...DOW].map((d, i) => `<label class="chk"><input type="checkbox" value="${i}" ${(ev.days || []).includes(i) ? 'checked' : ''}>${d}</label>`).join('')}</div>
          <label for="evUntil">언제까지 <span class="sub">(비우면 계속)</span></label>
          <div class="row"><input type="date" id="evUntil" class="grow" value="${esc(ev.until || '')}"><button type="button" class="small ghost nowrap" id="evUntilClear">지우기</button></div>
        </div>
        <label class="chk academy-chk"><input type="checkbox" id="evAcademy" ${ev.academy ? 'checked' : ''}>📚 학원·방과후 일정이에요</label>
        <label for="evMemo">메모 <span class="sub">(선택)</span></label><input id="evMemo" maxlength="200" value="${esc(ev.memo || '')}" placeholder="예: 물병 챙기기">
        <label class="chk"><input type="checkbox" id="evNotify" checked>🔔 엄마·아빠에게 알림 보내기</label>
        <div class="row end">${isNew ? '' : '<button type="button" class="danger" id="evDel">지우기</button>'}<button class="primary">${isNew ? '추가' : '저장'}</button></div>
      </form>`);
      const f = md.el;
      // 음력으로 넣기: 음력 해·월·일 → 양력 날짜를 바로 보여줘요
      let lunarMode = hasLunar && !!ev.lunar;
      const lunarPick = () => {
        const ly = Number(f.querySelector('#evLy').value), lm = Number(f.querySelector('#evLm').value), ld = Number(f.querySelector('#evLd').value);
        const leap = f.querySelector('#evLeap').checked;
        return { ly, lm, ld, leap, solar: ly >= 1900 && ly <= 2100 ? fromLunar(ly, lm, ld, leap) : null };
      };
      const showLunar = () => {
        const p = lunarPick(), out = f.querySelector('#evLunarOut');
        out.textContent = p.solar ? `→ 양력 ${p.solar.slice(0, 4)}년 ${koDate(p.solar)}` : `음력 ${p.leap ? '윤' : ''}${p.lm}월 ${p.ld}일은 그해에 없어요.`;
        out.classList.toggle('warn', !p.solar);
        if (p.solar) f.querySelector('#evDate').value = p.solar;
      };
      const setMode = (lunar) => {
        lunarMode = lunar;
        f.querySelectorAll('#evCal button').forEach((b) => b.classList.toggle('on', (b.dataset.cal === 'lunar') === lunar));
        f.querySelector('#evDate').hidden = lunar;
        f.querySelector('#evLunarBox').hidden = !lunar;
        if (lunar) {
          // 지금 고른 양력 날짜를 음력으로 바꿔서 채워요 (고치기면 저장된 음력 그대로)
          const r = /^(L?)(\d{2})-(\d{2})$/.exec(ev.lunar || ''), l = toLunar(f.querySelector('#evDate').value || dayKey());
          f.querySelector('#evLy').value = l.y;
          f.querySelector('#evLm').value = r ? Number(r[2]) : l.m;
          f.querySelector('#evLd').value = r ? Number(r[3]) : l.d;
          f.querySelector('#evLeap').checked = r ? !!r[1] : l.leap;
          showLunar();
        }
        yearNote();
      };
      const yearNote = () => {
        const n = f.querySelector('#evYearNote'), rep = f.querySelector('#evRepeat').value;
        n.hidden = rep !== '매년';
        n.textContent = lunarMode ? '음력 그날에 해마다 보여요 (양력 날짜는 해마다 달라져요). 생일은 태어난 해로 넣어도 돼요.'
          : '위 날짜의 월·일에 해마다 보여요. 생일은 태어난 해 날짜로 넣어도 돼요.';
      };
      if (hasLunar) {
        f.querySelector('#evCal').onclick = (e) => { const b = e.target.closest('[data-cal]'); if (b) setMode(b.dataset.cal === 'lunar'); };
        ['#evLy', '#evLm', '#evLd', '#evLeap'].forEach((s) => { f.querySelector(s).oninput = showLunar; f.querySelector(s).onchange = showLunar; });
        setMode(lunarMode);
      }
      f.querySelector('#evRepeat').onchange = (e) => {
        f.querySelector('#evDaysBox').hidden = e.target.value !== '매주';
        yearNote();
      };
      f.querySelector('#evUntilClear').onclick = () => { f.querySelector('#evUntil').value = ''; };
      f.querySelector('#evForm').onsubmit = async (e) => {
        e.preventDefault();
        const val = (id) => f.querySelector(id).value;
        const checked = (sel2) => [...f.querySelectorAll(sel2 + ' input:checked')].map((x) => x.value);
        const data = {
          id: ev.id, title: val('#evTitle'), people: checked('#evWho'), date: val('#evDate'), time: val('#evTime'), end: val('#evEnd'),
          repeat: val('#evRepeat'), days: [...f.querySelectorAll('#evDaysBox input[type=checkbox]:checked')].map((x) => Number(x.value)),
          until: val('#evUntil'), memo: val('#evMemo'), academy: f.querySelector('#evAcademy').checked,
          notify: f.querySelector('#evNotify').checked, lunar: '', ldates: [],
        };
        if (lunarMode) {
          const p = lunarPick();
          if (!p.solar) { toast('그런 음력 날짜가 없어요. 월·일이나 윤달을 확인해 주세요.'); return; }
          data.date = p.solar;
          data.lunar = `${p.leap ? 'L' : ''}${String(p.lm).padStart(2, '0')}-${String(p.ld).padStart(2, '0')}`;
          // 매년 음력 일정(생일)은 양력 날짜가 해마다 달라서, 앞으로 40년치 양력 날짜를 미리 계산해 둬요 (윤달 생일은 평달로)
          if (data.repeat === '매년') {
            const thisY = new Date().getFullYear();
            for (let yy = Math.max(p.ly, thisY - 1); yy <= thisY + 40; yy++) {
              const k = lunarYearly(yy, p.lm, p.ld);
              if (k && k >= data.date) data.ldates.push(k);
            }
          }
        } else if (!data.date) { toast('날짜를 골라 주세요.'); return; }
        try {
          const saved = await call('events.save', data);
          eventsCache.set(list().filter((x) => x.id !== saved.id).concat(saved));
          sel = saved.date;
          // 생일처럼 예전 날짜로 넣은 매년 일정은 올해 그날로 보여줘요
          if (saved.repeat === '매년' && sel < dayKey()) {
            const thisY = String(new Date().getFullYear());
            sel = (saved.ldates || []).length ? (saved.ldates.find((k) => k.startsWith(thisY)) || saved.ldates[0]) : `${thisY}${sel.slice(4)}`;
          }
          const d = parseDay(sel); y = d.getFullYear(); m = d.getMonth();
          md.close(); draw(); toast(isNew ? '일정을 추가했어요' : '저장했어요');
        } catch (err) { fail(err); }
      };
      const del = f.querySelector('#evDel');
      if (del) del.onclick = async () => {
        if (!armed(del, ev.repeat === '매주' ? '매주 일정 전부 지울까요?' : ev.repeat === '매년' ? '해마다 나오는 일정을 지울까요?' : '정말 지울까요?')) return;
        try { await call('events.remove', ev.id); eventsCache.set(list().filter((x) => x.id !== ev.id)); md.close(); draw(); toast('지웠어요'); } catch (err) { fail(err); }
      };
    }

    draw();
    call('events.list').then((l) => { eventsCache.set(l); draw(); }).catch(fail);
    return { onSync: () => call('events.list').then((l) => { eventsCache.set(l); draw(); }).catch(() => {}) };
  },
};
