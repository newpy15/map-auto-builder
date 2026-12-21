import { promises as fs, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

export const iso = (t = Date.now()) => new Date(t).toISOString();
export const exists = (p) => existsSync(p);

export async function readText(path, fallback = '') {
  try { return (await fs.readFile(path, 'utf8')).replace(/^\uFEFF/, ''); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
export async function readJson(path, fallback = null) {
  const t = await readText(path, '');
  if (!t.trim()) return fallback;
  try { return JSON.parse(t); } catch (e) { throw new Error(`JSON 오류 ${path}: ${e.message}`); }
}
export async function writeAtomic(path, data) {
  await fs.mkdir(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  await fs.writeFile(tmp, data, 'utf8');
  await fs.rename(tmp, path);
}
export const writeJson = (p, o) => writeAtomic(p, JSON.stringify(o, null, 2) + '\n');
export async function appendLine(path, line) {
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.appendFile(path, line + '\n', 'utf8');
}
export async function firstLine(path) {
  const t = await readText(path, '');
  return t.split(/\r?\n/).find((l) => l.trim() !== '')?.trim() ?? '';
}
export async function walk(dir, { exts, skipNames = [], maxBytes = 2_000_000 } = {}) {
  const out = [];
  async function rec(d) {
    let entries;
    try { entries = await fs.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (skipNames.includes(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) { await rec(p); continue; }
      if (!e.isFile()) continue;
      const dot = e.name.lastIndexOf('.');
      const ext = dot >= 0 ? e.name.slice(dot).toLowerCase() : '';
      if (exts && !exts.has(ext)) continue;
      try { if ((await fs.stat(p)).size > maxBytes) continue; } catch { continue; }
      out.push(p);
    }
  }
  await rec(dir);
  return out;
}
export const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
