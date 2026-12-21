// 맵 자동 제작 엔진: 일감 선택 -> 프롬프트 -> 모델 CLI 직접 실행 -> 완료파일 판정 -> 자동 점검 -> 교차 검토 -> 수정 루프 -> 승인 관문.
// paseo 의존 없음. 모델은 로그인된 claude / codex CLI 를 runner.mjs 로 직접 실행한다(API 키 환경변수는 자식 프로세스에서 제거).
import { EventEmitter } from 'node:events';
import { join, resolve, isAbsolute, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { runAgent, killTree } from './runner.mjs';
import { readJson, writeJson, readText, writeAtomic, appendLine, exists, firstLine, iso } from './util.mjs';
import { runChecks, ALL, GENERIC_CHECKS } from './checks.mjs';
import { writeStatus } from './status.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const APP_DEFAULT_MODELS = join(HERE, '..', 'defaults', 'models.json'); // 앱 폴더 안의 기본값(프로젝트에 models.json 이 없을 때)

export const DEFAULT_CONFIG = {
  stopFile: 'tools/STOP', pollSeconds: 30, maxWakesPerHour: 12, maxFixRounds: 2, autoRetries: 1,
  taskTimeoutMinutes: 120, limitCooldownMinutes: 30, errorBackoffMinutes: 2, globalCheckMinutes: 10,
  planChecks: ['planning_axes'], opsChecks: ['legacy_terms', 'no_secret_in_files'],
  tokenSaver: 'on', // off | on | max — 토큰 절약 모드(포니테일 방식: 최소 변경·짧은 응답·필요한 파일만 읽기, 기획·점검 일감은 가볍게 실행)
};
export const SAVER_TEXT = {
  on: '[토큰 절약] 필요한 파일만 읽는다(폴더 전체 탐색·큰 파일 통째 읽기 금지, 일감의 기준 문서부터). 이미 있는 것을 재사용하고 요청 밖의 기능·문서·리팩터링을 만들지 않는다. 중간 설명·재서술·사과 없이 결과 위주로 쓴다. done 파일은 5줄 이내, 문서는 표·수치 위주로 군더더기 없이.',
  max: '[토큰 절약·최대] 가장 작은 변경으로 끝낸다. 필요한 파일만 읽고 같은 파일을 두 번 읽지 않는다. 반복 검증·불필요한 재실행 금지. 화면에 쓰는 말은 3줄 이내, done 파일은 3줄 이내. 요청 밖의 것은 만들지 않고 한 줄로 "건너뜀"이라고만 적는다.',
};
// Claude 가 기획·점검처럼 MCP·스킬이 필요 없는 일감은 도구 정의를 빼고 실행해 매 호출의 기본 입력량을 줄인다.
export const LEAN_FLAGS = ['--strict-mcp-config', '--disable-slash-commands', '--exclude-dynamic-system-prompt-sections'];
const STRIP_ENV = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'];
const TASK_FIELDS = ['id', 'role', 'title', 'body', 'refs', 'deps', 'acceptance', 'checks', 'review', 'gate', 'gateReason', 'gateKind', 'publish', 'hook'];

// API 키 환경변수를 지운 자식 프로세스용 환경(윈도우는 대소문자 무시)
// 맵 프로젝트 하나의 문서와 수익 상품 후보. 열려 있지 않은 프로젝트도 읽는다.
export async function projectDocs(root) {
  const names = async (d) => { try { return (await fs.readdir(join(root, d))).sort(); } catch { return []; } };
  const rels = [];
  for (const s of await names('docs/dossier')) for (const f of await names(`docs/dossier/${s}`)) if (f.endsWith('.md') && f !== 'IDEA.md') rels.push(`docs/dossier/${s}/${f}`);
  for (const f of await names('docs/reports')) if (f.endsWith('.md')) rels.push(`docs/reports/${f}`);
  if ((await names('docs')).includes('METRICS.md')) rels.push('docs/METRICS.md');
  const docs = [];
  for (const rel of rels) docs.push({ rel, text: await readText(join(root, rel), '') });
  const products = [];
  for (const s of await names('docs/dossier')) {
    try {
      for (const p of JSON.parse((await readText(join(root, 'docs/dossier', s, 'bm_draft.json'), '')).replace(/^\uFEFF/, '')).products ?? []) products.push({ name: String(p.name ?? ''), type: String(p.type ?? ''), robux: p.price?.robux ?? null, status: String(p.status ?? '') });
    } catch { /* 상품 초안 없음·형식 오류는 표에서 제외 */ }
  }
  return { docs, products };
}

// 실패 출력에서 사람이 읽을 오류 문장만 뽑는다(codex --json 은 {"message":...} 줄).
export function errText(tail = '') {
  const lines = String(tail).split('\n').filter(Boolean);
  for (const l of [...lines].reverse()) { try { const o = JSON.parse(l); const m = o.error?.message ?? o.message; if (typeof m === 'string') return m.slice(0, 300); } catch { /* 일반 줄 */ } }
  return lines.slice(-3).join(' | ').slice(0, 300);
}

export function childEnv(base = process.env) {
  const env = { ...base };
  for (const k of Object.keys(env)) if (STRIP_ENV.includes(k.toUpperCase())) delete env[k];
  return env;
}

// tasks.next.json 검증(순수 함수). 통과하면 정리된 일감 배열을 돌려준다.
export function validateNextTasks(json, existing, models) {
  const errors = [];
  const list = Array.isArray(json) ? json : json?.tasks;
  if (!Array.isArray(list) || !list.length) return { ok: false, errors: ['tasks 배열이 없거나 비어 있음'], tasks: [] };
  const roleKeys = Object.keys(models?.roles ?? {});
  const byProvider = Object.fromEntries(Object.entries(models?.roles ?? {}).map(([k, v]) => [v.provider, k]));
  const have = new Set(existing.map((t) => t.id));
  const batch = new Set();
  const out = [];
  for (const [i, raw] of list.entries()) {
    const w = `#${i + 1}${raw?.id ? ' ' + raw.id : ''}`;
    if (!raw || typeof raw !== 'object') { errors.push(`${w}: 객체가 아님`); continue; }
    const t = {};
    for (const k of TASK_FIELDS) if (raw[k] !== undefined) t[k] = raw[k];
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(t.id ?? '')) errors.push(`${w}: id 형식 오류(영문·숫자·._- 40자 이하)`);
    else if (have.has(t.id)) errors.push(`${w}: id '${t.id}' 가 이미 있음`);
    else if (batch.has(t.id)) errors.push(`${w}: id '${t.id}' 중복`);
    batch.add(t.id);
    if (!roleKeys.includes(t.role)) { if (byProvider[t.role]) t.role = byProvider[t.role]; else errors.push(`${w}: role '${t.role}' 없음(가능: ${roleKeys.join(', ')})`); }
    if (typeof t.title !== 'string' || !t.title.trim()) errors.push(`${w}: title 없음`);
    if (typeof t.body !== 'string' || !t.body.trim()) errors.push(`${w}: body 없음`);
    for (const k of ['refs', 'deps', 'checks']) if (t[k] !== undefined && !(Array.isArray(t[k]) && t[k].every((x) => typeof x === 'string'))) errors.push(`${w}: ${k} 는 문자열 배열이어야 함`);
    for (const c of t.checks ?? []) if (!ALL[c]) errors.push(`${w}: 알 수 없는 점검 '${c}'`);
    if (t.gate !== undefined && t.gate !== 'human') errors.push(`${w}: gate 는 'human' 만 허용`);
    t.deps ??= []; t.refs ??= []; t.checks ??= [];
    out.push(t);
  }
  const all = new Set([...have, ...batch]);
  for (const t of out) for (const d of t.deps) if (!all.has(d)) errors.push(`${t.id}: deps '${d}' 가 존재하지 않음`);
  const dep = new Map(); for (const t of out) if (!dep.has(t.id)) dep.set(t.id, t.deps);
  const visiting = new Set(), done = new Set();
  const dfs = (id, path) => {
    if (!dep.has(id) || done.has(id)) return;
    if (visiting.has(id)) { errors.push(`deps 순환: ${[...path, id].join(' -> ')}`); return; }
    visiting.add(id);
    for (const d of dep.get(id)) dfs(d, [...path, id]);
    visiting.delete(id); done.add(id);
  };
  for (const t of out) dfs(t.id, []);
  return { ok: errors.length === 0, errors: [...new Set(errors)], tasks: out };
}

export class Engine extends EventEmitter {
  constructor(root, opts = {}) {
    super();
    this.root = resolve(root);
    this.hdir = join(this.root, 'tools', 'harness');
    this.opts = opts;
    this.mode = 'idle'; // idle | running | paused | stopped
    this.jobs = new Map();
    this.results = [];
    this.logs = {};
    this.recent = [];
    this.lastChecks = {};
    this.lastGlobal = 0;
    this.dryBaseline = false;
    this.cfg = { ...DEFAULT_CONFIG };
    this.models = null; this.tasks = []; this.state = null;
    this._wake = null; this._tickBusy = false; this._loopP = null;
  }

  // ---------- 적재/저장 ----------
  async load() {
    this.cfg = { ...DEFAULT_CONFIG, ...(await readJson(join(this.hdir, 'config.json'), {})), ...(this.opts.config ?? {}) };
    this.models = (await readJson(join(this.root, 'tools', 'models.json'), null)) ?? (await readJson(APP_DEFAULT_MODELS, null));
    await this.reloadTasks();
    const st = (await readJson(join(this.hdir, 'state.json'), null)) ?? {};
    for (const k of ['tasks', 'roles', 'sessions']) st[k] ??= {};
    for (const k of ['outbox', 'wakes', 'decisionKeys', 'manual']) st[k] ??= [];
    this.state = st;
    this.usage = (st.usage ??= {});
    for (const t of this.tasks) this.state.tasks[t.id] ??= { status: 'todo', fixRounds: 0, history: [] };
    return this;
  }
  async reloadTasks() { this.tasks = (await readJson(join(this.hdir, 'tasks.json'), { tasks: [] })).tasks ?? []; }
  save() { return writeJson(join(this.hdir, 'state.json'), this.state); }
  roleName(r) { return this.models?.roles?.[r]?.name ?? r; }
  otherRole(role) { return Object.keys(this.models.roles).find((r) => r !== role); }
  roleByProvider(p) { return Object.keys(this.models.roles).find((r) => this.models.roles[r].provider === p) ?? Object.keys(this.models.roles)[0]; }
  get stopPath() { return join(this.root, this.cfg.stopFile); }
  get publishAllowed() { return exists(join(this.root, 'tools', 'PUBLISH_OK')); }
  get apiKeySet() { return !!process.env.ROBLOX_API_KEY; } // 값은 읽지 않고 설정 여부만 본다

  // ---------- 기록/이벤트 ----------
  async log(msg, extra = {}) {
    const line = `${iso()} ${msg}`;
    this.recent.push(line.slice(11, 19) + ' ' + msg);
    if (this.recent.length > 60) this.recent.shift();
    try { await appendLine(join(this.hdir, 'harness.log'), line); } catch { /* 기록 실패는 무시 */ }
    this.emit('log', { ts: Date.now(), msg, ...extra });
  }
  agentLine(role, taskId, line) {
    const buf = (this.logs[role] ??= []);
    buf.push({ ts: Date.now(), taskId, line });
    if (buf.length > 800) buf.splice(0, buf.length - 800);
    appendLine(join(this.hdir, 'agents', `${role}.log`), `${iso()} [${taskId ?? '-'}] ${line.replace(/\n/g, ' ⏎ ')}`).catch(() => {});
    this.emit('agent-line', { role, taskId, line, ts: Date.now() });
  }
  getAgentLog(role) { return this.logs[role] ?? []; }
  emitState() { this.emit('state', this.snapshot()); }
  async decision(key, text) {
    if (this.state.decisionKeys.includes(key)) return;
    this.state.decisionKeys.push(key);
    await appendLine(join(this.root, 'handoff', 'decisions_needed.md'), `- 대기 (앱 ${iso().slice(0, 16)}): ${text}`);
    await this.log(`결정 필요 기록: ${text}`);
  }

  snapshot() {
    const hourAgo = Date.now() - 3_600_000;
    const roles = {};
    for (const [k, v] of Object.entries(this.models?.roles ?? {})) {
      const rs = this.state?.roles?.[k] ?? {};
      const job = this.jobs.get(k);
      roles[k] = { key: k, name: v.name, provider: v.provider, busy: !!job, job: job ? { taskId: job.item.taskId, kind: job.item.kind, since: job.startedAt } : null,
        cooldownUntil: rs.cooldownUntil > Date.now() ? rs.cooldownUntil : 0, held: !!rs.held, errors: rs.errors ?? 0,
        command: v.command, model: v.model ?? '', effort: v.effort ?? '', strengths: v.strengths ?? '', usage: this.usage?.[k] ?? null };
    }
    const tasks = this.tasks.map((t) => {
      const s = this.state?.tasks?.[t.id] ?? {};
      return { id: t.id, role: t.role, model: this.roleName(t.role), title: t.title, status: s.status ?? 'todo', fixRounds: s.fixRounds ?? 0, reason: s.reason ?? '', deps: t.deps ?? [], gate: t.gate ?? null, gateKind: t.gateKind ?? null, doc: t.doc ?? null, stuck: this.stuck(t) };
    });
    return {
      tokenSaver: this.cfg.tokenSaver, mode: this.mode, liveops: this.state?.liveops ?? {}, headline: this.headline ?? '', root: this.root, tasks, roles,
      outbox: (this.state?.outbox ?? []).map((o) => ({ role: o.role, taskId: o.taskId, kind: o.kind })),
      wakes: (this.state?.wakes ?? []).filter((w) => w > hourAgo).length, maxWakes: this.cfg.maxWakesPerHour,
      checks: this.lastChecks, publishAllowed: this.publishAllowed, apiKeySet: this.apiKeySet, stopFile: exists(this.stopPath),
      recent: this.recent.slice(-30),
    };
  }

  // ---------- 제어 ----------
  kick() { if (this._wake) { const w = this._wake; this._wake = null; w(); } }
  _sleep(ms) { return new Promise((res) => { const t = setTimeout(() => { this._wake = null; res(); }, ms); this._wake = () => { clearTimeout(t); res(); }; }); }

  async lock() {
    const lock = join(this.hdir, 'engine.lock');
    const old = Number((await readText(lock, '')).trim());
    if (old && old !== process.pid) { let alive = false; try { process.kill(old, 0); alive = true; } catch { /* 죽은 pid */ } if (alive) throw new Error(`이미 실행 중인 엔진이 있습니다(pid ${old})`); }
    await writeAtomic(lock, String(process.pid));
  }
  async unlock() { await fs.rm(join(this.hdir, 'engine.lock'), { force: true }); }

  async start() {
    if (this.mode === 'running' || this.mode === 'paused') return;
    if (!this.state) await this.load();
    await this.lock();
    await fs.rm(this.stopPath, { force: true });
    this.mode = 'running';
    await this.log('엔진 시작');
    this.emitState();
    this._loopP = this._loop();
  }
  async _loop() {
    while (this.mode === 'running' || this.mode === 'paused') {
      try { await this.tick(); } catch (e) { await this.log(`엔진 오류: ${e.stack || e.message}`); }
      if (this.mode !== 'running' && this.mode !== 'paused') break;
      await this._sleep(Math.max(0.05, this.cfg.pollSeconds) * 1000);
    }
  }
  async pause() { if (this.mode !== 'running') return; this.mode = 'paused'; await this.log('일시정지(진행 중인 실행은 끝까지 두고 새 실행을 시작하지 않음)'); this.emitState(); }
  async resume() {
    for (const rs of Object.values(this.state?.roles ?? {})) rs.held = false;
    if (this.mode === 'paused') { this.mode = 'running'; await this.log('재개'); this.emitState(); this.kick(); return; }
    if (this.mode === 'stopped' || this.mode === 'idle') return this.start();
  }
  // 중지: STOP 파일을 만들고 실행 중인 모델 프로세스를 끈다. 끊긴 일감은 다음 시작 때 이어진다.
  async stop() {
    await writeAtomic(this.stopPath, iso() + '\n');
    this.killAll();
    this.mode = 'stopped';
    await this.log('중지(STOP 파일 생성)');
    this.kick();
    if (this._loopP) { await this._loopP; this._loopP = null; }
    for (let i = 0; i < 100 && this.jobs.size; i++) await new Promise((r) => setTimeout(r, 50));
    await this.processResults();
    if (this.state) await this.save();
    await this.unlock();
    this.emitState();
  }
  killAll() { for (const e of this.jobs.values()) { e.aborted = true; killTree(e.child); } }
  // 에이전트 하나만 중지: 실행 중이면 끄고, 재개 전까지 그 에이전트에는 새 실행을 주지 않는다.
  async stopAgent(role) {
    const rs = (this.state.roles[role] ??= { cooldownUntil: 0, errors: 0 });
    rs.held = true;
    const e = this.jobs.get(role);
    if (e) { e.aborted = true; killTree(e.child); }
    await this.log(`${this.roleName(role)} 중지(재개 전까지 새 실행 없음)`);
    this.emitState();
  }
  async approve(id) {
    const s = this.state.tasks[id];
    if (!s || s.status !== 'human') return false;
    await writeAtomic(join(this.hdir, 'approved', id), `${iso()} 앱에서 승인\n`);
    this.kick(); return true;
  }
  async retry(id) {
    const s = this.state.tasks[id];
    if (!s) return false;
    Object.assign(s, { status: 'todo', fixRounds: 0, history: [], reason: '', nudged: false });
    await fs.rm(join(this.root, 'handoff', 'done', `${id}.md`), { force: true });
    await fs.rm(join(this.root, 'handoff', 'review', `${id}.md`), { force: true });
    await this.log(`다시 시도 ${id}`); await this.save(); this.kick(); return true;
  }
  // 수동 지시: 에이전트가 쉬는 대로 그 에이전트에 한 번 실행으로 전달한다.
  async sendMessage(role, text) {
    if (!this.models.roles[role]) throw new Error(`알 수 없는 역할: ${role}`);
    if (!String(text ?? '').trim()) throw new Error('내용이 비어 있음');
    this.state.outbox.unshift({ role, taskId: null, kind: 'manual', text: String(text), at: Date.now() });
    await this.log(`수동 지시 접수 -> ${this.roleName(role)}: ${String(text).slice(0, 60)}`);
    await this.save(); this.kick(); this.emitState();
  }

  // ---------- 설정/모델 ----------
  async saveModels(obj) {
    const roles = Object.entries(obj?.roles ?? {});
    if (roles.length !== 2) throw new Error('역할은 정확히 2개(Claude, Codex)여야 합니다');
    for (const [k, v] of roles) {
      if (!['claude', 'codex'].includes(v.provider)) throw new Error(`${k}: provider 는 claude 또는 codex`);
      if (typeof v.command !== 'string' || !v.command.trim()) throw new Error(`${k}: command 가 비어 있음`);
      for (const f of ['args', 'optionalArgs', 'prefixArgs']) if (v[f] !== undefined && !(Array.isArray(v[f]) && v[f].every((x) => typeof x === 'string'))) throw new Error(`${k}: ${f} 는 문자열 배열`);
    }
    await writeJson(join(this.root, 'tools', 'models.json'), obj);
    this.models = obj;
    await this.log('models.json 저장'); this.emitState();
  }
  leanFor(item) {
    if (this.cfg.tokenSaver === 'off' || this.models.roles[item.role]?.provider !== 'claude') return false;
    return /^(I\d|W\d|R\d+A)/.test(item.taskId ?? '');
  }
  async setTokenSaver(mode) {
    if (!['off', 'on', 'max'].includes(mode)) throw new Error('모드는 off, on, max 중 하나');
    const f = join(this.hdir, 'config.json'); const cur = await readJson(f, {}); cur.tokenSaver = mode;
    await writeJson(f, cur); this.cfg.tokenSaver = mode;
    await this.log(`토큰 절약 모드: ${mode}`); this.emitState(); return true;
  }

  checkNames() { return exists(join(this.root, 'tools', 'ledger.json')) ? Object.keys(ALL) : GENERIC_CHECKS; }

  // ---------- 사용량 ----------
  noteUsage(role, u) {
    const x = (this.usage[role] ??= { tokensIn: 0, tokensOut: 0, tokensTotal: 0, cost: 0, runs: 0 });
    if (u.rate) { const w = u.rate.unifiedWindows ?? {}; x.rate = { five_hour: w.five_hour ?? null, seven_day: w.seven_day ?? null, status: u.rate.status, at: Date.now() }; }
    if (u.result) {
      const us = u.result.usage ?? {};
      x.tokensIn += (us.input_tokens ?? 0) + (us.cache_creation_input_tokens ?? 0) + (us.cache_read_input_tokens ?? 0); x.tokensOut += us.output_tokens ?? 0;
      x.cost += u.result.total_cost_usd ?? 0; x.runs++; x.model = Object.keys(u.result.modelUsage ?? {})[0] ?? x.model; x.lastAt = Date.now();
    }
    if (u.tokens) { x.tokensTotal += u.tokens; x.runs++; x.lastAt = Date.now(); }
    this.save().catch(() => {}); this.emitState();
  }
  // Codex 는 세션 기록(~/.codex/sessions)의 token_count 이벤트에 5시간·주간 사용률이 남는다. 가장 최근 기록에서 읽는다.
  async refreshUsage() {
    const role = this.roleByProvider('codex'); if (!role || !this.usage) return;
    const base = join(homedir(), '.codex', 'sessions');
    // 한도에 걸린 호출의 기록에는 사용률이 비어 있다(primary:null). 값이 있는 기록이 나올 때까지 최신순으로 최대 10개를 본다.
    const files = [];
    const walkNew = async (dir, depth) => {
      let names; try { names = (await fs.readdir(dir)).sort().reverse(); } catch { return; }
      for (const n of names) {
        if (files.length >= 10) return;
        const p = join(dir, n);
        if (depth === 3) { if (n.endsWith('.jsonl')) files.push(p); } else await walkNew(p, depth + 1);
      }
    };
    await walkNew(base, 0);
    for (const file of files) {
      const st = await fs.stat(file); const size = Math.min(st.size, 400_000);
      const fh = await fs.open(file, 'r'); const buf = Buffer.alloc(size); await fh.read(buf, 0, size, st.size - size); await fh.close();
      for (const l of buf.toString('utf8').split('\n').reverse()) {
        if (!l.includes('"rate_limits"')) continue;
        let o; try { o = JSON.parse(l); } catch { continue; }
        const rl = o.payload?.rate_limits; if (!rl?.primary) continue;
      const w = (q) => (q && q.resets_at * 1000 > Date.now() ? { utilization: q.used_percent / 100, resetsAt: q.resets_at } : null);
      const x = (this.usage[role] ??= { tokensIn: 0, tokensOut: 0, tokensTotal: 0, cost: 0, runs: 0 });
      const next = { five_hour: w(rl.primary), seven_day: w(rl.secondary), status: 'allowed', at: st.mtimeMs };
      if (JSON.stringify([x.rate?.five_hour, x.rate?.seven_day]) !== JSON.stringify([next.five_hour, next.seven_day])) { x.rate = next; this.emitState(); }
        return;
      }
    }
  }

  // 모델 목록: codex 는 `codex debug models`(실제 카탈로그), claude 는 알려진 별칭·ID.
  async modelCatalog() {
    if (this._catalog) return this._catalog;
    const claude = { models: ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'fable', 'opus', 'sonnet', 'haiku'].map((slug) => ({ slug, name: slug })), efforts: ['low', 'medium', 'high', 'xhigh', 'max'] };
    let codex = { models: [], efforts: ['low', 'medium', 'high', 'xhigh'] };
    try {
      const out = await new Promise((res, rej) => {
        const c = spawn(this.models.roles[this.roleByProvider('codex')]?.command ?? 'codex', ['debug', 'models'], { shell: process.platform === 'win32', windowsHide: true });
        let b = ''; c.stdout.on('data', (d) => { b += d; }); c.on('error', rej); c.on('close', () => res(b));
        setTimeout(() => { killTree(c); rej(new Error('시간 초과')); }, 20000);
      });
      const j = JSON.parse(out);
      const list = (j.models ?? []).filter((m) => m.visibility === 'list');
      codex = { models: list.map((m) => ({ slug: m.slug, name: m.display_name ?? m.slug, efforts: (m.supported_reasoning_levels ?? []).map((x) => x.effort), def: m.default_reasoning_level })), efforts: codex.efforts };
    } catch { /* 목록을 못 읽으면 직접 입력만 가능 */ }
    this._catalog = { claude, codex };
    return this._catalog;
  }

  // 연결 시험: 임시 폴더에서 한 단어 답을 받아 본다(프로젝트 파일을 건드리지 않음).
  async testModel(role) {
    const r0 = this.models.roles[role];
    if (!r0) throw new Error(`알 수 없는 역할: ${role}`);
    const cwd = join(tmpdir(), 'mapapp-conn'); await fs.mkdir(cwd, { recursive: true });
    const lines = []; const t = Date.now();
    const r = await runAgent({ role: r0, cwd, onUsage: (u) => this.noteUsage(role, u), prompt: '도구를 쓰지 말고 정확히 한 단어 OK 만 답하세요.', env: childEnv(), timeoutMs: 120_000, onLine: (l) => lines.push(l) });
    const reply = lines.filter((l) => /OK/.test(l) && !l.includes('도구를')).pop() ?? '';
    return { ok: r.code === 0 && /OK/.test(reply), ms: Date.now() - t, limit: r.limit, reply: reply.slice(0, 80), detail: r.code === 0 ? '' : errText(r.tail) };
  }
  async runChecksNow(names) {
    const r = await runChecks(this, names?.length ? names : Object.keys(ALL));
    Object.assign(this.lastChecks, r);
    await writeStatus(this, this.headline ?? ''); this.emitState();
    return r;
  }

  // ---------- 지시문/프롬프트 ----------
  briefText(t) {
    const author = this.models.roles[t.role];
    const rev = this.models.roles[this.otherRole(t.role)];
    const L = [];
    L.push(`# 일감 ${t.id} — ${t.title}  (담당: ${author.name})`);
    L.push('', exists(join(this.root, 'tools', 'ledger.json'))
      ? `먼저 지시 장부 tools/ledger.json 의 D1~D9 를 지킨다(옛 BetaMap 금지, 6인 기준 크기, 화면 점유 금지 등). studio/BetaMap.rbxlx 는 읽기·복사·수정 금지. 사용자에게 되묻지 말고 스스로 결정한다.`
      : '이 프로젝트에는 지시 장부가 없다(새 프로젝트). 기획서(docs/dossier/)가 기준이다. 화면·마우스·키보드 조작 금지, API 키를 파일에 쓰지 않는다. 사용자에게 되묻지 말고 스스로 결정한다.');
    if (t.refs?.length) L.push('', '기준 문서: ' + t.refs.join(', '));
    L.push('', '## 할 일', t.body);
    if (t.acceptance) L.push('', '## 완료 조건', t.acceptance);
    if (t.checks?.length) L.push('', `자동 점검: ${t.checks.join(', ')} 가 통과해야 한다(앱이 완료 후 직접 실행).`);
    if (t.gate === 'human' || t.publish) L.push('', '## 게시 규칙', `기본은 저장만 한다. 실제 게시는 tools/PUBLISH_OK 파일이 있을 때만(현재 ${this.publishAllowed ? '있음' : '없음'}). API 키는 환경변수 ROBLOX_API_KEY 로만 읽고(현재 ${this.apiKeySet ? '설정됨' : '미설정'}) 파일·로그에 쓰지 않는다.`);
    L.push('', '## 끝내는 법', `handoff/done/${t.id}.md 를 만든다. 첫 줄 '완료', 이어서 5줄 이내 요약과 바뀐 파일 목록. 막히면 첫 줄 '막힘: 이유'.`);
    for (const h of this.state.tasks[t.id]?.history ?? []) {
      if (h.kind === 'review') L.push('', `## 검토 요청 (검토 담당: ${rev.name})`, `handoff/done/${t.id}.md 의 바뀐 파일만 읽고 기획·계약·지시 장부와 맞는지 본다. 결과는 handoff/review/${t.id}.md 첫 줄에 '통과' 또는 '수정요청: 이유'. 수정요청은 일감당 ${this.cfg.maxFixRounds}회까지.`);
      else if (h.kind === 'fix') L.push('', `## 수정 요청 ${h.n}/${this.cfg.maxFixRounds} (${h.source})`, h.reason, `반영 후 handoff/done/${t.id}.md 를 다시 만든다(첫 줄 '완료').`);
    }
    return L.join('\n') + '\n';
  }
  async writeBrief(t) { const text = this.briefText(t); await writeAtomic(join(this.root, 'handoff', 'briefs', `${t.id}.md`), text); return text; }

  async buildPrompt(item) {
    const name = this.roleName(item.role);
    const saver = SAVER_TEXT[this.cfg.tokenSaver];
    const head = `[JOB kind=${item.kind} task=${item.taskId ?? '-'} role=${item.role}]\n당신은 ${name} 입니다. 작업 폴더: ${this.root}\n화면·마우스·키보드 조작 금지. API 키를 파일에 쓰지 않는다.\n${saver ? saver + '\n' : ''}`;
    if (item.kind === 'manual') return `${head}\n사용자의 수동 지시입니다. 수행하고 결과를 간단히 답하세요.\n\n${item.text}\n`;
    const t = this.tasks.find((x) => x.id === item.taskId);
    const studio = item.role === 'studio' || /Studio/i.test(t?.title ?? '') ? '\nStudio 검증 규칙: 열린 place 가 검증 대상이고 내용이 디스크 파일과 같으면 닫지 말고 그대로 Play 한다. 이 프로젝트의 생성 스크립트가 만든 place 를 다시 열어야 하면 close_place 전에 save_place 로 저장 창을 피하고, 생성 스크립트를 다시 실행해 파일을 되돌린 뒤 연다. 사용자가 만든 place 는 저장하지 말고 막힘으로 보고한다.\n' : '';
    const brief = t ? this.briefText(t) : '';
    const act = {
      start: `아래 지시문을 수행하고 끝나면 handoff/done/${item.taskId}.md 를 만든다.`,
      fix: `아래 지시문의 '수정 요청'을 반영하고 handoff/done/${item.taskId}.md 를 다시 작성한다.`,
      review: `아래 지시문의 '검토 요청'을 수행하고 결과를 handoff/review/${item.taskId}.md 로 남긴다.`,
      nudge: `이전 실행에서 완료 파일이 없었다. 진행 상황을 handoff/done/${item.taskId}.md 에 적는다(끝났으면 첫 줄 '완료', 막혔으면 '막힘: 이유').`,
    }[item.kind];
    return `${head}${studio}${act}\n\n--- 지시문 ---\n${brief}`;
  }

  // ---------- 전송 큐(outbox) -> 직접 실행 ----------
  enqueue(role, taskId, kind) {
    if (this.state.outbox.some((o) => o.role === role && o.taskId === taskId && o.kind === kind)) return;
    this.state.outbox.push({ role, taskId, kind, at: Date.now() });
  }
  pendingFor(id) {
    return this.state.outbox.some((o) => o.taskId === id) || [...this.jobs.values()].some((j) => j.item.taskId === id) || this.results.some((r) => r.item.taskId === id);
  }
  expectedFile(item) {
    if (!item.taskId) return null;
    return join(this.root, 'handoff', item.kind === 'review' ? 'review' : 'done', `${item.taskId}.md`);
  }

  async dispatch() {
    const { state, cfg } = this;
    const hourAgo = Date.now() - 3_600_000;
    state.wakes = state.wakes.filter((w) => w > hourAgo);
    const keep = [];
    for (const item of state.outbox) {
      const rs = (state.roles[item.role] ??= { cooldownUntil: 0, errors: 0 });
      if (this.mode === 'paused' || rs.held || this.jobs.has(item.role) || rs.cooldownUntil > Date.now() || state.wakes.length >= cfg.maxWakesPerHour) { keep.push(item); continue; }
      state.wakes.push(Date.now());
      this.startJob(item);
    }
    state.outbox = keep;
  }
  startJob(item) {
    const base = this.models.roles[item.role];
    const role = this.leanFor(item) ? { ...base, extraArgs: [...(base.extraArgs ?? []), ...LEAN_FLAGS] } : base;
    const entry = { item, child: null, startedAt: Date.now(), aborted: false };
    this.jobs.set(item.role, entry);
    this.log(`실행 ${this.roleName(item.role)} ${item.kind}${item.taskId ? ' ' + item.taskId : ''}`, { role: item.role });
    this.emitState();
    (async () => {
      let r;
      try {
        const prompt = await this.buildPrompt(item);
        r = await runAgent({ role, cwd: this.root, prompt, env: childEnv(), timeoutMs: this.cfg.taskTimeoutMinutes * 60_000, onLine: (l) => this.agentLine(item.role, item.taskId, l), onUsage: (u) => this.noteUsage(item.role, u), onSpawn: (c) => { entry.child = c; if (entry.aborted) killTree(c); } });
      } catch (e) { r = { code: -1, tail: `실행 오류: ${e.message}`, limit: false }; }
      this.results.push({ item, r, aborted: entry.aborted });
      this.jobs.delete(item.role);
      this.kick();
    })();
  }

  async processResults() {
    const list = this.results.splice(0);
    for (const { item, r, aborted } of list) {
      const rs = (this.state.roles[item.role] ??= { cooldownUntil: 0, errors: 0 });
      const s = item.taskId ? this.state.tasks[item.taskId] : null;
      const name = this.roleName(item.role);
      if (aborted) { await this.log(`${name} 실행이 중단됨(${item.kind} ${item.taskId ?? ''})`); if (item.kind !== 'manual') this.state.outbox.unshift({ ...item }); continue; }
      const f = this.expectedFile(item);
      const hasFile = f && exists(f);
      if (r.code !== 0 && !hasFile) {
        rs.errors = (rs.errors ?? 0) + 1;
        const mins = r.limit ? this.cfg.limitCooldownMinutes : Math.min(30, this.cfg.errorBackoffMinutes * 2 ** (rs.errors - 1));
        rs.cooldownUntil = Date.now() + mins * 60_000;
        await this.log(`${name} 실행 실패: ${r.limit ? '[한도] ' : ''}코드 ${r.code} ${(r.tail ?? '').split('\n').pop().slice(0, 120)} -> ${mins}분 대기`);
        if (item.kind === 'manual') continue;
        if (rs.errors >= 4 && !r.limit) { if (s) await this.block(this.tasks.find((t) => t.id === item.taskId), s, `${name} 실행이 ${rs.errors}회 연속 실패`); continue; }
        this.state.outbox.unshift({ ...item });
        continue;
      }
      rs.errors = 0;
      if (item.kind === 'manual') { await this.log(`${name} 수동 지시 처리 끝`); continue; }
      if (!hasFile && s && ['running', 'reviewing'].includes(s.status)) {
        const t = this.tasks.find((x) => x.id === item.taskId);
        if (!s.nudged) { s.nudged = true; this.enqueue(item.role, item.taskId, item.kind === 'review' ? 'review' : 'nudge'); await this.log(`${item.taskId}: 실행이 끝났지만 ${item.kind === 'review' ? '검토' : '완료'} 파일이 없어 재요청`); }
        else await this.block(t, s, `${item.kind === 'review' ? '검토' : '완료'} 파일을 두 번 요청했지만 만들어지지 않음`);
      }
    }
  }

  // ---------- 상태 전이 ----------
  async block(t, s, reason) {
    if ((s.autoRetried ?? 0) < this.cfg.autoRetries) {
      s.autoRetried = (s.autoRetried ?? 0) + 1;
      await this.log(`자동 재시도 ${t.id} ${s.autoRetried}/${this.cfg.autoRetries}: ${reason.slice(0, 120)}`);
      await this.retry(t.id); return;
    }
    s.status = 'blocked'; s.reason = reason; await this.decision(`blocked-${t.id}`, `${t.id} ${t.title}: ${reason}`); }
  async startTask(t) {
    const s = this.state.tasks[t.id];
    s.status = 'running'; s.startedAt = Date.now(); s.nudged = false; s.history ??= [];
    await fs.rm(join(this.root, 'handoff', 'done', `${t.id}.md`), { force: true });
    await this.writeBrief(t);
    this.enqueue(t.role, t.id, 'start');
    await this.log(`일감 시작 ${t.id} (${this.roleName(t.role)})`);
  }
  async requestFix(t, s, source, reason) {
    s.fixRounds = (s.fixRounds ?? 0) + 1;
    if (s.fixRounds > this.cfg.maxFixRounds) return this.block(t, s, `수정 ${this.cfg.maxFixRounds}회 초과: ${reason.slice(0, 200)}`);
    s.history.push({ kind: 'fix', n: s.fixRounds, source, reason });
    s.status = 'running'; s.startedAt = Date.now(); s.nudged = false;
    await fs.rm(join(this.root, 'handoff', 'done', `${t.id}.md`), { force: true });
    await fs.rm(join(this.root, 'handoff', 'review', `${t.id}.md`), { force: true });
    await this.writeBrief(t);
    this.enqueue(t.role, t.id, 'fix');
    await this.log(`수정 요청 ${t.id} ${s.fixRounds}/${this.cfg.maxFixRounds} (${source})`);
  }

  async onRunning(t, s) {
    if (this.pendingFor(t.id)) return;
    const doneFile = join(this.root, 'handoff', 'done', `${t.id}.md`);
    if (!exists(doneFile)) { // 비정상 종료 뒤 재시작 등: 다시 실행시킨다
      await this.writeBrief(t);
      this.enqueue(t.role, t.id, (s.history ?? []).some((h) => h.kind === 'fix') ? 'fix' : 'start');
      return;
    }
    const first = await firstLine(doneFile);
    if (first.startsWith('막힘')) return this.block(t, s, first);
    if (!first.startsWith('완료')) { if (!s.warnedFormat) { s.warnedFormat = true; await this.log(`${t.id}: done 파일 첫 줄이 '완료'/'막힘'이 아님: ${first.slice(0, 40)}`); } return; }
    const results = await runChecks(this, t.checks ?? []);
    Object.assign(this.lastChecks, results);
    const failed = Object.entries(results).filter(([, v]) => !v.ok);
    if (failed.length) return this.requestFix(t, s, '자동 점검', '자동 점검 실패:\n' + failed.map(([k, v]) => `- ${k}: ${v.details.slice(0, 8).join(' | ')}`).join('\n'));
    if (t.hook === 'mergeTasks') {
      const m = await this.mergeNextTasks();
      if (!m.ok) return this.requestFix(t, s, 'tasks.next.json 검증', 'tasks.next.json 검증 실패:\n' + m.errors.map((e) => `- ${e}`).join('\n'));
      await this.log(`일감 ${m.added.length}개 병합: ${m.added.join(', ')}`);
    }
    if (t.review === false) { s.status = 'passed'; await this.log(`통과 ${t.id} (검토 없음)`); return; }
    s.status = 'reviewing'; s.startedAt = Date.now(); s.nudged = false;
    s.history.push({ kind: 'review' });
    await fs.rm(join(this.root, 'handoff', 'review', `${t.id}.md`), { force: true });
    await this.writeBrief(t);
    this.enqueue(this.otherRole(t.role), t.id, 'review');
    await this.log(`점검 통과, 검토 요청 ${t.id} -> ${this.roleName(this.otherRole(t.role))}`);
  }
  async onReviewing(t, s) {
    if (this.pendingFor(t.id)) return;
    const reviewFile = join(this.root, 'handoff', 'review', `${t.id}.md`);
    if (!exists(reviewFile)) { this.enqueue(this.otherRole(t.role), t.id, 'review'); return; }
    const first = await firstLine(reviewFile);
    if (first.startsWith('통과')) { s.status = 'passed'; await this.log(`통과 ${t.id} (검토 통과)`); return; }
    if (first.startsWith('수정요청')) return this.requestFix(t, s, '교차 검토', first.replace(/^수정요청[:：]?\s*/, '') || '(이유 없음)');
    if (!s.warnedReview) { s.warnedReview = true; await this.log(`${t.id}: review 파일 첫 줄이 '통과'/'수정요청'이 아님`); }
  }

  busy(role) {
    return this.tasks.some((t) => {
      const s = this.state.tasks[t.id];
      return (t.role === role && s.status === 'running') || (s.status === 'reviewing' && this.otherRole(t.role) === role);
    });
  }
  depsPassed(t) { return (t.deps ?? []).every((d) => this.state.tasks[d]?.status === 'passed'); }
  stuck(t, seen = new Set()) {
    if (!this.state || seen.has(t.id)) return false;
    seen.add(t.id);
    if (this.state.tasks[t.id]?.status !== 'todo') return false;
    return (t.deps ?? []).some((d) => {
      const st = this.state.tasks[d]?.status;
      if (st === 'blocked' || st === 'human') return true;
      const dt = this.tasks.find((x) => x.id === d);
      return !dt || (st === 'todo' && this.stuck(dt, seen));
    });
  }

  // ---------- 틱 ----------
  async tick() {
    if (this._tickBusy) return 'busy';
    this._tickBusy = true;
    try { return await this._tick(); } finally { this._tickBusy = false; }
  }
  async _tick() {
    const { state } = this;
    await this.reloadTasks();
    for (const t of this.tasks) state.tasks[t.id] ??= { status: 'todo', fixRounds: 0, history: [] };
    if (exists(this.stopPath)) {
      if (this.jobs.size) this.killAll();
      await this.processResults();
      this.headline = '중지됨(STOP 파일)';
      await writeStatus(this, this.headline); await this.save(); this.emitState();
      return 'stopped';
    }
    await this.processResults();
    for (const t of this.tasks) {
      const s = state.tasks[t.id];
      if (s.status === 'running') await this.onRunning(t, s);
      else if (s.status === 'reviewing') await this.onReviewing(t, s);
      else if (s.status === 'human' && exists(join(this.hdir, 'approved', t.id))) { s.status = 'passed'; await this.log(`사람 승인 ${t.id}`); }
    }
    const lv = state.liveops;
    if (this.mode === 'running' && lv?.enabled && Date.now() - (lv.lastWeekly ?? 0) >= 7 * 86_400_000) await this.submitWeeklyReview();
    if (this.mode !== 'paused') {
      for (const role of Object.keys(this.models.roles)) {
        if (this.busy(role)) continue;
        for (const t of this.tasks) {
          const s = state.tasks[t.id];
          if (t.role !== role || s.status !== 'todo' || !this.depsPassed(t)) continue;
          if (t.gate === 'human') { s.status = 'human'; s.reason = t.gateReason ?? '사람 확인 필요'; await this.decision(`gate-${t.id}`, `${t.id} ${t.title}: ${s.reason}`); continue; }
          await this.startTask(t);
          break;
        }
      }
    }
    await this.dispatch();
    if (Date.now() - this.lastGlobal > this.cfg.globalCheckMinutes * 60_000) {
      this.lastGlobal = Date.now();
      Object.assign(this.lastChecks, await runChecks(this, Object.keys(ALL)));
    }
    const active = this.jobs.size > 0 || state.outbox.length > 0 || this.tasks.some((t) => {
      const st = state.tasks[t.id].status;
      return st === 'running' || st === 'reviewing' || (st === 'todo' && !this.stuck(t));
    });
    const allPassed = this.tasks.every((t) => state.tasks[t.id].status === 'passed');
    this.headline = this.mode === 'paused' ? '일시정지' : allPassed ? '모든 일감 통과' : active ? '진행 중' : '사람 확인 대기';
    await writeStatus(this, this.headline);
    await this.save();
    this.emitState();
    return active ? 'active' : 'idle';
  }

  // 헤드리스 실행(시험·명령줄): 더 할 일이 없을 때까지 틱을 돈다.
  async runUntilIdle({ maxTicks = 5000 } = {}) {
    if (!this.state) await this.load();
    if (this.mode === 'idle' || this.mode === 'stopped') this.mode = 'running';
    for (let n = 0; n < maxTicks; n++) {
      const r = await this.tick();
      if (r === 'stopped' || r === 'idle') return r;
      await this._sleep(Math.max(0.02, this.cfg.pollSeconds) * 1000);
    }
    return 'maxTicks';
  }

  // ---------- tasks.next.json 병합 ----------
  async mergeNextTasks() {
    const p = join(this.hdir, 'tasks.next.json');
    const text = await readText(p, '');
    if (!text.trim()) return { ok: false, errors: ['tools/harness/tasks.next.json 이 없거나 비어 있음'] };
    let json;
    try { json = JSON.parse(text); } catch (e) { return { ok: false, errors: [`JSON 문법 오류: ${e.message}`] }; }
    await this.reloadTasks();
    const v = validateNextTasks(json, this.tasks, this.models);
    if (!v.ok) return { ok: false, errors: v.errors };
    const cur = await readJson(join(this.hdir, 'tasks.json'), { tasks: [] });
    cur.tasks = [...(cur.tasks ?? []), ...v.tasks];
    await writeJson(join(this.hdir, 'tasks.json'), cur);
    await fs.rename(p, join(this.hdir, `tasks.merged.${Date.now()}.json`));
    await this.reloadTasks();
    for (const t of v.tasks) this.state.tasks[t.id] ??= { status: 'todo', fixRounds: 0, history: [] };
    return { ok: true, added: v.tasks.map((t) => t.id) };
  }

  async addTasks(list) {
    const cur = await readJson(join(this.hdir, 'tasks.json'), { tasks: [] });
    cur.tasks = [...(cur.tasks ?? []), ...list];
    await writeJson(join(this.hdir, 'tasks.json'), cur);
    await this.reloadTasks();
    for (const t of list) this.state.tasks[t.id] ??= { status: 'todo', fixRounds: 0, history: [] };
    await this.save(); this.kick(); this.emitState();
  }

  // ---------- 기획서 접수 ----------
  async submitPlan({ title = '기획서', text, filePath } = {}) {
    let body = text;
    if (filePath) body = await readText(isAbsolute(filePath) ? filePath : join(this.root, filePath), '');
    if (!String(body ?? '').trim()) throw new Error('기획서 내용이 비어 있음');
    const input = join(this.root, 'docs', 'INPUT.md');
    if (exists(input)) await fs.copyFile(input, join(this.root, 'docs', `INPUT.${Date.now()}.md`));
    await writeAtomic(input, `# ${title}\n\n${body}\n`);
    const ids = new Set(this.tasks.map((t) => t.id));
    let n = 1; while (ids.has(n > 1 ? `P1-${n}` : 'P1')) n++;
    const sfx = n > 1 ? `-${n}` : '';
    const [p1, p2, p3] = [`P1${sfx}`, `P2${sfx}`, `P3${sfx}`];
    const prevP3 = n > 1 ? [n === 2 ? 'P3' : `P3-${n - 1}`] : [];
    const planner = this.roleByProvider('claude'), critic = this.roleByProvider('codex');
    const strengths = Object.entries(this.models.roles).map(([k, v]) => `- role '${k}' (${v.name}): ${v.strengths ?? ''}`).join('\n');
    const mk = (o) => ({ refs: [], checks: [], ...o });
    const tasks = [
      mk({ id: p1, role: planner, title: `기획 완성: ${title}`, deps: prevP3, refs: ['docs/INPUT.md', 'docs/MASTER_PLAN.md', 'tools/ledger.json', 'tools/planning_axes.json', 'CONTRACT.md'], checks: this.cfg.planChecks,
        body: `docs/INPUT.md 의 기획서를 읽고 기획을 완성한다. docs/PLAN.md 와 CONTRACT.md 를 만들거나 갱신하고, tools/planning_axes.json 의 모든 축이 source 문서에 결정으로 있게 한다(빈 축은 스스로 정하고 [가설] 표시). 사용자에게 되묻지 않는다. 옛 프로젝트 자산은 가져오지 않는다.`,
        acceptance: '기획 완결성 점검 통과. done 파일에 [가설]로 둔 항목 목록.' }),
      mk({ id: p2, role: critic, title: `교차 비판: ${title}`, deps: [p1], review: false, refs: ['docs/INPUT.md', 'docs/PLAN.md', 'CONTRACT.md'],
        body: `${p1} 가 만든 docs/PLAN.md 와 CONTRACT.md 를 원본 기획서와 대조해 비판한다. 구현 불가·모순·누락·수치 불일치를 docs/CRITIQUE.md 에 항목별로 쓰고, 합의 가능한 수정은 PLAN.md/CONTRACT.md 에 직접 반영한다([수정반영] 표시). 항목당 수정 ${this.cfg.maxFixRounds}회까지.`,
        acceptance: 'docs/CRITIQUE.md 가 있고 반영한 수정과 남긴 쟁점이 구분되어 있음.' }),
      mk({ id: p3, role: planner, title: `역할 분담: ${title}`, deps: [p2], review: false, hook: 'mergeTasks', checks: ['models_two_only'], refs: ['docs/PLAN.md', 'docs/CRITIQUE.md', 'CONTRACT.md', 'tools/models.json'],
        body: `확정된 기획을 구현 일감으로 나눠 tools/harness/tasks.next.json 에 쓴다. 형식: {"tasks":[{"id","role","title","body","refs":[],"deps":[],"acceptance","checks":[],"review":true,"gate":"human","gateReason","gateKind"}]}.\n- id 는 영문·숫자·._- (기존 id 와 겹치지 않게, 예: T${sfx}-01).\n- role 은 아래 키 중에서 강점에 맞게 배정한다:\n${strengths}\n- checks 는 다음 중에서만: ${Object.keys(ALL).join(', ')}\n- 사람 관문은 맨 마지막 '출시 승인' 일감 하나만 만든다(gate:"human", gateKind: publish). gateReason 에 사람이 할 일(가격·상품 생성, 연령등급 설문, 게시)을 모두 적는다. 다른 일감은 사람을 기다리지 않게 하고, 정해지지 않은 가격은 초안 값으로 둔다.\n- deps 는 존재하는 id 만, 순환 금지. 앱이 형식을 검증해 틀리면 수정 요청을 보낸다.`,
        acceptance: 'tasks.next.json 이 검증을 통과해 tasks.json 에 병합됨.' }),
    ];
    await this.addTasks(tasks);
    await this.log(`기획서 접수: ${title} -> ${tasks.map((t) => t.id).join(', ')}`);
    return { ids: tasks.map((t) => t.id) };
  }

  // ---------- 아이디어 접수: 한 줄 아이디어 -> 부서별 기획 -> 교차 비판 -> 최종 기획서 -> 사람 승인 -> 구현 일감 ----------
  async submitIdea({ idea } = {}) {
    idea = String(idea ?? '').trim();
    if (!idea) throw new Error('아이디어가 비어 있음');
    const ids = new Set(this.tasks.map((t) => t.id));
    let n = 1; while (ids.has(n > 1 ? `I1-${n}` : 'I1')) n++;
    const sfx = n > 1 ? `-${n}` : '';
    const I = (k) => `I${k}${sfx}`;
    const dir = `docs/dossier/${n > 1 ? `I-${n}` : 'I'}`;
    await writeAtomic(join(this.root, dir, 'IDEA.md'), `# 사용자 아이디어\n\n${idea}\n`);
    await writeAtomic(join(this.root, 'src', 'Metrics.server.lua'), await readText(fileURLToPath(new URL('../templates/Metrics.server.lua', import.meta.url)), ''));
    const A = this.roleByProvider('claude'), B = this.roleByProvider('codex');
    const strengths = Object.entries(this.models.roles).map(([k, v]) => `- role '${k}' (${v.name}): ${v.strengths ?? ''}`).join('\n');
    const mk = (o) => ({ refs: [`${dir}/IDEA.md`], checks: [], review: false, ...o });
    const common = '사용자에게 되묻지 말고 빈 항목은 스스로 정하고 [가설] 표시한다. 한 문서는 A4 2쪽 이내로 짧고 구체적으로(수치 포함). 창의적이고 차별점이 분명해야 한다.';
    const docs = (...ns) => ns.map((f) => `${dir}/${f}`);
    const tasks = [
      mk({ id: I(1), role: A, title: '총괄 기획·게임플레이', body: `${dir}/IDEA.md 의 아이디어를 바탕으로 ${dir}/01_concept.md 를 쓴다: 한 줄 컨셉, 타깃 유저, 핵심 재미 루프, 한 판 길이, 승리·실패 조건, 차별점 3가지, 레퍼런스와 다른 점. ${common}`, acceptance: `${dir}/01_concept.md 존재` }),
      mk({ id: I(2), role: A, title: '맵·레벨 디자인', deps: [I(1)], refs: docs('IDEA.md', '01_concept.md'), body: `${dir}/02_map.md 를 쓴다: 맵 구성(구역·난이도 곡선·체크포인트·길이), 테마와 분위기, 인원 규모에 맞는 크기, 구현할 때 필요한 이름 규칙·배치 목록. ${common}`, acceptance: `${dir}/02_map.md 존재` }),
      mk({ id: I(3), role: A, title: '아트·UI·사운드 방향', deps: [I(1)], refs: docs('IDEA.md', '01_concept.md'), body: `${dir}/03_art_ui.md 를 쓴다: 비주얼 스타일, 색·조명 방향, 필요한 UI 화면 목록, 사운드·연출 방향, 모바일 가독성. ${common}`, acceptance: `${dir}/03_art_ui.md 존재` }),
      mk({ id: I(4), role: B, title: 'BM·경제·성장', deps: [I(1)], refs: docs('IDEA.md', '01_concept.md'), body: `${dir}/04_bm.md 를 쓴다: 수익 모델(외형 중심, 성능 판매 금지, 유료 랜덤 요소 금지), 인게임 재화와 보상 표, 성장·재방문 장치, 상품 후보와 가격 초안, 시즌·이벤트 계획. 가격 확정은 사람 관문이므로 초안으로만 쓴다. \'수익성\' 절을 반드시 둔다: 유저가 살 이유, 가정(일 접속자·구매율)을 밝힌 월 예상 Robux(낮음·보통 두 경우), 이 가정이 틀릴 위험. ${common}`, acceptance: `${dir}/04_bm.md 존재` }),
      mk({ id: I(5), role: B, title: '안전·정책·성능·구현 가능성', deps: [I(1)], refs: docs('IDEA.md', '01_concept.md'), body: `${dir}/05_safety_tech.md 를 쓴다: 연령·콘텐츠 설문에서 문제될 요소, 플랫폼 정책 위험, 모바일 성능 예산(파트·광원·파티클), 서버·저장 구조, 구현 난이도 높은 부분과 대안. ${common}`, acceptance: `${dir}/05_safety_tech.md 존재` }),
      mk({ id: I(6), role: B, title: '교차 비판 A (컨셉·맵·아트)', deps: [I(2), I(3)], refs: docs('IDEA.md', '01_concept.md', '02_map.md', '03_art_ui.md'), body: `Claude 가 쓴 01~03 문서를 비판한다. 구현 불가·모순·밋밋함·수치 불일치를 ${dir}/CRITIQUE_A.md 에 항목별로 쓰고, 합의 가능한 수정은 원문에 직접 반영한다([수정반영] 표시). 항목당 수정 ${this.cfg.maxFixRounds}회까지.`, acceptance: `${dir}/CRITIQUE_A.md 에 반영한 수정과 남긴 쟁점이 구분됨` }),
      mk({ id: I(7), role: A, title: '교차 비판 B (BM·안전·기술)', deps: [I(4), I(5)], refs: docs('IDEA.md', '01_concept.md', '04_bm.md', '05_safety_tech.md'), body: `Codex 가 쓴 04~05 문서를 비판한다. 수익 윤리(성능 판매·유료 랜덤)·정책 위험·구현 불가를 ${dir}/CRITIQUE_B.md 에 항목별로 쓰고, 합의 가능한 수정은 원문에 직접 반영한다([수정반영] 표시).`, acceptance: `${dir}/CRITIQUE_B.md 존재` }),
      mk({ id: I(8), role: A, title: '최종 기획서 묶음', deps: [I(6), I(7)], refs: docs('IDEA.md', '01_concept.md', '02_map.md', '03_art_ui.md', '04_bm.md', '05_safety_tech.md', 'CRITIQUE_A.md', 'CRITIQUE_B.md'),
        body: `모든 문서를 하나로 합쳐 ${dir}/DOSSIER.md 를 쓴다. 맨 위에 사용자가 1분 안에 읽을 요약(한 줄 컨셉·핵심 재미·맵 구성·BM 한 줄·예상 수익과 그 가정·가장 큰 위험 3개·[가설] 목록)을 두고, 그 아래에 부서별 문서를 요약해 붙인다. 문서 사이 수치·이름이 어긋나면 맞춘다. 사용자 승인 뒤 바로 제작에 들어갈 수 있을 만큼 구체적이어야 한다.`, acceptance: `${dir}/DOSSIER.md 의 맨 위 요약이 한 화면 분량이고 문서 간 모순이 없음` }),
      { id: I(9), role: A, title: '기획서 승인(서류 통과)', deps: [I(8)], doc: `${dir}/DOSSIER.md`, gate: 'human', gateKind: 'plan_approval', gateReason: '최종 기획서를 읽고 통과 또는 수정 요청을 해 주세요', review: false, refs: [], checks: [], body: '사람이 최종 기획서를 확인하는 관문.' },
      mk({ id: I(10), role: A, title: '구현 일감 분담', deps: [I(9)], hook: 'mergeTasks', checks: ['models_two_only'], refs: docs('DOSSIER.md', '02_map.md', '03_art_ui.md', '04_bm.md', '05_safety_tech.md'),
        body: `승인된 ${dir}/DOSSIER.md 를 구현 일감으로 나눠 tools/harness/tasks.next.json 에 쓴다(맵 제작·스크립트·UI·BM 데이터·검증·출시 준비 포함). 아이디어에서 상점을 빼 달라고 하지 않았다면 상점 구현 일감을 포함한다(04_bm.md 의 외형 게임패스만, passId=0 이면 "준비 중", 서버에서 소유 확인, 성능·랜덤 상품 금지, 창에 제목과 닫기 버튼). 맵 제작 일감에는 src/Metrics.server.lua 를 내용 그대로 ServerScriptService 의 Script 로 넣고, 진행 단계가 바뀔 때 player:SetAttribute("Stage", n) 을 설정한다는 조건을 반드시 적는다. 형식: {"tasks":[{"id","role","title","body","refs":[],"deps":[],"acceptance","checks":[],"review":true,"gate":"human","gateReason","gateKind"}]}.\n- id 는 영문·숫자·._- (기존 id 와 겹치지 않게, 예: T${sfx}-01).\n- role 은 아래 키 중에서 강점에 맞게 배정한다:\n${strengths}\n- checks 는 다음 중에서만: ${this.checkNames().join(', ')}\n- 사람 관문은 맨 마지막 '출시 승인' 일감 하나만 만든다(gate:"human", gateKind: publish). gateReason 에 사람이 할 일(가격·상품 생성, 연령등급 설문, 게시)을 모두 적는다. 다른 일감은 사람을 기다리지 않게 하고, 정해지지 않은 가격은 초안 값으로 둔다.\n- deps 는 존재하는 id 만, 순환 금지. 앱이 형식을 검증해 틀리면 수정 요청을 보낸다.`, acceptance: 'tasks.next.json 이 검증을 통과해 tasks.json 에 병합됨.' }),
    ];
    await this.addTasks(tasks);
    await this.log(`아이디어 접수: ${idea.slice(0, 50)} -> ${tasks.map((t) => t.id).join(', ')}`);
    return { ids: tasks.map((t) => t.id) };
  }

  // 승인 관문에서 '수정 요청': 의견을 반영하는 일감과 새 승인 관문을 만들고, 뒤따르는 일감의 선행을 새 관문으로 옮긴다.
  async requestRevision(gateId, comment) {
    comment = String(comment ?? '').trim();
    const g = this.tasks.find((t) => t.id === gateId);
    const s = this.state.tasks[gateId];
    if (!g || !['plan_approval', 'weekly_review'].includes(g.gateKind) || s?.status !== 'human') throw new Error('수정 요청은 승인 대기 중인 기획서·주간 보고서 관문에서만 할 수 있음');
    if (!comment) throw new Error('수정 의견이 비어 있음');
    await appendLine(join(this.root, 'docs', 'PLAN_FEEDBACK.md'), `- ${iso().slice(0, 16)} [${gateId}] ${comment.replace(/\n/g, ' ')}`);
    let k = 1; while (this.tasks.some((t) => t.id === `${gateId}-rev${k}`)) k++;
    const rev = `${gateId}-rev${k}`, gate2 = `${gateId}-g${k}`;
    const cur = await readJson(join(this.hdir, 'tasks.json'), { tasks: [] });
    for (const t of cur.tasks) if ((t.deps ?? []).includes(gateId)) t.deps = t.deps.map((d) => (d === gateId ? gate2 : d));
    await writeJson(join(this.hdir, 'tasks.json'), cur);
    s.status = 'passed'; s.reason = `수정 요청으로 대체: ${comment.slice(0, 80)}`;
    await this.addTasks([
      { id: rev, role: g.role, title: `${g.gateKind === 'weekly_review' ? '보고서' : '기획서'} 수정: ${comment.slice(0, 30)}`, deps: [], review: false, refs: [g.doc, 'docs/PLAN_FEEDBACK.md'], checks: [],
        body: `사용자가 최종 기획서에 수정을 요청했다: "${comment}"\n${g.doc} 와 관련 부서 문서를 의견대로 고친다. 의견과 충돌하는 부분은 함께 맞추고, 문서 맨 위 요약도 갱신한다. 사용자에게 되묻지 않는다.`, acceptance: '의견이 반영된 DOSSIER.md' },
      { ...g, id: gate2, deps: [rev] },
    ]);
    await this.log(`기획서 수정 요청 ${gateId}: ${comment.slice(0, 60)}`);
    this.kick(); this.emitState();
    return { ids: [rev, gate2] };
  }

  async submitMetrics({ text } = {}) {
    if (!String(text ?? '').trim()) throw new Error('지표 내용이 비어 있음');
    await appendLine(join(this.root, 'docs', 'METRICS.md'), `\n## ${iso().slice(0, 16)}\n${String(text).trim()}\n`);
    await this.log('운영 지표 기록(docs/METRICS.md)'); return true;
  }

  // 주간 점검: 지표·민원을 읽어 보고서를 쓰고(Claude), 사람이 확인한 뒤 개선 일감으로 나눈다.
  async submitWeeklyReview() {
    const ids = new Set(this.tasks.map((t) => t.id));
    let n = 1; while (ids.has(`W${n}A`)) n++;
    const A = this.roleByProvider('claude');
    const strengths = Object.entries(this.models.roles).map(([k, v]) => `- role '${k}' (${v.name}): ${v.strengths ?? ''}`).join('\n');
    const doc = `docs/reports/week-${n}.md`;
    const refs = ['docs/METRICS.md', 'docs/UPDATE_REQUEST.md', 'docs/PLAN_FEEDBACK.md'];
    const tasks = [
      { id: `W${n}A`, role: A, title: `주간 점검 ${n}주차 보고서`, deps: [], review: false, checks: [], refs,
        body: `${refs.join(', ')}, docs/reports/ 의 이전 보고, docs/dossier/*/DOSSIER.md 를 읽고 ${doc} 를 쓴다. 필수 항목:\n1) 지난 7일 동시접속(CCU) 평균·최고·최저와 유지 여부(전주 대비 증감)\n2) 재방문(다음 날·7일)과 첫 판 이탈\n3) 유저가 돈을 쓰는 곳: 상품·외형 카테고리별 매출 비중 TOP5, 결제가 일어나는 시점(어느 화면·어느 판 구간), 가격대별 반응\n4) 유저 민원·버그 요약과 처리 상태\n5) 가장 큰 문제 3개와 원인 추정(근거 수치 인용)\n6) 다음 주 개선안(우선순위, 기대 효과, 위험, 담당)\n지표 문서에 없는 항목은 수치를 만들지 말고 '데이터 없음'으로 적고, 대시보드의 어느 수치를 docs/METRICS.md 에 붙여야 하는지 구체적으로 나열한다. 가격·확률·결제 변경 제안은 '사람 승인 필요'로 표시한다. 맨 위에 1분 요약을 둔다.`, acceptance: `${doc} 존재, 데이터 없는 항목은 '데이터 없음'` },
      { id: `W${n}G`, role: A, title: `주간 점검 ${n}주차 확인`, deps: [`W${n}A`], doc, gate: 'human', gateKind: 'weekly_review', gateReason: '주간 보고서를 읽고 개선안을 통과시키거나 수정 요청을 해 주세요', review: false, refs: [], checks: [], body: '사람이 주간 보고서를 확인하는 관문.' },
      { id: `W${n}B`, role: A, title: `주간 개선 일감 분담 ${n}주차`, deps: [`W${n}G`], hook: 'mergeTasks', review: false, checks: ['models_two_only'], refs: [doc],
        body: `승인된 ${doc} 의 개선안을 구현 일감으로 나눠 tools/harness/tasks.next.json 에 쓴다. 형식: {"tasks":[{"id","role","title","body","refs":[],"deps":[],"acceptance","checks":[],"review":true,"gate":"human","gateReason","gateKind"}]}.\n- id 는 W${n}-01 처럼 영문·숫자·._- 이고 기존 id 와 겹치지 않게.\n- role 은 아래 키 중에서:\n${strengths}\n- checks 는 다음 중에서만: ${this.checkNames().join(', ')}\n- 가격·금액·확률·결제 변경은 gate:"human"(gateKind: price).\n- deps 는 존재하는 id 만, 순환 금지.`, acceptance: 'tasks.next.json 이 검증을 통과해 병합됨.' },
    ];
    await this.addTasks(tasks);
    this.state.liveops = { ...(this.state.liveops ?? {}), lastWeekly: Date.now() };
    await this.log(`주간 점검 ${n}주차 시작 -> ${tasks.map((t) => t.id).join(', ')}`);
    return { ids: tasks.map((t) => t.id) };
  }
  async setLiveops({ enabled } = {}) {
    this.state.liveops = { ...(this.state.liveops ?? {}), enabled: !!enabled, ...(enabled && !this.state.liveops?.lastWeekly ? { lastWeekly: Date.now() } : {}) };
    await this.log(`주간 점검 자동 실행 ${enabled ? '켬' : '끔'}`); await this.save(); this.emitState(); return true;
  }

  async readDoc(rel) {
    const p = resolve(this.root, rel);
    if (!['docs', 'handoff'].some((d) => p.startsWith(join(this.root, d) + sep))) throw new Error('docs·handoff 폴더 밖의 파일은 열 수 없음');
    return readText(p, '(문서가 아직 없습니다)');
  }

  // ---------- 운영 요청(출시 후 버그·밸런스·이벤트) ----------
  async submitRequest({ kind = 'bug', text, touchesMoney = false } = {}) {
    if (!String(text ?? '').trim()) throw new Error('요청 내용이 비어 있음');
    if (!['bug', 'balance', 'content', 'event', 'complaint'].includes(kind)) throw new Error(`알 수 없는 종류: ${kind}`);
    await appendLine(join(this.root, 'docs', 'UPDATE_REQUEST.md'), `- ${iso().slice(0, 16)} [${kind}] ${String(text).replace(/\n/g, ' ')}`);
    let n = 1; for (const t of this.tasks) { const m = /^R(\d+)/.exec(t.id); if (m) n = Math.max(n, Number(m[1]) + 1); }
    const id = `R${n}`;
    const label = { bug: '버그 수정', balance: '밸런스 조정', content: '콘텐츠 추가', event: '이벤트', complaint: '유저 민원' }[kind];
    const common = { refs: ['docs/UPDATE_REQUEST.md', 'docs/PLAN.md', 'CONTRACT.md', 'tools/ledger.json'], checks: this.cfg.opsChecks };
    const note = '완료 시 done 파일에 패치 노트 초안(3줄 이내)을 포함한다. 가격·확률·결제를 바꾸지 않는다(바꿔야 하면 막힘으로 보고). 기본은 저장만.';
    const code = this.roleByProvider('codex'), plan = this.roleByProvider('claude');
    const short = String(text).replace(/\s+/g, ' ').slice(0, 36);
    const tasks = [];
    let last;
    if (kind === 'bug' || kind === 'balance') {
      tasks.push({ ...common, id, role: code, title: `${label}: ${short}`, body: `운영 요청(${label}): ${text}\n원인을 찾아 최소 변경으로 고친다(밸런스는 data/ 수치 중심). ${note}`, deps: [] });
      last = id;
    } else if (kind === 'complaint') {
      tasks.push({ ...common, id: `${id}A`, role: plan, title: `민원 분석: ${short}`, body: `유저 민원: ${text}\n민원을 분류(버그/밸런스/불편/요청/악용)하고 재현 조건·원인 추정·수정 방침·유저에게 보낼 답변 초안을 docs/complaints/${id}.md 에 쓴다. 가격·확률·결제와 얽히면 '사람 승인 필요'로 표시한다. ${note}`, deps: [] });
      tasks.push({ ...common, id: `${id}B`, role: code, title: `민원 수정: ${short}`, body: `docs/complaints/${id}.md 의 수정 방침대로 최소 변경으로 고친다(코드·데이터). 고친 뒤 재현 조건이 더는 일어나지 않는지 확인 방법을 done 파일에 적는다. ${note}`, deps: [`${id}A`] });
      last = `${id}B`;
    } else {
      tasks.push({ ...common, id: `${id}A`, role: plan, title: `${label} 기획: ${short}`, body: `운영 요청(${label}): ${text}\n기획 초안을 docs/events/${id}.md 에 쓴다(보상은 외형 중심, 코인은 로벅스로 살 수 없음). ${note}`, deps: [] });
      tasks.push({ ...common, id: `${id}B`, role: code, title: `${label} 구현: ${short}`, body: `docs/events/${id}.md 를 구현한다. ${note}`, deps: [`${id}A`] });
      last = `${id}B`;
    }
    if (touchesMoney) tasks.push({ id: `${id}G`, role: code, title: `${label} 가격·확률 변경 승인`, body: '사람이 금액·확률 변경을 확인하는 관문.', deps: [last], gate: 'human', gateKind: 'price', gateReason: '가격·확률·결제 변경은 사람 확인 필요', review: false, refs: [], checks: [] });
    await this.addTasks(tasks);
    await this.log(`운영 요청 접수(${label}) -> ${tasks.map((t) => t.id).join(', ')}`);
    return { ids: tasks.map((t) => t.id) };
  }
}

export async function createEngine(root, opts) { const e = new Engine(root, opts); await e.load(); return e; }
