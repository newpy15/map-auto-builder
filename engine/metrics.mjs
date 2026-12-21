// 게시한 게임의 성과 읽기. 키는 환경변수에서만 받아 헤더로 보내고 저장·출력하지 않는다.
const dayKey = (t) => 'd-' + new Date(t).toISOString().slice(0, 10).replaceAll('-', '');

export async function fetchStats({ universeId, apiKey, days = 7, now = Date.now(), fetchImpl = fetch } = {}) {
  if (!/^\d+$/.test(String(universeId ?? ''))) throw new Error('이 맵에 ID 가 없습니다. "내 맵"에서 게임 주소로 ID 를 등록하세요');
  const out = { live: null, days: [], problem: '' };
  try { // 지금 접속자·누적 방문은 키 없이 공개 조회
    const g = (await (await fetchImpl(`https://games.roblox.com/v1/games?universeIds=${universeId}`)).json()).data?.[0];
    if (g) out.live = { playing: g.playing, visits: g.visits, favorites: g.favoritedCount };
  } catch { /* 공개 조회 실패는 표시만 생략 */ }
  if (!apiKey) { out.problem = '환경변수 ROBLOX_API_KEY 가 없어 기록을 읽지 못했습니다'; return out; }
  for (let i = 0; i < days; i++) {
    const id = dayKey(now - i * 86400000);
    const r = await fetchImpl(`https://apis.roblox.com/cloud/v2/universes/${universeId}/data-stores/Metrics_v1/entries/${id}`, { headers: { 'x-api-key': apiKey } });
    if (r.status === 404) continue;
    if (!r.ok) { out.problem = r.status === 401 || r.status === 403 ? `API 키에 이 게임의 데이터 저장소 읽기 권한이 없습니다(${r.status})` : `기록 읽기 실패(${r.status})`; break; }
    out.days.push({ date: `${id.slice(2, 6)}-${id.slice(6, 8)}-${id.slice(8)}`, ...(await r.json()).value });
  }
  return out;
}

export function summarize({ live, days }) {
  const sum = (k) => days.reduce((a, d) => a + (d[k] ?? 0), 0);
  const group = (k) => { const t = {}; for (const d of days) for (const [n, v] of Object.entries(d[k] ?? {})) t[n] = (t[n] ?? 0) + v; return Object.entries(t).sort((a, b) => b[1] - a[1]); };
  const robux = group('purchaseRobux'), count = Object.fromEntries(group('purchaseCount')), leave = group('leaveStage');
  const sessions = sum('sessions'), leaves = leave.reduce((a, [, v]) => a + v, 0);
  return [
    live ? `지금 접속 ${live.playing}명 · 누적 방문 ${live.visits} · 즐겨찾기 ${live.favorites}` : '지금 접속자: 조회 안 됨',
    days.length ? `최근 ${days.length}일 기록` : '게임이 남긴 기록: 데이터 없음',
    ...(days.length ? [
      `접속 ${sessions}회 · 평균 플레이 ${sessions ? Math.round(sum('playSeconds') / sessions) : 0}초`,
      `새 유저 ${sum('newPlayers')}명 · 다음날 재방문 ${sum('returnD1')}명 · 7일째 재방문 ${sum('returnD7')}명`,
      `매출(게임 안 구매) ${robux.reduce((a, [, v]) => a + v, 0)} Robux`,
      ...robux.map(([n, v]) => `  - ${n}: ${count[n] ?? 0}건, ${v} Robux`),
      '나간 지점(단계: 인원, 비율)',
      ...leave.map(([n, v]) => `  - ${n}단계: ${v}명 (${Math.round((v / leaves) * 100)}%)`),
    ] : []),
  ].join('\n');
}
