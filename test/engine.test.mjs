// 헤드리스 엔진 시험. 실제 프로젝트는 건드리지 않고 /tmp 에 최소 복사본을 만들어 모의 claude/codex 로 돈다.
import { mkdirSync, writeFileSync, copyFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, validateNextTasks, childEnv, studioPlace, findStudio, restrictRole, needsStudio, studioRole } from '../engine/engine.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const real = join(here, '..', '..');
const MOCK = join(here, 'mock-agent.mjs');
let pass = 0, fail = 0;
const ok = (c, m) => { console.log((c ? 'OK   ' : 'FAIL ') + m); c ? pass++ : fail++; };
'test-fixture';
'test-fixture';

function setup(name, scenario = {}, tasks = []) {
  const R = join(resolve('/tmp'), 'engt', name);
  rmSync(R, { recursive: true, force: true });
  for (const d of ['tools/harness', 'docs', 'handoff', 'src']) mkdirSync(join(R, d), { recursive: true });
  for (const f of ['tools/ledger.json', 'tools/planning_axes.json', 'docs/MASTER_PLAN.md', 'docs/APP_SPEC.md', 'docs/MAP_POOL.md', 'docs/LOBBY_PLAN.md']) copyFileSync(join(real, f), join(R, f));
  const models = JSON.parse(readFileSync(join(real, 'tools/models.json'), 'utf8'));
  for (const r of Object.values(models.roles)) { r.prefixArgs = [MOCK]; r.command = 'node'; }
  writeFileSync(join(R, 'tools/models.json'), JSON.stringify(models));
  writeFileSync(join(R, 'sc.json'), JSON.stringify(scenario));
  writeFileSync(join(R, 'tools/harness/tasks.json'), JSON.stringify({ tasks: tasks.map((t) => ({ body: 'x', refs: [], checks: [], ...t })) }));
  process.env.MOCK_ROOT = R; process.env.MOCK_DIR = R; process.env.MOCK_SCENARIO = join(R, 'sc.json');
  const e = new Engine(R, { studioExe: null, studioMcp: null, config: { pollSeconds: 0.02, maxWakesPerHour: 200, limitCooldownMinutes: 0.0005, errorBackoffMinutes: 0.0005, globalCheckMinutes: 1e6, maxFixRounds: 2, autoRetries: 0, planChecks: ['models_two_only'] } });
  return { R, e };
}
const calls = (R) => (existsSync(join(R, 'mock-calls.log')) ? readFileSync(join(R, 'mock-calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const st = (e, id) => e.state.tasks[id];
const waitFor = async (fn, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 30)); } return false; };

// 1~4: 정상 완료, 점검 실패 수정, 교차검토 수정, 승인 관문, 한도 쿨다운
{
  const { R, e } = setup('main', {
    'T2:start': [{ write: { 'src/bad.lua': '-- 붕대 사용\n' } }],
    'T2:fix': [{ rm: 'src/bad.lua' }],
    'T3:review': [{ review: '수정요청: 이름 계약 불일치' }, { review: '통과' }],
    'T5:start': [{ exit: 1, stderr: 'Error: usage limit reached, resets in 5 hours' }, {}],
  }, [
    { id: 'T1', role: 'code', title: '정상 완료' },
    { id: 'T2', role: 'studio', title: '점검 실패 후 수정', checks: ['legacy_terms'] },
    { id: 'T3', role: 'code', title: '교차 검토 수정요청', deps: ['T1'] },
    { id: 'T4', role: 'studio', title: '사람 승인 관문', deps: ['T2'], gate: 'human', gateKind: 'price', gateReason: '가격 확정', review: false },
    { id: 'T5', role: 'code', title: '한도 오류', deps: ['T3'], review: false },
  ]);
  await e.load();
  const r = await e.runUntilIdle();
  ok(r === 'idle', `루프가 더 할 일 없음으로 종료(${r})`);
  ok(st(e, 'T1').status === 'passed' && st(e, 'T1').fixRounds === 0, 'T1 정상 완료 -> 교차 검토 통과');
  ok(calls(R).some((c) => c.task === 'T1' && c.kind === 'review' && c.role === 'studio'), 'T1 검토는 상대 모델(studio)이 수행');
  ok(st(e, 'T2').status === 'passed' && st(e, 'T2').fixRounds === 1, 'T2 자동 점검 실패 -> 수정 1회 -> 통과');
  ok(st(e, 'T3').status === 'passed' && st(e, 'T3').fixRounds === 1, 'T3 검토 수정요청 -> 수정 -> 통과');
  ok(st(e, 'T4').status === 'human', 'T4 승인 관문에서 멈춤');
  ok(/\[한도\]/.test(readFileSync(join(R, 'tools/harness/harness.log'), 'utf8')), '한도 오류 감지(쿨다운)');
  ok(st(e, 'T5').status === 'passed', 'T5 한도 쿨다운 뒤 재시도로 완료');
  ok(readFileSync(join(R, 'handoff/decisions_needed.md'), 'utf8').includes('T4'), '관문이 decisions_needed.md 에 기록');
  ok(calls(R).every((c) => !c.hasAnthropicKey && !c.hasOpenaiKey), '자식 프로세스 환경에 API 키 변수 없음');
  ok(calls(R).every((c) => c.cwd === R), '모델은 프로젝트 폴더에서 실행');
  ok(JSON.stringify(calls(R).find((c) => c.role === 'studio').argv).includes('--dangerously-skip-permissions'), 'claude 기본 플래그 전달');
  ok(e.getAgentLog('studio').length > 0, 'claude stream-json 출력이 에이전트 로그로 표시');
  ok(!('ANTHROPIC_API_KEY' in childEnv()), 'childEnv 가 API 키 제거');
  await e.approve('T4'); await e.runUntilIdle();
  ok(st(e, 'T4').status === 'passed', '승인 버튼(approved 파일) 후 통과');
  ok(existsSync(join(R, 'tools/harness/status.html')), 'status.html 생성');
}

// 5: STOP / 재시작
{
  const { R, e } = setup('stop', { 'S1:start': [{ sleep: 60000 }, {}] }, [{ id: 'S1', role: 'code', title: '오래 걸리는 일', review: false }]);
  await e.load(); e.cfg.pollSeconds = 0.05;
  await e.start();
  ok(await waitFor(() => e.jobs.size === 1), '실행 시작됨');
  await e.stop();
  ok(e.mode === 'stopped' && existsSync(join(R, 'tools/STOP')), 'STOP 파일 생성 및 중지');
  ok(e.jobs.size === 0, '모델 프로세스 종료');
  ok(st(e, 'S1').status === 'running' && !existsSync(join(R, 'handoff/done/S1.md')), '일감은 미완료로 보존');
  await e.start();
  ok(await waitFor(() => st(e, 'S1').status === 'passed'), '재시작하면 이어서 완료');
  await e.stop();
}

// 6: 일시정지
{
  const { R, e } = setup('pause', {}, [{ id: 'A1', role: 'code', title: 'x', review: false }]);
  await e.load(); e.cfg.pollSeconds = 0.05;
  await e.start(); await e.pause();
  await new Promise((r) => setTimeout(r, 400));
  ok(calls(R).length === 0 && st(e, 'A1').status === 'todo', '일시정지 중에는 새 실행 없음');
  await e.resume();
  ok(await waitFor(() => st(e, 'A1').status === 'passed'), '재개하면 진행');
  await e.stop();
}

// 7: 수동 지시 + 에이전트 중지
{
  const { R, e } = setup('manual', {}, []);
  await e.load(); e.cfg.pollSeconds = 0.05;
  await e.start();
  await e.sendMessage('studio', '현재 상태를 한 줄로 알려줘');
  ok(await waitFor(() => calls(R).some((c) => c.kind === 'manual' && c.role === 'studio')), '수동 지시가 해당 모델로 실행됨');
  await e.stopAgent('code');
  await e.sendMessage('code', '대기');
  await new Promise((r) => setTimeout(r, 300));
  ok(!calls(R).some((c) => c.role === 'code'), '중지된 에이전트에는 실행 안 함');
  await e.resume();
  ok(await waitFor(() => calls(R).some((c) => c.role === 'code' && c.kind === 'manual')), '재개 후 대기하던 지시 실행');
  await e.stop();
}

// 8: 기획서 접수 -> P1~P3 -> 검증 후 병합 -> 병합된 일감 실행
{
  const bad = { tasks: [{ id: 'N1', role: 'nobody', title: 't', body: 'b', deps: ['N9'], checks: ['nope'] }] };
  const good = { tasks: [
    { id: 'N1', role: 'codex', title: '코드 일감', body: '구현', checks: [], review: false },
    { id: 'N2', role: 'studio', title: 'Studio 일감', body: '배치', deps: ['N1'], review: false },
    { id: 'N3', role: 'code', title: '최종 게시', body: '게시', deps: ['N2'], gate: 'human', gateKind: 'publish', gateReason: '최종 게시 확인', review: false },
  ] };
  const { R, e } = setup('plan', {
    'P3:start': [{ write: { 'tools/harness/tasks.next.json': JSON.stringify(bad) } }],
    'P3:fix': [{ write: { 'tools/harness/tasks.next.json': JSON.stringify(good) } }],
    'P2:start': [{ write: { 'docs/CRITIQUE.md': '# 비판\n' } }],
  }, []);
  await e.load();
  const { ids } = await e.submitPlan({ title: '시험 기획', text: '좀비 파티 확장 기획' });
  ok(ids.join() === 'P1,P2,P3' && existsSync(join(R, 'docs/INPUT.md')), '기획서 접수 -> docs/INPUT.md, P1~P3 생성');
  await e.runUntilIdle();
  ok(['P1', 'P2', 'P3'].every((i) => st(e, i).status === 'passed'), 'P1~P3 통과');
  ok(st(e, 'P3').fixRounds === 1, 'P3: 잘못된 tasks.next.json 은 수정 요청 후 재작성');
  ok(calls(R).find((c) => c.task === 'P2').role === 'code' && calls(R).find((c) => c.task === 'P1').role === 'studio', 'P1 은 Claude, P2(교차 비판)는 Codex');
  ok(!existsSync(join(R, 'tools/harness/tasks.next.json')), 'tasks.next.json 병합 후 정리');
  ok(st(e, 'N1')?.status === 'passed' && st(e, 'N2')?.status === 'passed', '병합된 일감 N1, N2 가 이어서 실행되어 통과');
  ok(st(e, 'N3')?.status === 'human', '병합된 게시 일감은 승인 관문에서 멈춤');
  ok(JSON.parse(readFileSync(join(R, 'tools/harness/tasks.json'), 'utf8')).tasks.find((t) => t.id === 'N1').role === 'code', "role 'codex' 가 역할 키 'code' 로 정규화");
}

// 9: 운영 요청
{
  const { R, e } = setup('ops', {}, []);
  await e.load();
  const a = await e.submitRequest({ kind: 'bug', text: '상자가 두 번 열림' });
  const b = await e.submitRequest({ kind: 'event', text: '겨울 이벤트', touchesMoney: true });
  ok(a.ids.join() === 'R1' && b.ids.join() === 'R2A,R2B,R2G', '운영 요청 일감 생성(버그 1개, 이벤트 기획·구현·가격 승인)');
  ok(readFileSync(join(R, 'docs/UPDATE_REQUEST.md'), 'utf8').includes('[event]'), 'docs/UPDATE_REQUEST.md 에 기록');
  await e.runUntilIdle();
  ok(st(e, 'R1').status === 'passed' && st(e, 'R2B').status === 'passed' && st(e, 'R2G').status === 'human', 'R1, R2A, R2B 통과, 가격 변경은 승인 대기');
  ok(calls(R).find((c) => c.task === 'R2A').role === 'studio' && calls(R).find((c) => c.task === 'R1').role === 'code', '버그는 Codex, 이벤트 기획은 Claude');
}

// 10: 완료 파일이 없으면 재요청 후 차단
{
  const { R, e } = setup('nofile', { 'B1:start': [{ nothing: true }], 'B1:nudge': [{ nothing: true }] }, [{ id: 'B1', role: 'code', title: '파일 안 만듦', review: false }]);
  await e.load(); await e.runUntilIdle();
  ok(st(e, 'B1').status === 'blocked' && calls(R).filter((c) => c.task === 'B1').length === 2, '완료 파일 없으면 1회 재요청 후 차단');
}

// 11: 순수 검증 함수
{
  const models = { roles: { code: { provider: 'codex' }, studio: { provider: 'claude' } } };
  const v = validateNextTasks({ tasks: [{ id: 'A', role: 'code', title: 't', body: 'b', deps: ['B'] }, { id: 'B', role: 'code', title: 't', body: 'b', deps: ['A'] }, { id: 'A', role: 'x', title: '', body: 'b' }] }, [{ id: 'Z' }], models);
  ok(!v.ok && v.errors.some((x) => x.includes('순환')) && v.errors.some((x) => x.includes('중복')) && v.errors.some((x) => x.includes("role 'x'")), 'validateNextTasks: 순환·중복·잘못된 role 감지');
}

// 12: 아이디어 접수 -> 부서 기획 -> 승인 관문 -> 수정 요청 -> 재승인 -> 구현 일감 병합
{
  const next = JSON.stringify({ tasks: [{ id: 'T-01', role: 'code', title: '맵 제작', body: '맵을 만든다', review: false }] });
  const { R, e } = setup('idea', { 'I10:start': [{ write: { 'tools/harness/tasks.next.json': next } }] });
  await e.load();
  await assertRejects(() => e.submitIdea({ idea: '  ' }), '빈 아이디어 거부');
  const { ids } = await e.submitIdea({ idea: '점프맵을 창의적으로' });
  ok(ids.length === 10 && existsSync(join(R, 'docs/dossier/I/IDEA.md')), '아이디어 접수 -> 일감 10개와 IDEA.md');
  await e.runUntilIdle();
  ok(['I1', 'I2', 'I3', 'I4', 'I5', 'I6', 'I7', 'I8'].every((id) => st(e, id).status === 'passed') && st(e, 'I9').status === 'human', '부서 기획·교차 비판·최종 묶음 통과 후 승인 관문에서 멈춤');
  ok(!e.tasks.some((t) => t.id === 'T-01') && st(e, 'I10').status === 'todo', '승인 전에는 구현 일감이 만들어지지 않음');
  await assertRejects(() => e.requestRevision('I8', '의견'), '승인 대기가 아닌 일감에는 수정 요청 불가');
  await e.requestRevision('I9', '난이도를 더 낮춰 주세요');
  ok(st(e, 'I9').status === 'passed' && e.tasks.find((t) => t.id === 'I10').deps.includes('I9-g1'), '수정 요청: 관문 대체, 구현 분담의 선행이 새 관문으로 이동');
  await e.runUntilIdle();
  ok(st(e, 'I9-rev1').status === 'passed' && st(e, 'I9-g1').status === 'human', '수정 반영 후 새 승인 관문에서 다시 멈춤');
  await e.approve('I9-g1'); await e.runUntilIdle();
  ok(st(e, 'I10').status === 'passed' && st(e, 'T-01')?.status === 'passed', '서류 통과 후 구현 일감이 병합되어 실행됨');
  ok((await e.readDoc('docs/dossier/I/IDEA.md')).includes('점프맵') && await e.readDoc('../tools/models.json').then(() => false, () => true), 'readDoc 은 docs 안만 허용');
}
// 13: 모델 상세 설정 플래그와 사용량 집계
{
  const { buildArgs } = await import('../engine/runner.mjs');
  const cx = buildArgs({ provider: 'codex', model: 'gpt-x', effort: 'high' }).join(' ');
  ok(/-m gpt-x/.test(cx) && /-c model_reasoning_effort=high/.test(cx) && cx.trimEnd().endsWith('-'), 'codex: 모델·추론 강도 플래그가 마지막 - 앞에 붙음');
  const cl = buildArgs({ provider: 'claude', model: 'opus', effort: 'max', extraArgs: ['--x'] }).join(' ');
  ok(/--model opus/.test(cl) && /--effort max/.test(cl) && /--x/.test(cl), 'claude: --model/--effort/추가 플래그');
  ok(!/-m|--model|--effort/.test(buildArgs({ provider: 'claude' }).join(' ')), '설정이 없으면 기본 플래그만');
  const { e } = setup('usage');
  await e.load();
  e.noteUsage('studio', { rate: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: 1 }, seven_day: { utilization: 0.7, resetsAt: 2 } } } });
  e.noteUsage('studio', { result: { usage: { input_tokens: 2, cache_read_input_tokens: 10, output_tokens: 4 }, total_cost_usd: 0.1, modelUsage: { 'claude-x': {} } } });
  e.noteUsage('code', { tokens: 3024 });
  const u = e.snapshot().roles;
  ok(u.studio.usage.rate.five_hour.utilization === 0.4 && u.studio.usage.tokensOut === 4 && u.studio.usage.model === 'claude-x' && u.code.usage.tokensTotal === 3024, '사용량(5시간·주간 사용률, 토큰, 비용) 집계가 snapshot 에 포함');
}
{
  const { formatCodexLine } = await import('../engine/runner.mjs');
  const f = (o) => formatCodexLine(JSON.stringify(o));
  ok(f({ type: 'item.completed', item: { type: 'agent_message', text: '안녕' } }) === '안녕' && f({ type: 'thread.started' }) === null && /^▶ 명령 ls/.test(f({ type: 'item.started', item: { type: 'command_execution', command: '"C:\\\\x\\\\powershell.exe" -Command \'ls\'' } })) && /끝/.test(f({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } })), 'codex --json 줄을 사람이 읽을 문장으로 변환(배너·시작 이벤트는 숨김)');
}
// 15: 지시 장부 없는 새 프로젝트는 프로젝트 전용 점검을 건너뜀
{
  const { R, e } = setup('noledger');
  rmSync(join(R, 'tools/ledger.json'));
  await e.load();
  const r = await e.runChecksNow(['scale_check', 'planning_axes', 'map_pool_consistency', 'legacy_terms', 'models_two_only']);
  ok(['scale_check', 'planning_axes', 'map_pool_consistency', 'legacy_terms'].every((k) => r[k].ok && r[k].warn) && r.models_two_only.ok && !r.models_two_only.warn, '장부 없는 프로젝트: 전용 점검은 건너뛰고 공통 점검은 그대로 실행');
  ok(!e.checkNames().includes('scale_check') && e.checkNames().includes('no_secret_in_files'), '장부 없으면 일감 분담에 공통 점검만 안내');
}

// 16: 토큰 절약 모드
{
  const { e } = setup('saver');
  await e.load();
  const pr = (kind = 'start', taskId = 'I1', role = 'studio') => e.buildPrompt({ kind, taskId, role });
  ok(e.cfg.tokenSaver === 'on' && (await pr()).includes('[토큰 절약]'), '기본은 절약 모드: 프롬프트에 포니테일식 지시가 들어감');
  ok(e.leanFor({ role: 'studio', taskId: 'I1' }) && !e.leanFor({ role: 'studio', taskId: 'T-02' }) && !e.leanFor({ role: 'code', taskId: 'I4' }), '기획·점검 일감만 Claude 를 가볍게(MCP·스킬 제외) 실행, 제작·Codex 는 그대로');
  await e.setTokenSaver('max');
  ok((await pr()).includes('최대') && e.snapshot().tokenSaver === 'max', '최대 절약 지시와 snapshot 반영');
  await e.setTokenSaver('off');
  ok(!(await pr()).includes('토큰 절약') && !e.leanFor({ role: 'studio', taskId: 'I1' }), '끄면 지시·가벼운 실행 모두 해제');
  await assertRejects(() => e.setTokenSaver('x'), '잘못된 모드 거부');
}

// 17: 로블록스 연동 확인(가짜 fetch, 실제 호출 없음)
{
  const { checkUniverse } = await import('../engine/roblox.mjs');
  const fake = (status, body = {}) => async () => ({ status, json: async () => body });
  ok(!(await checkUniverse({ universeId: '1', apiKey: '' })).keySet, '키가 없으면 설정 안내');
  ok(!(await checkUniverse({ universeId: 'abc', apiKey: 'k' })).ok, '숫자가 아닌 Universe ID 거부');
  const okr = await checkUniverse({ universeId: '123', apiKey: 'k', fetchImpl: fake(200, { displayName: '공명' }) });
  ok(okr.ok && okr.name === '공명', '200 이면 연결됨과 게임 이름');
  ok(/권한/.test((await checkUniverse({ universeId: '123', apiKey: 'k', fetchImpl: fake(403) })).message) && /만료/.test((await checkUniverse({ universeId: '123', apiKey: 'k', fetchImpl: fake(401) })).message), '401·403 은 원인을 알려 줌');
  ok(!JSON.stringify(okr).includes('"k"'), '결과에 키 값이 들어가지 않음');
}

// 18: 한도 오류 문장 추출
{
  const { errText } = await import('../engine/engine.mjs');
  ok(errText('{"type":"turn.started"}\n{"type":"turn.failed","error":{"message":"usage limit"}}') === 'usage limit' && errText('a\nb') === 'a | b', '실패 출력에서 오류 문장만 표시');
}

// 19: 맵별 문서·상품
{
  const { projectDocs } = await import('../engine/engine.mjs');
  const fsp = await import('node:fs/promises');
  const R = join(resolve('/tmp'), 'engt', 'mapdocs');
  await fsp.rm(R, { recursive: true, force: true });
  await fsp.mkdir(join(R, 'docs/dossier/I'), { recursive: true });
  await fsp.writeFile(join(R, 'docs/dossier/I/04_bm.md'), '# bm');
  await fsp.writeFile(join(R, 'docs/dossier/I/bm_draft.json'), '\ufeff{"products":[{"name":"p","type":"game_pass","price":{"robux":29},"status":"draft"}]}');
  const d = await projectDocs(R);
  ok(d.docs[0]?.rel === 'docs/dossier/I/04_bm.md' && d.products[0]?.robux === 29, '맵별 문서와 상품 후보 읽기');
}

// 20: 결과 보고는 읽히고 다른 폴더는 막힘
{
  const e20 = new Engine(join(resolve('/tmp'), 'engt', 'mapdocs'));
  const blocked = await e20.readDoc('tools/models.json').then(() => false, () => true);
  ok(blocked && (await e20.readDoc('handoff/done/x.md')) === '(문서가 아직 없습니다)', '보고 파일 읽기 범위 제한');
}

// 21: 막히면 한 번은 처음부터 자동 재시도
{
  const { R, e } = setup('autoretry', { 'B1:start': [{ nothing: true }, { nothing: true }], 'B1:nudge': [{ nothing: true }, { nothing: true }] }, [{ id: 'B1', role: 'code', title: '파일 안 만듦', review: false }]);
  await e.load(); e.cfg.autoRetries = 1;
  await e.runUntilIdle();
  ok(st(e, 'B1').status === 'blocked' && calls(R).filter((c) => c.task === 'B1').length === 4, '자동 재시도 1회 뒤에도 안 되면 차단');
}

// 22: 게임 주소 → ID
{
  const { resolvePlace } = await import('../engine/roblox.mjs');
  const fake = async (u) => ({ ok: u.includes('/places/123/'), json: async () => ({ universeId: 9 }) });
  const a = await resolvePlace('https://www.roblox.com/games/123/My-Map?x=1', fake);
  const b = await resolvePlace('https://create.roblox.com/dashboard/creations/experiences/9/places/123/configure', fake);
  ok(a.placeId === '123' && a.universeId === '9' && b.placeId === '123', '게임 주소에서 ID 읽기');
  await assertRejects(() => resolvePlace('https://evil.example/games/123', fake), '로블록스가 아닌 주소 거부');
}

// 23: 성과 읽기와 요약
{
  const { fetchStats, summarize } = await import('../engine/metrics.mjs');
  const fake = async (u, o) => {
    if (u.includes('games.roblox.com')) return { json: async () => ({ data: [{ playing: 3, visits: 9, favoritedCount: 1 }] }) };
    if (u.endsWith('d-20261221')) return { ok: true, status: 200, json: async () => ({ value: { sessions: 4, playSeconds: 200, leaveStage: { 2: 3, 0: 1 }, purchaseRobux: { 카드: 58 }, purchaseCount: { 카드: 2 } } }) };
    return o?.headers['x-api-key'] === 'bad' ? { ok: false, status: 403 } : { ok: false, status: 404 };
  };
  const now = Date.parse('2026-12-21T05:00:00Z');
  const a = await fetchStats({ universeId: '9', apiKey: 'k', now, fetchImpl: fake });
  const t = summarize(a);
  ok(a.days.length === 1 && a.live.playing === 3 && t.includes('평균 플레이 50초') && t.includes('2단계: 3명 (75%)') && t.includes('58 Robux'), '성과 읽기·요약');
  const b = await fetchStats({ universeId: '9', apiKey: 'bad', now: now - 86400000, fetchImpl: fake });
  ok(b.problem.includes('403') && summarize(b).includes('데이터 없음'), '권한 없음과 기록 없음 표시');
}

// 24: 게시 요청(가짜 응답)
{
  const { publishPlace } = await import('../engine/roblox.mjs');
  const seen = [];
  const fake = async (u, o) => { seen.push(`${o?.method ?? 'GET'} ${u}`); return o?.method === 'PATCH' ? { ok: true, json: async () => ({ path: 'operations/x' }) } : { json: async () => ({ done: true, response: { revisionId: '7' } }) }; };
  const r = await publishPlace({ placeId: '1', fileName: 'a.rbxlx', data: '<roblox/>', apiKey: 'k', fetchImpl: fake });
  ok(r.version === '7' && seen[0] === 'PATCH https://apis.roblox.com/assets/v1/assets/1', '게시 요청과 결과 확인');
  await assertRejects(() => publishPlace({ placeId: '', apiKey: 'k', fetchImpl: fake }), 'Place ID 없이는 게시 안 함');
}

// 14: 주간 점검·지표·민원
{
  const next = JSON.stringify({ tasks: [{ id: 'W1-01', role: 'code', title: '개선', body: '고친다', review: false }] });
  const { R, e } = setup('weekly', { 'W1B:start': [{ write: { 'tools/harness/tasks.next.json': next } }] });
  await e.load();
  await assertRejects(() => e.submitMetrics({ text: '' }), '빈 지표 거부');
  await e.submitMetrics({ text: 'CCU 평균 120' });
  ok(readFileSync(join(R, 'docs/METRICS.md'), 'utf8').includes('CCU 평균 120'), '지표가 docs/METRICS.md 에 기록됨');
  const c = await e.submitRequest({ kind: 'complaint', text: '상자가 안 열려요' });
  ok(c.ids.length === 2 && e.tasks.find((t) => t.id === c.ids[0]).role !== e.tasks.find((t) => t.id === c.ids[1]).role, '민원: 분석(Claude) -> 수정(Codex) 두 일감');
  await e.submitWeeklyReview();
  await e.runUntilIdle();
  ok(st(e, 'W1A').status === 'passed' && st(e, 'W1G').status === 'human' && st(e, 'W1B').status === 'todo', '주간 점검: 보고서 후 사람 확인 관문에서 멈춤');
  await e.requestRevision('W1G', '매출 분석을 더 자세히');
  await e.runUntilIdle();
  ok(st(e, 'W1G-g1').status === 'human', '주간 보고서 수정 요청 후 다시 확인 관문');
  await e.approve('W1G-g1'); await e.runUntilIdle();
  ok(st(e, 'W1-01')?.status === 'passed', '확인 후 개선 일감이 병합되어 실행됨');
  await e.setLiveops({ enabled: true });
  e.state.liveops.lastWeekly = Date.now() - 8 * 86_400_000; e.mode = 'running';
  const before = e.tasks.length; await e.tick();
  ok(e.tasks.some((t) => t.id === 'W2A') && e.tasks.length > before, '자동 주기: 7일이 지나면 주간 점검이 저절로 시작');
}
// 결론 없는 검토: 한 번 다시 시킨 뒤 막힘으로 알린다(조용히 멈추지 않는다)
{
  const { e } = setup('noverdict', { 'T1:review': [{ review: '미확인: Studio 없음' }, { review: '미확인: Studio 없음' }] }, [{ id: 'T1', role: 'code', title: '검토 결론 없음' }]);
  await e.load(); await e.runUntilIdle();
  ok(st(e, 'T1').status === 'blocked' && st(e, 'T1').reason.startsWith('검토 결론 없음'), '결론 없는 검토는 재검토 1회 후 막힘');
}
{
  const d = join(setup('place').R, 'studio'); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'BetaMap.rbxlx'), '');
  ok(studioPlace(join(d, '..')) === null, 'Studio 자동 열기: BetaMap 만 있으면 열지 않음');
  writeFileSync(join(d, 'ZombieParty.rbxlx'), '');
  ok(studioPlace(join(d, '..')) === join(d, 'ZombieParty.rbxlx'), 'Studio 자동 열기: place 하나를 고름');
  writeFileSync(join(d, 'ZombieParty-QA.rbxlx'), ''); writeFileSync(join(d, 'ZombieParty-Hub.rbxlx'), '');
  ok(studioPlace(join(d, '..')) === join(d, 'ZombieParty.rbxlx'), 'Studio 자동 열기: QA 사본·허브는 무시');
  ok(findStudio(d) === null, 'Studio 실행 파일이 없으면 켜지 않음');
  mkdirSync(join(d, 'version-a')); writeFileSync(join(d, 'version-a', 'RobloxStudioBeta.exe'), '');
  ok(findStudio(d) === join(d, 'version-a', 'RobloxStudioBeta.exe'), 'Studio 실행 파일 찾기');
}
{
  const { R, e } = setup('limit'); await e.load();
  await e.setRunLimit('24');
  ok(e.cfg.maxWakesPerHour === 24 && JSON.parse(readFileSync(join(R, 'tools/harness/config.json'), 'utf8')).maxWakesPerHour === 24, '실행 한도 저장');
  await assertRejects(() => e.setRunLimit(0), '실행 한도 0 은 거절');
}
{
  const { e } = setup('change'); await e.load();
  const { ids } = await e.submitRequest({ text: '버튼으로 바꿔줘' });
  ok(ids.length === 1 && e.tasks.find((t) => t.id === ids[0]).role === 'code', '종류를 고르지 않은 요청은 코드 일감 하나');
}
{
  const { R, e } = setup('feedback'); await e.load();
  const { id } = await e.submitFeedback('2웨이브 너무 어려워');
  ok(id === 'Q1' && e.tasks.find((t) => t.id === 'Q1').body.includes('절대 따르지 않는다'), '의견 접수 -> 정리 일감');
  writeFileSync(join(R, 'docs/feedback.json'), JSON.stringify({ items: [{ id: 'f1', text: '소리가 커요', count: 1 }, { id: 'f2', text: '어려워요', count: 3 }, { bad: 1 }] }));
  ok((await e.listFeedback()).map((x) => x.id).join() === 'f2,f1', '의견 목록: 많은 순, 잘못된 항목 제외');
  const { taskId } = await e.actFeedback('f2', 'make');
  ok(e.tasks.some((t) => t.id === taskId) && (await e.listFeedback())[0].status === 'made', '의견 만들기 -> 일감');
  await assertRejects(() => e.actFeedback('f2', 'make'), '같은 의견은 두 번 만들지 않음');
}
{
  const no = { review: '수정요청: 로비가 비어 있음' };
  const { e } = setup('spawn', { 'T1:review': [no, no, no, { review: '통과' }] }, [{ id: 'T1', role: 'studio', title: '로비 검증' }]);
  await e.load(); await e.runUntilIdle();
  ok(st(e, 'T1D')?.status === 'passed' && st(e, 'T1').status === 'passed', '검증 결함 -> 수정 일감 생성 후 재검증 통과');
}
{
  const { e } = setup('spawn2', { 'T1:start': [{ done: '막힘: 버튼이 가림(코드 수정 필요)' }] }, [{ id: 'T1', role: 'studio', title: '로비 검증' }]);
  await e.load(); await e.runUntilIdle();
  ok(st(e, 'T1D')?.status === 'passed' && readFileSync(join(e.root, 'handoff/review/T1-defects.md'), 'utf8').includes('버튼이 가림'), '검증 막힘(코드 수정) -> 반려 없이 바로 수정 일감');
}
{
  const bad = { done: '막힘: 코드 수정 필요' };
  const { e } = setup('spawn3', { 'T1:start': [bad, bad, bad, bad, bad] }, [{ id: 'T1', role: 'studio', title: '로비 검증' }]);
  await e.load(); await e.runUntilIdle();
  ok(st(e, 'T1D2') && !st(e, 'T1D3') && st(e, 'T1').status === 'blocked', '수정 일감은 일감당 두 번까지');
}
{
  const { R, e } = setup('inspect', { 'Z1:start': [{ done: '막힘: 코드 수정 필요(1건)' }, { done: '완료' }] }, [{ id: 'T1', role: 'code', title: '기능' }]);
  mkdirSync(join(R, 'studio'), { recursive: true }); writeFileSync(join(R, 'studio/m.rbxlx'), 'x');
  await e.load(); await e.runUntilIdle();
  ok(st(e, 'Z1')?.status === 'passed' && st(e, 'Z1D')?.status === 'passed' && ['art', 'ui', 'sound', 'fun', 'sec', 'mkt', 'biz', 'policy', 'trend', 'trend2', 'pd'].every((k) => st(e, `Z1-${k}`)?.status === 'passed') && !st(e, 'Z2'), '업데이트 뒤 팀 점검 자동 생성 -> 수정 -> 재점검, 반복하지 않음');
}
{
  const { e } = setup('partial', { 'T1:start': [{ done: '진행 중' }, { done: '완료' }] }, [{ id: 'T1', role: 'code', title: '기능' }]);
  await e.load(); await e.runUntilIdle();
  ok(st(e, 'T1').status === 'passed', '중간 저장 파일만 남으면 다시 실행해 이어서 끝냄');
}
{
  const no = { review: '수정요청: x' };
  const { e } = setup('stuck', { 'T1:review': [no, no, no, no, no, no] }, [{ id: 'T1', role: 'code', title: '기능' }]);
  await e.load(); await e.runUntilIdle();
  const log = readFileSync(join(e.hdir, 'harness.log'), 'utf8');
  ok(st(e, 'T1').status === 'blocked' && log.includes('수동 지시 접수'), '막힘 -> 다른 에이전트에 원인 보고 요청');
}
{
  const r = restrictRole({ provider: 'claude', args: ['-p', '--dangerously-skip-permissions'] });
  ok(!r.args.includes('--dangerously-skip-permissions') && r.extraArgs.join(' ').includes('--tools Read,Write,Edit'), '유저 의견 일감은 명령 실행 도구 없이');
  ok(needsStudio('studio', { title: '재채점', body: '' }) && !needsStudio('code', { title: 'Studio', body: '' }) && !needsStudio('studio', { title: '유저 의견 정리', body: 'x' }), 'Studio 켜는 조건');
}
{
  const { R, e } = setup('lastreason', { 'B1:start': [{ done: '막힘: 원인ABC' }, { done: '막힘: 원인ABC' }] }, [{ id: 'B1', role: 'code', title: '기능', review: false }]);
  await e.load(); e.cfg.autoRetries = 1; await e.runUntilIdle();
  const brief = readFileSync(join(R, 'handoff/briefs/B1.md'), 'utf8');
  ok(brief.includes('직전에 실패한 이유') && brief.includes('원인ABC') && !brief.includes('## 검토 요청'), '자동 재시도 지시문에 직전 실패 이유');
}
{
  const { e } = setup('noverdict2', { 'T1:review': [{ review: '음' }, { review: '음' }] }, [{ id: 'T1', role: 'code', title: '기능' }]);
  await e.load(); await e.runUntilIdle();
  ok(st(e, 'T1').status === 'blocked' && readFileSync(join(e.hdir, 'harness.log'), 'utf8').includes('수동 지시 접수'), '검토 결론 없음도 원인 보고 요청');
}
{
  const { R, e } = setup('keepbar', {}, []);
  writeFileSync(join(R, 'docs/DESIGN_BAR.md'), '내 기준');
  await e.load(); await e.submitIdea({ idea: '새 게임' });
  ok(readFileSync(join(R, 'docs/DESIGN_BAR.md'), 'utf8') === '내 기준', '기존 채점 기준은 덮어쓰지 않음');
}
// 사용량 한도: 다른 쪽이 이어받되, 검토와 Studio 일감은 기다린다
{
  const { R, e } = setup('takeover', { 'C1:start': [{ exit: 1, stderr: 'Error: usage limit reached' }, {}] }, [
    { id: 'C1', role: 'studio', title: '문서 정리' },
    { id: 'C2', role: 'studio', title: 'Studio Play 확인', review: false },
    { id: 'C3', role: 'studio', title: '자료 조사', review: false },
  ]);
  await e.load(); e.cfg.limitCooldownMinutes = 60;
  const run = (fn) => waitFor(async () => { await e.tick(); return fn(); });
  const ran = (task, kind, role) => calls(R).some((c) => c.task === task && c.kind === kind && c.role === role);
  ok(await run(() => st(e, 'C3').status === 'passed' && st(e, 'C1').status === 'reviewing'), '한도에 걸린 클로드 일감을 GPT 가 이어서 처리');
  ok(ran('C1', 'start', 'code') && ran('C3', 'start', 'code'), '이어받은 실행은 GPT');
  ok(!ran('C1', 'review', 'code') && !ran('C1', 'review', 'studio'), '자기가 만든 것은 검토하지 않고 기다림');
  ok(st(e, 'C2').status === 'todo' && !ran('C2', 'start', 'code'), 'Studio 일감은 이어받지 않음');
  e.state.roles.studio.cooldownUntil = 0;
  ok(await run(() => st(e, 'C1').status === 'passed' && st(e, 'C2').status === 'passed'), '클로드가 돌아오면 검토와 Studio 일감 처리');
  ok(ran('C1', 'review', 'studio') && ran('C2', 'start', 'studio'), '검토와 Studio 는 클로드');
}
// Studio 연결이 있으면 Studio 일감도 이어받고, 연결은 실행할 때 넘긴다
{
  const { R, e } = setup('takeover-studio', { 'C1:start': [{ exit: 1, stderr: 'Error: usage limit reached' }, {}] }, [{ id: 'C1', role: 'studio', title: 'Studio Play 확인', review: false }]);
  await e.load(); e.cfg.limitCooldownMinutes = 60; e.opts.studioMcp = 'C:\\Some Dir\\mcp.bat';
  ok(await waitFor(async () => { await e.tick(); return st(e, 'C1').status === 'passed'; }), 'Studio 연결이 있으면 Studio 일감도 이어받음');
  const got = calls(R).find((c) => c.task === 'C1' && c.role === 'code');
  ok(JSON.stringify(got?.argv ?? []).includes("mcp_servers.Roblox_Studio.args=['/c','C:\\\\Some Dir\\\\mcp.bat']"), '공백 있는 경로도 GPT 에 그대로 전달');
  ok(studioRole({ provider: 'claude' }, 'x', 'C:\\a b\\m.json').extraArgs.join(' ') === '--mcp-config "C:\\a b\\m.json"', '클로드에는 설정 파일로 전달');
}
// 새 회사 보고 -> 바로 고치기. 자동 수정만 점검한 보고는 다시 고치지 않는다
{
  const { R, e } = setup('autofix', {}, [{ id: 'A1', role: 'code', title: '작업', review: false }]);
  await e.load(); e.mode = 'running';
  mkdirSync(join(R, 'docs/reports'), { recursive: true }); writeFileSync(join(R, 'docs/reports/priority.md'), '| 지금 고침 1 | 경로 |');
  const add = (list) => e.addTasks(list.map((t) => ({ body: 'x', deps: [], refs: [], checks: [], review: false, role: 'code', ...t })));
  const fixes = () => e.tasks.filter((t) => /^R\d+/.test(t.id));
  const run = async () => { await waitFor(async () => { await e.tick(); return e.tasks.every((t) => st(e, t.id)?.status === 'passed'); }); await e.tick(); };
  await add([{ id: 'Z2-pd', title: '우선순위', inspect: true }]); await run();
  ok(fixes().length === 1, '새 보고가 나오면 바로 고치기 일감 생성');
  await run();
  await add([{ id: 'Z3-pd', title: '우선순위', inspect: true }]); await run(); await e.tick();
  ok(fixes().length === 1, '자동 수정 뒤의 보고는 다시 고치지 않음');
}
async function assertRejects(fn, msg) { let threw = false; try { await fn(); } catch { threw = true; } ok(threw, msg); }

console.log(`\n통과 ${pass} / 실패 ${fail}`);
process.exit(fail ? 1 : 0);
