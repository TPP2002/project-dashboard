'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cmds = require('../cli/commands.cjs');
const { retire } = require('../cli/retire.cjs');

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'retire-')));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ } });
  return dir;
}

function setup(t, id, name, extra = {}) {
  const dir = tempDir(t);
  const reg = path.join(dir, 'registry.json');
  const root = path.join(dir, id);
  cmds.register({ id, name, root, registry: reg, ...extra });
  const board = path.join(root, '.dashboard', 'board.json');
  return { dir, reg, root, board };
}

function listFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      for (const child of listFiles(path.join(dir, entry.name))) out.push(entry.name + '/' + child);
    } else out.push(entry.name);
  }
  return out.sort();
}

test('R1 正常退役：摘登记、留底逐字节一致、备份存在、项目目录一个不少', (t) => {
  const env = setup(t, 'gone', '退役项目');
  const keep = path.join(env.dir, 'keep');
  cmds.register({ id: 'keep', name: '保留项目', root: keep, registry: env.reg });
  const keepBoard = path.join(keep, '.dashboard', 'board.json');

  const boardDir = path.dirname(env.board);
  const activity = path.join(boardDir, 'activity-202601.json');
  const events = path.join(boardDir, 'events.jsonl');
  fs.writeFileSync(activity, '[]\n');
  fs.writeFileSync(events, '{"a":1}\n');
  fs.mkdirSync(path.join(boardDir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(boardDir, 'nested', 'extra.json'), '{"nested":true}\n');
  fs.writeFileSync(path.join(boardDir, 'leftover.lock'), 'lock');

  const original = {
    board: fs.readFileSync(env.board),
    activity: fs.readFileSync(activity),
    events: fs.readFileSync(events),
  };
  const registryBefore = JSON.parse(fs.readFileSync(env.reg, 'utf8'));
  const registryBytesBefore = fs.readFileSync(env.reg);
  const goneEntryBefore = registryBefore.projects.gone;
  const keepEntryBefore = JSON.stringify(registryBefore.projects.keep);
  const projectFilesBefore = listFiles(env.root);

  const result = retire({ _: ['gone'], registry: env.reg });
  assert.notEqual(result.ok, false);

  const registryAfter = JSON.parse(fs.readFileSync(env.reg, 'utf8'));
  assert.equal('gone' in registryAfter.projects, false);
  assert.equal('keep' in registryAfter.projects, true);
  assert.equal(JSON.stringify(registryAfter.projects.keep), keepEntryBefore);
  assert.ok(JSON.stringify(registryAfter.projects.keep) === JSON.stringify(registryBefore.projects.keep));

  const retiredRoot = path.join(env.dir, 'retired');
  const dirs = fs.readdirSync(retiredRoot).filter((n) => n.startsWith('gone-'));
  assert.equal(dirs.length, 1);
  const retiredDir = path.join(retiredRoot, dirs[0]);
  assert.match(dirs[0], /^gone-\d{8}$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(retiredDir, 'registry-entry.json'), 'utf8')), goneEntryBefore);
  assert.ok(fs.readFileSync(path.join(retiredDir, 'board.json')).equals(original.board));
  assert.ok(fs.readFileSync(path.join(retiredDir, 'activity-202601.json')).equals(original.activity));
  assert.ok(fs.readFileSync(path.join(retiredDir, 'events.jsonl')).equals(original.events));
  assert.deepEqual(fs.readdirSync(retiredDir).sort(), ['activity-202601.json', 'board.json', 'events.jsonl', 'registry-entry.json']);

  const backups = fs.readdirSync(env.dir).filter((n) => /^registry\.json\.bak-\d{8}-retire-gone$/.test(n));
  assert.equal(backups.length, 1);
  assert.ok(fs.readFileSync(path.join(env.dir, backups[0])).equals(registryBytesBefore));

  assert.deepEqual(listFiles(env.root), projectFilesBefore);
  assert.ok(fs.existsSync(env.board));
  assert.ok(fs.existsSync(keepBoard));

  const lines = result.text.split('\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[0].includes('退役项目'));
  assert.ok(lines[1].includes(retiredDir));
  assert.ok(lines[1].includes('4 个文件'));
  assert.ok(lines[2].includes('调度台'));
});

test('R2 看板文件本来就不存在：照样退役，留底只有 registry-entry.json', (t) => {
  const env = setup(t, 'gone2', '无板项目');
  fs.rmSync(path.join(env.root, '.dashboard'), { recursive: true, force: true });

  const result = retire({ _: ['gone2'], registry: env.reg });
  assert.notEqual(result.ok, false);
  const registryAfter = JSON.parse(fs.readFileSync(env.reg, 'utf8'));
  assert.equal('gone2' in registryAfter.projects, false);

  const retiredDir = path.join(env.dir, 'retired', fs.readdirSync(path.join(env.dir, 'retired'))[0]);
  assert.deepEqual(fs.readdirSync(retiredDir), ['registry-entry.json']);
  assert.ok(result.text.includes('1 个文件'));
});

test('R3 未知 id 与开着云同步的项目都报错，登记表不变且不产生留底目录', (t) => {
  const env = setup(t, 'keep', '保留项目');
  const before = fs.readFileSync(env.reg);
  assert.throws(() => retire({ _: ['nope'], registry: env.reg }), /未登记|不存在/);
  assert.ok(fs.readFileSync(env.reg).equals(before));
  assert.equal(fs.existsSync(path.join(env.dir, 'retired')), false);

  const regData = JSON.parse(fs.readFileSync(env.reg, 'utf8'));
  regData.projects.keep.cloud = { enabled: true, remoteProjectId: 'remote' };
  fs.writeFileSync(env.reg, JSON.stringify(regData, null, 2) + '\n');
  const cloudBefore = fs.readFileSync(env.reg);
  assert.throws(() => retire({ _: ['keep'], registry: env.reg }), /cloud detach keep/);
  assert.ok(fs.readFileSync(env.reg).equals(cloudBefore));
  assert.equal(fs.existsSync(path.join(env.dir, 'retired')), false);
});

test('R4 --dry-run 只打印文件数与去处，不写任何文件', (t) => {
  const env = setup(t, 'dry', '演练项目');
  const boardDir = path.dirname(env.board);
  fs.writeFileSync(path.join(boardDir, 'activity-202602.json'), '[]\n');
  const beforeReg = fs.readFileSync(env.reg);
  const beforeFiles = listFiles(env.dir);

  const result = retire({ _: ['dry'], registry: env.reg, 'dry-run': true });
  assert.notEqual(result.ok, false);
  assert.ok(result.text.includes('3 个文件'));
  assert.ok(result.text.includes(path.join(env.dir, 'retired')));
  assert.ok(fs.readFileSync(env.reg).equals(beforeReg));
  assert.equal(fs.existsSync(path.join(env.dir, 'retired')), false);
  assert.deepEqual(listFiles(env.dir), beforeFiles);
  assert.equal(JSON.parse(fs.readFileSync(env.reg, 'utf8')).projects.dry.name, '演练项目');
});

test('R5 同一天退役两次同名 id：第二次留底目录带 -2，第一次留底不被覆盖', (t) => {
  const env = setup(t, 'twice', '重登项目');
  retire({ _: ['twice'], registry: env.reg });
  const retiredRoot = path.join(env.dir, 'retired');
  const firstDir = path.join(retiredRoot, fs.readdirSync(retiredRoot).find((n) => /^twice-\d{8}$/.test(n)));
  const firstEntry = fs.readFileSync(path.join(firstDir, 'registry-entry.json'));
  const firstBoard = fs.readFileSync(path.join(firstDir, 'board.json'));

  cmds.register({ id: 'twice', name: '重登项目', root: env.root, registry: env.reg });
  retire({ _: ['twice'], registry: env.reg });

  const dirs = fs.readdirSync(retiredRoot).sort();
  assert.equal(dirs.length, 2);
  assert.ok(dirs.some((n) => /^twice-\d{8}$/.test(n)));
  assert.ok(dirs.some((n) => /^twice-\d{8}-2$/.test(n)));
  assert.ok(fs.readFileSync(path.join(firstDir, 'registry-entry.json')).equals(firstEntry));
  assert.ok(fs.readFileSync(path.join(firstDir, 'board.json')).equals(firstBoard));
});

test('R6 留底自定义看板文件', (t) => {
  const dir = tempDir(t);
  const reg = path.join(dir, 'registry.json');
  const root = path.join(dir, 'project');
  const board = path.join(root, 'custom-board.json');
  cmds.register({ id: 'custom', name: '自定义', root, board, registry: reg });
  const original = fs.readFileSync(board);
  const result = retire({ _: ['custom'], registry: reg });
  assert.deepEqual(fs.readFileSync(path.join(result.retiredDir, 'custom-board.json')), original);
});

test('R7 复制看板时项目锁已持有', (t) => {
  const env = setup(t, 'locked', '锁测试');
  const originalCopy = fs.copyFileSync;
  let observed = false;
  fs.copyFileSync = function (src, ...args) {
    if (src === env.board) {
      assert.throws(() => fs.openSync(env.board + '.lock', 'wx'), { code: 'EEXIST' });
      assert.equal(JSON.parse(fs.readFileSync(env.board + '.lock', 'utf8')).pid, process.pid);
      observed = true;
    }
    return originalCopy.call(this, src, ...args);
  };
  try { retire({ _: ['locked'], registry: env.reg }); }
  finally { fs.copyFileSync = originalCopy; }
  assert.equal(observed, true);
});

test('R8 项目目录缺失时不会重新创建', (t) => {
  const env = setup(t, 'missing', '缺失目录');
  fs.rmSync(env.root, { recursive: true, force: true });
  retire({ _: ['missing'], registry: env.reg });
  assert.equal(fs.existsSync(env.root), false);
});

test('R9 登记表权限保持不变', { skip: process.platform === 'win32' }, (t) => {
  const env = setup(t, 'mode', '权限');
  fs.chmodSync(env.reg, 0o600);
  retire({ _: ['mode'], registry: env.reg });
  assert.equal(fs.statSync(env.reg).mode & 0o777, 0o600);
});
