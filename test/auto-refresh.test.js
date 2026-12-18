/**
 * 缺陷回归：版本状态不会自动刷新（0.1.13）。
 *
 * 修复前有两层缺陷：
 * 1. 客户端只在首次挂载 / 手动点「检查更新」时请求，没有自动刷新触发器；
 * 2. 服务端 15 分钟缓存把首次探测的本机 currentVersion 一起冻结，
 *    即使客户端再次请求，TTL 内也只会得到过期的本机版本与 updateAvailable。
 *
 * 本文件同时覆盖两层：服务端缓存命中 / 并发 in-flight 后本机版本必须新鲜，
 * 客户端在首载后必须定时、可见、聚焦自动刷新，且单飞、不泄漏、不带 force。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { VersionService } from '../src/index.js'

// ---------------------------------------------------------------------------
// Server: 15-minute TTL only covers remote release data
// ---------------------------------------------------------------------------

function jsonResponse(payload) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload))
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    async arrayBuffer() {
      return bytes.buffer
    }
  }
}

/**
 * 安装全局 fetch 桩，记录每次远程请求，测试结束后由调用方 restore()。
 * @param {(url: string) => any} handler
 */
function installFetchStub(handler) {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input)
    calls.push(url)
    return handler(url)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch
    }
  }
}

/**
 * 通过临时目录与 process.argv[1] 让真实的 detectLocalVersion() 走
 * process-argv 探测层级，从而可以像升级本机 DSH 那样改写本机版本。
 */
function createLocalVersionFixture(initialVersion) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-version-status-local-'))
  const pkgFile = path.join(dir, 'package.json')
  const originalArgv1 = process.argv[1]

  function setVersion(version) {
    fs.writeFileSync(pkgFile, JSON.stringify({ name: '@deepseek-ai/dsh', version }))
  }

  setVersion(initialVersion)
  // detectLocalVersion 会从 argv[1] 所在目录逐级向上找 @deepseek-ai/dsh/package.json。
  process.argv[1] = path.join(dir, 'lib', 'bin.js')

  return {
    dir,
    setVersion,
    restore() {
      process.argv[1] = originalArgv1
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

function createRemoteFetchHandler(remote) {
  return (url) => {
    if (url.includes('/dist-tags')) return jsonResponse(remote.distTags)
    if (url.includes('api.github.com')) return jsonResponse([])
    throw new Error(`unexpected remote URL in test: ${url}`)
  }
}

test('服务端：TTL 缓存命中仍重新探测本机版本并重算 updateAvailable，force 才刷新远程', async () => {
  const fixture = createLocalVersionFixture('1.0.0')
  const remote = {
    distTags: { latest: '2.0.0', next: '2.1.0-rc.1', alpha: '2.2.0-alpha.1' }
  }
  const fetchStub = installFetchStub(createRemoteFetchHandler(remote))

  try {
    const service = new VersionService({ cacheTtlMs: 15 * 60 * 1000 })

    const first = await service.getStatus({ channel: 'latest' })
    assert.equal(first.ok, true)
    assert.equal(first.currentVersion, '1.0.0')
    assert.equal(first.latestVersion, '2.0.0')
    assert.equal(first.updateAvailable, true)
    assert.equal(first.hasUpdate, true)
    assert.equal(first.channels.latest.updateAvailable, true)
    assert.equal(first.channels.latest.comparison, 1)
    assert.equal(first.sources.local, 'process-argv')
    assert.equal(fetchStub.calls.length, 2, '首次请求应同时探测 npm 与 GitHub 两个远程源')

    // 模拟用户升级本机 DSH：包版本变化但远程状态仍在 15 分钟 TTL 内。
    fixture.setVersion('3.0.0')
    const second = await service.getStatus({ channel: 'latest' })

    assert.equal(second.currentVersion, '3.0.0', 'TTL 内普通请求也必须返回最新探测的本机版本')
    assert.equal(second.latestVersion, '2.0.0', 'TTL 内远程发布数据仍来自缓存')
    assert.equal(second.checkedAt, first.checkedAt, '缓存命中不改变远程快照时间戳')
    assert.equal(second.updateAvailable, false, '本机版本已高于远程，updateAvailable 必须重算为 false')
    assert.equal(second.hasUpdate, false)
    assert.equal(second.channels.latest.updateAvailable, false)
    assert.equal(second.channels.latest.comparison, -1)
    assert.equal(second.sources.local, 'process-argv')
    assert.equal(second.sources.registry, first.sources.registry, '缓存命中不得破坏远程来源字段')
    assert.equal(second.sources.github, first.sources.github, '缓存命中不得破坏远程来源字段')
    assert.equal(fetchStub.calls.length, 2, 'TTL 内普通请求不得重新请求远程源')

    // 本机处于中间版本时，切换通道仍应基于新鲜本机版本比较。
    fixture.setVersion('1.5.0')
    const third = await service.getStatus({ channel: 'next' })
    assert.equal(third.currentVersion, '1.5.0')
    assert.equal(third.channel, 'next')
    assert.equal(third.targetVersion, '2.1.0-rc.1')
    assert.equal(third.updateAvailable, true)
    assert.equal(third.channels.next.comparison, 1)
    assert.equal(fetchStub.calls.length, 2)
    assert.equal(third.sources.local, 'process-argv')

    // force 必须绕开 15 分钟缓存，拉取新的远程数据。
    remote.distTags.latest = '4.0.0'
    const forced = await service.getStatus({ channel: 'latest', force: true })
    assert.equal(fetchStub.calls.length, 4, 'force 应重新请求 npm 与 GitHub')
    assert.equal(forced.currentVersion, '1.5.0')
    assert.equal(forced.latestVersion, '4.0.0')
    assert.equal(forced.updateAvailable, true)
    assert.ok(forced.checkedAt >= first.checkedAt)

    // TTL 过期后普通请求也应刷新远程数据，但本机版本仍然现探测。
    remote.distTags.latest = '5.0.0'
    fixture.setVersion('5.1.0')
    service.cachedRaw.checkedAt = Date.now() - service.cacheTtlMs - 1
    const expired = await service.getStatus({ channel: 'latest' })
    assert.equal(fetchStub.calls.length, 6, 'TTL 过期后应重新请求远程源')
    assert.equal(expired.currentVersion, '5.1.0')
    assert.equal(expired.latestVersion, '5.0.0')
    assert.equal(expired.updateAvailable, false)
    assert.equal(expired.channels.latest.comparison, -1)
  } finally {
    fetchStub.restore()
    fixture.restore()
  }
})

test('服务端：并发 in-flight 合并远程请求，但每个调用方都拿到新鲜本机版本', async () => {
  const fixture = createLocalVersionFixture('1.0.0')
  const gates = []
  const fetchStub = installFetchStub((url) => {
    return new Promise((resolve) => {
      gates.push(() => {
        if (url.includes('/dist-tags')) resolve(jsonResponse({ latest: '2.0.0', next: '2.1.0-rc.1', alpha: '2.2.0-alpha.1' }))
        else resolve(jsonResponse([]))
      })
    })
  })

  try {
    const service = new VersionService({ cacheTtlMs: 15 * 60 * 1000 })

    const p1 = service.getStatus({ channel: 'latest' })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(fetchStub.calls.length, 2, '首个请求应发起一次 npm + 一次 GitHub 远程请求')
    assert.equal(gates.length, 2)

    // 远程请求尚未返回时本机版本已经变化（升级到 2.1.0，高于远程 latest 2.0.0）。
    fixture.setVersion('2.1.0')

    // 后续普通请求与 force 请求都落在同一个 in-flight 上，不重复打远程。
    const p2 = service.getStatus({ channel: 'latest' })
    const pForce = service.getStatus({ channel: 'latest', force: true })
    assert.equal(fetchStub.calls.length, 2, '并发 in-flight 期间不得重复发起远程请求')

    for (const release of gates.splice(0)) release()
    const [r1, r2, rForce] = await Promise.all([p1, p2, pForce])

    for (const [name, res] of [['发起者', r1], ['并发普通请求', r2], ['并发 force 请求', rForce]]) {
      assert.equal(res.currentVersion, '2.1.0', `${name}必须返回最新本机版本`)
      assert.equal(res.updateAvailable, false, `${name}必须基于最新本机版本重算 updateAvailable`)
      assert.equal(res.channels.latest.comparison, -1)
      assert.equal(res.sources.local, 'process-argv')
      assert.equal(res.channels.latest.updateAvailable, false)
    }
    assert.equal(fetchStub.calls.length, 2)

    // 请求落定后进入缓存；再次请求仍不能冻结本机版本。
    fixture.setVersion('3.0.0')
    const cached = await service.getStatus({ channel: 'latest' })
    assert.equal(cached.currentVersion, '3.0.0')
    assert.equal(cached.updateAvailable, false)
    assert.equal(cached.channels.latest.comparison, -1)
    assert.equal(fetchStub.calls.length, 2, 'in-flight 结果进入 TTL 缓存后不得再请求远程')
  } finally {
    for (const release of gates.splice(0)) release()
    fetchStub.restore()
    fixture.restore()
  }
})

// ---------------------------------------------------------------------------
// Client: automatic refresh, single-flight, no timer/listener leaks
// ---------------------------------------------------------------------------

/** 模拟浏览器定时器；advance() 只执行到期任务，便于验证隐藏页没有空转的 interval。 */
function createFakeClock() {
  let now = 0
  let nextId = 1
  const tasks = new Map()

  function setTimeoutFn(fn, ms) {
    const id = nextId++
    tasks.set(id, { fn, dueAt: now + Math.max(0, ms || 0), intervalMs: null })
    return id
  }

  function clearTimeoutFn(id) {
    tasks.delete(id)
  }

  function setIntervalFn(fn, ms) {
    const id = nextId++
    const intervalMs = Math.max(1, ms || 0)
    tasks.set(id, { fn, dueAt: now + intervalMs, intervalMs })
    return id
  }

  function clearIntervalFn(id) {
    tasks.delete(id)
  }

  function advance(ms) {
    const target = now + ms
    for (;;) {
      let pickedId = null
      let picked = null
      for (const [id, task] of tasks) {
        if (task.dueAt <= target && (picked === null || task.dueAt < picked.dueAt)) {
          pickedId = id
          picked = task
        }
      }
      if (picked === null) break
      now = picked.dueAt
      if (picked.intervalMs === null) tasks.delete(pickedId)
      else picked.dueAt = now + picked.intervalMs
      picked.fn()
    }
    now = target
  }

  return {
    setInterval: setIntervalFn,
    clearInterval: clearIntervalFn,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    advance,
    activeIntervals() {
      let count = 0
      for (const task of tasks.values()) if (task.intervalMs !== null) count++
      return count
    },
    activeTimeouts() {
      let count = 0
      for (const task of tasks.values()) if (task.intervalMs === null) count++
      return count
    }
  }
}

function createEventTarget() {
  const listeners = new Map()
  return {
    addEventListener(type, fn) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type) {
      for (const fn of [...(listeners.get(type) || [])]) fn({ type })
    },
    count(type) {
      return type ? listeners.get(type)?.size || 0 : [...listeners.values()].reduce((n, set) => n + set.size, 0)
    }
  }
}

function flushHostQueue() {
  return new Promise((resolve) => setImmediate(resolve))
}

function makeStatusPayload({ currentVersion, latestVersion, updateAvailable, checkedAt = Date.now() }) {
  const upgradeCommands = {
    npm: 'npm install -g @deepseek-ai/dsh@latest',
    pnpm: 'pnpm add -g @deepseek-ai/dsh@latest',
    yarn: 'yarn global add @deepseek-ai/dsh@latest'
  }
  const channel = (tag) => ({
    tag,
    version: latestVersion,
    source: 'npm',
    updateAvailable,
    comparison: updateAvailable ? 1 : 0,
    upgradeCommand: 'npm install -g @deepseek-ai/dsh@latest',
    upgradeCommands
  })
  return {
    ok: true,
    currentVersion,
    channel: 'latest',
    latestVersion,
    nextVersion: latestVersion,
    alphaVersion: latestVersion,
    targetVersion: latestVersion,
    updateAvailable,
    hasUpdate: updateAvailable,
    hasError: false,
    errorMessage: null,
    checkedAt,
    distTags: { latest: latestVersion, next: latestVersion, alpha: latestVersion },
    channels: { latest: channel('latest'), next: channel('next'), alpha: channel('alpha') },
    upgradeCommand: 'npm install -g @deepseek-ai/dsh@latest',
    upgradeCommands,
    releaseUrl: 'https://github.com/deepseek-ai/deepseek-harness/releases'
  }
}

/**
 * 在 vm 里加载真实 src/client.js，注入最小 React / 浏览器 / 定时器桩。
 * 通过 apply(ctx) 挂载插件，并暴露事件派发、定时器推进与渲染函数以驱动真实代码路径。
 */
function createClientHarness() {
  const timers = createFakeClock()
  const windowEvents = createEventTarget()
  const documentEvents = createEventTarget()
  const documentState = { hidden: false }
  const renders = {}
  const fetchCalls = []
  const cleanups = []

  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children: children.flat(Infinity) } }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useRef(initial) {
      return { current: initial }
    },
    useEffect() {},
    useSyncExternalStore(subscribe, getSnapshot) {
      return getSnapshot()
    }
  }

  const documentStub = {
    get hidden() {
      return documentState.hidden
    },
    addEventListener: documentEvents.addEventListener,
    removeEventListener: documentEvents.removeEventListener,
    querySelector() {
      return null
    },
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {} },
    createElement() {
      return { style: {}, textContent: '', id: '', remove() {} }
    }
  }

  function fetchStub(url) {
    let resolve
    let reject
    const promise = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    const call = {
      url: String(url),
      async respond(payload) {
        resolve({ ok: true, status: 200, json: async () => payload })
        await flushHostQueue()
        await flushHostQueue()
      },
      reject(error) {
        reject(error)
      }
    }
    fetchCalls.push(call)
    return promise
  }

  const sandbox = {
    console,
    fetch: fetchStub,
    document: documentStub,
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener: windowEvents.addEventListener,
    removeEventListener: windowEvents.removeEventListener,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    innerWidth: 1280,
    innerHeight: 800
  }
  sandbox.window = sandbox

  let registeredModule = null
  sandbox.__ModuleLoader__ = {
    load(mod) {
      registeredModule = mod
    }
  }

  const clientCode = fs.readFileSync(path.resolve('src/client.js'), 'utf8')
  vm.runInNewContext(clientCode, sandbox, { filename: 'src/client.js' })
  assert.ok(registeredModule, 'client bundle must register via window.__ModuleLoader__.load')
  const exports = registeredModule.factory((id) => {
    if (id === 'react') return fakeReact
    throw new Error(`unexpected require: ${id}`)
  })
  assert.equal(typeof exports.apply, 'function')

  return {
    timers,
    fetchCalls,
    windowEvents,
    documentEvents,
    renders,
    setHidden(hidden) {
      documentState.hidden = hidden
    },
    apply() {
      const ctx = {
        effect(fn) {
          const dispose = fn()
          if (typeof dispose === 'function') cleanups.push(dispose)
        },
        slots: {
          inject(_name, fn) {
            return fn()
          },
          register(spec, render) {
            renders[spec.name] = render
            return () => {}
          }
        }
      }
      exports.apply(ctx)
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
    /** 渲染底部胶囊并返回指定节点的 props（不运行 React hooks 的副作用）。 */
    renderFooterNode(predicate) {
      const element = renders['sidebar.footer.action']({ wide: true })
      const tree = element.type(element.props)
      let found = null
      walk(tree, (node) => {
        if (!found && predicate(node)) found = node
      })
      return found
    },
    renderOverlayTree() {
      const element = renders['shell.overlay']()
      return element.type(element.props)
    }
  }
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  const children = node.props?.children
  if (Array.isArray(children)) {
    for (const child of children) walk(child, visit)
  }
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  const children = node.props?.children
  return Array.isArray(children) ? children.map(textOf).join('') : ''
}

function footerTitle(h) {
  const pill = h.renderFooterNode(
    (node) => node.type === 'div' && typeof node.props?.className === 'string' &&
      node.props.className.includes('dsh-update-pill') && typeof node.props.title === 'string'
  )
  assert.ok(pill, '侧栏胶囊应已渲染并带有 title 提示')
  return pill.props.title
}

function findCheckButton(h) {
  const tree = h.renderOverlayTree()
  let button = null
  walk(tree, (node) => {
    if (!button && node.type === 'button' && /^检查(?:更新|中\.\.\.)$/.test(textOf(node).trim())) button = node
  })
  if (!button) {
    assert.fail('面板打开后应渲染「检查更新」按钮')
  }
  return button
}

function openPanelAndFindCheckButton(h) {
  const pill = h.renderFooterNode(
    (node) => node.type === 'div' && typeof node.props?.className === 'string' &&
      node.props.className.includes('dsh-update-pill') && typeof node.props.onClick === 'function'
  )
  assert.ok(pill, '应可找到侧栏胶囊的 onClick')
  pill.props.onClick()
  return findCheckButton(h)
}

const AUTO_REFRESH_INTERVAL_MS = 5 * 60 * 1000

test('客户端：首载后定时/可见/聚焦自动刷新，隐藏页停表，普通自动刷新不带 force', async () => {
  const h = createClientHarness()
  try {
    h.apply()

    // 首载后无需点击、无需手动渲染组件，自动刷新即发起第一次请求。
    assert.equal(h.fetchCalls.length, 1, 'apply 后应立即自动检查一次')
    assert.equal(h.fetchCalls[0].url, '/api/dsh-version?channel=latest')
    assert.equal(h.timers.activeIntervals(), 1, '可见页应有一个自动刷新定时器')
    await h.fetchCalls[0].respond(makeStatusPayload({
      currentVersion: '1.0.0', latestVersion: '2.0.0', updateAvailable: true
    }))
    assert.match(footerTitle(h), /当前运行 v1\.0\.0.*发现新版 v2\.0\.0/)

    // 到达定时周期：自动请求且不带 force；返回的新版本与更新状态要进入 UI。
    h.timers.advance(AUTO_REFRESH_INTERVAL_MS - 1)
    assert.equal(h.fetchCalls.length, 1, '定时周期未到时不应提前请求')
    h.timers.advance(1)
    assert.equal(h.fetchCalls.length, 2, '到达定时周期应自动刷新')
    assert.equal(h.fetchCalls[1].url, '/api/dsh-version?channel=latest')
    assert.ok(!h.fetchCalls[1].url.includes('force=1'), '普通自动刷新不得带 force')
    await h.fetchCalls[1].respond(makeStatusPayload({
      currentVersion: '2.0.0', latestVersion: '2.0.0', updateAvailable: false
    }))
    assert.match(footerTitle(h), /DSH v2\.0\.0.*已是当前通道最新/, '自动刷新后 UI 应显示新的本机版本与最新状态')

    // 窗口重新聚焦：不等到下一个周期，立即自动刷新且不带 force。
    h.windowEvents.dispatch('focus')
    assert.equal(h.fetchCalls.length, 3, '窗口聚焦应立即刷新')
    assert.equal(h.fetchCalls[2].url, '/api/dsh-version?channel=latest')
    assert.ok(!h.fetchCalls[2].url.includes('force=1'))
    await h.fetchCalls[2].respond(makeStatusPayload({
      currentVersion: '2.0.0', latestVersion: '3.0.0', updateAvailable: true
    }))
    assert.match(footerTitle(h), /当前运行 v2\.0\.0.*发现新版 v3\.0\.0/)

    // 页面隐藏：定时器必须清掉；隐藏期间聚焦、推进时间都不能发请求。
    h.setHidden(true)
    h.documentEvents.dispatch('visibilitychange')
    assert.equal(h.timers.activeIntervals(), 0, '隐藏页必须清掉自动刷新定时器')
    h.windowEvents.dispatch('focus')
    h.timers.advance(AUTO_REFRESH_INTERVAL_MS * 10)
    assert.equal(h.fetchCalls.length, 3, '隐藏页不得在后台空转请求')

    // 重新可见：立即刷新一次并重新建立一个定时器（不是叠加多个）。
    h.setHidden(false)
    h.documentEvents.dispatch('visibilitychange')
    assert.equal(h.fetchCalls.length, 4, '页面重新可见应立即刷新')
    assert.equal(h.fetchCalls[3].url, '/api/dsh-version?channel=latest')
    assert.ok(!h.fetchCalls[3].url.includes('force=1'))
    assert.equal(h.timers.activeIntervals(), 1, '重新可见只恢复一个定时器')
    await h.fetchCalls[3].respond(makeStatusPayload({
      currentVersion: '2.0.0', latestVersion: '3.0.0', updateAvailable: true
    }))

    // 反复隐藏/可见不会叠加定时器；每个周期仍只发一次请求。
    h.documentEvents.dispatch('visibilitychange')
    h.documentEvents.dispatch('visibilitychange')
    assert.equal(h.timers.activeIntervals(), 1, '重复可见事件不得叠加定时器')
    assert.equal(h.fetchCalls.length, 5, '重复可见事件后只应有一次立即刷新')
    await h.fetchCalls[4].respond(makeStatusPayload({
      currentVersion: '3.0.0', latestVersion: '3.0.0', updateAvailable: false
    }))
    assert.equal(h.timers.activeIntervals(), 1)
    h.timers.advance(AUTO_REFRESH_INTERVAL_MS)
    assert.equal(h.fetchCalls.length, 6, '每个定时周期只应触发一次请求（无叠加定时器）')
    assert.ok(!h.fetchCalls[5].url.includes('force=1'))
    await h.fetchCalls[5].respond(makeStatusPayload({
      currentVersion: '3.0.0', latestVersion: '3.0.0', updateAvailable: false
    }))
  } finally {
    h.dispose()
  }
})

test('客户端：自动刷新单飞不重叠；手动「检查更新」仍以 force=1 刷新', async () => {
  const h = createClientHarness()
  try {
    h.apply()
    assert.equal(h.fetchCalls.length, 1)
    const first = h.fetchCalls[0]

    // 首个请求未返回时，定时器、聚焦、可见性事件都触发自动刷新尝试，但不得重叠发请求。
    h.timers.advance(AUTO_REFRESH_INTERVAL_MS)
    h.windowEvents.dispatch('focus')
    h.setHidden(true)
    h.documentEvents.dispatch('visibilitychange')
    h.setHidden(false)
    h.documentEvents.dispatch('visibilitychange')
    assert.equal(h.fetchCalls.length, 1, 'in-flight 期间的重复自动刷新必须合并为同一请求')

    await first.respond(makeStatusPayload({
      currentVersion: '1.0.0', latestVersion: '2.0.0', updateAvailable: true
    }))
    assert.equal(h.fetchCalls.length, 1, '被合并的普通自动刷新不得在落定后补发请求')
    assert.equal(h.timers.activeIntervals(), 1, '隐藏后重新可见应恢复定时器')

    // 无 in-flight 时手动「检查更新」：立即发 force=1 请求。
    const checkButton = openPanelAndFindCheckButton(h)
    checkButton.props.onClick()
    assert.equal(h.fetchCalls.length, 2, '手动检查应立即发请求')
    assert.equal(h.fetchCalls[1].url, '/api/dsh-version?channel=latest&force=1', '手动检查必须带 force=1')
    await h.fetchCalls[1].respond(makeStatusPayload({
      currentVersion: '2.0.0', latestVersion: '3.0.0', updateAvailable: true
    }))

    // 自动刷新 in-flight 时点手动检查：不重叠，但 force 排队且在自动刷新落定后立即执行。
    // 先拿到面板里「检查更新」按钮的 onClick（此刻 loading 为 false，按钮可点）。
    const checkButtonBeforeAutoRefresh = findCheckButton(h)
    h.windowEvents.dispatch('focus')
    assert.equal(h.fetchCalls.length, 3)
    assert.equal(h.fetchCalls[2].url, '/api/dsh-version?channel=latest')
    assert.ok(!h.fetchCalls[2].url.includes('force=1'))

    checkButtonBeforeAutoRefresh.props.onClick()
    assert.equal(h.fetchCalls.length, 3, '手动 force 请求不得与 in-flight 自动刷新重叠')

    await h.fetchCalls[2].respond(makeStatusPayload({
      currentVersion: '2.0.0', latestVersion: '3.0.0', updateAvailable: true
    }))
    assert.equal(h.fetchCalls.length, 4, '排队的 force 刷新应在自动刷新落定后立即执行')
    assert.equal(h.fetchCalls[3].url, '/api/dsh-version?channel=latest&force=1', '排队的请求必须保留 force=1')

    // force 执行期间又触发自动刷新：仍不得重叠。
    h.timers.advance(AUTO_REFRESH_INTERVAL_MS)
    h.windowEvents.dispatch('focus')
    assert.equal(h.fetchCalls.length, 4, 'force in-flight 期间自动刷新必须合并且不重叠')
    await h.fetchCalls[3].respond(makeStatusPayload({
      currentVersion: '3.0.0', latestVersion: '3.0.0', updateAvailable: false
    }))
    assert.equal(h.fetchCalls.length, 4, '落定后不得补发被合并的普通自动刷新')
    assert.match(footerTitle(h), /DSH v3\.0\.0.*已是当前通道最新/)

    // 后续正常自动刷新仍工作。
    h.windowEvents.dispatch('focus')
    assert.equal(h.fetchCalls.length, 5)
    assert.ok(!h.fetchCalls[4].url.includes('force=1'))
    await h.fetchCalls[4].respond(makeStatusPayload({
      currentVersion: '3.0.0', latestVersion: '3.0.0', updateAvailable: false
    }))
  } finally {
    h.dispose()
  }
})

test('客户端：插件卸载清理定时器与可见性/聚焦监听，不泄漏后台轮询', async () => {
  const h = createClientHarness()
  try {
    h.apply()
    assert.equal(h.fetchCalls.length, 1)
    await h.fetchCalls[0].respond(makeStatusPayload({
      currentVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false
    }))
    assert.equal(h.timers.activeIntervals(), 1)
    assert.equal(h.documentEvents.count('visibilitychange'), 1, '应只注册一个 visibilitychange 监听')
    assert.equal(h.windowEvents.count('focus'), 1, '应只注册一个 focus 监听')

    h.dispose()

    assert.equal(h.timers.activeIntervals(), 0, '卸载后必须清理自动刷新定时器')
    assert.equal(h.documentEvents.count('visibilitychange'), 0, '卸载后必须移除 visibilitychange 监听')
    assert.equal(h.windowEvents.count('focus'), 0, '卸载后必须移除 focus 监听')

    h.timers.advance(AUTO_REFRESH_INTERVAL_MS * 10)
    h.windowEvents.dispatch('focus')
    h.documentEvents.dispatch('visibilitychange')
    assert.equal(h.fetchCalls.length, 1, '卸载后不得再发起任何自动刷新')
  } finally {
    h.dispose()
  }
})
