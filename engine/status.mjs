import { join } from 'node:path';
import { writeAtomic, writeJson, esc, iso } from './util.mjs';

export async function writeStatus(ctx, headline) {
  const st = ctx.state;
  const hourAgo = Date.now() - 3_600_000;
  const rows = ctx.tasks.map((t) => {
    const s = st.tasks[t.id] ?? {};
    return { id: t.id, role: t.role, model: ctx.models.roles[t.role]?.name ?? t.role, title: t.title, status: s.status ?? 'todo', fixRounds: s.fixRounds ?? 0, reason: s.reason ?? '' };
  });
  const data = {
    updated: iso(), headline, wakesLastHour: st.wakes.filter((w) => w > hourAgo).length, maxWakesPerHour: ctx.cfg.maxWakesPerHour,
    outbox: st.outbox.length, tasks: rows, checks: ctx.lastChecks ?? {}, human: rows.filter((r) => r.status === 'human' || r.status === 'blocked'), recent: ctx.recent.slice(-15),
  };
  await writeJson(join(ctx.hdir, 'status.json'), data);
  const color = { passed: '#1a7f37', running: '#0969da', reviewing: '#8250df', todo: '#6e7781', blocked: '#cf222e', human: '#cf222e' };
  const tr = rows.map((r) => `<tr><td>${esc(r.id)}</td><td>${esc(r.model)}</td><td>${esc(r.title)}</td><td style="color:${color[r.status] ?? '#000'};font-weight:600">${esc(r.status)}${r.fixRounds ? ` (수정 ${r.fixRounds})` : ''}</td><td>${esc(r.reason)}</td></tr>`).join('');
  const ck = Object.entries(data.checks).map(([k, v]) => `<tr><td>${esc(k)}</td><td style="color:${v.ok ? (v.warn ? '#9a6700' : '#1a7f37') : '#cf222e'};font-weight:600">${v.ok ? (v.warn ? '주의' : '통과') : '실패'}</td><td>${esc((v.details ?? []).slice(0, 3).join(' / '))}</td></tr>`).join('');
  const alerts = data.human.map((r) => `<p style="color:#cf222e;font-weight:600">사람 확인 필요: ${esc(r.id)} ${esc(r.title)} — ${esc(r.reason || r.status)}</p>`).join('');
  const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="10"><title>하네스 상태</title>
<style>body{font:14px system-ui;margin:20px}table{border-collapse:collapse;margin:8px 0}td,th{border:1px solid #d0d7de;padding:4px 8px;text-align:left}</style>
<h2>맵 제작 하네스</h2><p>${esc(headline)} · 갱신 ${esc(data.updated)} · 깨우기 ${data.wakesLastHour}/${data.maxWakesPerHour}(최근 1시간) · 대기 전송 ${data.outbox}건</p>${alerts}
<h3>일감</h3><table><tr><th>ID</th><th>담당</th><th>내용</th><th>상태</th><th>메모</th></tr>${tr}</table>
<h3>자동 점검</h3><table><tr><th>점검</th><th>결과</th><th>내용</th></tr>${ck}</table>
<h3>최근 기록</h3><pre>${esc(data.recent.join('\n'))}</pre>`;
  await writeAtomic(join(ctx.hdir, 'status.html'), html);
}
