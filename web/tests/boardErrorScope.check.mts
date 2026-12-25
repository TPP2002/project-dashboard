import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(path.join(root, 'web/package.json'))
const ts = require('typescript')
const vue = require('vue'), pinia = require('pinia')
const tick = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }

function makeBoard(id: string) {
  return { schemaVersion: '1.0', project: { id, name: id }, tasks: [], activity: [] }
}

function harness(fixtures: { projects?: any[]; boards?: Record<string, any>; failBoards?: string[]; failActivity?: string[]; failProjects?: boolean } = {}) {
  const state = {
    projects: fixtures.projects ?? [],
    boards: fixtures.boards ?? {},
    failBoards: new Set(fixtures.failBoards ?? []),
    failActivity: new Set(fixtures.failActivity ?? []),
    failProjects: fixtures.failProjects === true,
  }
  const api = {
    fetchProjects: async () => {
      if (state.failProjects) throw new Error('项目清单读取失败')
      return state.projects.map((p) => ({ ...p }))
    },
    fetchBoard: async (id: string, options?: { fields?: string }) => {
      if (options?.fields === 'activity' && state.failActivity.has(id)) throw new Error(`活动读取失败 ${id}`)
      if (state.failBoards.has(id)) throw new Error(`看板读取失败 ${id}`)
      const board = state.boards[id]
      if (!board) throw new Error(`看板读取失败 ${id}`)
      return { board, delta: null, version: `v-${id}`, etag: `e-${id}`, notModified: false }
    },
    fetchHealth: async () => ({ ok: true, modules: {} }),
    postDecide: async () => ({ ok: true }),
    postUndecide: async () => ({ ok: true }),
  }
  const sandbox: any = {
    Error, console, URL, URLSearchParams,
    window: { setTimeout: () => 0 },
  }
  function load(file: string): any {
    const module = { exports: {} }
    const localRequire = (id: string): any => {
      if (id === 'vue') return vue
      if (id === 'pinia') return pinia
      if (id === '@/api/client') return api
      if (id === '@/api/sse') return { BoardStream: class { start() {} stop() {} } }
      if (id === '@/utils/derive') return {
        statusCounts: () => ({}),
        progress: () => 0,
        collectPending: () => [],
        collectDecided: () => ({ items: [] }),
        collectUnlanded: () => [],
        collectUnlandedByTask: () => ({}),
        collectPresumedLandedByTask: () => ({}),
        mergeActivity: () => [],
        todayLocal: () => '2026-01-01',
        collectDoneRecords: () => ({ records: [] }),
      }
      if (id === '@/utils/boardEvents') return { emitBoardEvent: () => {} }
      if (id === '@/utils/boardDelta') return { applyBoardDelta: (old: any) => old }
      if (id === '@/utils/reloadQueue') return load(path.join(root, 'web/src/utils/reloadQueue.ts'))
      if (id.startsWith('.')) return load(path.resolve(path.dirname(file), id + '.ts'))
      throw new Error('Unexpected dependency: ' + id)
    }
    const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
    vm.runInNewContext(js, { ...sandbox, module, exports: module.exports, require: localRequire }, { filename: file })
    return module.exports
  }
  const container = pinia.createPinia()
  pinia.setActivePinia(container)
  const store = load(path.join(root, 'web/src/stores/board.ts')).useBoardStore()
  return {
    store, state, tick,
    dispose: () => { try { store.stopStream() } catch { /* ignore */ } pinia.disposePinia(container); pinia.setActivePinia(undefined) },
  }
}

const threeProjects = [
  { id: 'good-a', name: '好项目甲' },
  { id: 'bad', name: '坏项目' },
  { id: 'good-b', name: '好项目乙' },
]
const threeBoards = {
  'good-a': makeBoard('good-a'),
  bad: makeBoard('bad'),
  'good-b': makeBoard('good-b'),
}

test('B1: init 后单项目失败只记入 boardErrors，全局 error 为空，其他项目板子正常', async () => {
  const h = harness({ projects: threeProjects, boards: threeBoards, failBoards: ['bad'] })
  try {
    await h.store.init()
    assert.equal(h.store.error, null)
    assert.deepEqual(Object.keys(h.store.boardErrors), ['bad'])
    assert.match(h.store.boardErrors.bad, /看板读取失败 bad/)
    assert.ok(h.store.boards['good-a'])
    assert.ok(h.store.boards['good-b'])
    assert.equal(h.store.boards.bad, undefined)
  } finally { h.dispose() }
})

test('B2: 坏项目后来加载成功，它的 boardErrors 条目被清掉', async () => {
  const h = harness({ projects: threeProjects, boards: threeBoards, failBoards: ['bad'] })
  try {
    await h.store.init()
    assert.ok(h.store.boardErrors.bad)
    h.state.failBoards.delete('bad')
    await h.store.loadBoard('bad')
    assert.equal('bad' in h.store.boardErrors, false)
    assert.ok(h.store.boards.bad)
  } finally { h.dispose() }
})

test('B3: 切到坏项目才显示它的 currentBoardError，切回好项目为空', async () => {
  const h = harness({ projects: threeProjects, boards: threeBoards, failBoards: ['bad'] })
  try {
    await h.store.init()
    h.store.selectProject('bad')
    await h.tick()
    assert.match(h.store.currentBoardError, /看板读取失败 bad/)
    assert.equal(h.store.error, null)
    h.store.selectProject('good-a')
    await h.tick()
    assert.equal(h.store.currentBoardError, null)
  } finally { h.dispose() }
})

test('B4: 项目清单本身取不到时全局 error 照旧有值', async () => {
  const h = harness({ failProjects: true })
  try {
    await h.store.init()
    assert.match(h.store.error, /项目清单读取失败/)
  } finally { h.dispose() }
})

test('B5: refresh 再碰上同一个坏项目，全局 error 仍为空', async () => {
  const h = harness({ projects: threeProjects, boards: threeBoards, failBoards: ['bad'] })
  try {
    await h.store.init()
    assert.equal(h.store.error, null)
    await h.store.refresh()
    assert.equal(h.store.error, null)
    assert.match(h.store.boardErrors.bad, /看板读取失败 bad/)
  } finally { h.dispose() }
})

test('B6: 全部项目补历史时只记录坏项目的错误', async () => {
  const h = harness({ projects: threeProjects, boards: threeBoards, failActivity: ['bad'] })
  try {
    await h.store.init()
    h.store.loadFullActivities(threeProjects.map(p => p.id), false)
    await h.tick()
    assert.equal(h.store.error, null)
    assert.deepEqual(Object.keys(h.store.boardErrors), ['bad'])
    assert.equal(h.store.boardErrors.bad, '活动读取失败 bad')
    assert.equal(h.store.activityComplete['good-a'], true)
    assert.equal(h.store.activityComplete['good-b'], true)
  } finally { h.dispose() }
})

test('B7: 点名单个项目补历史失败时写入全局 error', async () => {
  const h = harness({ projects: threeProjects, boards: threeBoards, failActivity: ['bad'] })
  try {
    await h.store.init()
    h.store.loadFullActivities(['bad'], true)
    await h.tick()
    assert.equal(h.store.error, '活动读取失败 bad')
  } finally { h.dispose() }
})
