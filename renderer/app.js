'use strict';
const bridge = window.api;
const $ = (s) => document.querySelector(s);
let snap = null;
let settings = null;
let currentView = 'chat';
const feed = []; // 대화 피드: {who:'me'|'sys'|role, text, taskId}
let chatTarget = null; // 'idea' | 'change' | 'content' | 'plan' | role
let moneyChange = false;
const ASK = [['idea', '새 게임'], ['change', '고치기 요청'], ['content', '새 기능']];


// ---------- 홈: 승인할 것과 상태 한 줄. 나머지는 가운데 대화창 ----------
const drafts = {}; const docCache = {}; let homeSig = '';
const modelState = {}; // role -> {busy, res}
const pct = (w) => (w ? Math.round(w.utilization * 100) : null);
const fmtReset = (w) => (w?.resetsAt ? new Date(w.resetsAt * 1000).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '-');
function bar(label, w) {
  const v = pct(w);
  return h('div', { class: 'ubar' }, h('div', { class: 'ulabel' }, h('span', {}, label), h('span', {}, v == null ? '정보 없음' : `${v}% · ${fmtReset(w)} 초기화`)),
    h('div', { class: 'track' }, h('div', { class: `fill ${v >= 90 ? 'hi' : v >= 70 ? 'mid' : ''}`, style: `width:${Math.min(100, v ?? 0)}%` })));
}
let usageSig = '';
function renderUsage() {
  const roles = Object.values(snap.roles);
  const sig = JSON.stringify(roles.map((m) => [m.name, m.busy, m.held, !!m.cooldownUntil, m.job?.taskId, m.usage?.rate]));
  if (sig === usageSig) return; usageSig = sig;
  $('#usage').replaceChildren(...roles.map((m) => {
    const r = m.usage?.rate; const v = pct(r?.five_hour);
    const state = m.held ? '중지됨' : m.busy ? `실행 중 ${m.job?.taskId ?? ''}` : m.cooldownUntil ? '한도/오류 대기' : '대기';
    return h('div', { class: 'urow', tabindex: 0 },
      h('i', { class: `dot ${m.busy ? 'on' : ''}` }), h('span', {}, m.provider === 'claude' ? 'Claude' : 'GPT'), h('b', { class: v >= 90 ? 'failx' : '' }, v == null ? '-' : `${v}%`),
      h('div', { class: 'upop', role: 'tooltip' }, h('b', {}, `${m.name} · ${state}`), bar('5시간 제한', r?.five_hour), bar('주간 제한', r?.seven_day),
        r?.at ? h('span', { class: 'meta' }, `갱신 ${new Date(r.at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}`) : null));
  }));
}
// 일이 다 끝나면 가장 최근 보고서를 홈에 올린다. 확인을 누르면 같은 보고서는 다시 안 뜬다
async function showReport(box) {
  const key = `report:${snap.root}`; const r = await call('latestReport');
  if (!r?.rel || localStorage.getItem(key) === `${r.rel}:${r.at}`) return;
  const text = await call('readDoc', r.rel); if (typeof text !== 'string') return;
  const lead = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#') && !l.startsWith('|')) ?? '';
  const full = h('pre', { class: 'doc', hidden: true }, text);
  box.querySelector('.report')?.remove();
  const seen = () => { localStorage.setItem(key, `${r.rel}:${r.at}`); card.remove(); };
  const go = h('button', { class: 'primary', onclick: async () => {
    go.disabled = true;
    const res = await call('submitRequest', { kind: 'change', text: `회사 보고의 지금 고칠 항목 처리. ${r.rel} 를 읽고 지금 고쳐야 한다고 적은 항목을 우선순위대로 고친다. 사람이 할 일과 다음 업데이트 항목은 하지 않는다.` });
    if (!res) { go.disabled = false; return; }
    seen(); toast(`접수: ${res.ids.join(', ')}. 진행 화면에서 볼 수 있습니다.`);
    if (snap.mode === 'idle' || snap.mode === 'stopped') await call('start'); else if (snap.mode === 'paused') await call('resume');
  } }, '보고대로 고치기 시작');
  const card = h('div', { class: 'inbox report' }, h('div', { class: 'ititle' }, '일이 모두 끝났습니다 · 회사 보고'), h('p', {}, lead.replaceAll('**', '')), full,
    h('div', { class: 'row2' }, go, h('button', { onclick: () => { full.hidden = !full.hidden; } }, '전체 보기'), h('button', { onclick: seen }, '확인만')));
  box.prepend(card);
}
function renderHome() {
  const box = $('#home-dyn'); if (!box) return;
  const gates = snap.tasks.filter((t) => t.status === 'human');
  const sig = JSON.stringify([snap.mode, snap.headline, snap.tasks.map((t) => [t.id, t.status, t.reason])]);
  if (sig === homeSig) return; homeSig = sig;
  box.replaceChildren();
  // 승인함
  if (gates.length) box.append(h('h3', {}, `승인함 (${gates.length})`));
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
  if (snap.tasks.length && snap.tasks.every((t) => t.status === 'passed')) showReport(box);
  if (snap.tasks.length) {
    const cnt = (x) => snap.tasks.filter((t) => t.status === x).length;
    box.append(h('button', { class: 'statusline', onclick: () => show('board') }, `${snap.headline || MODE[snap.mode]} · 진행 ${cnt('running') + cnt('reviewing')} · 대기 ${cnt('todo')} · 막힘 ${cnt('blocked')} ›`));
  }
}

// ---------- 문서(기획서·수익구조·주간 보고) ----------
const DOC_NAMES = [['DOSSIER.md', '최종 기획서'], ['04_bm.md', '수익구조'], ['01_concept.md', '컨셉'], ['02_map.md', '맵 설계'], ['03_art_ui.md', '아트·UI'], ['05_safety_tech.md', '안전·기술'], ['CRITIQUE_A.md', '비판 A'], ['CRITIQUE_B.md', '비판 B']];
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
  if (r.days.length) { add.disabled = false; add.onclick = async () => { if (await call('submitMetrics', { text: r.text })) toast('지표에 기록했습니다. "주간 점검" 탭에서 실행하세요'); }; }
}

// ---------- 내 게임 ----------
let mapsSel = null; let mapsData = { maps: [], current: '', apiKeySet: false }; const mapCheck = {};
async function loadMaps() { const r = await call('listMaps'); if (r) mapsData = r; mapsSel ??= mapsData.maps.find((m) => m.root === mapsData.current)?.id ?? null; renderMaps(); }
function renderMaps() {
  const root = $('#view-maps'); if (!root) return; root.replaceChildren();
  const { maps, current, apiKeySet } = mapsData;
  const name = h('input', { type: 'text', placeholder: '맵 이름' }), uni = h('input', { type: 'text', placeholder: 'Universe ID(숫자, 없으면 비워 두기)' }), plc = h('input', { type: 'text', placeholder: 'Place ID(숫자)' });
  root.append(h('div', { class: 'home' }, h('h2', {}, '내 게임'),
    h('p', { class: 'meta' }, `ROBLOX_API_KEY: ${apiKeySet ? '설정됨(값은 앱이 저장하지 않음)' : '미설정 — 환경변수를 넣고 앱을 다시 켜야 합니다'} · 맵을 누르면 그 프로젝트로 전환됩니다. 요청은 홈 대화창에 적으세요.`),
    h('div', { class: 'stages' }, ...maps.map((m) => h('div', { class: `stage ${m.root === current ? 'running' : ''}`, style: 'cursor:pointer', onclick: async () => { mapsSel = m.id; renderMaps(); if (m.root !== current) await switchMap(m.id); } },
      h('b', {}, m.name), h('span', {}, `Universe ${m.universeId || '-'} · Place ${m.placeId || '-'}`), h('span', {}, `버전 ${m.version ?? 0} · ${m.history?.[0] ? new Date(m.history[0].at).toLocaleDateString('ko-KR') + ' 업데이트' : '기록 없음'}`), m.root === current ? h('span', {}, '지금 열린 프로젝트') : null))),
    !maps.length ? h('p', { class: 'meta' }, '등록된 맵이 없습니다. 아래에서 현재 프로젝트를 등록하세요.') : null,
    maps.some((m) => m.root === current) ? null : h('div', { class: 'form' }, h('h3', {}, '현재 프로젝트 등록'), h('p', { class: 'meta' }, `폴더: ${current}`), name, uni, plc,
      h('div', { class: 'row2' }, h('button', { class: 'primary', onclick: async () => { if (await call('saveMap', { name: name.value, universeId: uni.value.trim(), placeId: plc.value.trim() })) { toast('맵을 등록했습니다'); loadMaps(); } } }, '맵 등록'))),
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
  const note = h('input', { type: 'text', placeholder: '게시 기록 메모(예: 1.1 겨울 이벤트)' });
  const url = h('input', { type: 'text', placeholder: '게임 주소 붙여 넣기 (예: https://www.roblox.com/games/123456/…)', 'aria-label': '게임 주소' });
  return h('div', { class: 'inbox', style: 'margin-top:18px' }, h('div', { class: 'ititle', title: m.root }, m.name),
    h('div', { class: 'row2', style: 'margin:10px 0' },
      open ? null : h('button', { class: 'primary', onclick: () => switchMap(m.id) }, '이 프로젝트 열기'),
      h('button', { onclick: async () => { mapCheck[m.id] = { message: '확인 중...' }; renderMaps(); mapCheck[m.id] = await call('checkRoblox', m.universeId) ?? { message: '확인 실패' }; renderMaps(); } }, '로블록스 연동 확인'),
      h('button', { class: 'danger', onclick: async () => { if (confirm('목록에서만 지웁니다(프로젝트 폴더와 게임은 그대로).')) { mapsSel = null; await call('removeMap', m.id); loadMaps(); } } }, '목록에서 삭제')),
    chk ? h('p', { class: chk.ok ? 'pass' : 'meta' }, chk.message) : null,
    h('div', { class: 'row2' }, url, h('button', { onclick: async () => { const r = await call('registerIds', m.id, url.value); if (r) { toast(`ID 등록: Universe ${r.universeId} · Place ${r.placeId}`); delete mapCheck[m.id]; loadMaps(); } } }, m.universeId ? 'ID 다시 등록' : 'ID 등록')),
    mapDocsView(m),
    h('h3', {}, `게시 기록 (현재 버전 ${m.version ?? 0})`),
    h('div', { class: 'row2' }, h('button', { class: 'primary', disabled: !m.placeId, onclick: async () => { const r = await call('publishMap', m.id); if (r && !r.canceled) { toast(`게시 완료 (로블록스 버전 ${r.version})`); loadMaps(); } } }, m.placeId ? '앱에서 게시' : '앱에서 게시 (ID 등록 후)')),
    h('details', {}, h('summary', {}, '앱 밖에서 게시했으면 직접 기록'), h('div', { class: 'row2' }, note, h('button', { onclick: async () => { if (await call('addMapHistory', { id: m.id, label: '', note: note.value })) { toast('게시 기록을 추가했습니다'); loadMaps(); } } }, '게시했음 기록'))),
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
  const ta = h('textarea', { id: 'chat-text', 'aria-label': '요청 입력', placeholder: '만들 게임, 고칠 점, 지시를 적어 주세요 (Enter 전송, Shift+Enter 줄바꿈)' });
  const send = async () => {
    const v = ta.value.trim(); if (!v) return;
    const role = snap.roles[chatTarget];
    const ok = role ? await call('sendMessage', chatTarget, v)
      : chatTarget === 'idea' ? await call('submitIdea', { idea: v })
      : chatTarget === 'plan' ? await call('submitPlan', { title: v.split('\n')[0].slice(0, 40), text: v })
      : await call('submitRequest', { kind: chatTarget, text: v, touchesMoney: moneyChange });
    if (!ok) return;
    const label = role ? `@${role.name}` : `[${[...ASK, ['plan', '기획서']].find(([k]) => k === chatTarget)[1]}]`;
    pushFeed({ who: 'me', text: `${label} ${v}` });
    ta.value = ''; moneyChange = false; toolsSig = ''; homeSig = '';
    if (!role && (snap.mode === 'idle' || snap.mode === 'stopped')) await call('start');
    else if (snap.mode !== 'running') pushFeed({ who: 'sys', text: '접수됨. 왼쪽 "시작"이나 "재개"를 눌러야 진행됩니다.' });
    renderChat();
  };
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
  root.append(h('div', { id: 'home-dyn' }), h('div', { class: 'feed', id: 'feed' }),
    h('div', { class: 'composer' }, h('div', { class: 'cbox' }, ta,
      h('div', { class: 'tools', id: 'chat-tools' }))));
  root._send = send; root._ta = ta;
}
async function renderTools() {
  const roles = ROLE_ORDER();
  const keys = [...ASK.map(([k]) => k), 'plan', ...roles];
  if (!keys.includes(chatTarget)) chatTarget = snap.tasks.length ? 'change' : 'idea';
  if (!catalog) { catalog = (await call('modelCatalog')) ?? {}; }
  const r = snap.roles[chatTarget];
  const sig = JSON.stringify([chatTarget, r ? [r.model, r.effort, r.busy, r.held] : null, roles.map((k) => snap.roles[k].name), !!catalog.codex]);
  if (sig === toolsSig) return; toolsSig = sig;
  const root = $('#view-chat'); const bar = $('#chat-tools');
  const items = [h('button', { class: 'round', title: '문서 파일 불러오기', onclick: async () => { const f = await call('pickFile'); if (f) root._ta.value += (root._ta.value ? '\n\n' : '') + f.text; } }, '+'),
    chip([...ASK, ...roles.map((k) => [k, `${snap.roles[k].name}에게`]), ['plan', '기획서 넣기']], chatTarget, (v) => { chatTarget = v; renderTools(); }, '보낼 곳')];
  if (r) {
    const c = catalog[r.provider] ?? { models: [], efforts: [] };
    const mopts = [['', r.usage?.model ? `기본 (${r.usage.model})` : '기본 모델'], ...c.models.map((x) => [x.slug, x.name])];
    if (r.model && !mopts.some(([v]) => v === r.model)) mopts.push([r.model, r.model]);
    const m0 = c.models.find((x) => x.slug === r.model);
    const effs = m0?.efforts?.length ? m0.efforts : c.efforts;
    items.push(chip(mopts, r.model, (v) => saveRoleField(chatTarget, 'model', v), '모델 (다음 실행부터 적용)'),
      chip([['', '강도 기본'], ...effs.map((v) => [v, v])], r.effort, (v) => saveRoleField(chatTarget, 'effort', v), '추론 강도 (다음 실행부터 적용)'));
  }
  if (chatTarget === 'change' || chatTarget === 'content') {
    const cb = h('input', { type: 'checkbox', checked: moneyChange }); cb.addEventListener('change', () => { moneyChange = cb.checked; });
    items.push(h('label', { class: 'chip static', title: '체크하면 사람 승인 관문이 추가됩니다' }, cb, ' 가격·결제 변경'));
  }
  items.push(h('span', { class: 'grow' }));
  if (r?.busy) items.push(h('button', { class: 'sendbtn stop', title: '이 에이전트를 중지(재개 전까지 새 실행 없음)', onclick: () => call('stopAgent', chatTarget) }, h('i', {})));
  else items.push(h('button', { class: 'sendbtn', title: '보내기 (Enter)', onclick: () => root._send() }, '↑'));
  bar.replaceChildren(...items);
}
function renderChat() {
  renderTools();
  const box = $('#feed');
  const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
  const shown = feed.filter((m) => m.who === 'me' || m.who === 'sys' || !m.taskId); // 일감 로그는 '작업 기록'에 있다
  $('#view-chat').classList.toggle('empty', !shown.length);
  box.replaceChildren(...(shown.length ? shown.map((m) => h('div', { class: `msg ${m.who === 'me' || m.who === 'sys' ? m.who : (snap.roles[m.who]?.provider ?? '')}` },
    m.who === 'sys' ? null : h('div', { class: 'who' }, whoLabel(m)), h('div', { class: 'bubble' }, m.text)))
    : [h('h1', {}, '무엇을 만들까요?')]));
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
const STEP_PCT = { running: 33, reviewing: 66 }; // 작업량은 알 수 없어 단계 기준
const meter = (pct, label) => h('div', { class: 'ubar' }, h('div', { class: 'ulabel' }, h('span', {}, label), h('span', {}, `${pct}%`)), h('div', { class: 'track' }, h('div', { class: 'fill', style: `width:${pct}%` })));
// 통과한 일감은 '새 결과'로 남고, 확인을 누르면 접힌다(읽지 않음 알림처럼). 프로젝트별로 이 PC 에 기억
let readOpen = false;
function readIds() {
  const key = `read:${snap.root}`; const passed = snap.tasks.filter((t) => t.status === 'passed').map((t) => t.id);
  const saved = localStorage.getItem(key);
  // 처음 켤 때는 쌓여 있던 것을 다 새 결과로 띄우지 않고 최근 5개만
  const ids = new Set(saved ? JSON.parse(saved).filter((id) => passed.includes(id)) : passed.slice(0, -5));
  if (snap.tasks.length) localStorage.setItem(key, JSON.stringify([...ids])); // 다시 열린 일감은 통과하면 새 결과가 된다
  return ids;
}
function markRead(ids) {
  localStorage.setItem(`read:${snap.root}`, JSON.stringify([...readIds(), ...ids]));
  if (ids.includes(boardSel?.id)) boardSel = null;
  renderBadge(); renderBoard();
}
function renderBadge() {
  const read = readIds(); const n = snap.tasks.filter((t) => t.status === 'passed' && !read.has(t.id)).length;
  const b = $('#tabs [data-view="board"]');
  if (n) b.dataset.badge = n; else delete b.dataset.badge;
}
function taskCard(t, read) {
  const st = t.status;
  const card = h('div', { class: `card ${st}${read ? ' read' : ''}` },
    h('div', {}, h('span', { class: 'id' }, t.id), ' ', t.title),
    h('div', { class: 'meta' }, `${t.model}${t.fixRounds ? ` · 수정 ${t.fixRounds}회` : ''}${t.deps.length ? ` · 선행 ${t.deps.join(',')}` : ''}${t.stuck ? ' · 선행 일감이 막혀 대기' : ''}`));
  if (st === 'running' || st === 'reviewing') card.append(meter(STEP_PCT[st], st === 'reviewing' ? '2/3 검토 중' : t.fixRounds ? '1/3 수정 중' : '1/3 제작 중'));
  if (t.reason) card.append(h('div', { class: 'why' }, (t.gateKind ? `[${GATE[t.gateKind] ?? t.gateKind}] ` : '') + t.reason));
  if (st === 'human') card.append(h('button', { class: 'ok', onclick: async () => { if (confirm(`${t.id} 을(를) 승인합니다.\n${t.reason}\n\n승인하면 다음 단계가 진행됩니다. 계속할까요?`)) { await call('approve', t.id); toast(`${t.id} 승인`); } } }, '승인'));
  if (st === 'blocked') card.append(h('button', { onclick: async () => { await call('retry', t.id); } }, '다시 시도'));
  if (st !== 'todo') card.append(h('button', { onclick: () => showResult(t) }, st === 'human' ? '내용 보기' : '결과 보기'));
  if (st === 'passed' && !read) card.append(h('button', { class: 'ok', onclick: () => markRead([t.id]) }, '확인'));
  return card;
}
function renderBoard() {
  const root = $('#view-board'); root.replaceChildren();
  root.append(h('div', { class: 'info' },
    h('span', {}, '상태: ', h('b', {}, snap.headline || '-')),
    h('span', {}, '실행 ', h('b', {}, `${snap.wakes}/${snap.maxWakes}`), ' (최근 1시간)'),
    h('span', {}, '대기열 ', h('b', {}, snap.outbox.length), '건'),
    h('span', {}, '게시: ', h('b', { class: snap.publishAllowed ? 'warn' : '' }, snap.publishAllowed ? 'PUBLISH_OK 있음(실제 게시 가능)' : '저장만(PUBLISH_OK 없음)')),
    h('span', {}, 'ROBLOX_API_KEY: ', h('b', {}, snap.apiKeySet ? '설정됨' : '미설정')),
    snap.stopFile ? h('span', { class: 'warn' }, 'STOP 파일 있음') : null));
  const read = readIds();
  if (boardSel) {
    const unread = !read.has(boardSel.id) && snap.tasks.some((t) => t.id === boardSel.id && t.status === 'passed');
    root.append(h('div', { class: 'inbox result' }, h('div', { class: 'ititle' }, `${boardSel.id} ${boardSel.title}`), h('pre', { class: 'doc' }, boardSel.text),
      h('div', { class: 'row2' }, unread ? h('button', { class: 'ok', onclick: () => markRead([boardSel.id]) }, '확인') : null, h('button', { onclick: () => { boardSel = null; renderBoard(); } }, '닫기'))));
  }
  const done = snap.tasks.filter((t) => t.status === 'passed').length;
  if (snap.tasks.length) root.append(meter(Math.round(done / snap.tasks.length * 100), `전체 일감 ${done}/${snap.tasks.length} 통과`));
  const cols = h('div', { class: 'cols' });
  for (const st of ['todo', 'running', 'reviewing', 'human', 'blocked', 'passed']) {
    const items = snap.tasks.filter((t) => t.status === st);
    const col = h('div', { class: 'col' });
    if (st !== 'passed') col.append(h('h3', {}, `${STATUS[st]} (${items.length})`), ...items.map((t) => taskCard(t)));
    else {
      const fresh = items.filter((t) => !read.has(t.id)).reverse(); const seen = items.filter((t) => read.has(t.id)).reverse();
      col.append(h('h3', {}, `${STATUS[st]} (${items.length}) · 새 결과 ${fresh.length}`));
      if (fresh.length > 1) col.append(h('button', { onclick: () => markRead(fresh.map((t) => t.id)) }, '모두 확인'));
      col.append(...fresh.map((t) => taskCard(t)));
      if (seen.length) col.append(h('button', { 'aria-expanded': String(readOpen), onclick: () => { readOpen = !readOpen; renderBoard(); } }, readOpen ? '확인한 것 접기' : `확인한 ${seen.length}개 보기`));
      if (readOpen) col.append(...seen.map((t) => taskCard(t, true)));
    }
    cols.append(col);
  }
  root.append(cols);
  if (!snap.tasks.length) root.append(h('p', { class: 'meta' }, '일감이 없습니다. 홈 대화창에 만들 게임을 적으면 여기에 쌓입니다.'));
}

// ---------- 에이전트 ----------
function logText(role) { return (agentBuf[role] ?? []).map((l) => (l.taskId ? `[${l.taskId}] ` : '') + l.line).join('\n'); }
function renderAgents() {
  const root = $('#view-agents');
  if (!root.dataset.built || root.dataset.n !== String(ROLE_ORDER().join())) {
    root.replaceChildren(); root.dataset.built = '1'; root.dataset.n = ROLE_ORDER().join();
    const wrap = h('div', { class: 'agents' });
    for (const role of ROLE_ORDER()) {
      wrap.append(h('div', { class: 'agent', 'data-role': role },
        h('div', { class: 'row2' }, h('h3', { id: `h-${role}` }, ''), h('button', { class: 'danger', onclick: async () => { if (confirm('이 에이전트를 중지합니다. 재개 전까지 새 실행을 받지 않습니다.')) await call('stopAgent', role); } }, '중지')),
        h('div', { class: 'sub', id: `sub-${role}` }, ''), h('div', { class: 'log', id: `log-${role}` })));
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
  if (currentView === 'agents' && $(`#log-${p.role}`)) {
    const box = $(`#log-${p.role}`); const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
    box.append(document.createTextNode((box.textContent ? '\n' : '') + (p.taskId ? `[${p.taskId}] ` : '') + p.line));
    if (stick) box.scrollTop = box.scrollHeight;
  }
}

// ---------- 주간 점검 ----------
function buildOps() {
  const root = $('#view-ops');
  const mt = h('textarea', { id: 'metrics-text', rows: 6, placeholder: '대시보드 수치를 붙여 넣으세요. 예)\n기간 12/11~12/17\n동시접속 평균 85 / 최고 210 / 최저 12\n다음날 복귀 24%, 7일 복귀 9%\n매출: 달빛 바늘 58%, 야광 프레스 27%, 공연장 15%\n구매 시점: 결과 화면 61%, 로비 상점 39%' });
  root.append(h('div', { class: 'form' }, h('h2', {}, '운영 지표 · 주간 점검'),
    h('label', {}, '어느 맵인가요?'), h('select', { id: 'ops-map' }),
    h('p', { class: 'meta' }, '매주 Creator Dashboard 의 동시접속·재방문·상품별 매출 수치를 붙여 넣으면(docs/METRICS.md), 주간 점검이 동시접속이 유지되는지·유저가 돈을 쓰는 곳·민원을 정리한 보고서(docs/reports/)를 만들고, 내가 확인하면 개선 일감으로 나눕니다. 지표가 없는 항목은 \'데이터 없음\'으로 표시되며 수치를 지어내지 않습니다.'),
    mt, h('div', { class: 'row2' }, h('button', { onclick: async () => { if (await call('submitMetrics', { text: mt.value })) { mt.value = ''; toast('지표를 기록했습니다'); } } }, '지표 기록'),
      h('button', { class: 'primary', onclick: async () => { if (await call('submitWeeklyReview')) { toast('주간 점검을 시작했습니다. 보고서가 나오면 홈 화면에 올라옵니다.'); if (snap.mode === 'idle' || snap.mode === 'stopped') await call('start'); } } }, '지금 주간 점검 실행')),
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
      strengths: h('textarea', { rows: 2 }, r.strengths ?? '') };
    const who = r.provider === 'claude' ? 'Claude (Anthropic)' : 'ChatGPT (OpenAI)';
    return { key, f, el: h('div', { class: 'mform' }, h('h3', {}, who),
      h('label', {}, '화면에 보일 이름'), f.name, h('label', {}, '맡길 일'), f.strengths,
      h('label', {}, '사용할 모델'), f.modelUi, h('label', {}, '생각 깊이 (높을수록 꼼꼼하지만 느리고 사용량이 늘어남)'), f.effort,
      h('details', {}, h('summary', {}, '실행 명령 바꾸기'), h('label', {}, '실행 명령'), f.cmd, h('label', {}, '추가 플래그(공백으로 구분)'), f.extra),
      h('button', { onclick: async (e) => { const btn = e.currentTarget; btn.disabled = true; btn.textContent = '확인 중...'; const t = await call('testModel', key); btn.disabled = false; btn.textContent = t?.ok ? `연결됨 · ${(t.ms / 1000).toFixed(1)}초` : `실패: ${t?.detail || '응답 없음'}`; } }, '연결 확인')) };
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
  const saver = h('select', { id: 'saver' }, ...[['off', '끄기'], ['on', '절약'], ['max', '최대한 절약']].map(([v, l]) => h('option', { value: v, selected: v === (snap.tokenSaver ?? 'off') }, l)));
  saver.addEventListener('change', () => call('setTokenSaver', saver.value));
  const auto = h('input', { type: 'checkbox', checked: settings.cfg.autoFix !== false }); auto.addEventListener('change', async () => { if (await call('setAutoFix', auto.checked)) toast('저장했습니다'); });
  const limit = settings.cfg.maxWakesPerHour;
  const speeds = [[20, '천천히 (1시간에 20번)'], [50, '보통 (1시간에 50번)'], [100, '빠르게 (1시간에 100번)']];
  if (!speeds.some(([v]) => v === limit)) speeds.push([limit, `직접 정한 값 (1시간에 ${limit}번)`]);
  const speed = h('select', { id: 'run-limit' }, ...speeds.map(([v, l]) => h('option', { value: v, selected: v === limit }, l)));
  speed.addEventListener('change', async () => { if (await call('setRunLimit', speed.value)) toast('저장했습니다. 바로 적용됩니다.'); });
  root.append(h('div', { class: 'form settings' }, h('h2', {}, '설정'),
    h('h3', {}, '작업 속도'), speed, h('p', { class: 'meta' }, 'AI를 1시간에 몇 번까지 일하게 할지 정합니다. 빠를수록 Claude·ChatGPT 사용량이 빨리 줄어듭니다.'),
    h('h3', {}, '보고 후 진행'), h('label', {}, auto, ' 회사 보고에 지금 고칠 것이 있으면 바로 고치기 (자동 수정 뒤의 보고는 내가 정함)'),
    h('h3', {}, '사용량 아끼기'), saver, h('p', { class: 'meta' }, '켜면 AI가 짧게 답하고 필요한 파일만 읽습니다. 기획·점검 일은 더 가볍게 실행합니다.'),
    h('p', { class: settings.studio ? 'meta' : 'warn' }, settings.studio ? 'Roblox Studio 연결 준비됨. 한 AI의 사용량이 다 되면 다른 AI가 Studio 일까지 이어받습니다.' : 'Roblox Studio 연결이 없습니다. Studio 를 설치하고, Studio 의 AI 설정에서 MCP 서버를 켠 뒤 앱을 다시 켜 주세요.'),
    h('h3', {}, 'AI 팀원'), h('div', { class: 'mforms' }, ...forms.map((x) => x.el)), h('div', { class: 'row2' }, h('button', { class: 'primary', onclick: applyForm }, '팀원 설정 저장')),
    h('h3', {}, '화면'), h('div', { class: 'row2' }, h('button', { onclick: () => { const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = t; localStorage.theme = t; } }, '밝게 / 어둡게')),
    h('details', { class: 'adv' }, h('summary', {}, '고급 설정 (개발자용)'),
      h('label', {}, '프로젝트 폴더. 작업 기록은 이 폴더의 tools/harness 에 저장됩니다.'),
      h('div', { class: 'row2' }, h('input', { type: 'text', id: 'root-path', value: settings.root, readonly: true }),
        h('button', { onclick: async () => { const d = await call('pickFolder'); if (d && await call('setRoot', d)) { toast('프로젝트 폴더를 바꿨습니다'); await buildSettings(); } } }, '변경'),
        h('button', { onclick: async () => { if (await call('setRoot', settings.defaultRoot)) { toast('기본 폴더로 되돌렸습니다'); await buildSettings(); } } }, '기본값')),
      h('p', { class: 'meta' }, `기본 폴더: ${settings.defaultRoot} · 버전 ${settings.appVersion}`),
      h('label', {}, `모델 설정 원본 (${m.file}). API 키는 쓰지 않고 로그인된 CLI 를 권한 확인 없이(Bypass/Full access) 실행합니다.`), ta,
      h('div', { class: 'row2' }, h('button', { id: 'models-save', onclick: async () => { if (await call('saveModels', ta.value)) toast('저장했습니다'); } }, '원본 저장'), h('button', { onclick: buildSettings }, '되돌리기')),
      h('label', {}, '엔진 설정 (tools/harness/config.json 에서 변경)'),
      h('pre', { class: 'log', style: 'max-height:200px' }, JSON.stringify(settings.cfg, null, 2)))));
}

// ---------- 공통 ----------
function renderHeader() {
  const wait = snap.headline?.startsWith('시간당') ? snap.headline : ''; // 한도 대기 중이면 어느 화면에서든 이유가 보이게
  const b = $('#mode'); b.className = wait ? 'paused' : snap.mode; b.title = b.lastElementChild.textContent = wait || (MODE[snap.mode] ?? snap.mode); // 불빛: 초록 실행, 주황 멈춤·대기, 빨강 중지
  // 지금 누를 수 있는 것만 보인다: 큰 버튼 하나(시작·일시정지·재개)와 작은 중지
  $('#btn-start').hidden = snap.mode !== 'idle';
  $('#btn-pause').hidden = snap.mode !== 'running';
  $('#btn-resume').hidden = !(snap.mode === 'paused' || snap.mode === 'stopped');
  $('#btn-stop').hidden = !(snap.mode === 'running' || snap.mode === 'paused');
}
function render() {
  if (!snap) return;
  renderHeader();
  renderUsage();
  renderBadge();
  if (currentView === 'chat') { renderHome(); renderChat(); }
  else if (currentView === 'board') renderBoard();
  else if (currentView === 'agents') renderAgents();
  else if (currentView === 'checks') renderChecks();
  else if (currentView === 'ops') renderOpsStatus();
  else if (currentView === 'feedback') loadFeedback();
}
function show(view) {
  if (!document.getElementById(`view-${view}`)) view = 'chat';
  currentView = view;
  const group = document.querySelector(`[data-view="${view}"]`).dataset.group;
  for (const x of document.querySelectorAll('#tabs button')) x.classList.toggle('active', x.dataset.group === group);
  for (const x of document.querySelectorAll('#subtabs button')) { x.hidden = x.dataset.group !== group; x.classList.toggle('active', x.dataset.view === view); }
  for (const x of document.querySelectorAll('main > section')) x.hidden = x.id !== `view-${view}`;
  if (view === 'settings') buildSettings();
  if (view === 'maps') { for (const k in mapDocsCache) delete mapDocsCache[k]; loadMaps(); }
  if (view === 'stats') loadStats();
  if (view === 'ops') loadOpsMaps();
  if (view === 'feedback') { loadOpsMaps('#fb-map'); fbSig = null; loadFeedback(); }
  render();
}

async function init() {
  document.documentElement.dataset.theme = localStorage.theme || 'dark';
  buildChat(); buildOps(); buildFeedback(); buildChecks();
  for (const b of document.querySelectorAll('#tabs button, #subtabs button')) b.addEventListener('click', () => show(b.dataset.view));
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
  $('#cur-map').replaceChildren(h('button', { title: '다른 게임으로 바꾸기', onclick: () => show('maps') }, h('small', {}, '작업 중인 게임'), h('span', {}, mine?.name ?? snap.root.split(/[\\/]/).pop())));
  show(sessionStorage.view || currentView);
}
init();
