// 로블록스 연동 확인(Open Cloud). 키는 환경변수 ROBLOX_API_KEY 에서만 읽고 어디에도 저장·출력하지 않는다.
export async function checkUniverse({ universeId, apiKey, fetchImpl = fetch } = {}) {
  if (!apiKey) return { ok: false, keySet: false, message: '환경변수 ROBLOX_API_KEY 가 설정되어 있지 않습니다(설정 뒤 앱을 다시 켜야 합니다).' };
  if (!/^\d+$/.test(String(universeId ?? ''))) return { ok: false, keySet: true, message: 'Universe ID 는 숫자여야 합니다.' };
  let r;
  try { r = await fetchImpl(`https://apis.roblox.com/cloud/v2/universes/${universeId}`, { headers: { 'x-api-key': apiKey } }); }
  catch (e) { return { ok: false, keySet: true, message: `네트워크 오류: ${e.message}` }; }
  if (r.status === 200) { let name = ''; try { name = (await r.json()).displayName ?? ''; } catch { /* 이름 없음 */ } return { ok: true, keySet: true, status: 200, name, message: `연결됨${name ? ': ' + name : ''}` }; }
  const why = { 401: '키가 올바르지 않거나 만료됨', 403: '이 키에 이 게임(또는 읽기) 권한이 없음 — Creator Hub 에서 키에 게임을 추가하세요(게시 권한만 준 키는 읽기 확인이 403 일 수 있음)', 404: '해당 Universe ID 의 게임이 없음', 429: '요청이 너무 많음, 잠시 뒤 다시' }[r.status] ?? '알 수 없는 응답';
  return { ok: false, keySet: true, status: r.status, message: `실패(${r.status}): ${why}` };
}

// 게임 주소(roblox.com/games/…, create.roblox.com/…/places/…) 또는 Place ID 숫자 → 두 ID. 키 없이 공개 조회.
export async function resolvePlace(text, fetchImpl = fetch) {
  const s = String(text ?? '').trim();
  const placeId = /^\d+$/.test(s) ? s : /^(?:https?:\/\/)?(?:[\w-]+\.)?roblox\.com\/(?:[^?#]*\/)?(?:games|places)\/(\d+)/i.exec(s)?.[1];
  if (!placeId) throw new Error('로블록스 게임 주소나 Place ID 숫자를 넣어 주세요');
  const r = await fetchImpl(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`);
  const universeId = r.ok ? (await r.json()).universeId : null;
  if (!universeId) throw new Error(`Place ID ${placeId} 의 게임을 찾지 못했습니다(게시했는지 확인)`);
  return { placeId, universeId: String(universeId) };
}

// 기존 place 에 새 버전 게시(Open Cloud Assets API). 호출 전에 사람이 확인하고 tools/PUBLISH_OK 가 있어야 한다.
export async function publishPlace({ placeId, fileName, data, apiKey, fetchImpl = fetch, waitMs = 3000 } = {}) {
  if (!apiKey) throw new Error('환경변수 ROBLOX_API_KEY 가 없습니다');
  if (!/^\d+$/.test(String(placeId ?? ''))) throw new Error('Place ID 가 없습니다. 먼저 ID 를 등록하세요');
  const form = new FormData();
  form.append('request', JSON.stringify({ assetId: Number(placeId), assetType: 'Place', published: true }));
  form.append('fileContent', new Blob([data], { type: fileName.endsWith('.rbxl') ? 'application/octet-stream' : 'application/xml' }), fileName);
  const headers = { 'x-api-key': apiKey };
  const r = await fetchImpl(`https://apis.roblox.com/assets/v1/assets/${placeId}`, { method: 'PATCH', headers, body: form });
  if (!r.ok) throw new Error(r.status === 401 || r.status === 403 ? `API 키에 이 게임의 게시(universe:publish) 권한이 없습니다(${r.status})` : `게시 실패(${r.status})`);
  const { path } = await r.json();
  for (let i = 0; i < 40; i++) {
    const op = await (await fetchImpl(`https://apis.roblox.com/assets/v1/${path}`, { headers })).json();
    if (op.done) { if (op.error) throw new Error(`게시 실패: ${op.error.message}`); return { version: op.response?.revisionId ?? '' }; }
    await new Promise((res) => setTimeout(res, waitMs));
  }
  throw new Error('게시 결과를 확인하지 못했습니다. Creator Dashboard 에서 확인하세요');
}
