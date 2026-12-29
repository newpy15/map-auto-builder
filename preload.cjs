const { contextBridge, ipcRenderer } = require('electron');
const call = (name) => (...args) => ipcRenderer.invoke(name, ...args);
const names = ['snapshot', 'start', 'pause', 'resume', 'stop', 'stopAgent', 'sendMessage', 'approve', 'retry', 'submitPlan', 'submitIdea', 'requestRevision', 'readDoc', 'testModel', 'listMaps', 'saveMap', 'removeMap', 'mapDocs', 'registerIds', 'mapStats', 'publishMap', 'addMapHistory', 'openMap', 'checkRoblox', 'setTokenSaver', 'setAutoFix', 'setRunLimit', 'submitMetrics', 'submitWeeklyReview', 'setLiveops', 'listReports', 'latestReport', 'modelCatalog', 'modelList', 'submitRequest', 'submitFeedback', 'listFeedback', 'actFeedback', 'runChecks', 'agentLog', 'getModels', 'saveModels', 'getSettings', 'pickFolder', 'pickFile', 'setRoot'];
const api = Object.fromEntries(names.map((n) => [n, call(n)]));
api.on = (channel, cb) => {
  if (!['engine:state', 'engine:agent-line', 'engine:log'].includes(channel)) return;
  ipcRenderer.on(channel, (_e, payload) => cb(payload));
};
contextBridge.exposeInMainWorld('api', api);
