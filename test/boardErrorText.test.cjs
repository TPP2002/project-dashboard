'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const cmds = require('../cli/commands.cjs');

const DASH_ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(DASH_ROOT, 'server', 'server.cjs');
const freePort = require('../scripts/free-port.cjs');

let SRV = null;

function startServer(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      cwd: DASH_ROOT, windowsHide: true,
      env: { ...process.env, DASHBOARD_NO_OPEN: '1', DASHBOARD_POLL_MS: '500', ...env },
    });
    let out = '', err = '', settled = false;
    const done = (fn, arg) => { if (!settled) { settled = true; clearTimeout(timer); fn(arg); } };
    const timer = setTimeout(() => done(reject, new Error('server 启动超时\nSTDOUT:\n' + out + '\nSTDERR:\n' + err)), 15000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/127\.0\.0\.1:(\d+)\//);
      if (m) done(resolve, { child, base: `http://127.0.0.1:${m[1]}` });
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => done(reject, e));
    child.on('exit', (code) => done(reject, new Error('server 提前退出 code=' + code + '\nSTDOUT:\n' + out + '\nSTDERR:\n' + err)));
  });
}

function stopServer(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', resolve);
    try { child.kill(); } catch { resolve(); return; }
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已死 */ } resolve(); }, 3000);
  });
}

async function getJson(base, pathname) {
  const res = await fetch(base + pathname);
  let body = null;
  try { body = await res.json(); } catch { /* 保持 null */ }
  return { status: res.status, body };
}

before(async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'boarderr-')));
  const reg = path.join(dir, 'registry.json');
  fs.writeFileSync(reg, JSON.stringify({ schemaVersion: '1.0', projects: {} }));

  const missingRoot = path.join(dir, 'missing-root');
  cmds.register({ id: 'missing-board', name: '缺板项目', root: missingRoot, registry: reg });
  fs.rmSync(path.join(missingRoot, '.dashboard'), { recursive: true, force: true });

  const brokenRoot = path.join(dir, 'broken-root');
  cmds.register({ id: 'broken-board', name: '坏板项目', root: brokenRoot, registry: reg });
  fs.writeFileSync(path.join(brokenRoot, '.dashboard', 'board.json'), '{ broken json');

  const s = await startServer({
    DASHBOARD_HOME: dir, DASHBOARD_REGISTRY: reg, DASHBOARD_PORT: String(await freePort()),
    DASHBOARD_MODULES: '', DASHBOARD_SCHED_SHARE: path.join(dir, 'unused-share'), DASHBOARD_EVENT_WEBHOOK: '',
  });
  SRV = { ...s, dir };
});

after(async () => {
  if (SRV) {
    await stopServer(SRV.child);
    try { fs.rmSync(SRV.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 清理失败不判红 */ }
  }
});

test('看板文件缺失：/board、/activity、/parallel 都回 404 且错误文本带项目名', async () => {
  for (const pathname of [
    '/api/board/missing-board',
    '/api/activity/missing-board',
    '/api/parallel?project=missing-board',
  ]) {
    const { status, body } = await getJson(SRV.base, pathname);
    assert.equal(status, 404, pathname);
    assert.equal(body.ok, false, pathname);
    assert.match(body.error, /缺板项目/, pathname);
  }
});

test('看板 JSON 损坏：/board、/activity、/parallel 都回 500 且错误文本带项目名', async () => {
  for (const pathname of [
    '/api/board/broken-board',
    '/api/activity/broken-board',
    '/api/parallel?project=broken-board',
  ]) {
    const { status, body } = await getJson(SRV.base, pathname);
    assert.equal(status, 500, pathname);
    assert.equal(body.ok, false, pathname);
    assert.match(body.error, /坏板项目/, pathname);
  }
});
