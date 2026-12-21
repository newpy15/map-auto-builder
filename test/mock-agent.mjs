// 시험용 모의 claude/codex. stdin 프롬프트의 첫 줄 [JOB kind= task= role=] 를 읽고 시나리오(MOCK_SCENARIO)대로 파일을 쓴다.
// 시나리오: { "<task>:<kind>": [ {done:'완료', rm:'경로', write:{path:text}, exit:1, say:'문구', sleep:ms}, ... ] }  호출 횟수대로 순서 소비(마지막 반복).
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
const prompt = readFileSync(0, 'utf8');
const m = /\[JOB kind=(\w+) task=(\S+) role=(\w+)\]/.exec(prompt) ?? [];
const [, kind, task, role] = m;
const root = process.env.MOCK_ROOT ?? process.cwd();
const dir = process.env.MOCK_DIR ?? root;
appendFileSync(join(dir, 'mock-calls.log'), JSON.stringify({ kind, task, role, cwd: process.cwd(), hasAnthropicKey: 'ANTHROPIC_API_KEY' in process.env, hasOpenaiKey: 'OPENAI_API_KEY' in process.env, argv: process.argv.slice(2), t: Date.now() }) + '\n');
const sc = existsSync(process.env.MOCK_SCENARIO ?? '') ? JSON.parse(readFileSync(process.env.MOCK_SCENARIO, 'utf8')) : {};
const key = `${task}:${kind}`;
// 두 모의 에이전트가 동시에 돌 수 있으므로 키별 파일에 한 글자씩 덧붙여 횟수를 센다(경쟁 없음).
mkdirSync(join(dir, 'mock-counts'), { recursive: true });
const cfile = join(dir, 'mock-counts', key.replace(/[^\w.-]/g, '_'));
appendFileSync(cfile, 'x');
const n = readFileSync(cfile, 'utf8').length - 1;
const list = sc[key];
const act = list ? list[Math.min(n, list.length - 1)] : {};
const wr = (p, text) => { const f = join(root, p); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
const isClaude = (process.argv.join(' ') + (process.env.MOCK_PROVIDER ?? '')).includes('stream-json');
const say = (s) => console.log(isClaude ? JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: s }] } }) : s);
say(act.say ?? `[${role}] ${kind} ${task} 시작`);
if (act.sleep) await new Promise((r) => setTimeout(r, act.sleep));
for (const p of [].concat(act.rm ?? [])) rmSync(join(root, p), { force: true });
for (const [p, t] of Object.entries(act.write ?? {})) wr(p, t);
if (act.exit) { console.error(act.stderr ?? 'error'); process.exit(act.exit); }
if (act.nothing) process.exit(0);
if (kind === 'review') wr(`handoff/review/${task}.md`, `${act.review ?? '통과'}\n`);
else if (kind !== 'manual') wr(`handoff/done/${task}.md`, `${act.done ?? '완료'}\n요약\n`);
say(`[${role}] ${kind} ${task} 끝`);
