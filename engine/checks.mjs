// 지시 장부(tools/ledger.json) 기반 자동 점검. 각 점검은 {ok, warn?, details[]} 를 돌려준다.
import { join, relative } from 'node:path';
import { promises as fs, existsSync, statSync } from 'node:fs';
import { readJson, readText, walk, writeJson, iso } from './util.mjs';

const TEXT_EXT = new Set(['.lua', '.luau', '.json', '.md', '.mjs', '.js', '.txt', '.rbxlx', '.rbxmx', '.html', '.py', '.toml', '.yml', '.yaml', '.cfg', '.ini']);
const SKIP = ['node_modules', '.git', '.claude', '.agents'];
const termMatcher = (t) => (/^[A-Za-z][A-Za-z0-9_]*$/.test(t) ? new RegExp('\\b' + t + '\\b') : { test: (s) => s.includes(t) });
const res = (ok, details = [], warn = false) => ({ ok, warn, details: details.slice(0, 30) });

async function loadLedger(ctx) {
  const l = await readJson(join(ctx.root, 'tools', 'ledger.json'), null);
  if (!l) throw new Error('tools/ledger.json 없음');
  return l;
}

export async function legacy_terms(ctx) {
  const l = await loadLedger(ctx);
  const { scope, banned } = l.legacy_terms;
  const matchers = banned.map((t) => [t, termMatcher(t)]);
  const hits = [];
  let scanned = 0;
  for (const sc of scope) {
    const p = join(ctx.root, sc);
    if (!existsSync(p)) continue;
    const files = statSync(p).isDirectory() ? await walk(p, { exts: TEXT_EXT, skipNames: SKIP, maxBytes: 100_000_000 }) : [p];
    for (const f of files) {
      scanned++;
      const text = await fs.readFile(f, 'utf8');
      const present = matchers.filter(([, m]) => m.test(text));
      if (!present.length) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length && hits.length < 60; i++) {
        for (const [t, m] of present) if (m.test(lines[i])) hits.push(`${relative(ctx.root, f)}:${i + 1} '${t}'`);
      }
    }
  }
  if (hits.length) return res(false, hits);
  return res(true, [`검사 파일 ${scanned}개, 옛 컨셉 단어 없음`], scanned === 0);
}

export async function betamap_untouched(ctx) {
  const p = join(ctx.root, 'studio', 'BetaMap.rbxlx');
  if (!existsSync(p)) return res(true, ['BetaMap 파일 없음']);
  const st = statSync(p);
  const cur = { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  const bp = join(ctx.root, 'tools', 'harness', 'baseline.json');
  const base = await readJson(bp, null);
  if (!base?.betamap) {
    if (ctx.dryBaseline) return res(true, ['기준 기록 없음(첫 실행 때 생성)'], true);
    await writeJson(bp, { betamap: cur, created: iso() });
    return res(true, ['기준 기록 생성'], true);
  }
  const b = base.betamap;
  if (b.size !== cur.size || Math.abs(b.mtimeMs - cur.mtimeMs) > 2000) {
    return res(false, [`BetaMap.rbxlx 가 기준 기록 이후 바뀜(크기 ${b.size}->${cur.size}, 시각 차 ${Math.round((cur.mtimeMs - b.mtimeMs) / 1000)}초)`]);
  }
  return res(true, ['BetaMap 변경 없음']);
}

async function mapSizes(ctx) {
  const meta = await readJson(join(ctx.root, 'studio', 'ZombieParty.meta.json'), null);
  if (meta) return { from: 'meta', meta, maps: (meta.maps ?? []).map((m) => ({ name: m.name, w: m.width, d: m.depth })), lobby: meta.lobby ? { w: meta.lobby.width, d: meta.lobby.depth } : null };
  const md = await readText(join(ctx.root, 'docs', 'MAP_POOL.md'), '');
  const maps = [];
  for (const line of md.split(/\r?\n/)) {
    const m = /^\|\s*\d+\s*\|\s*([^|]+?)\s*\|\s*(\d+)\s*x\s*(\d+)/.exec(line);
    if (m) maps.push({ name: m[1], w: +m[2], d: +m[3] });
  }
  const lp = await readText(join(ctx.root, 'docs', 'LOBBY_PLAN.md'), '');
  const lm = /플랫폼 약 (\d+)x(\d+)/.exec(lp);
  return { from: 'docs', meta: null, maps, lobby: lm ? { w: +lm[1], d: +lm[2] } : null };
}

export async function scale_check(ctx) {
  const l = await loadLedger(ctx);
  const s = l.scale_check;
  const { from, meta, maps, lobby } = await mapSizes(ctx);
  const bad = [];
  if (!maps.length) return res(false, ['맵 크기 정보 없음']);
  for (const m of maps) {
    if (!m.w || !m.d) { bad.push(`${m.name}: 크기 값 없음`); continue; }
    const t = Math.max(m.w, m.d) / s.walk_speed_studs_per_sec;
    if (t < s.arena_cross_seconds_min || t > s.arena_cross_seconds_max) bad.push(`${m.name} ${m.w}x${m.d}: 가로지르는 시간 ${t.toFixed(1)}초(허용 ${s.arena_cross_seconds_min}~${s.arena_cross_seconds_max})`);
  }
  if (lobby && Math.max(lobby.w, lobby.d) > s.lobby_max_studs) bad.push(`로비 ${lobby.w}x${lobby.d}: ${s.lobby_max_studs} 스터드 초과`);
  if (meta && meta.maxPlayers !== s.players) bad.push(`maxPlayers ${meta.maxPlayers} != ${s.players}`);
  return bad.length ? res(false, bad) : res(true, [`${from} 기준 맵 ${maps.length}개 통과`]);
}

export async function planning_axes(ctx) {
  const axes = await readJson(join(ctx.root, 'tools', 'planning_axes.json'), null);
  if (!axes) return res(false, ['tools/planning_axes.json 없음']);
  const plan = await readText(join(ctx.root, axes.source ?? 'docs/MASTER_PLAN.md'), '');
  if (!plan) return res(false, [`${axes.source} 없음`]);
  const missing = axes.axes.filter((a) => !a.keywords.some((k) => plan.includes(k))).map((a) => `결정 없는 축: ${a.name}`);
  return missing.length ? res(false, missing) : res(true, [`${axes.axes.length}개 축 모두 결정 있음`]);
}

export async function map_pool_consistency(ctx) {
  const { from, meta, maps } = await mapSizes(ctx);
  const bad = [];
  if (!meta) {
    const names = new Set(maps.map((m) => m.name));
    if (maps.length !== 5 || names.size !== 5) bad.push(`MAP_POOL 문서의 맵 수 ${maps.length}(중복 제외 ${names.size}) != 5`);
    return bad.length ? res(false, bad) : res(true, ['맵 생성 전: 문서상 5종 확인(생성 파일 점검은 meta 가 생기면)'], true);
  }
  if (meta.maxPlayers !== 6) bad.push(`maxPlayers ${meta.maxPlayers} != 6`);
  const names = new Set();
  for (const m of meta.maps ?? []) {
    if (names.has(m.name)) bad.push(`맵 이름 중복: ${m.name}`);
    names.add(m.name);
    if (!(m.crateSpawns >= 10)) bad.push(`${m.name}: crateSpawns ${m.crateSpawns} < 10`);
    if (m.playerSpawns !== 6) bad.push(`${m.name}: playerSpawns ${m.playerSpawns} != 6`);
    if (!(m.zombieGates >= 2 && m.zombieGates <= 4)) bad.push(`${m.name}: zombieGates ${m.zombieGates} 가 2~4 범위 밖`);
  }
  if ((meta.maps ?? []).length < 1) bad.push('meta.maps 비어 있음');
  return bad.length ? res(false, bad) : res(true, [`meta 기준 맵 ${meta.maps.length}개 계약 통과`]);
}

export async function models_two_only(ctx) {
  const m = await readJson(join(ctx.root, 'tools', 'models.json'), null);
  if (!m) return res(false, ['tools/models.json 없음']);
  const roles = Object.entries(m.roles ?? {});
  const bad = [];
  if (roles.length !== 2) bad.push(`역할 수 ${roles.length} != 2`);
  for (const [k, v] of roles) if (!['claude', 'codex'].includes(v.provider)) bad.push(`${k}: provider '${v.provider}' 허용 안 됨(claude, codex 만)`);
  return bad.length ? res(false, bad) : res(true, ['claude, codex 2종']);
}

export async function no_secret_in_files(ctx) {
  const pats = [
    [/ROBLOX_API_KEY\s*[=:]\s*['"]?[A-Za-z0-9+\/=_-]{20,}/, 'ROBLOX_API_KEY 값'],
    [/\bsk-[A-Za-z0-9_-]{20,}/, 'sk- 키'],
    [/-----BEGIN [A-Z ]*PRIVATE KEY/, '개인 키'],
    [/Bearer\s+[A-Za-z0-9._-]{24,}/, 'Bearer 토큰'],
    [/api[_-]?key\s*[=:]\s*['"][^'"\s]{16,}['"]/i, 'api key 값'],
  ];
  const files = await walk(ctx.root, { exts: TEXT_EXT, skipNames: [...SKIP, 'studio'], maxBytes: 2_000_000 });
  const hits = [];
  for (const f of files) {
    const rel = relative(ctx.root, f).replace(/\\/g, '/');
    if (rel === 'tools/harness/checks.mjs' || rel.startsWith('tools/harness/test/')) continue;
    const text = await fs.readFile(f, 'utf8');
    for (const [re, name] of pats) if (re.test(text)) hits.push(`${rel}: ${name}`);
  }
  return hits.length ? res(false, hits) : res(true, [`${files.length}개 파일, 비밀 값 없음`]);
}

export async function no_screen_control(ctx) {
  const bad = ['robot' + 'js', 'nut' + '-js', 'Send' + 'Keys', 'mouse' + '_event', 'pyauto' + 'gui', 'auto' + 'hotkey', 'xdo' + 'tool'];
  const dirs = [join(ctx.root, 'tools')];
  const hits = [];
  for (const d of dirs) {
    for (const f of await walk(d, { exts: new Set(['.mjs', '.js', '.py', '.ps1', '.bat', '.cmd']), skipNames: SKIP })) {
      const rel = relative(ctx.root, f).replace(/\\/g, '/');
      if (rel === 'tools/harness/checks.mjs') continue;
      const text = await fs.readFile(f, 'utf8');
      for (const b of bad) if (text.includes(b)) hits.push(`${rel}: '${b}'`);
    }
  }
  return hits.length ? res(false, hits) : res(true, ['화면·마우스·키보드 제어 코드 없음']);
}

export async function liveops_present(ctx) {
  const t = await readText(join(ctx.root, 'docs', 'APP_SPEC.md'), '');
  return t.includes('## 8. 운영 단계') ? res(true, ['APP_SPEC 운영 단계 있음']) : res(false, ['docs/APP_SPEC.md 에 운영 단계 없음']);
}

export const ALL = { legacy_terms, betamap_untouched, scale_check, planning_axes, map_pool_consistency, models_two_only, no_secret_in_files, no_screen_control, liveops_present };

// 좀비 파티 프로젝트 전용 기준(지시 장부·6인 규모·맵 풀 계약). 장부가 없는 새 프로젝트(아이디어 접수로 만든 것)에서는 건너뛴다.
const PROJECT_SPECIFIC = new Set(['legacy_terms', 'betamap_untouched', 'scale_check', 'planning_axes', 'map_pool_consistency', 'liveops_present']);
export const GENERIC_CHECKS = Object.keys(ALL).filter((k) => !PROJECT_SPECIFIC.has(k));

export async function runChecks(ctx, names) {
  const out = {};
  const hasLedger = existsSync(join(ctx.root, 'tools', 'ledger.json'));
  for (const n of names) {
    if (!hasLedger && PROJECT_SPECIFIC.has(n)) { out[n] = res(true, ['이 프로젝트에는 지시 장부가 없어 건너뜀'], true); continue; }
    const fn = ALL[n];
    if (!fn) { out[n] = res(false, [`알 수 없는 점검 이름: ${n}`]); continue; }
    try { out[n] = await fn(ctx); } catch (e) { out[n] = res(false, [`점검 중 오류: ${e.message}`]); }
  }
  return out;
}
