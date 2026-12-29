// Electron 메인 프로세스: 엔진을 띄우고 IPC 로 화면과 연결한다(로컬 서버 없음).
const { app, BrowserWindow, ipcMain, dialog, Notification } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

let win = null;
let engine = null;
let EngineClass = null;
const mapsPath = () => path.join(app.getPath('userData'), 'maps.json');
const readMaps = () => { try { return JSON.parse(fs.readFileSync(mapsPath(), 'utf8')); } catch { return []; } };
const writeMaps = (m) => { fs.mkdirSync(path.dirname(mapsPath()), { recursive: true }); fs.writeFileSync(mapsPath(), JSON.stringify(m, null, 2)); };
const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');
const readSettings = () => { try { return JSON.parse(fs.readFileSync(settingsPath(), 'utf8')); } catch { return {}; } };
const writeSettings = (s) => { fs.mkdirSync(path.dirname(settingsPath()), { recursive: true }); fs.writeFileSync(settingsPath(), JSON.stringify(s, null, 2)); };
// 프로젝트 폴더 기본값: 앱 폴더의 상위(맵). 설치본/포터블이면 실행 파일 폴더의 상위.
// 앱 이름을 바꿔도 등록한 게임·설정이 남도록 설정 폴더는 처음 이름 그대로 쓴다(--user-data-dir 를 준 시험은 제외)
if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', path.join(app.getPath('appData'), '맵 자동 제작'));
const defaultRoot = () => process.env.MAPAPP_ROOT || (app.isPackaged ? path.resolve(process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath), '..') : path.resolve(__dirname, '..'));
const currentRoot = () => readSettings().root || defaultRoot();

async function openEngine(root) {
  if (!EngineClass) EngineClass = (await import(pathToFileURL(path.join(__dirname, 'engine', 'engine.mjs')).href)).Engine;
  if (engine) { try { await engine.stop(); } catch { /* 무시 */ } engine.removeAllListeners(); }
  engine = new EngineClass(root);
  await engine.load();
  const send = (ch, p) => { if (win && !win.isDestroyed()) win.webContents.send(ch, p); };
  const status = new Map(engine.snapshot().tasks.map((t) => [t.id, t.status]));
  engine.on('state', (s) => { send('engine:state', s); notifyChanges(status, s.tasks); });
  engine.on('agent-line', (l) => send('engine:agent-line', l));
  engine.on('log', (l) => send('engine:log', l));
  return engine;
}

// 다른 일을 하고 있어도 알 수 있게 윈도우 알림을 띄운다.
const NOTICE = { reviewing: '검토 시작', passed: '통과', blocked: '막힘 — 확인 필요', human: '승인 필요' };
function notifyChanges(seen, tasks) {
  // 마지막 일감이 통과하는 순간 한 번: 보고를 보라고 알린다
  if (tasks.length && tasks.every((t) => t.status === 'passed') && tasks.some((t) => seen.has(t.id) && seen.get(t.id) !== 'passed') && Notification.isSupported()) new Notification({ title: '일이 모두 끝났습니다', body: '홈에서 회사 보고를 확인하세요.' }).show();
  for (const t of tasks) {
    const prev = seen.get(t.id); seen.set(t.id, t.status);
    if (prev === t.status || !NOTICE[t.status] || !Notification.isSupported()) continue;
    const n = new Notification({ title: `${NOTICE[t.status]} · ${t.id}`, body: t.reason || t.title, silent: t.status === 'reviewing' });
    n.on('click', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
    n.show();
    if (t.status === 'blocked' || t.status === 'human') win?.flashFrame(true);
  }
}

function handle(name, fn) {
  ipcMain.handle(name, async (_e, ...args) => {
    try { return { ok: true, data: await fn(...args) }; } catch (e) { return { ok: false, error: e.message || String(e) }; }
  });
}

function registerIpc() {
  handle('snapshot', () => engine.snapshot());
  handle('start', () => engine.start());
  handle('pause', () => engine.pause());
  handle('resume', () => engine.resume());
  handle('stop', () => engine.stop());
  handle('stopAgent', (role) => engine.stopAgent(role));
  handle('sendMessage', (role, text) => engine.sendMessage(role, text));
  handle('approve', (id) => engine.approve(id));
  handle('retry', (id) => engine.retry(id));
  handle('submitPlan', (p) => engine.submitPlan(p));
  handle('submitIdea', async (p) => {
    const r = await engine.submitIdea(p);
    const list = readMaps();
    if (!list.some((x) => x.root === engine.root)) writeMaps([...list, { id: 'm' + Date.now(), name: path.basename(engine.root), root: engine.root, universeId: '', placeId: '', registeredAt: new Date().toISOString(), version: 0, history: [] }]);
    return r;
  });
  handle('requestRevision', (id, c) => engine.requestRevision(id, c));
  handle('testModel', (role) => engine.testModel(role));
  handle('modelList', () => Object.entries(engine.models.roles).map(([key, r]) => ({ key, name: r.name, provider: r.provider, command: r.command, strengths: r.strengths ?? '' })));
  handle('modelCatalog', () => engine.modelCatalog());
  handle('submitMetrics', (p) => engine.submitMetrics(p));
  handle('submitWeeklyReview', () => engine.submitWeeklyReview());
  handle('setLiveops', (p) => engine.setLiveops(p));
  handle('listReports', async () => { const d = path.join(engine.root, 'docs', 'reports'); try { return fs.readdirSync(d).filter((f) => f.endsWith('.md')).sort(); } catch { return []; } });
  handle('latestReport', () => { const d = path.join(engine.root, 'docs', 'reports'); try { const [r] = fs.readdirSync(d).filter((f) => f.endsWith('.md')).map((f) => ({ rel: `docs/reports/${f}`, at: fs.statSync(path.join(d, f)).mtimeMs })).sort((a, b) => b.at - a.at); return r ?? null; } catch { return null; } });
  handle('setAutoFix', (on) => engine.setAutoFix(on));
  handle('setTokenSaver', (m) => engine.setTokenSaver(m));
  handle('setRunLimit', (n) => engine.setRunLimit(n));
  // ---- 내 맵(출시한 맵 목록). 키는 저장하지 않고 ID·폴더·이력만 앱 설정 폴더의 maps.json 에 둔다. ----
  handle('listMaps', () => ({ maps: readMaps(), current: engine.root, apiKeySet: !!process.env.ROBLOX_API_KEY }));
  handle('saveMap', (m) => {
    const name = String(m?.name ?? '').trim(); if (!name) throw new Error('맵 이름이 비어 있음');
    for (const k of ['universeId', 'placeId']) if (m[k] && !/^\d+$/.test(String(m[k]))) throw new Error(`${k === 'universeId' ? 'Universe ID' : 'Place ID'} 는 숫자여야 함`);
    const list = readMaps(); const root = m.root || engine.root;
    const cur = list.find((x) => x.id === m.id);
    if (cur) Object.assign(cur, { name, root, universeId: m.universeId ?? '', placeId: m.placeId ?? '' });
    else list.push({ id: 'm' + Date.now(), name, root, universeId: m.universeId ?? '', placeId: m.placeId ?? '', registeredAt: new Date().toISOString(), version: 0, history: [] });
    writeMaps(list); return list;
  });
  handle('mapDocs', async (id) => {
    const m = readMaps().find((x) => x.id === id); if (!m) throw new Error('맵을 찾을 수 없음');
    const { projectDocs } = await import(pathToFileURL(path.join(__dirname, 'engine', 'engine.mjs')).href);
    return projectDocs(m.root);
  });
  handle('removeMap', (id) => { const list = readMaps().filter((x) => x.id !== id); writeMaps(list); return list; });
  handle('addMapHistory', ({ id, label, note }) => {
    const list = readMaps(); const m = list.find((x) => x.id === id); if (!m) throw new Error('맵을 찾을 수 없음');
    m.version = (m.version ?? 0) + 1; m.history = [{ at: new Date().toISOString(), version: m.version, label: String(label ?? ''), note: String(note ?? '') }, ...(m.history ?? [])].slice(0, 100);
    writeMaps(list); return list;
  });
  handle('openMap', async (id) => {
    const m = readMaps().find((x) => x.id === id); if (!m) throw new Error('맵을 찾을 수 없음');
    if (!fs.existsSync(m.root)) throw new Error(`프로젝트 폴더가 없음: ${m.root}`);
    writeSettings({ ...readSettings(), root: m.root }); await openEngine(m.root); return engine.snapshot();
  });
  handle('checkRoblox', async (universeId) => { const { checkUniverse } = await import(pathToFileURL(path.join(__dirname, 'engine', 'roblox.mjs')).href); return checkUniverse({ universeId, apiKey: process.env.ROBLOX_API_KEY }); });
  handle('registerIds', async (id, text) => {
    const { resolvePlace } = await import(pathToFileURL(path.join(__dirname, 'engine', 'roblox.mjs')).href);
    const ids = await resolvePlace(text);
    const list = readMaps(); const m = list.find((x) => x.id === id); if (!m) throw new Error('맵을 찾을 수 없음');
    Object.assign(m, ids); writeMaps(list); return ids;
  });
  handle('mapStats', async () => {
    const m = readMaps().find((x) => x.root === engine.root);
    const { fetchStats, summarize } = await import(pathToFileURL(path.join(__dirname, 'engine', 'metrics.mjs')).href);
    const stats = await fetchStats({ universeId: m?.universeId, apiKey: process.env.ROBLOX_API_KEY });
    return { ...stats, text: summarize(stats) };
  });
  handle('publishMap', async (id) => {
    const list = readMaps(); const m = list.find((x) => x.id === id); if (!m) throw new Error('맵을 찾을 수 없음');
    if (!fs.existsSync(path.join(m.root, 'tools', 'PUBLISH_OK'))) throw new Error('게시 잠금 상태입니다. 게시하려면 이 맵 폴더에 tools/PUBLISH_OK 파일을 직접 만드세요');
    const dir = path.join(m.root, 'studio');
    const files = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((f) => /\.rbxlx?$/i.test(f) && !/^BetaMap|-QA\./i.test(f));
    if (files.length !== 1) throw new Error(`게시할 맵 파일을 정할 수 없습니다(studio 폴더에 ${files.length}개)`);
    const { response } = await dialog.showMessageBox(win, { type: 'warning', buttons: ['취소', '게시'], defaultId: 0, cancelId: 0, message: `"${m.name}" 을(를) 실제 게임에 게시합니다`, detail: `파일 studio/${files[0]} · Place ID ${m.placeId || '-'}\n플레이어에게 바로 반영됩니다.` });
    if (response !== 1) return { canceled: true };
    const { publishPlace } = await import(pathToFileURL(path.join(__dirname, 'engine', 'roblox.mjs')).href);
    const r = await publishPlace({ placeId: m.placeId, fileName: files[0], data: fs.readFileSync(path.join(dir, files[0])), apiKey: process.env.ROBLOX_API_KEY });
    m.version = (m.version ?? 0) + 1; m.history = [{ at: new Date().toISOString(), version: m.version, label: '', note: `앱에서 게시(로블록스 버전 ${r.version})` }, ...(m.history ?? [])].slice(0, 100);
    writeMaps(list); return r;
  });
  handle('readDoc', (rel) => engine.readDoc(rel));
  handle('submitRequest', (p) => engine.submitRequest(p));
  handle('submitFeedback', (t) => engine.submitFeedback(t));
  handle('listFeedback', () => engine.listFeedback());
  handle('actFeedback', (id, a) => engine.actFeedback(id, a));
  handle('runChecks', (names) => engine.runChecksNow(names));
  handle('agentLog', (role) => engine.getAgentLog(role));
  handle('getModels', () => ({ text: JSON.stringify(engine.models, null, 2), file: path.join(engine.root, 'tools', 'models.json') }));
  handle('saveModels', async (text) => { let o; try { o = JSON.parse(text); } catch (e) { throw new Error('JSON 문법 오류: ' + e.message); } await engine.saveModels(o); return true; });
  handle('getSettings', () => ({ studio: !!engine.studioMcp, root: engine.root, defaultRoot: defaultRoot(), cfg: engine.cfg, appVersion: app.getVersion(), userData: app.getPath('userData') }));
  handle('pickFolder', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] }); return r.canceled ? null : r.filePaths[0]; });
  handle('pickFile', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: '문서', extensions: ['md', 'txt', 'json'] }, { name: '모든 파일', extensions: ['*'] }] });
    if (r.canceled) return null;
    return { path: r.filePaths[0], text: fs.readFileSync(r.filePaths[0], 'utf8').replace(/^\uFEFF/, '') };
  });
  handle('setRoot', async (dir) => {
    if (!dir || !fs.existsSync(dir)) throw new Error('폴더가 없습니다');
    writeSettings({ ...readSettings(), root: dir });
    await openEngine(dir);
    return engine.snapshot();
  });
}

async function createWindow() {
  win = new BrowserWindow({ width: 1280, height: 820, minWidth: 900, minHeight: 600, title: 'BlockCrew', icon: path.join(__dirname, 'renderer', 'icon.png'), webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  win.setMenuBarVisibility(false);
  if (process.env.MAPAPP_SELFTEST) win.webContents.on('console-message', (_e, level, message) => console.log('[renderer]', level, message));
  await win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// 시험용: MAPAPP_SELFTEST=<폴더> 이면 화면별 스크린샷과 IPC 결과를 저장하고 종료한다.
async function selfTest(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const report = { views: {} };
  await wait(1200);
  const snap = await win.webContents.executeJavaScript('window.api.snapshot()');
  report.snapshot = { ok: snap.ok, tasks: snap.data?.tasks?.length, mode: snap.data?.mode, roles: Object.keys(snap.data?.roles ?? {}) };
  const planRes = await win.webContents.executeJavaScript(`window.api.submitPlan({title:'셀프테스트 기획', text:'테스트 기획서 본문'})`);
  report.submitPlan = planRes;
  const reqRes = await win.webContents.executeJavaScript(`window.api.submitRequest({kind:'bug', text:'셀프테스트 버그'})`);
  report.submitRequest = reqRes;
  const models = await win.webContents.executeJavaScript('window.api.getModels()');
  report.modelsRoles = Object.keys(JSON.parse(models.data.text).roles);
  for (const v of ['chat', 'maps', 'board', 'agents', 'ops', 'checks', 'settings']) {
    await win.webContents.executeJavaScript(`document.querySelector('[data-view="${v}"]').click()`);
    if (v === 'checks') { await win.webContents.executeJavaScript(`document.querySelector('#run-checks').click()`); await wait(1500); }
    await wait(500);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir, `${v}.png`), img.toPNG());
    report.views[v] = await win.webContents.executeJavaScript(`document.querySelector('#view-${v}').innerText.length`);
  }
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  app.exit(0);
}

const single = app.requestSingleInstanceLock();
if (!single) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  // 윈도우 알림은 앱 식별자가 있어야 뜬다.
  app.setAppUserModelId(app.isPackaged ? 'local.map.autobuilder' : process.execPath);
  app.whenReady().then(async () => {
    try { await openEngine(process.env.MAPAPP_SELFTEST ? (process.env.MAPAPP_ROOT || defaultRoot()) : currentRoot()); } catch (e) { dialog.showErrorBox('엔진 시작 실패', e.stack || e.message); }
    registerIpc();
    // --autostart: 다시 켠 뒤 바로 이어서 진행한다(사용자가 중지해 둔 상태면 그대로 둔다).
    if (process.argv.includes('--autostart') && engine && !fs.existsSync(engine.stopPath)) engine.start().catch((e) => dialog.showErrorBox('자동 시작 실패', e.message));
    setInterval(() => { engine?.refreshUsage().catch(() => {}); }, 10000);
    await createWindow();
    if (process.env.MAPAPP_SELFTEST) selfTest(process.env.MAPAPP_SELFTEST).catch((e) => { console.error(e); app.exit(1); });
  });
  app.on('before-quit', () => { if (engine) { try { engine.killAll(); } catch { /* 무시 */ } } });
  app.on('window-all-closed', async () => { if (engine) { try { await engine.stop(); } catch { /* 무시 */ } } app.quit(); });
}
