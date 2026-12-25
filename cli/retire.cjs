'use strict';
/**
 * retire.cjs —— 把不要的项目从看板登记表里摘掉，同时把看板与活动文件留底。
 * 只留底和摘登记，绝不删除项目目录里的任何东西；不替用户解绑云同步。
 */
const fs = require('node:fs');
const path = require('node:path');
const { resolveProject, readRegistry, REGISTRY_PATH } = require('../core/resolveProject.cjs');
const { atomicWriteJsonSync } = require('../core/atomicWrite.cjs');
const { withLock } = require('../core/lock.cjs');

function todayStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function uniquePath(base) {
  if (!fs.existsSync(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}

/** 看板目录里要留底的普通文件；目录或文件不存在就空列表，不报错。 */
function boardFilesToBackup(boardPath) {
  const dir = path.dirname(boardPath);
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return []; }
  return entries
    .filter((entry) => entry.isFile()
      && (entry.name === path.basename(boardPath) || /^activity-.*\.json$/.test(entry.name) || entry.name.endsWith('.jsonl')))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

function retire(flags) {
  const id = Array.isArray(flags._) ? flags._[0] : flags._;
  if (!id || id === true) throw new Error('缺参数。用法: retire <项目id> [--dry-run]');
  const registryPath = flags.registry && flags.registry !== true ? path.resolve(String(flags.registry)) : REGISTRY_PATH;
  const stamp = todayStamp();
  const dryRun = flags['dry-run'] === true;

  return withLock(registryPath + '.lock', () => {
    const reg = readRegistry(registryPath);
    reg.projects = reg.projects || {};
    const entry = reg.projects[id];
    if (!entry) throw new Error(`未登记的项目「${id}」：登记表里没有它，未做任何改动`);
    if (entry.cloud && entry.cloud.enabled === true) {
      throw new Error(`项目还开着云同步，先跑 cloud detach ${id}`);
    }

    const proj = resolveProject(id, { registryPath });
    const name = entry.name || (proj && proj.name) || id;
    const dataDir = path.dirname(registryPath);
    const retiredDir = uniquePath(path.join(dataDir, 'retired', `${id}-${stamp}`));
    const registryBackup = uniquePath(path.join(dataDir, `registry.json.bak-${stamp}-retire-${id}`));
    if (dryRun) {
      const total = 1 + boardFilesToBackup(proj.board).length;
      return {
        ok: true,
        dryRun: true,
        retiredDir,
        files: total,
        text: `[dry-run] 将在 ${retiredDir} 留底 ${total} 个文件（不写任何文件）`,
      };
    }

    fs.mkdirSync(retiredDir, { recursive: true });
    atomicWriteJsonSync(path.join(retiredDir, 'registry-entry.json'), entry);
    let total = 1;
    if (fs.existsSync(path.dirname(proj.board))) {
      withLock(proj.lock, () => {
        const files = boardFilesToBackup(proj.board);
        for (const src of files) {
          fs.copyFileSync(src, path.join(retiredDir, path.basename(src)));
        }
        total += files.length;
      });
    }
    fs.copyFileSync(registryPath, registryBackup);
    delete reg.projects[id];
    const mode = fs.statSync(registryPath).mode & 0o7777;
    atomicWriteJsonSync(registryPath, reg);
    try { fs.chmodSync(registryPath, mode); }
    catch (err) { if (process.platform !== 'win32') throw err; }

    return {
      ok: true,
      retiredDir,
      registryBackup,
      files: total,
      text: [
        `已把「${name}」从看板登记表摘掉`,
        `留底在 ${retiredDir}（${total} 个文件）`,
        '调度台名单里如有同名项目，要另外下线',
      ].join('\n'),
    };
  });
}

module.exports = { retire };
