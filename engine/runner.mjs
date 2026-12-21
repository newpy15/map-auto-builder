// 모델 CLI(claude, codex)를 앱이 직접 실행한다. 프롬프트는 stdin 으로 넣어 윈도우 따옴표 문제를 피한다.
//  - claude: `claude -p` 는 stdin 입력을 받는다. stream-json 출력에는 --verbose 가 함께 필요하다(공식 문서 예시).
//  - codex : `codex exec -` 는 stdin 에서 프롬프트를 읽는다. 샌드박스는 --sandbox 로 지정한다(--full-auto 는 구식).
import { spawn } from 'node:child_process';

const DEFAULT_ARGS = {
  claude: ['-p', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions'],
  codex: ['exec', '--sandbox', 'danger-full-access', '{OPT}', '-'],
};
const DEFAULT_OPTIONAL = { claude: [], codex: ['--skip-git-repo-check'] };
const LIMIT_RE = /usage limit|limit reached|rate limit|quota|resets? (at|in)|too many requests|\b429\b/i;
const UNKNOWN_OPT_RE = /unknown (option|argument|flag)|unexpected argument|unrecognized (option|argument)|invalid (option|flag)/i;

export function buildArgs(role, withOptional = true) {
  const tmpl = [...(role.args ?? DEFAULT_ARGS[role.provider] ?? [])];
  const opt = withOptional ? (role.optionalArgs ?? DEFAULT_OPTIONAL[role.provider] ?? []) : [];
  // 모델·추론 강도·추가 플래그(설정 화면에서 바꾼 값). 선택 옵션이 아니라 항상 붙는다.
  const mf = [];
  if (role.model) mf.push(role.provider === 'codex' ? '-m' : '--model', role.model);
  if (role.effort) mf.push(...(role.provider === 'codex' ? ['-c', `model_reasoning_effort=${role.effort}`] : ['--effort', role.effort]));
  // codex: --json 은 화면에 보여 줄 깔끔한 이벤트 줄, approval_policy=never 는 비대화형 승인 경고를 없앤다.
  if (role.provider === 'codex') { if (!tmpl.includes('--json')) mf.push('--json'); if (!(role.extraArgs ?? []).some((x) => /approval_policy/.test(x))) mf.push('-c', 'approval_policy=never'); }
  mf.push(...(role.extraArgs ?? []));
  const i = tmpl.indexOf('{OPT}');
  const last = tmpl.length - 1;
  if (i >= 0) tmpl.splice(i, 1, ...opt, ...mf);
  else if (tmpl[last] === '-') tmpl.splice(last, 0, ...opt, ...mf);
  else tmpl.push(...opt, ...mf);
  return tmpl;
}

export function killTree(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { child.kill('SIGTERM'); } catch { /* 이미 종료 */ } }
}

// claude stream-json 한 줄 -> 사람이 읽을 문장(없으면 null)
export function formatClaudeLine(line) {
  let o;
  try { o = JSON.parse(line); } catch { return line; }
  if (o.type === 'assistant') {
    const out = [];
    for (const b of o.message?.content ?? []) {
      if (b.type === 'text' && b.text?.trim()) out.push(b.text.trim());
      else if (b.type === 'tool_use') {
        const inp = b.input ?? {};
        const hint = inp.file_path ?? inp.path ?? inp.command ?? inp.pattern ?? inp.url ?? '';
        out.push(`▶ ${b.name}${hint ? ' ' + String(hint).slice(0, 100) : ''}`);
      }
    }
    return out.length ? out.join('\n') : null;
  }
  if (o.type === 'result') return `■ ${o.is_error ? '오류' : '끝'}: ${String(o.result ?? '').slice(0, 300)}`;
  return null;
}

// codex --json 한 줄 -> 사람이 읽을 문장(없으면 null)
export function formatCodexLine(line) {
  let o;
  try { o = JSON.parse(line); } catch { return line; }
  const it = o.item ?? {};
  if (o.type === 'item.completed' && it.type === 'agent_message') return String(it.text ?? '').trim() || null;
  if (o.type === 'item.started' && it.type === 'command_execution') {
    const c = String(it.command ?? '').replace(/^"?[^"]*powershell\.exe"?\s+-Command\s+/i, '').replace(/^'|'$/g, '');
    return `▶ 명령 ${c.slice(0, 120)}`;
  }
  if (o.type === 'item.completed' && it.type === 'command_execution') return it.exit_code ? `  ↳ 실패(코드 ${it.exit_code}) ${String(it.aggregated_output ?? '').trim().slice(0, 160)}` : null;
  if (o.type === 'item.completed' && it.type === 'file_change') return `▶ 파일 수정 ${(it.changes ?? []).map((c) => c.path).join(', ').slice(0, 140)}`;
  if (o.type === 'turn.completed') { const u = o.usage ?? {}; return `■ 끝 (입력 ${u.input_tokens ?? 0} · 출력 ${u.output_tokens ?? 0})`; }
  if (o.type === 'turn.failed' || o.type === 'error') return `■ 오류: ${String(o.error?.message ?? o.message ?? '').slice(0, 300)}`;
  return null;
}

export function runAgent({ role, cwd, prompt, env, onLine, timeoutMs, onSpawn, onUsage }) {
  const attempt = (withOptional) => new Promise((resolve) => {
    const base = role.command ?? role.provider;
    const args = [...(role.prefixArgs ?? []), ...buildArgs(role, withOptional)];
    let tail = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(base, args, { cwd, env, shell: process.platform === 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return resolve({ code: -1, tail: `실행 실패: ${e.message}`, limit: false, spawnError: true }); }
    onSpawn?.(child);
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; onLine?.('시간 초과로 중지합니다.'); killTree(child); }, timeoutMs) : null;
    const feed = (stream, isErr) => {
      let buf = '';
      stream.on('data', (d) => {
        buf += d.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const raw = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
          if (!raw.trim()) continue;
          if (role.provider === 'claude' && !isErr && raw[0] === '{') {
            try { const o = JSON.parse(raw); if (o.type === 'rate_limit_event') onUsage?.({ rate: o.rate_limit_info }); else if (o.type === 'result') onUsage?.({ result: o }); } catch { /* 일반 줄 */ }
          }
          if (role.provider === 'codex' && !isErr && raw[0] === '{') {
            try { const o = JSON.parse(raw); if (o.type === 'turn.completed' && o.usage) { onUsage?.({ tokens: (o.usage.input_tokens ?? 0) + (o.usage.output_tokens ?? 0), tokensCounted: true }); } } catch { /* 일반 줄 */ }
          }
          let shown = role.provider === 'claude' && !isErr ? formatClaudeLine(raw) : role.provider === 'codex' && !isErr ? formatCodexLine(raw) : raw;
          if (role.provider === 'codex' && isErr && !/error|fail|panic|limit|denied/i.test(raw)) shown = null; // 경고 배너는 숨김(오류 판정용 tail 에는 남음)
          tail = (tail + '\n' + raw).slice(-4000);
          if (shown) onLine?.(shown);
        }
      });
    };
    feed(child.stdout, false); feed(child.stderr, true);
    child.on('error', (e) => { tail += '\n' + e.message; });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (role.provider === 'codex' && !/turn\.completed/.test(tail)) { const m = [...tail.matchAll(/tokens used\s*\n?\s*([\d,]+)/gi)].pop(); if (m) onUsage?.({ tokens: Number(m[1].replace(/,/g, '')) }); }
      resolve({ code: timedOut ? -2 : (code ?? -1), tail, limit: LIMIT_RE.test(tail), timedOut });
    });
  });
  return attempt(true).then(async (r) => {
    const hasOptional = (role.optionalArgs ?? DEFAULT_OPTIONAL[role.provider] ?? []).length > 0;
    if (r.code !== 0 && hasOptional && UNKNOWN_OPT_RE.test(r.tail.slice(0, 2000))) {
      onLine?.('선택 옵션을 인식하지 못해 옵션 없이 다시 실행합니다.');
      return attempt(false);
    }
    return r;
  });
}
