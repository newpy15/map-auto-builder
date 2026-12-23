'use strict';
const bridge = window.api;
const $ = (s) => document.querySelector(s);
let snap = null;
let settings = null;
let currentView = 'home';
const feed = []; // 대화 피드: {who:'me'|'sys'|role, text, taskId}
let chatTarget = null; // role 또는 'plan'
let lastHeadline = null;


// ---------- 홈: 아이디어 -> 회사 진행 현황 -> 승인함 ----------
const STAGES = { 1: '총괄 기획', 2: '맵 디자인', 3: '아트·UI', 4: 'BM·경제', 5: '안전·기술', 6: '교차 비판 A', 7: '교차 비판 B', 8: '최종 기획서', 9: '서류 통과(내 승인)', 10: '구현 일감 분담' };
const drafts = {}; const docCache = {}; let homeSig = '';
function buildHome() {
  const root = $('#view-home');
  const ta = h('textarea', { id: 'idea-text', rows: 3, placeholder: '예) 점프맵을 만들고 싶어. 창의적으로.' });
  const go = async () => {
    const v = ta.value.trim(); if (!v) return;
    if (await call('submitIdea', { idea: v })) {
      ta.value = ''; homeSig = '';
      if (snap.mode === 'idle' || snap.mode === 'stopped') await call('start');
      toast('회사에 맡겼습니다. 승인할 서류가 생기면 아래 승인함에 올라옵니다.');
    }
  };
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); go(); } });
  root.append(h('div', { class: 'home' },
    h('h2', {}, '무슨 게임을 만들까요?'),
    h('div', { class: 'idea' }, ta, h('button', { class: 'primary', onclick: go }, '회사에 맡기기')),
    h('p', { class: 'meta' }, '한 줄이면 됩니다. 기획·맵·아트·BM·안전 부서가 서로 비판하며 기획서를 완성하고, 내 서류 통과를 받으면 바로 제작에 들어갑니다. (Ctrl+Enter)'),
    h('h3', {}, '모델 연결'), h('div', { id: 'model-cards' }),
    h('div', { id: 'home-dyn' })));
  renderModels();
}
const modelState = {}; // role -> {busy, res}
const pct = (w) => (w ? Math.round(w.utilization * 100) : null);
const fmtReset = (w) => (w?.resetsAt ? new Date(w.resetsAt * 1000).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '-');
const fmtN = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n ?? 0));
function bar(label, w) {
  const v = pct(w);
  return h('div', { class: 'ubar' }, h('div', { class: 'ulabel' }, h('span', {}, label), h('span', {}, v == null ? '정보 없음' : `${v}% · 리셋 ${fmtReset(w)}`)),
    h('div', { class: 'track' }, h('div', { class: `fill ${v >= 90 ? 'hi' : v >= 70 ? 'mid' : ''}`, style: `width:${Math.min(100, v ?? 0)}%` })));
}
function renderModels() {
  const box = $('#model-cards'); if (!box || !snap) return;
  box.replaceChildren(...Object.values(snap.roles).map((m) => {
    const st = modelState[m.key] ?? {}; const u = m.usage;
    const label = st.busy ? '확인 중...' : st.res ? (st.res.ok ? `연결됨 · ${(st.res.ms / 1000).toFixed(1)}초` : `실패${st.res.limit ? '(한도)' : ''}: ${st.res.detail || '응답 없음'}`) : '연결 아직 확인 안 함';
    const state = m.held ? '중지됨' : m.busy ? `실행 중 ${m.job?.taskId ?? ''}` : m.cooldownUntil ? '한도/오류 대기' : '대기';
    const tokens = u ? (m.provider === 'claude' ? `입력 ${fmtN(u.tokensIn)} · 출력 ${fmtN(u.tokensOut)} · $${u.cost.toFixed(2)}` : `토큰 ${fmtN(u.tokensTotal)}`) + ` · ${u.runs}회` : '기록 없음';
    // 이 모델이 맡은 일. 마지막 로그 줄이 바뀌면 실제로 돌고 있는 것
    const mine = snap.tasks.filter((t) => t.model === m.name); const open = mine.filter((t) => t.status !== 'passed');
    const last = m.busy ? agentBuf[m.key]?.at(-1)?.line : null;
    const tasks = h('div', { class: 'mtasks' }, h('b', {}, `맡은 일감 ${open.length}개 · 통과 ${mine.length - open.length}개`),
      ...open.map((t) => h('div', {}, h('span', { class: `tag ${t.status}` }, STATUS[t.status]), `${t.id} ${t.title}`)),
      last ? h('div', { class: 'now', title: last }, `지금: ${last}`) : null);
    return h('div', { 'data-role': m.key, class: `mcard ${st.busy || m.busy ? 'running' : st.res && !st.res.ok ? 'blocked' : ''}` },
      h('b', {}, `${m.name} (${m.provider})`),
      tasks,
      h('span', { class: 'sub' }, `모델 ${m.model || u?.model || '기본값'} · 강도 ${m.effort || '기본값'} · ${state}`),
      h('span', { class: 'sub' }, label),
      bar('5시간 사용량', u?.rate?.five_hour), bar('주간 사용량', u?.rate?.seven_day),
      h('span', { class: 'sub' }, `앱 사용: ${tokens}`),
      u?.rate?.at ? h('span', { class: 'sub' }, `사용률 갱신 ${new Date(u.rate.at).toLocaleString('ko-KR')}${m.provider === 'claude' ? ' (Claude 는 호출 때마다 갱신)' : ''}`) : null,
      h('div', { class: 'row2', style: 'margin-top:6px' },
        h('button', { disabled: !!st.busy, onclick: async () => { modelState[m.key] = { busy: true }; renderModels(); const r = await call('testModel', m.key); modelState[m.key] = { res: r ?? { ok: false, detail: '시험 실패' } }; renderModels(); } }, '연결 테스트·사용량 갱신'),
        h('button', { onclick: () => show('settings') }, '모델 설정')));
  }));
}
function ideaTag() { // 가장 최근 아이디어의 접미사
  let best = 0;
  for (const t of snap.tasks) { const m = /^I1(?:-(\d+))?$/.exec(t.id); if (m) best = Math.max(best, Number(m[1] ?? 1)); }
  return best ? (best > 1 ? `-${best}` : '') : null;
}
function renderHome() {
  const box = $('#home-dyn'); if (!box) return;
  const sfx = ideaTag();
  const gates = snap.tasks.filter((t) => t.status === 'human');
  const sig = JSON.stringify([snap.mode, snap.headline, snap.tasks.map((t) => [t.id, t.status, t.reason])]);
  if (sig === homeSig) return; homeSig = sig;
  box.replaceChildren();
  // 승인함
  box.append(h('h3', {}, `승인함 (${gates.length})`));
  if (!gates.length) box.append(h('p', { class: 'meta' }, '지금 내가 처리할 서류가 없습니다. 다른 일을 하셔도 됩니다.'));
  for (const g of gates) {
    const card = h('div', { class: 'inbox' }, h('div', { class: 'ititle' }, `${GATE[g.gateKind] ?? g.gateKind ?? '승인'} · ${g.id}`), h('div', { class: 'meta' }, g.reason));
    if (g.doc) {
      const pre = h('pre', { class: 'doc' }, docCache[g.id] ?? '불러오는 중...');
      card.append(pre);
      if (docCache[g.id] === undefined) call('readDoc', g.doc).then((t) => { docCache[g.id] = t ?? '(문서를 읽지 못했습니다)'; pre.textContent = docCache[g.id]; });
    }
    else {
      const pre = h('pre', { class: 'doc' }, docCache[g.id] ?? '불러오는 중...');
      card.append(pre);
      if (docCache[g.id] === undefined) gateText(g).then((t) => { docCache[g.id] = t; pre.textContent = t; });
    }
    const c = h('input', { type: 'text', placeholder: '수정 의견 (수정 요청 때만)', value: drafts[g.id] ?? '' });
    c.addEventListener('input', () => { drafts[g.id] = c.value; });
    const ok = h('button', { class: 'ok', onclick: async () => { if (await call('approve', g.id)) toast(`${g.id} 통과`); } }, g.gateKind === 'plan_approval' ? '서류 통과 → 제작 시작' : g.gateKind === 'weekly_review' ? '확인 → 개선 일감 만들기' : '승인');
    card.append(h('div', { class: 'row2' }, ok, ['plan_approval', 'weekly_review'].includes(g.gateKind) ? [c, h('button', { onclick: async () => { if (!c.value.trim()) { toast('수정 의견을 적어 주세요', true); return; } if (await call('requestRevision', g.id, c.value)) { delete drafts[g.id]; homeSig = ''; toast('수정 요청을 보냈습니다'); } } }, '수정 요청')] : null));
    box.append(card);
  }
  // 회사 진행 현황
  box.append(h('h3', {}, '회사 진행 현황'), h('p', { class: 'meta' }, `상태: ${snap.headline || '-'} · ${MODE[snap.mode] ?? snap.mode}${snap.mode === 'idle' ? ' (아이디어를 맡기면 자동 시작)' : ''}`));
  if (sfx === null) box.append(h('p', { class: 'meta' }, '아직 맡긴 아이디어가 없습니다.'));
  else {
    const row = h('div', { class: 'stages' });
    for (let k = 1; k <= 10; k++) {
      const t = snap.tasks.find((x) => x.id === `I${k}${sfx}`); if (!t) continue;
      row.append(h('div', { class: `stage ${t.status}` }, h('b', {}, STAGES[k] ?? t.title), h('span', {}, `${STATUS[t.status]} · ${t.model}`)));
    }
    for (const t of snap.tasks.filter((x) => /^I1.*-rev\d+$/.test(x.id) || /-rev\d+$/.test(x.id))) row.append(h('div', { class: `stage ${t.status}` }, h('b', {}, t.title), h('span', {}, `${STATUS[t.status]} · ${t.model}`)));
    box.append(row);
  }
  const build = snap.tasks.filter((t) => !/^I\d+(-\d+)?$/.test(t.id) && !/-rev\d+$/.test(t.id) && !/-g\d+$/.test(t.id));
  if (build.length) {
    const cnt = (s) => build.filter((t) => t.status === s).length;
    box.append(h('h3', {}, '제작 현황'), h('div', { class: 'info' }, ...['running', 'reviewing', 'todo', 'blocked', 'passed'].map((s) => h('span', {}, `${STATUS[s]} `, h('b', {}, cnt(s))))),
      ...build.filter((t) => t.status === 'blocked').map((t) => h('div', { class: 'card blocked' }, h('b', {}, t.id), ' ', t.title, h('div', { class: 'why' }, t.reason), h('button', { onclick: () => call('retry', t.id) }, '다시 시도'))));
  }
}

// ---------- 문서(기획서·수익구조·주간 보고) ----------
const DOC_NAMES = [['DOSSIER.md', '최종 기획서'], ['04_bm.md', '수익구조'], ['01_concept.md', '컨셉'], ['02_map.md', '맵 설계'], ['03_art_ui.md', '아트·UI'], ['05_safety_tech.md', '안전·기술'], ['CRITIQUE_A.md', '비판 A'], ['CRITIQUE_B.md', '비판 B']];
let docSel = null;
async function loadDocs() {
  const reports = (await call('listReports')) ?? [];
  const dirs = [...new Set(snap.tasks.filter((t) => t.doc?.endsWith('DOSSIER.md')).map((t) => t.doc.replace(/DOSSIER\.md$/, '')))];
  const groups = dirs.map((d) => [d, DOC_NAMES.map(([f, label]) => [d + f, label])]);
  if (reports.length) groups.push(['주간 보고', reports.map((f) => [`docs/reports/${f}`, f.replace(/\.md$/, '')])]);
  const all = groups.flatMap(([, list]) => list.map(([p]) => p));
  if (!all.includes(docSel)) docSel = all[0] ?? null;
  const pre = h('pre', { class: 'doc full' }, docSel ? '불러오는 중...' : '아직 문서가 없습니다. 홈에서 아이디어를 맡기면 여기에 쌓입니다.');
  $('#view-docs').replaceChildren(h('h3', {}, '문서'), ...groups.flatMap(([title, list]) => [h('p', { class: 'meta' }, title),
    h('div', { class: 'row2' }, ...list.map(([p, label]) => h('button', { class: p === docSel ? 'primary' : '', onclick: () => { docSel = p; loadDocs(); } }, label)))]), pre);
  if (docSel) pre.textContent = (await call('readDoc', docSel)) ?? '(문서를 읽지 못했습니다)';
}

// ---------- 성과(게시한 게임의 접속·매출·이탈) ----------
async function loadStats() {
  const pre = h('pre', { class: 'doc full' }, '불러오는 중...');
  const add = h('button', { class: 'primary', disabled: true }, '이 수치를 주간 점검에 넣기');
  $('#view-stats').replaceChildren(h('h3', {}, '접속·수익'),
    h('p', { class: 'meta' }, '게시한 게임만 보입니다. 접속자는 로블록스 공개 정보, 나머지는 게임에 넣은 지표 스크립트(src/Metrics.server.lua)의 기록입니다. 웹에서 산 상품은 매출에 빠집니다.'),
    h('div', { class: 'row2' }, h('button', { onclick: loadStats }, '새로 읽기'), add), pre);
  const r = await call('mapStats');
  if (!r) { pre.textContent = '읽지 못했습니다. "내 게임"에서 이 맵의 ID 를 등록했는지 확인하세요.'; return; }
  pre.textContent = [r.problem, r.text].filter(Boolean).join('\n\n');
  if (r.days.length) { add.disabled = false; add.onclick = async () => { if (await call('submitMetrics', { text: r.text })) toast('지표에 기록했습니다. 수정 요청에서 주간 점검을 실행하세요'); }; }
}

// ---------- 내 게임 ----------
let mapsSel = null; let mapsData = { maps: [], current: '', apiKeySet: false }; const mapCheck = {};
async function loadMaps() { const r = await call('listMaps'); if (r) mapsData = r; mapsSel ??= mapsData.maps.find((m) => m.root === mapsData.current)?.id ?? null; renderMaps(); }
function renderMaps() {
  const root = $('#view-maps'); if (!root) return; root.replaceChildren();
  const { maps, current, apiKeySet } = mapsData;
  const name = h('input', { type: 'text', placeholder: '맵 이름' }), uni = h('input', { type: 'text', placeholder: 'Universe ID(숫자, 없으면 비워 두기)' }), plc = h('input', { type: 'text', placeholder: 'Place ID(숫자)' });
  root.append(h('div', { class: 'home' }, h('h2', {}, '내 게임'),
    h('p', { class: 'meta' }, `ROBLOX_API_KEY: ${apiKeySet ? '설정됨(값은 앱이 저장하지 않음)' : '미설정 — 환경변수를 넣고 앱을 다시 켜야 합니다'} · 맵을 누르면 그 프로젝트로 전환되고 업데이트·민원·주간 점검을 할 수 있습니다.`),
    h('div', { class: 'stages' }, ...maps.map((m) => h('div', { class: `stage ${m.root === current ? 'running' : ''}`, style: 'cursor:pointer', onclick: async () => { mapsSel = m.id; renderMaps(); if (m.root !== current) await switchMap(m.id); } },
      h('b', {}, m.name), h('span', {}, `Universe ${m.universeId || '-'} · Place ${m.placeId || '-'}`), h('span', {}, `버전 ${m.version ?? 0} · ${m.history?.[0] ? new Date(m.history[0].at).toLocaleDateString('ko-KR') + ' 업데이트' : '기록 없음'}`), m.root === current ? h('span', {}, '지금 열린 프로젝트') : null))),
    !maps.length ? h('p', { class: 'meta' }, '등록된 맵이 없습니다. 아래에서 현재 프로젝트를 등록하세요.') : null,
    h('h3', {}, '현재 프로젝트 등록'), h('p', { class: 'meta' }, `폴더: ${current}`),
    h('div', { class: 'form' }, name, uni, plc, h('div', { class: 'row2' }, h('button', { class: 'primary', onclick: async () => { if (await call('saveMap', { name: name.value, universeId: uni.value.trim(), placeId: plc.value.trim() })) { toast('맵을 등록했습니다'); loadMaps(); } } }, '맵 등록'))),
    mapDetail()));
}
const mapDocsCache = {};
function mapDocsView(m) {
  const d = mapDocsCache[m.id];
  if (d === undefined) { mapDocsCache[m.id] = null; call('mapDocs', m.id).then((r) => { mapDocsCache[m.id] = r ?? { docs: [], products: [] }; renderMaps(); }); }
  if (!d) return h('p', { class: 'meta' }, '문서를 불러오는 중...');
  const label = (rel) => DOC_NAMES.find(([f]) => rel.endsWith('/' + f))?.[1] ?? rel.split('/').pop().replace(/\.md$/, '');
  const cur = d.docs.find((x) => x.rel === d.sel);
  return h('div', {},
    h('h3', {}, '수익구조 (상품 후보)'),
    d.products.length ? h('div', {}, ...d.products.map((p) => h('div', { class: 'meta' }, `${p.name} · ${p.type === 'game_pass' ? '게임패스' : p.type} · ${p.robux ?? '?'} Robux · ${p.status === 'draft' ? '초안(미판매)' : p.status}`))) : h('p', { class: 'meta' }, '상품 후보가 없습니다.'),
    h('h3', {}, '기획서 · 보고서'),
    d.docs.length ? h('div', { class: 'row2', style: 'flex-wrap:wrap' }, ...d.docs.map((x) => h('button', { class: x.rel === d.sel ? 'primary' : '', onclick: () => { d.sel = d.sel === x.rel ? null : x.rel; renderMaps(); } }, label(x.rel)))) : h('p', { class: 'meta' }, '이 프로젝트에는 문서가 없습니다.'),
    cur ? h('pre', { class: 'doc' }, cur.text) : null);
}
// 맵을 바꾸면 대화·로그·문서 캐시가 섞이지 않게 화면 전체를 새로 읽는다
async function switchMap(id) {
  const busy = snap.mode === 'running' && snap.tasks.some((t) => t.status === 'running' || t.status === 'reviewing');
  if (busy && !confirm('지금 열린 맵에서 작업이 실행 중입니다. 맵을 바꾸면 그 작업이 중단됩니다. 바꿀까요?')) return false;
  if (!(await call('openMap', id))) return false;
  sessionStorage.view = currentView; location.reload(); return true;
}
function mapDetail() {
  const m = mapsData.maps.find((x) => x.id === mapsSel); if (!m) return null;
  const open = m.root === mapsData.current; const chk = mapCheck[m.id];
  const kind = h('select', {}, ...REQUEST_KINDS.map(([v, l]) => h('option', { value: v }, l)));
  const text = h('textarea', { rows: 3, placeholder: '바꾸고 싶은 것을 그냥 적으세요. 예) 시즌 패스는 위쪽 버튼으로 열게 해줘' });
  const note = h('input', { type: 'text', placeholder: '게시 기록 메모(예: 1.1 겨울 이벤트)' });
  const url = h('input', { type: 'text', placeholder: '게임 주소 붙여 넣기 (예: https://www.roblox.com/games/123456/…)', 'aria-label': '게임 주소' });
  return h('div', { class: 'inbox', style: 'margin-top:18px' }, h('div', { class: 'ititle' }, m.name), h('div', { class: 'meta' }, `폴더 ${m.root}`),
    h('div', { class: 'row2', style: 'margin:10px 0' },
      h('button', { class: open ? '' : 'primary', disabled: open, onclick: () => switchMap(m.id) }, open ? '열려 있음' : '이 프로젝트 열기'),
      h('button', { onclick: async () => { mapCheck[m.id] = { message: '확인 중...' }; renderMaps(); mapCheck[m.id] = await call('checkRoblox', m.universeId) ?? { message: '확인 실패' }; renderMaps(); } }, '로블록스 연동 확인'),
      h('button', { class: 'danger', onclick: async () => { if (confirm('목록에서만 지웁니다(프로젝트 폴더와 게임은 그대로).')) { mapsSel = null; await call('removeMap', m.id); loadMaps(); } } }, '목록에서 삭제')),
    chk ? h('p', { class: chk.ok ? 'pass' : 'meta' }, chk.message) : null,
    h('div', { class: 'row2' }, url, h('button', { onclick: async () => { const r = await call('registerIds', m.id, url.value); if (r) { toast(`ID 등록: Universe ${r.universeId} · Place ${r.placeId}`); delete mapCheck[m.id]; loadMaps(); } } }, m.universeId ? 'ID 다시 등록' : 'ID 등록')),
    mapDocsView(m),
    h('h3', {}, '업데이트 · 민원 요청'), open ? h('div', { class: 'form' }, kind, text, h('div', { class: 'row2' }, h('button', { class: 'primary', onclick: async () => { const r = await call('submitRequest', { kind: kind.value, text: text.value }); if (r) { text.value = ''; toast(`접수: ${r.ids.join(', ')}`); if (snap.mode === 'idle' || snap.mode === 'stopped') await call('start'); } } }, '요청 접수'), h('button', { onclick: async () => { if (await call('submitWeeklyReview')) toast('주간 점검을 시작했습니다. 보고서는 홈의 승인함에 올라옵니다.'); } }, '주간 점검 실행'))) : h('p', { class: 'meta' }, '먼저 "이 프로젝트 열기"를 누르세요.'),
    h('h3', {}, `게시 기록 (현재 버전 ${m.version ?? 0})`),
    h('div', { class: 'row2' }, h('button', { class: 'primary', disabled: !m.placeId, onclick: async () => { const r = await call('publishMap', m.id); if (r && !r.canceled) { toast(`게시 완료 (로블록스 버전 ${r.version})`); loadMaps(); } } }, m.placeId ? '앱에서 게시' : '앱에서 게시 (ID 등록 후)')),
    h('div', { class: 'row2' }, note, h('button', { onclick: async () => { if (await call('addMapHistory', { id: m.id, label: '', note: note.value })) { toast('게시 기록을 추가했습니다'); loadMaps(); } } }, '게시했음 기록')),
    ...(m.history ?? []).slice(0, 10).map((x) => h('div', { class: 'meta' }, `v${x.version} · ${new Date(x.at).toLocaleString('ko-KR')} · ${x.note || '-'}`)));
}

// ---------- 대화 ----------
function pushFeed(m) {
  const last = feed[feed.length - 1];
  if (last && m.who === last.who && m.taskId === last.taskId && m.who !== 'me' && m.who !== 'sys') last.text += '\n' + m.text;
  else feed.push(m);
  if (feed.length > 400) feed.shift();
  if (currentView === 'chat') renderChat();
}
function whoLabel(m) {
  if (m.who === 'me') return '나';
  const r = snap?.roles?.[m.who];
  return (r ? `${r.name} (${r.provider})` : m.who) + (m.taskId ? ` · ${m.taskId}` : '');
}
let catalog = null; let toolsSig = '';
async function saveRoleField(role, field, value) {
  const m = await call('getModels'); if (!m) return;
  const o = JSON.parse(m.text);
  if (value) o.roles[role][field] = value; else delete o.roles[role][field];
  await call('saveModels', JSON.stringify(o));
}
function chip(options, value, onchange, title) {
  const sel = h('select', { class: 'chip', title }, ...options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));
  sel.addEventListener('change', () => onchange(sel.value));
  return sel;
}
function buildChat() {
  const root = $('#view-chat');
  const ta = h('textarea', { id: 'chat-text', placeholder: '에이전트에게 메시지를 보내거나 기획서를 붙여 넣으세요 (Enter 전송, Shift+Enter 줄바꿈)' });
  const send = async () => {
    const v = ta.value.trim(); if (!v) return;
    let ok;
    if (chatTarget === 'plan') ok = await call('submitPlan', { title: v.split('\n')[0].slice(0, 40), text: v });
    else ok = await call('sendMessage', chatTarget, v);
    if (!ok) return;
    pushFeed({ who: 'me', text: (chatTarget === 'plan' ? '[기획서 넣기] ' : `@${snap.roles[chatTarget].name} `) + v });
    if (snap.mode !== 'running') pushFeed({ who: 'sys', text: '접수됨. 왼쪽 "시작"을 눌러야 진행됩니다.' });
    ta.value = '';
  };
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
  root.append(h('div', { class: 'feed', id: 'feed' }),
    h('div', { class: 'composer' }, h('div', { class: 'cbox' }, ta,
      h('div', { class: 'tools', id: 'chat-tools' }))));
  root._send = send; root._ta = ta;
}
async function renderTools() {
  const roles = ROLE_ORDER();
  if (!chatTarget || (chatTarget !== 'plan' && !roles.includes(chatTarget))) chatTarget = roles[0] ?? 'plan';
  if (!catalog) { catalog = (await call('modelCatalog')) ?? {}; }
  const r = snap.roles[chatTarget];
  const sig = JSON.stringify([chatTarget, r ? [r.model, r.effort, r.busy, r.held] : null, roles.map((k) => snap.roles[k].name), !!catalog.codex]);
  if (sig === toolsSig) return; toolsSig = sig;
  const root = $('#view-chat'); const bar = $('#chat-tools');
  const items = [h('button', { class: 'round', title: '문서 파일 불러오기', onclick: async () => { const f = await call('pickFile'); if (f) root._ta.value += (root._ta.value ? '\n\n' : '') + f.text; } }, '+'),
    chip([...roles.map((k) => [k, snap.roles[k].name]), ['plan', '기획서 넣기']], chatTarget, (v) => { chatTarget = v; renderTools(); }, '보낼 곳')];
  if (r) {
    const c = catalog[r.provider] ?? { models: [], efforts: [] };
    const mopts = [['', r.usage?.model ? `기본 (${r.usage.model})` : '기본 모델'], ...c.models.map((x) => [x.slug, x.name])];
    if (r.model && !mopts.some(([v]) => v === r.model)) mopts.push([r.model, r.model]);
    const m0 = c.models.find((x) => x.slug === r.model);
    const effs = m0?.efforts?.length ? m0.efforts : c.efforts;
    items.push(chip(mopts, r.model, (v) => saveRoleField(chatTarget, 'model', v), '모델 (다음 실행부터 적용)'),
      chip([['', '강도 기본'], ...effs.map((v) => [v, v])], r.effort, (v) => saveRoleField(chatTarget, 'effort', v), '추론 강도 (다음 실행부터 적용)'));
  }
  items.push(h('span', { class: 'chip static', title: '모델 CLI 를 권한 확인 없이 실행합니다(models.json 의 기본 플래그)' }, '권한 Bypass'), h('span', { class: 'grow' }));
  if (r?.busy) items.push(h('button', { class: 'sendbtn stop', title: '이 에이전트를 중지(재개 전까지 새 실행 없음)', onclick: () => call('stopAgent', chatTarget) }, h('i', {})));
  else items.push(h('button', { class: 'sendbtn', title: '보내기 (Enter)', onclick: () => root._send() }, '↑'));
  bar.replaceChildren(...items);
}
function renderChat() {
  renderTools();
  const box = $('#feed');
  const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
  box.replaceChildren(...(feed.length ? feed.map((m) => h('div', { class: `msg ${m.who === 'me' || m.who === 'sys' ? m.who : (snap.roles[m.who]?.provider ?? '')}` },
    m.who === 'sys' ? null : h('div', { class: 'who' }, whoLabel(m)), h('div', { class: 'bubble' }, m.text)))
    : [h('div', { class: 'empty' }, '아직 대화가 없습니다.\n아래에서 에이전트에게 지시하거나 기획서를 보내 보세요.')]));
  if (stick) box.scrollTop = box.scrollHeight;
}
const agentBuf = {}; // role -> [{line,taskId}]
const ROLE_ORDER = () => Object.keys(snap?.roles ?? {});

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
function toast(msg, err = false) {
  const t = $('#toast'); t.textContent = msg; t.className = err ? 'err' : ''; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, err ? 7000 : 3500);
}
async function call(name, ...args) {
  const r = await bridge[name](...args);
  if (!r.ok) { toast(r.error, true); return null; }
  return r.data ?? true;
}

const STATUS = { todo: '대기', running: '진행 중', reviewing: '검토 중', human: '승인 대기', blocked: '막힘', passed: '통과' };
const KIND = { start: '작업', fix: '수정', review: '검토', nudge: '재요청', manual: '수동 지시' };
const MODE = { idle: '정지(시작 전)', running: '실행 중', paused: '일시정지', stopped: '중지됨' };
const GATE = { plan_approval: '기획서 승인', weekly_review: '주간 점검 확인', price: '가격·금액', age_rating: '연령등급 설문', api_key: 'API 키·상품 생성', publish: '출시 승인(가격·설문·게시)' };

// ---------- 보드 ----------
let boardSel = null; // { id, title, text }
// 승인 전에 봐야 할 내용: 요청 사유, 상품 후보(가격 관문), 선행 일감의 결과 보고
async function gateText(t) {
  const parts = [`■ 승인 요청\n${t.reason}\n(승인하면 이 일감이 통과로 표시될 뿐, 가격 설정·게시가 자동으로 실행되지는 않습니다.)`];
  const dossier = snap.tasks.find((x) => x.doc?.endsWith('DOSSIER.md'))?.doc;
  if (dossier && ['price', 'publish'].includes(t.gateKind)) {
    try {
      const { products } = JSON.parse((await call('readDoc', dossier.replace('DOSSIER.md', 'bm_draft.json'))).replace(/^\uFEFF/, ''));
      parts.push('■ 상품 후보\n' + products.map((p) => `- ${p.name}: ${p.price?.robux ?? '?'} Robux (${p.price?.status === 'draft' ? '초안' : p.price?.status ?? '-'})`).join('\n'));
    } catch { parts.push('■ 상품 후보\n상품 초안 파일이 없습니다.'); }
  }
  for (const id of t.deps) parts.push(`■ 앞 일감 ${id} 결과\n${await call('readDoc', `handoff/done/${id}.md`)}`);
  return parts.join('\n\n');
}
async function showResult(t) {
  boardSel = { id: t.id, title: t.title, text: '불러오는 중...' }; renderBoard();
  const [done, review, stuck] = await Promise.all(['done', 'review', 'blocked'].map((d) => call('readDoc', `handoff/${d}/${t.id}.md`)));
  if (boardSel?.id !== t.id) return;
  if (t.status === 'human') { boardSel.text = await gateText(t); renderBoard(); $('#view-board .result')?.scrollIntoView({ block: 'nearest' }); return; }
  const has = (x) => x && x !== '(문서가 아직 없습니다)';
  boardSel.text = [...(t.status === 'blocked' ? [`■ 막힌 이유와 해결안\n${has(stuck) ? stuck : '아직 없습니다. 작성 중이면 잠시 뒤 다시 눌러 주세요.'}`] : []), `■ 결과 보고\n${has(done) ? done : '아직 없습니다.'}`, `■ 상대 모델 검토\n${has(review) ? review : '검토 기록이 없습니다.'}`].join('\n\n');
  renderBoard(); $('#view-board .result')?.scrollIntoView({ block: 'nearest' });
}
// 에이전트는 작업량을 알려 주지 않으므로 퍼센트는 단계 기준: 제작 → 검토 → 완료
const STEP_PCT = { running: 33, reviewing: 66, human: 90, passed: 100 };
const meter = (pct, label) => h('div', { class: 'ubar' }, h('div', { class: 'ulabel' }, h('span', {}, label), h('span', {}, `${pct}%`)), h('div', { class: 'track' }, h('div', { class: 'fill', style: `width:${pct}%` })));
function renderBoard() {
  const root = $('#view-board'); root.replaceChildren();
  root.append(h('div', { class: 'info' },
    h('span', {}, '상태: ', h('b', {}, snap.headline || '-')),
    h('span', {}, '실행 ', h('b', {}, `${snap.wakes}/${snap.maxWakes}`), ' (최근 1시간)'),
    h('span', {}, '대기열 ', h('b', {}, snap.outbox.length), '건'),
    h('span', {}, '게시: ', h('b', { class: snap.publishAllowed ? 'warn' : '' }, snap.publishAllowed ? 'PUBLISH_OK 있음(실제 게시 가능)' : '저장만(PUBLISH_OK 없음)')),
    h('span', {}, 'ROBLOX_API_KEY: ', h('b', {}, snap.apiKeySet ? '설정됨' : '미설정')),
    snap.stopFile ? h('span', { class: 'warn' }, 'STOP 파일 있음') : null));
  if (boardSel) root.append(h('div', { class: 'inbox result' }, h('div', { class: 'ititle' }, `${boardSel.id} ${boardSel.title}`), h('pre', { class: 'doc' }, boardSel.text), h('button', { onclick: () => { boardSel = null; renderBoard(); } }, '닫기')));
  const done = snap.tasks.filter((t) => t.status === 'passed').length;
  if (snap.tasks.length) root.append(meter(Math.round(done / snap.tasks.length * 100), `전체 일감 ${done}/${snap.tasks.length} 통과`));
  const cols = h('div', { class: 'cols' });
  for (const st of ['todo', 'running', 'reviewing', 'human', 'blocked', 'passed']) {
    const items = snap.tasks.filter((t) => t.status === st);
    const col = h('div', { class: 'col' }, h('h3', {}, `${STATUS[st]} (${items.length})`));
    for (const t of items) {
      const card = h('div', { class: `card ${st}` },
        h('div', {}, h('span', { class: 'id' }, t.id), ' ', t.title),
        h('div', { class: 'meta' }, `${t.model}${t.fixRounds ? ` · 수정 ${t.fixRounds}회` : ''}${t.deps.length ? ` · 선행 ${t.deps.join(',')}` : ''}${t.stuck ? ' · 선행 일감이 막혀 대기' : ''}`));
      if (st === 'running' || st === 'reviewing') card.append(meter(STEP_PCT[st], st === 'reviewing' ? '2/3 검토 중' : t.fixRounds ? '1/3 수정 중' : '1/3 제작 중'));
      if (t.reason) card.append(h('div', { class: 'why' }, (t.gateKind ? `[${GATE[t.gateKind] ?? t.gateKind}] ` : '') + t.reason));
      if (st === 'human') card.append(h('button', { class: 'ok', onclick: async () => { if (confirm(`${t.id} 을(를) 승인합니다.\n${t.reason}\n\n승인하면 다음 단계가 진행됩니다. 계속할까요?`)) { await call('approve', t.id); toast(`${t.id} 승인`); } } }, '승인'));
      if (st === 'blocked') card.append(h('button', { onclick: async () => { await call('retry', t.id); } }, '다시 시도'));
      if (st !== 'todo') card.append(h('button', { onclick: () => showResult(t) }, st === 'human' ? '내용 보기' : '결과 보기'));
      col.append(card);
    }
    cols.append(col);
  }
  root.append(cols);
  if (!snap.tasks.length) root.append(h('p', { class: 'meta' }, '일감이 없습니다. "기획서 넣기"에서 기획서를 넣으면 기획 완성 → 교차 비판 → 역할 분담 일감이 만들어집니다.'));
}

// ---------- 에이전트 ----------
function logText(role) { return (agentBuf[role] ?? []).map((l) => (l.taskId ? `[${l.taskId}] ` : '') + l.line).join('\n'); }
function renderAgents() {
  const root = $('#view-agents');
  if (!root.dataset.built || root.dataset.n !== String(ROLE_ORDER().join())) {
    root.replaceChildren(); root.dataset.built = '1'; root.dataset.n = ROLE_ORDER().join();
    const wrap = h('div', { class: 'agents' });
    for (const role of ROLE_ORDER()) {
      const ta = h('textarea', { id: `msg-${role}`, placeholder: '이 에이전트에게 수동 지시(쉬는 대로 한 번 실행됨)' });
      wrap.append(h('div', { class: 'agent', 'data-role': role },
        h('h3', { id: `h-${role}` }, ''), h('div', { class: 'sub', id: `sub-${role}` }, ''),
        h('div', { class: 'log', id: `log-${role}` }),
        h('div', { class: 'row' }, ta, h('div', {}, h('button', { class: 'primary', onclick: async () => { const v = ta.value.trim(); if (!v) return; if (await call('sendMessage', role, v)) { ta.value = ''; toast('지시를 접수했습니다'); } } }, '보내기'), h('br'),
          h('button', { class: 'danger', style: 'margin-top:6px', onclick: async () => { if (confirm('이 에이전트를 중지합니다. 재개 전까지 새 실행을 받지 않습니다.')) await call('stopAgent', role); } }, '중지')))));
    }
    root.append(wrap);
  }
  for (const role of ROLE_ORDER()) {
    const r = snap.roles[role];
    $(`#h-${role}`).textContent = `${r.name} (${r.provider})`;
    const state = r.held ? '중지됨(재개 필요)' : r.busy ? `실행 중: ${KIND[r.job.kind] ?? r.job.kind}${r.job.taskId ? ' ' + r.job.taskId : ''}` : r.cooldownUntil ? `한도/오류 대기 ~ ${new Date(r.cooldownUntil).toLocaleTimeString()}` : '쉬는 중';
    $(`#sub-${role}`).textContent = state;
    const box = $(`#log-${role}`);
    const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
    box.textContent = logText(role);
    if (stick) box.scrollTop = box.scrollHeight;
  }
}
function appendAgentLine(p) {
  const buf = (agentBuf[p.role] ??= []); buf.push(p); if (buf.length > 600) buf.shift();
  pushFeed({ who: p.role, text: p.line, taskId: p.taskId });
  if (currentView === 'home') renderModels();
  if (currentView === 'agents' && $(`#log-${p.role}`)) {
    const box = $(`#log-${p.role}`); const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
    box.append(document.createTextNode((box.textContent ? '\n' : '') + (p.taskId ? `[${p.taskId}] ` : '') + p.line));
    if (stick) box.scrollTop = box.scrollHeight;
  }
}

// ---------- 기획서 넣기 ----------
function buildPlan() {
  const root = $('#view-plan');
  const title = h('input', { type: 'text', id: 'plan-title', value: '새 기획서' });
  const text = h('textarea', { id: 'plan-text', rows: 16, placeholder: '기획서를 붙여 넣거나 파일을 불러오세요' });
  const out = h('div', { class: 'meta' });
  root.append(h('h2', {}, '기획서 넣기'), h('div', { class: 'form' },
    h('p', { class: 'meta' }, '접수하면 P1(기획 완성, Claude) → P2(교차 비판, Codex) → P3(역할 분담, tasks.next.json 검증 후 병합) 일감이 만들어지고, 병합된 일감이 이어서 실행됩니다. 되묻지 않고 빈 항목은 [가설]로 채웁니다.'),
    h('label', {}, '제목'), title,
    h('div', { class: 'row2' }, h('button', { onclick: async () => { const f = await call('pickFile'); if (f) { text.value = f.text; if (title.value === '새 기획서') title.value = f.path.split(/[\\/]/).pop().replace(/\.[^.]+$/, ''); } } }, '파일 불러오기')),
    h('label', {}, '기획서 내용'), text,
    h('div', { class: 'row2' }, h('button', { class: 'primary', id: 'plan-submit', onclick: async () => {
      const r = await call('submitPlan', { title: title.value, text: text.value });
      if (r) { out.textContent = `접수 완료: ${r.ids.join(', ')}`; toast('기획서를 접수했습니다'); text.value = ''; if (snap.mode !== 'running') toast('접수됨. 상단 "시작"을 눌러야 진행됩니다.'); }
    } }, '접수'), out)));
}

// ---------- 수정 요청 ----------
const REQUEST_KINDS = [['change', '고치기·바꾸기 (대부분 이것)'], ['content', '새 기능·이벤트 (기획부터)'], ['complaint', '유저 불만 분석']];
function buildOps() {
  const root = $('#view-ops');
  const kind = h('select', { id: 'ops-kind' }, ...REQUEST_KINDS.map(([v, l]) => h('option', { value: v }, l)));
  const text = h('textarea', { id: 'ops-text', rows: 8, placeholder: '예) 시즌 패스는 가판대 말고 위쪽 버튼으로 열게 해줘 / 보급 상자가 두 번 열려 / 2번째 웨이브가 너무 어려워' });
  const money = h('input', { type: 'checkbox', id: 'ops-money' });
  const out = h('div', { class: 'meta' });
  root.append(h('h2', {}, '내 요청 (제작자)'), h('div', { class: 'form' },
    h('label', {}, '어느 맵인가요? (아래 요청·지표·주간 점검이 이 맵에 들어갑니다)'), h('select', { id: 'ops-map' }),
    h('p', { class: 'meta' }, '게임을 바꾸는 요청은 여기에 적습니다. 요청마다 일감이 만들어지고 검토를 거칩니다. 게임에 바로 게시되지는 않습니다.'),
    h('label', {}, '바꾸고 싶은 것을 적으세요'), text, h('label', {}, '처리 방식 (잘 모르겠으면 그대로 두세요)'), kind,
    h('label', {}, money, ' 가격·확률·결제 변경 포함(체크하면 사람 승인 관문이 추가됨)'),
    h('div', { class: 'row2' }, h('button', { class: 'primary', onclick: async () => {
      const r = await call('submitRequest', { kind: kind.value, text: text.value, touchesMoney: money.checked });
      if (r) { out.textContent = `접수 완료: ${r.ids.join(', ')}`; text.value = ''; toast('수정 요청을 접수했습니다'); }
    } }, '요청 접수'), out)));
  const mt = h('textarea', { id: 'metrics-text', rows: 6, placeholder: '대시보드 수치를 붙여 넣으세요. 예)\n기간 12/11~12/17\n동시접속 평균 85 / 최고 210 / 최저 12\n다음날 복귀 24%, 7일 복귀 9%\n매출: 달빛 바늘 58%, 야광 프레스 27%, 공연장 15%\n구매 시점: 결과 화면 61%, 로비 상점 39%' });
  root.append(h('div', { class: 'form', style: 'margin-top:26px' }, h('h2', {}, '운영 지표 · 주간 점검'),
    h('p', { class: 'meta' }, '매주 Creator Dashboard 의 동시접속·재방문·상품별 매출 수치를 붙여 넣으면(docs/METRICS.md), 주간 점검이 동시접속이 유지되는지·유저가 돈을 쓰는 곳·민원을 정리한 보고서(docs/reports/)를 만들고, 내가 확인하면 개선 일감으로 나눕니다. 지표가 없는 항목은 \'데이터 없음\'으로 표시되며 수치를 지어내지 않습니다.'),
    mt, h('div', { class: 'row2' }, h('button', { onclick: async () => { if (await call('submitMetrics', { text: mt.value })) { mt.value = ''; toast('지표를 기록했습니다'); } } }, '지표 기록'),
      h('button', { class: 'primary', onclick: async () => { if (await call('submitWeeklyReview')) { toast('주간 점검을 시작했습니다. 보고서가 나오면 홈의 승인함에 올라옵니다.'); if (snap.mode === 'idle' || snap.mode === 'stopped') await call('start'); } } }, '지금 주간 점검 실행')),
    h('div', { id: 'liveops-box', class: 'meta' })));
}
// 수정 요청·지표·주간 점검은 여기서 고른 맵(= 열린 프로젝트)에 들어간다
async function loadOpsMaps(id = '#ops-map') {
  const r = await call('listMaps'); if (!r) return;
  const sel = $(id); const cur = r.maps.find((m) => m.root === r.current);
  sel.replaceChildren(...(cur ? [] : [h('option', { value: '' }, `등록 안 된 폴더: ${r.current}`)]), ...r.maps.map((m) => h('option', { value: m.id }, `${m.name} (버전 ${m.version ?? 0})`)));
  sel.value = cur?.id ?? '';
  sel.onchange = async () => {
    if (sel.value) await switchMap(sel.value);
    loadOpsMaps(id);
  };
}
// ---------- 유저 의견함 ----------
function buildFeedback() {
  const text = h('textarea', { id: 'fb-text', rows: 6, placeholder: '디스코드·댓글에서 플레이어가 한 말을 그대로 붙여 넣으세요. 여러 사람 것을 한꺼번에 넣어도 됩니다.' });
  $('#view-feedback').append(h('h2', {}, '유저 의견함'), h('div', { class: 'form' },
    h('label', {}, '어느 맵인가요?'), h('select', { id: 'fb-map' }),
    h('p', { class: 'meta' }, '붙여 넣으면 AI가 같은 말끼리 묶어 줍니다. 여기서 "만들기"를 누른 것만 일감이 됩니다.'),
    text,
    h('div', { class: 'row2' }, h('button', { class: 'primary', onclick: async () => {
      if (await call('submitFeedback', text.value)) { text.value = ''; toast(snap.mode === 'running' ? '접수했습니다. 정리가 끝나면 아래에 나타납니다.' : '접수했습니다. "시작"을 눌러야 정리됩니다.'); }
    } }, '의견 넣기')),
    h('div', { id: 'fb-list' })));
}
let fbSig = null;
async function loadFeedback() {
  const items = await call('listFeedback'); if (!Array.isArray(items)) return;
  const sig = JSON.stringify(items); if (sig === fbSig) return; fbSig = sig;
  const act = (id, a) => async () => { if (await call('actFeedback', id, a)) { if (a === 'make') toast('일감으로 만들었습니다. 진행 상황에서 볼 수 있습니다.'); loadFeedback(); } };
  $('#fb-list').replaceChildren(...(items.length ? items.map((x) => h('div', { class: 'inbox', style: 'margin-top:10px' },
    h('div', { class: 'ititle' }, x.text), h('div', { class: 'meta' }, `${x.count}명` + (x.status === 'made' ? ` · 일감 ${x.taskId}` : x.status === 'hold' ? ' · 보류' : '')),
    x.status === 'made' ? null : h('div', { class: 'row2' }, h('button', { class: 'primary', onclick: act(x.id, 'make') }, '만들기'),
      h('button', { onclick: act(x.id, x.status === 'hold' ? 'new' : 'hold') }, x.status === 'hold' ? '보류 해제' : '보류'))))
    : [h('p', { class: 'meta' }, '아직 정리된 의견이 없습니다.')]));
}
function renderOpsStatus() {
  const box = $('#liveops-box'); if (!box) return;
  const lv = snap.liveops ?? {}; const next = lv.lastWeekly ? new Date(lv.lastWeekly + 7 * 86400000).toLocaleDateString('ko-KR') : '-';
  const cb = h('input', { type: 'checkbox', ...(lv.enabled ? { checked: true } : {}) });
  cb.addEventListener('change', () => call('setLiveops', { enabled: cb.checked }));
  box.replaceChildren(h('label', {}, cb, ` 7일마다 자동으로 주간 점검 시작 (앱이 실행 중일 때만 · 다음 예정 ${lv.enabled ? next : '꺼짐'})`));
}

// ---------- 자동 검사 ----------
function buildChecks() {
  const root = $('#view-checks');
  root.append(h('h2', {}, '자동 검사'), h('div', { class: 'row2', style: 'margin-bottom:10px' }, h('button', { class: 'primary', id: 'run-checks', onclick: async () => { await call('runChecks', []); } }, '전체 점검 실행'), h('span', { class: 'meta' }, '파일 규칙 점검입니다. 재미·플레이 검증은 보드의 Studio 일감에서 합니다. ' + '지시 장부(tools/ledger.json) 기반 9종')), h('div', { id: 'checks-table' }));
}
const CHECK_INFO = {
  models_two_only: ['모델 구성', '클로드·챗지피티 두 모델만 쓰는지'],
  no_secret_in_files: ['비밀 값 노출', 'API 키·토큰·개인 키가 프로젝트 파일에 적혀 있지 않은지'],
  no_screen_control: ['화면 제어 금지', 'tools 폴더에 마우스·키보드를 움직이는 코드가 없는지'],
  legacy_terms: ['옛 컨셉 단어', '버린 컨셉의 용어가 남아 있지 않은지 (좀비 맵 전용)'],
  betamap_untouched: ['옛 맵 보존', 'BetaMap 파일이 바뀌지 않았는지 (좀비 맵 전용)'],
  scale_check: ['맵 크기', '맵을 가로지르는 시간과 로비 크기가 기준 안인지 (좀비 맵 전용)'],
  planning_axes: ['기획 결정 누락', '필수 기획 항목이 모두 정해졌는지 (좀비 맵 전용)'],
  map_pool_consistency: ['맵 구성 규칙', '6인용 스폰·상자·좀비 출입구 수 (좀비 맵 전용)'],
  liveops_present: ['운영 계획', '출시 후 운영 단계가 문서에 있는지 (좀비 맵 전용)'],
};
function renderChecks() {
  const box = $('#checks-table'); box.replaceChildren();
  const rows = Object.entries(snap.checks ?? {});
  if (!rows.length) { box.append(h('p', { class: 'meta' }, '아직 실행한 점검이 없습니다.')); return; }
  const t = h('table', {}, h('tr', {}, h('th', {}, '점검'), h('th', {}, '무엇을 보는지'), h('th', {}, '결과'), h('th', {}, '내용')));
  for (const [k, v] of rows) t.append(h('tr', {}, h('td', {}, CHECK_INFO[k]?.[0] ?? k), h('td', {}, CHECK_INFO[k]?.[1] ?? '-'), h('td', { class: v.ok ? (v.warn ? 'warnx' : 'pass') : 'failx' }, v.details?.[0]?.includes('건너뜀') ? '해당 없음' : v.ok ? (v.warn ? '주의' : '통과') : '실패'), h('td', {}, (v.details ?? []).slice(0, 6).join('\n'))));
  box.append(t);
}

// ---------- 설정 ----------
async function buildSettings() {
  const root = $('#view-settings'); root.replaceChildren();
  settings = await call('getSettings'); const m = await call('getModels');
  if (!settings || !m) return;
  const ta = h('textarea', { id: 'models-text', class: 'mono', rows: 22 }); ta.value = m.text;
  const cur = JSON.parse(m.text);
  const cat = (await call('modelCatalog')) ?? {};
  const forms = Object.entries(cur.roles).map(([key, r]) => {
    const c = cat[r.provider] ?? { models: [], efforts: [] };
    const modelOpts = [['', '기본값 (CLI 가 정함)'], ...c.models.map((x) => [x.slug, x.name === x.slug ? x.slug : `${x.name} (${x.slug})`])];
    if (r.model && !modelOpts.some(([v]) => v === r.model)) modelOpts.push([r.model, `${r.model} (직접 입력한 값)`]);
    modelOpts.push(['__custom', '직접 입력...']);
    const custom = h('input', { type: 'text', placeholder: '모델 이름 직접 입력', hidden: true });
    const modelSel = h('select', {}, ...modelOpts.map(([v, l]) => h('option', { value: v, selected: v === (r.model ?? '') }, l)));
    const effSel = h('select', {});
    const fillEff = () => {
      const m0 = c.models.find((x) => x.slug === modelSel.value);
      const list = m0?.efforts?.length ? m0.efforts : c.efforts; const keep = effSel.value || r.effort || '';
      effSel.replaceChildren(h('option', { value: '' }, m0?.def ? `기본값 (${m0.def})` : '기본값'), ...list.map((v) => h('option', { value: v, selected: v === keep }, v)));
    };
    modelSel.addEventListener('change', () => { custom.hidden = modelSel.value !== '__custom'; fillEff(); }); fillEff();
    const f = { name: h('input', { type: 'text', value: r.name ?? '' }), model: { get value() { return modelSel.value === '__custom' ? custom.value : modelSel.value; } }, modelUi: h('div', { class: 'col1' }, modelSel, custom), effort: effSel,
      cmd: h('input', { type: 'text', value: r.command ?? '' }), extra: h('input', { type: 'text', value: (r.extraArgs ?? []).join(' '), placeholder: '예) --fallback-model sonnet' }),
      strengths: h('input', { type: 'text', value: r.strengths ?? '' }) };
    return { key, f, el: h('div', { class: 'mform' }, h('h3', {}, `${r.name} (${r.provider})`), h('label', {}, '표시 이름'), f.name, h('label', {}, '모델 (--model / -m)'), f.modelUi, h('label', {}, '추론 강도 (--effort / model_reasoning_effort)'), f.effort,
      h('label', {}, '실행 명령'), f.cmd, h('label', {}, '추가 플래그(공백으로 구분)'), f.extra, h('label', {}, '담당 설명(역할 분담에 쓰임)'), f.strengths) };
  });
  const applyForm = async () => {
    const o = JSON.parse(ta.value);
    for (const { key, f } of forms) {
      const r = o.roles[key]; r.name = f.name.value.trim() || r.name; r.command = f.cmd.value.trim() || r.command; r.strengths = f.strengths.value;
      for (const [k, v] of [['model', f.model.value.trim()], ['effort', f.effort.value]]) { if (v) r[k] = v; else delete r[k]; }
      const ex = f.extra.value.trim().split(/\s+/).filter(Boolean); if (ex.length) r.extraArgs = ex; else delete r.extraArgs;
    }
    if (await call('saveModels', JSON.stringify(o))) { toast('모델 설정을 저장했습니다. 다음 실행부터 적용됩니다.'); await buildSettings(); }
  };
  root.append(h('h2', {}, '설정'), h('div', { class: 'form' },
    h('label', {}, '프로젝트 폴더(맵). 데이터(tasks/state/로그)는 이 폴더의 tools/harness 에 저장됩니다.'),
    h('div', { class: 'row2' }, h('input', { type: 'text', id: 'root-path', value: settings.root, readonly: true }),
      h('button', { onclick: async () => { const d = await call('pickFolder'); if (d && await call('setRoot', d)) { toast('프로젝트 폴더를 바꿨습니다'); await buildSettings(); } } }, '변경'),
      h('button', { onclick: async () => { if (await call('setRoot', settings.defaultRoot)) { toast('기본 폴더로 되돌렸습니다'); await buildSettings(); } } }, '기본값')),
    h('p', { class: 'meta' }, `기본 폴더: ${settings.defaultRoot} · 버전 ${settings.appVersion}`),
    h('label', {}, `models.json (${m.file}) — 모델 실행 명령과 옵션. Claude/Codex 2종만, API 키는 쓰지 않고 로그인된 CLI 를 직접 실행합니다. 기본 플래그는 Paseo 설정(Bypass/Full access)을 따른 값입니다.`),
    h('div', { class: 'mforms' }, ...forms.map((x) => x.el)), h('div', { class: 'row2' }, h('button', { class: 'primary', onclick: applyForm }, '모델 설정 저장')),
    h('label', {}, '고급: models.json 직접 편집'), ta,
    h('div', { class: 'row2' }, h('button', { id: 'models-save', onclick: async () => { if (await call('saveModels', ta.value)) toast('models.json 저장'); } }, '저장'), h('button', { onclick: buildSettings }, '되돌리기')),
    h('label', {}, '시간당 실행 한도(1~100). 에이전트를 한 시간에 몇 번까지 실행할지 정합니다. 올리면 빨리 진행되고 Claude·ChatGPT 사용량도 빨리 줄어듭니다.'),
    h('div', { class: 'row2' }, h('input', { type: 'number', id: 'run-limit', min: 1, max: 100, value: settings.cfg.maxWakesPerHour }),
      h('button', { id: 'run-limit-save', onclick: async () => { if (await call('setRunLimit', $('#run-limit').value)) { toast('저장했습니다. 바로 적용됩니다.'); await buildSettings(); } } }, '저장')),
    h('label', {}, '그 밖의 엔진 설정(tools/harness/config.json 에서 변경)'),
    h('pre', { class: 'log', style: 'max-height:200px' }, JSON.stringify(settings.cfg, null, 2))));
}

// ---------- 공통 ----------
function renderHeader() {
  if (snap.tokenSaver && $('#saver').value !== snap.tokenSaver) $('#saver').value = snap.tokenSaver;
  const wait = snap.headline?.startsWith('시간당') ? snap.headline : ''; // 한도 대기 중이면 어느 화면에서든 이유가 보이게
  const b = $('#mode'); b.className = wait ? 'paused' : snap.mode; b.title = b.lastElementChild.textContent = wait || (MODE[snap.mode] ?? snap.mode); // 불빛: 초록 실행, 주황 멈춤·대기, 빨강 중지
  $('#btn-start').disabled = snap.mode === 'running' || snap.mode === 'paused';
  $('#btn-pause').disabled = snap.mode !== 'running';
  $('#btn-resume').disabled = !(snap.mode === 'paused' || snap.mode === 'stopped');
  $('#btn-stop').disabled = snap.mode === 'idle' || snap.mode === 'stopped';
}
function render() {
  if (!snap) return;
  renderHeader();
  if (snap.headline && snap.headline !== lastHeadline) { if (lastHeadline !== null) feed.push({ who: 'sys', text: `상태: ${snap.headline}` }); lastHeadline = snap.headline; }
  if (currentView === 'home') { renderModels(); renderHome(); }
  else if (currentView === 'chat') renderChat();
  else if (currentView === 'board') renderBoard();
  else if (currentView === 'agents') renderAgents();
  else if (currentView === 'checks') renderChecks();
  else if (currentView === 'ops') renderOpsStatus();
  else if (currentView === 'feedback') loadFeedback();
}
function show(view) {
  currentView = view;
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('active', b.dataset.view === view);
  for (const s of document.querySelectorAll('main > section')) s.hidden = s.id !== `view-${view}`;
  if (view === 'settings') buildSettings();
  if (view === 'maps') { for (const k in mapDocsCache) delete mapDocsCache[k]; loadMaps(); }
  if (view === 'docs') loadDocs();
  if (view === 'stats') loadStats();
  if (view === 'ops') loadOpsMaps();
  if (view === 'feedback') { loadOpsMaps('#fb-map'); fbSig = null; loadFeedback(); }
  render();
}

async function init() {
  document.documentElement.dataset.theme = localStorage.theme || 'dark'; $('#theme').addEventListener('click', () => { const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = t; localStorage.theme = t; });
  $('#saver').addEventListener('change', (e) => call('setTokenSaver', e.target.value));
  buildHome(); buildChat(); buildPlan(); buildOps(); buildFeedback(); buildChecks();
  for (const b of document.querySelectorAll('#tabs button')) b.addEventListener('click', () => show(b.dataset.view));
  $('#btn-start').addEventListener('click', () => call('start'));
  $('#btn-pause').addEventListener('click', () => call('pause'));
  $('#btn-resume').addEventListener('click', () => call('resume'));
  $('#btn-stop').addEventListener('click', async () => { if (confirm('엔진을 중지하고 실행 중인 모델 프로세스를 끕니다. 계속할까요?')) await call('stop'); });
  bridge.on('engine:state', (s) => { snap = s; render(); });
  bridge.on('engine:agent-line', appendAgentLine);
  snap = await call('snapshot');
  for (const role of ROLE_ORDER()) { const lines = await call('agentLog', role); if (Array.isArray(lines)) { agentBuf[role] = lines.map((l) => ({ role, ...l })); for (const l of agentBuf[role].slice(-60)) pushFeed({ who: role, text: l.line, taskId: l.taskId }); } }
  // 모든 메뉴는 여기 보이는 게임의 것이다. 폴더 이름 대신 등록한 게임 이름을 보여 주고, 누르면 바꾸러 간다
  const mine = (await call('listMaps'))?.maps.find((m) => m.root === snap.root);
  $('#cur-map').replaceChildren(h('button', { title: '다른 게임으로 바꾸기', onclick: () => show('maps') }, `작업 중: ${mine?.name ?? snap.root.split(/[\\/]/).pop()} ▸`));
  show(sessionStorage.view || currentView);
}
init();
