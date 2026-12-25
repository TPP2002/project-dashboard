'use strict';
/**
 * launcherSelfHeal.test.cjs —— 看护进程自愈重启（DASH-SERVER-SELF-HEAL-1029）。
 *
 * 钉死的行为：
 *   · server 自发崩溃（非 SIGINT/SIGTERM、非看护主动停树、非票据终态/消失、非共享盘持续不可读）
 *     → 持同一张常驻票按 1s→2s→4s→…封顶 60s 退避重启（同一 argv/env/cwd，serverPid 变、票号不变）。
 *   · 人类意图信号（SIGINT/SIGTERM）：不自愈重启，看护按停机收场。
 *   · 10 分钟内第 6 次连续崩溃 → 放弃自愈，把最近一次崩溃（at/code/signal/count）落盘到归属登记后收场。
 *   · 退避计时器必须 unref，收场时清掉，不吊住看护退出。
 *
 * 全部用假 spawn / 假 stopTree / 假客户端，不起真服务、不连真共享盘、不动生产登记。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const lr = require('../core/launcherRuntime.cjs');

const SHAM = 'a'.repeat(40);
const tmp = (p) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const clean = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 清理失败不判红 */ } };

function makeEnv() {
  const dir = tmp('selfheal-');
  const share = path.join(dir, 'share');
  fs.mkdirSync(share, { recursive: true });
  const recordFile = path.join(dir, 'launcher-instance.json');
  return { dir, share, recordFile };
}

/** 假 server 子进程：真实事件发射；crash() 模拟自发退出、signalExit() 模拟人类信号退出。 */
function makeFakeChild(pid) {
  const c = new EventEmitter();
  c.pid = pid;
  c._exited = false;
  c.crash = (code = 1) => { if (c._exited) return; c._exited = true; c.emit('exit', code, null); };
  c.signalExit = (sig) => { if (c._exited) return; c._exited = true; c.emit('exit', null, sig); };
  return c;
}

/**
 * 看护 deps 注入基座：假客户端（票面 granted）+ 假 spawn（每次返回新假子进程，按 exitPlan 编排第几次崩溃）
 * + 假 stopTree（总是确认停成）+ 真 confirmOwn/updateOwn（走 record.write.lock 临界区，与既有用例同口径）。
 * exitPlan：每次 spawn 后该子进程是否自爆（数字=退出码，null=稳住）。kill 默认不抛 = 包装进程活着。
 */
function makeWatchDeps(env, { ticketId, wrapperPid, exitPlan, over = {} }) {
  let nextPid = 5000;
  let idx = 0;
  let wrapperDead = false;
  const spawned = [];
  const spawnTimes = [];
  const priorityCalls = [];
  const d = {
    platform: process.platform,
    cwd: env.dir,
    env: { SCHED_PERMIT: `${ticketId}:a1:TOK`, SCHED_GRANTED_CORES: '1' },
    intervalMs: 20,
    shareFailBudgetMs: 1000,
    hostname: os.hostname(),
    ppid: wrapperPid,
    spawn: () => {
      const pid = nextPid++;
      const c = makeFakeChild(pid);
      spawned.push(c);
      spawnTimes.push(Date.now());
      const plan = exitPlan[idx++];
      if (plan !== null && plan !== undefined) setTimeout(() => c.crash(plan), 5); // 短暂存活后自爆，确保 wireChild 已接线
      return c;
    },
    stopTree: async () => ({ ok: true }),
    setPriority: (pid, priority) => { priorityCalls.push([pid, priority]); },
    confirmOwn: lr.confirmOwnRecordLocked,
    updateOwn: lr.updateOwnRecordLocked,
    verifyGrant: async () => ({ ok: true }),
    client: {
      status: () => ({ state: 'granted' }),
      residentLeaseFile: (share, id) => path.join(share, 'sched', 'leases', `${id}.json`),
      cancel: async () => ({ exitCode: 0 }),
    },
    log: () => {},
    err: () => {},
    kill: (pid) => { if (wrapperDead) { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; } },
    exit: () => {},
    ...over,
  };
  d._setWrapperDead = (v) => { wrapperDead = v; };
  d._spawned = spawned;
  d._spawnTimes = spawnTimes;
  d._priorityCalls = priorityCalls;
  return d;
}

async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) { if (fn()) return true; if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 20)); }
}

test('自愈：server 自发崩溃两次后稳住 → 退避重启 3 次、serverPid 变而票号不变、时延 1s/2s', { timeout: 30000 }, async () => {
  const e = makeEnv();
  const T = 'tk-' + 'a'.repeat(20);
  const W = 4242;
  lr.writeRecord(e.recordFile, { schema: 1, hostname: os.hostname(), mode: 'strict', key: 'k', ticketId: T, wrapperPid: W, serverPid: null });
  const d = makeWatchDeps(e, { ticketId: T, wrapperPid: W, exitPlan: [1, 1, null] });
  const p = lr.runWatchServer({ ticketId: T, share: e.share, wrapperPid: W, record: e.recordFile, server: 'server.cjs', key: 'k' }, d);
  assert.ok(await waitFor(() => d._spawned.length >= 3), '应当退避重启到第三次（前两次崩溃、第三次稳住）');
  await new Promise((r) => setTimeout(r, 300)); // 第三次稳住：不应再有新的 spawn
  assert.equal(d._spawned.length, 3, '第三次之后不应再重启');
  const pids = d._spawned.map((c) => c.pid);
  assert.notEqual(pids[0], pids[1], '重启复用同一 argv/env/cwd，但 server 子进程是新的（pid 变）');
  assert.notEqual(pids[1], pids[2], '第二次重启同样是新子进程');
  const rec = lr.readRecord(e.recordFile);
  assert.equal(rec.ticketId, T, '常驻票号全程不变（不撤不换）');
  assert.equal(rec.serverPid, pids[2], '登记里的 serverPid 指向当前活着的子进程');
  // 退避时延序列：第一次重启≈1s，第二次≈2s（容差 ±50%）
  const d1 = d._spawnTimes[1] - d._spawnTimes[0];
  const d2 = d._spawnTimes[2] - d._spawnTimes[1];
  assert.ok(d1 >= 500 && d1 <= 1500, `第一次退避应≈1s，实际 ${d1}ms`);
  assert.ok(d2 >= 1000 && d2 <= 3000, `第二次退避应≈2s，实际 ${d2}ms`);
  d._setWrapperDead(true); // 收场：让包装进程死，看护停服退出
  await p;
  assert.ok(lr.readRecord(e.recordFile).serverExitedAt, '收场补记 server 退出时刻');
  clean(e.dir);
});

for (const trigger of ['SIGINT', 'terminal']) {
  test(`退避等待期间 ${trigger}：及时收场、不停已退出的子进程、不再重启`, { timeout: 10000 }, async (t) => {
    const e = makeEnv();
    const T = 'tk-' + 'd'.repeat(20);
    const W = 4245;
    const backoffBaseMs = 1500;
    let stopCalls = 0;
    let cancelCalls = 0;
    let state = 'granted';
    let exitCode = null;
    let settled = false;
    lr.writeRecord(e.recordFile, { schema: 1, hostname: os.hostname(), mode: 'strict', key: 'k', ticketId: T, wrapperPid: W, serverPid: null });
    const d = makeWatchDeps(e, {
      ticketId: T, wrapperPid: W, exitPlan: [null],
      over: {
        backoffBaseMs,
        stopRetryDelayMs: 1,
        stopTree: async () => { stopCalls++; return { ok: false, reason: 'process already exited' }; },
        client: {
          status: () => ({ state }),
          cancel: async () => { cancelCalls++; return { exitCode: 0 }; },
        },
        exit: (code) => { exitCode = code; },
      },
    });
    const p = lr.runWatchServer({ ticketId: T, share: e.share, wrapperPid: W, record: e.recordFile, server: 'server.cjs', key: 'k' }, d);
    void p.then(() => { settled = true; });
    t.after(async () => {
      if (!settled) {
        d._setWrapperDead(true);
        await new Promise((resolve) => setTimeout(resolve, 50));
        d._spawned.at(-1)?.emit('exit', null, 'SIGTERM');
      }
      await p;
      clean(e.dir);
    });
    assert.ok(await waitFor(() => d._spawned.length === 1), '首次 server 已拉起');
    d._spawned[0].crash(7);
    assert.equal(d._spawned.length, 1, '崩溃后正处于退避等待');
    if (trigger === 'SIGINT') process.emit('SIGINT');
    else state = 'cancelled';
    assert.ok(await waitFor(() => settled, 500), '退避等待期间应及时收场');
    assert.equal(stopCalls, 0, '已退出的子进程不能再调 stopTree');
    assert.equal(exitCode, 7, '与原成功收场路径一致，透传已有子进程退出码');
    assert.equal(cancelCalls, 0, '信号与票据终态收场不重复撤单');
    assert.ok(lr.readRecord(e.recordFile).serverExitedAt, '成功收场照常登记退出时刻');
    assert.equal(lr.readRecord(e.recordFile).ticketId, T, '常驻票不换');
    await new Promise((resolve) => setTimeout(resolve, backoffBaseMs + 100));
    assert.equal(d._spawned.length, 1, '退避到点后不得再次拉起 server');
    assert.equal(stopCalls, 0, '收场后也不再停树');
  });
}

test('人类信号：server 收到 SIGINT → 不重启，看护按停机收场', { timeout: 15000 }, async () => {
  const e = makeEnv();
  const T = 'tk-' + 'b'.repeat(20);
  const W = 4243;
  lr.writeRecord(e.recordFile, { schema: 1, hostname: os.hostname(), mode: 'strict', key: 'k', ticketId: T, wrapperPid: W, serverPid: null });
  const d = makeWatchDeps(e, { ticketId: T, wrapperPid: W, exitPlan: [null] }); // 第一次 spawn 后由测试显式发 SIGINT
  const p = lr.runWatchServer({ ticketId: T, share: e.share, wrapperPid: W, record: e.recordFile, server: 'server.cjs', key: 'k' }, d);
  assert.ok(await waitFor(() => d._spawned.length >= 1), '看护应拉起一次 server');
  d._spawned[0].signalExit('SIGINT');
  await p;
  assert.equal(d._spawned.length, 1, 'SIGINT（人类意图信号）不应触发自愈重启');
  assert.ok(lr.readRecord(e.recordFile).serverExitedAt, 'SIGINT 停机照常补记退出时刻');
  clean(e.dir);
});

test('放弃自愈：10 分钟内连续 6 次崩溃 → 收场并落盘 lastCrash（at/code/signal/count）', { timeout: 15000 }, async () => {
  const e = makeEnv();
  const T = 'tk-' + 'c'.repeat(20);
  const W = 4244;
  lr.writeRecord(e.recordFile, { schema: 1, hostname: os.hostname(), mode: 'strict', key: 'k', ticketId: T, wrapperPid: W, serverPid: null });
  // 退避基数缩到 1ms 跑完；每次 spawn 都自爆 code=1，第 6 次崩溃放弃（不拉第 7 次）。
  const d = makeWatchDeps(e, { ticketId: T, wrapperPid: W, exitPlan: [1, 1, 1, 1, 1, 1], over: { backoffBaseMs: 1, backoffMaxMs: 60000 } });
  const p = lr.runWatchServer({ ticketId: T, share: e.share, wrapperPid: W, record: e.recordFile, server: 'server.cjs', key: 'k' }, d);
  await p;
  assert.equal(d._spawned.length, 6, '前 5 次崩溃各自退避重启一次、第 6 次崩溃放弃，共拉起 6 次');
  const rec = lr.readRecord(e.recordFile);
  assert.ok(rec.lastCrash, '第 6 次崩溃应把最近一次崩溃落盘到归属登记');
  assert.equal(rec.lastCrash.count, 6, 'lastCrash.count = 连续崩溃次数');
  assert.equal(rec.lastCrash.code, 1, 'lastCrash.code = 最近一次退出码');
  assert.equal(rec.lastCrash.signal, null, 'lastCrash.signal = 最近一次信号（无则 null）');
  assert.ok(typeof rec.lastCrash.at === 'string' && !Number.isNaN(Date.parse(rec.lastCrash.at)), 'lastCrash.at 是 ISO 时间');
  clean(e.dir);
});

test('退避期间登记换主：旧看护不再起服、不停树、不撤单、不改新登记', { timeout: 10000 }, async (t) => {
  const e = makeEnv();
  const T = 'tk-' + 'e'.repeat(20);
  const W = 4246;
  let stopCalls = 0;
  let cancelCalls = 0;
  let settled = false;
  const errors = [];
  lr.writeRecord(e.recordFile, { schema: 1, hostname: os.hostname(), mode: 'strict', key: 'k', ticketId: T, wrapperPid: W, serverPid: null });
  const d = makeWatchDeps(e, {
    ticketId: T, wrapperPid: W, exitPlan: [null],
    over: {
      backoffBaseMs: 60,
      stopTree: async () => { stopCalls++; return { ok: false }; },
      client: { status: () => ({ state: 'granted' }), cancel: async () => { cancelCalls++; } },
      err: (line) => { errors.push(line); },
    },
  });
  const p = lr.runWatchServer({ ticketId: T, share: e.share, wrapperPid: W, record: e.recordFile, server: 'server.cjs', key: 'k' }, d);
  void p.then(() => { settled = true; });
  t.after(async () => {
    if (!settled) d._spawned.at(-1)?.emit('exit', null, 'SIGTERM');
    await p;
    clean(e.dir);
  });
  assert.ok(await waitFor(() => d._spawned.length === 1), '首次 server 已拉起');
  d._spawned[0].crash(7);
  const replacement = Buffer.from(JSON.stringify({ ...lr.readRecord(e.recordFile), key: 'new-lifecycle', serverPid: 9000 }, null, 2) + '\n');
  fs.writeFileSync(e.recordFile, replacement);
  assert.ok(await waitFor(() => settled, 3000), '归属换主后旧看护应收场');
  assert.equal(d._spawned.length, 1, '旧看护不得拉起第二个 server');
  assert.equal(stopCalls, 0, '退避期间没有活子进程，不应停树');
  assert.equal(cancelCalls, 0, '归属换主收场不撤单');
  assert.deepEqual(fs.readFileSync(e.recordFile), replacement, '新登记逐字节保持不变');
  assert.ok(errors.some((line) => line.includes('归属登记已不属于本生命周期，不再自愈重启')), '日志说明归属换主');
});

test('退避核对归属暂时抛异常：原间隔重试核对，不增加崩溃次数', { timeout: 10000 }, async (t) => {
  const e = makeEnv();
  const T = 'tk-' + 'f'.repeat(20);
  const W = 4247;
  const backoffBaseMs = 150;
  let confirmations = 0;
  let settled = false;
  const confirmationTimes = [];
  const errors = [];
  lr.writeRecord(e.recordFile, { schema: 1, hostname: os.hostname(), mode: 'strict', key: 'k', ticketId: T, wrapperPid: W, serverPid: null });
  const d = makeWatchDeps(e, {
    ticketId: T, wrapperPid: W, exitPlan: [null, null],
    over: {
      backoffBaseMs,
      confirmOwn: (...args) => {
        confirmations++;
        confirmationTimes.push(Date.now());
        if (confirmations === 2) throw new Error('record lock timeout');
        return lr.confirmOwnRecordLocked(...args);
      },
      err: (line) => { errors.push(line); },
    },
  });
  const p = lr.runWatchServer({ ticketId: T, share: e.share, wrapperPid: W, record: e.recordFile, server: 'server.cjs', key: 'k' }, d);
  void p.then(() => { settled = true; });
  t.after(async () => {
    if (!settled) d._spawned.at(-1)?.emit('exit', null, 'SIGTERM');
    await p;
    clean(e.dir);
  });
  assert.ok(await waitFor(() => d._spawned.length === 1), '首次 server 已拉起');
  d._spawned[0].crash(7);
  assert.ok(await waitFor(() => confirmations >= 2, 3000), '第一次退避到点核对已抛异常');
  assert.equal(settled, false, '核对暂时失败不应收场');
  assert.equal(d._spawned.length, 1, '核对抛异常时不得起服');
  assert.ok(errors.some((line) => line.includes('record lock timeout')), '日志保留核对异常信息');
  assert.ok(await waitFor(() => d._spawned.length === 2, 3000), '第二次到点核对成功后起服');
  assert.equal(confirmations, 3, '首次起服核对一次，退避到点核对两次');
  assert.ok(confirmationTimes[2] - confirmationTimes[1] >= backoffBaseMs - 5, '核对异常仍按同一退避间隔重试');
  assert.equal(settled, false, '再次核对成功后继续看护');
  d._spawned[1].crash(8);
  const crashLogs = errors.filter((line) => line.includes('server 异常退出'));
  assert.equal(crashLogs.length, 2, '只有两次真实崩溃');
  assert.ok(crashLogs[1].includes('第 2 次崩溃'), '核对异常不能算作第 3 次崩溃');
  process.emit('SIGINT');
  await p;
});

test('处理器优先级：首次拉起与自愈重启都提服务进程，看护自己整个生命周期只提一次', { timeout: 15000 }, async (t) => {
  const e = makeEnv();
  const T = 'tk-' + '7'.repeat(20);
  const W = 4250;
  lr.writeRecord(e.recordFile, { schema: 1, hostname: os.hostname(), mode: 'strict', key: 'k', ticketId: T, wrapperPid: W, serverPid: null });
  const d = makeWatchDeps(e, { ticketId: T, wrapperPid: W, exitPlan: [1, null], over: { backoffBaseMs: 5 } });
  const p = lr.runWatchServer({ ticketId: T, share: e.share, wrapperPid: W, record: e.recordFile, server: 'server.cjs', key: 'k' }, d);
  t.after(async () => {
    d._setWrapperDead(true);
    await Promise.race([p, new Promise((resolve) => setTimeout(resolve, 1000))]);
    clean(e.dir);
  });
  assert.ok(await waitFor(() => d._spawned.length >= 2), '崩一次后自愈重启');
  d._setWrapperDead(true);
  await p;
  assert.equal(d._spawned.length, 2);
  const level = os.constants.priority.PRIORITY_ABOVE_NORMAL;
  const calls = d._priorityCalls;
  for (const child of d._spawned) {
    const forChild = calls.filter(([pid]) => pid === child.pid);
    assert.equal(forChild.length, 1, `服务 pid ${child.pid} 应提一次优先级`);
    assert.equal(forChild[0][1], level);
  }
  const forSelf = calls.filter(([pid]) => pid === process.pid);
  assert.equal(forSelf.length, 1, '看护自己整个生命周期只提一次');
  assert.equal(forSelf[0][1], level);
  clean(e.dir);
});

test('处理器优先级提不上去只记一行日志，不影响拉起与登记', { timeout: 15000 }, async (t) => {
  const e = makeEnv();
  const T = 'tk-' + '8'.repeat(20);
  const W = 4252;
  lr.writeRecord(e.recordFile, { schema: 1, hostname: os.hostname(), mode: 'strict', key: 'k', ticketId: T, wrapperPid: W, serverPid: null });
  const errors = [];
  const d = makeWatchDeps(e, {
    ticketId: T, wrapperPid: W, exitPlan: [null],
    over: {
      setPriority: () => { throw new Error('fixture priority denied'); },
      err: (line) => { errors.push(line); },
    },
  });
  const p = lr.runWatchServer({ ticketId: T, share: e.share, wrapperPid: W, record: e.recordFile, server: 'server.cjs', key: 'k' }, d);
  t.after(async () => {
    d._setWrapperDead(true);
    await Promise.race([p, new Promise((resolve) => setTimeout(resolve, 1000))]);
    clean(e.dir);
  });
  assert.ok(await waitFor(() => d._spawned.length >= 1 && lr.readRecord(e.recordFile).serverPid === d._spawned[0].pid),
    '服务照常拉起、登记照常写入');
  assert.equal(lr.readRecord(e.recordFile).serverPid, d._spawned[0].pid);
  assert.ok(errors.some((line) => line.includes('处理器优先级没提上去')), 'err 记录处理器优先级没提上去');
  d._setWrapperDead(true);
  await p;
  clean(e.dir);
});
