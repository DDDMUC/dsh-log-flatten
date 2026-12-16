/**
 * dsh-log-flatten —— 把编辑插件留下的历史痕迹折叠回日志本体。
 *
 * ## 它为什么单独存在
 *
 * `dsh-edit-turn` / `dsh-rerun-turn` / `dsh-delete-turn` 都不改旧行，而是在后面追加
 * 一条带 `surfaceOp: replace` 的载体（edit 的载体带新正文，rerun/delete 的是静默
 * 载体），回复编辑还会多留一条 `plugin:dsh-edit-turn/patch` 记录。日志是追加式的，
 * 所以每次编辑都让文件变长一点 —— 这是那几个插件为「可回退、可审计」付的代价。
 *
 * 这件事本来由 `dsh-log-trim` 顺手做（它有一个 `mode: 'flatten'`）。但它是两件
 * 不相干的事：裁剪窗口处理的是**宿主自己的压缩残留**，折叠处理的是**兄弟插件的
 * 记账残留**。这份插件把后者独立出来，trim 那边不再负责。
 *
 * ## 它做什么
 *
 * 1. edit 的载体：把新正文抄回它替换的那一行（保留原行 id/role，换的只是文本）；
 * 2. 回复块补丁：按 `{seq, blockIndex}` 把正文块抄回目标消息；
 * 3. rerun / delete 的静默载体：连同它们盖住的目标行一起删掉；
 * 4. 按模型看到的表面重建整份日志（轮次/步骤成对、工具调用与结果成对、没有
 *    replace 记录），再修掉指向已删事件的标题引用，最后把 seq / 轮次 / 步骤
 *    编号连续化。
 *
 * 折完的日志「读起来本来就长这样」：模型看到的内容一个字都不变，少掉的只是
 * 那些记账行。它是不可逆的（除了备份文件）。
 *
 * ## 安全措施
 *
 * - 被宿主持有的会话一律跳过（`session.lock` 被打开）：正在用的会话永远不碰；
 * - **先验后写**：折叠结果写到暂存文件，用宿主自己的校验器验六项，任何一项不过
 *   就删掉暂存文件，原文件一个字节都不动；
 * - 目标事件（`goal/change` 与目标轮次）一条都不许少 —— 少了会让 `/goal` 永久
 *   报 "goal replay failed"；
 * - 原文件改名成 `<日志>.precompact-<时间戳>` 保留，改回名字即可还原；
 * - `dryRun` 只报告不落盘。
 *
 * 路由（仅本机）：
 *   GET  /api/dsh-log-flatten/status   上次扫描结果 + 生效配置
 *   POST /api/dsh-log-flatten/run      立刻再扫一遍（返回本次摘要）
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  commitTrim,
  derivedHistory,
  encodeLogAsync,
  isSessionLocked,
  readLogAsync,
  seededHeaderFor,
  stripOldStreams,
} from './vendor/compact-session.mjs'
import { flattenHistory } from './flatten.js'

export const name = 'dsh-log-flatten'
export const PLUGIN_ID = name
export const PLUGIN_VERSION = '0.0.1'
export const ROUTE_PREFIX = '/api/dsh-log-flatten'

/** 设置卡写下来的值，下次加载时覆盖 cordis.patch.yml 里的初始值。 */
const CONFIG_FILE = 'dsh-log-flatten/config.json'

/**
 * 每个文件的判定记忆。
 *
 * 一次启动扫描要把所有候选日志解压一遍（一份一两秒），第二次启动就会把已经裁过、
 * 已经折过的文件再读一遍。判定按「文件大小 + mtime」记下来：没动过的文件不可能
 * 多出载体，动过的会换 mtime，于是自然被重新看一眼。
 */
const MEMORY_FILE = 'dsh-log-flatten/scan-memory.json'

const DEFAULTS = {
  enabled: true,
  scanOnBoot: true,
  dryRun: false,
  backupKeep: 2,
  // 折叠是「清理痕迹」，与文件大小无关：一份 10 KB 的日志里改过、重跑过，同样要折。
  // 所以这里默认 0（不设门槛），门槛留给想省启动时间的人。
  minBytes: 0,
  // 模型视图变了就拒绝写入。默认开：折叠唯一不能破的承诺就是「模型读到的不变」。
  // 关掉它等于承认「我宁可让模型多读几条，也要把痕迹清掉」—— 那是用户的决定。
  requireModelUnchanged: true,
  sessionsRoot: path.join(os.homedir(), '.dsh', 'sessions'),
}

/**
 * 分帧解压时一帧里最多多少条事件。
 * 这个数只影响写盘时压缩帧的切法，与折叠语义无关。
 */
const FRAME_EVENTS = 2048

function readSavedConfig(home = os.homedir()) {
  try {
    const raw = fs.readFileSync(path.join(home, '.dsh', CONFIG_FILE), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function readMemory(home = os.homedir()) {
  try {
    const raw = fs.readFileSync(path.join(home, '.dsh', MEMORY_FILE), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeMemory(memory, home = os.homedir()) {
  try {
    const file = path.join(home, '.dsh', MEMORY_FILE)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(memory))
  } catch {
    /* a cache that cannot be written is only slower, never wrong */
  }
}

/**
 * 合并默认值、设置卡里的值与 profile 里的 `config:` 块。
 *
 * 布尔键一律只认真正的布尔（配置是用户手写的，`"false"` 这种字符串不该被当成真）；
 * 数字键要求有限且不小于下界。
 *
 * @param {object} raw - `apply(ctx, config)` 收到的配置。
 * @returns {object} 生效配置。
 */
export function resolveConfig(raw = {}) {
  const merged = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    const value = raw[key]
    if (value === undefined || value === null) continue
    if (key === 'sessionsRoot') {
      if (typeof value === 'string' && value !== '') merged.sessionsRoot = value
      continue
    }
    if (key === 'minBytes') {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) merged.minBytes = value
      continue
    }
    if (key === 'backupKeep') {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) merged.backupKeep = Math.floor(value)
      continue
    }
    if (typeof value === 'boolean') merged[key] = value
  }
  return merged
}

/** 会话根目录下的所有日志文件。 */
export function listLogs(root) {
  if (!fs.existsSync(root)) return []
  const out = []
  for (const workspace of fs.readdirSync(root)) {
    if (workspace.startsWith('.')) continue
    const workspaceDir = path.join(root, workspace)
    let sessions = []
    try {
      sessions = fs.readdirSync(workspaceDir)
    } catch {
      continue
    }
    for (const sessionId of sessions) {
      if (sessionId.startsWith('.')) continue
      const sessionDir = path.join(workspaceDir, sessionId)
      let files = []
      try {
        files = fs.readdirSync(sessionDir)
      } catch {
        continue
      }
      for (const file of files) {
        if (!/^session\.v\d+\.jsonl(\.zstd)?$/.test(file)) continue
        out.push({ sessionId, logFile: path.join(sessionDir, file) })
      }
    }
  }
  return out
}

/**
 * 一份日志里还等着折叠的痕迹有几条。
 *
 * 两种都数：出自插件的载体（`data.source.kind` 以 `plugin:` 开头，或者带
 * `editedBy`），以及回复块补丁（没有 `data.source`，靠 `targets` 认）。
 * 数它比直接折叠便宜得多 —— 没有痕迹的日志连解压都不用做第二遍。
 *
 * @param {string} logFile - 日志路径。
 * @returns {Promise<number>} 待折叠的条数。
 */
export async function carriersIn(logFile) {
  const log = await readLogAsync(logFile)
  let count = 0
  for (const event of log.events) {
    if (String(event?.type ?? '').endsWith('/patch') && Array.isArray(event?.data?.targets) && event.data.targets.length > 0) {
      count += 1
      continue
    }
    const source = event?.data?.source
    if (source === null || source === undefined) continue
    const kind = source.kind
    if (typeof kind === 'string' && (kind.startsWith('plugin:') || typeof source.editedBy === 'string')) count += 1
  }
  return count
}

/** 目标事件（`goal/change` 与目标轮次）的条数。 */
export function goalEventCount(events) {
  let count = 0
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'goal/change') count += 1
    else if (event.type === 'user/message' && event.data?.source?.kind === 'goal') count += 1
  }
  return count
}

/**
 * 拒绝会丢掉目标事件的改写。
 *
 * 目标投影从**整份日志**折叠（被 replace 遮蔽的历史也读），所以光保住「模型现在
 * 看得见的那些」不够：压缩可能替换过某一轮，把那一轮删掉会让后面每一轮变成孤儿。
 * 少一条都拒绝，不商量。
 *
 * @param {object[]} original - 改写前的事件。
 * @param {object[]} kept - 改写后的事件。
 * @throws {Error} 少了一条目标事件时。
 */
export function assertGoalEventsKept(original, kept) {
  const before = goalEventCount(original)
  if (before === 0) return
  const after = goalEventCount(kept)
  if (after >= before) return
  throw new Error(
    `折叠会删掉 ${before - after} 条目标事件（goal/change 或目标轮次）。目标投影从整份日志折叠，` +
      '删掉任何一条都会让该会话的 /goal 永久报 "goal replay failed"；已放弃这次写入',
  )
}

/** 只留最近几份 `<日志>.precompact-*` 备份（`keep === 0` 时一份都不删）。 */
function pruneBackups(logFile, keep) {
  if (keep === 0) return 0
  const dir = path.dirname(logFile)
  const base = path.basename(logFile)
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return 0
  }
  const backups = names
    .filter((name) => name.startsWith(`${base}.precompact-`))
    .sort()
    .reverse()
  let removed = 0
  for (const name of backups.slice(keep)) {
    try {
      fs.rmSync(path.join(dir, name), { force: true })
      removed += 1
    } catch {
      /* a backup we cannot remove is not a reason to fail the fold */
    }
  }
  return removed
}

/**
 * 「模型读到的东西一个字都没变」——折叠唯一不能破的承诺。
 *
 * `derivedHistory` 是按表面折叠出来的可见消息序列，与宿主 `deriveMessages()` 同源。
 * 逐条比对两边的签名：条数不同、或任何一条不同，就是变了。
 *
 * 为什么要这一道：`rebuildSurface` 会把**被压缩摘要遮蔽的 goal 轮次**并回可见表面
 * （不并的话 `/goal` 会永久报 "goal replay failed"，因为目标投影读整份日志）。
 * 重建后的日志没有 replace 记录，一旦并进去，这些轮次就成了普通用户消息，模型会
 * 多读它们。所以这类会话上折叠会改变模型视图 —— 那就拒绝，宁可留痕。
 *
 * @param {object[]} before - 原始事件。
 * @param {object[]} after - 折叠候选。
 * @returns {{ same: boolean, beforeCount: number, afterCount: number }}
 */
export function sameModelView(before, after) {
  const a = derivedHistory(before)
  const b = derivedHistory(after)
  if (a.length !== b.length) return { same: false, beforeCount: a.length, afterCount: b.length }
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return { same: false, beforeCount: a.length, afterCount: b.length }
  }
  return { same: true, beforeCount: a.length, afterCount: b.length }
}

/**
 * 折叠一份日志：先算、再验、最后改名。
 *
 * 三步铁律：算出来的结果写进暂存文件；暂存文件必须过宿主自己的校验器；过了才
 * 把原文件改名成备份、暂存文件上位。任何一步失败，原文件一个字节都不动。
 *
 * @param {string} logFile - 日志路径。
 * @param {object} config - 生效配置。
 * @returns {Promise<object>} 本次折叠的摘要。
 * @throws {Error} 没有可折叠的痕迹、校验不过、写入失败时。
 */
export async function applyFlatten(logFile, config = DEFAULTS) {
  const original = await readLogAsync(logFile)
  const flattened = flattenHistory(original.events)
  const stats = flattened.folded
  // 顺带：更早回合的流式回放记录与正文逐块重复，折叠时一并清掉。留 0 轮 = 全清。
  const stripped = stripOldStreams(flattened.events, 0)
  const folded = stripped.events
  assertGoalEventsKept(original.events, folded)
  if (stats.edits + stats.reruns + stats.deletes + stats.patches === 0) {
    throw new Error('没有需要折叠的编辑/重跑/删除记录')
  }
  // 折叠的承诺是「模型读到的不变」。这一道挡住的是那种「goal 轮次被压缩摘要遮蔽」
  // 的会话：rebuildSurface 为了救 /goal 必须把它们并回表面，而重建后的日志没有
  // replace 记录，它们就成了模型读得到的新消息。这种会话一律拒绝，不写一个字节。
  const view = config.requireModelUnchanged === false ? { same: true } : sameModelView(original.events, folded)
  if (!view.same) {
    throw new Error(
      `折叠会改变模型视图（可见消息 ${view.beforeCount} → ${view.afterCount} 条），已放弃这次写入。` +
        '这类日志里有被压缩摘要遮蔽的目标轮次，重建必须把它们并回表面才能让 /goal 继续工作，' +
        '而那等于多给模型几条消息。宁可留着痕迹。',
    )
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = `${logFile}.precompact-${stamp}`
  const staging = `${logFile}.staging-${stamp}`
  await fs.promises.writeFile(staging, await encodeLogAsync(seededHeaderFor(original.header, folded), folded))
  const { verifyLog } = await import('./vendor/verify-session-log.mjs')
  const verified = await verifyLog(staging)
  if (!verified.ok) {
    await fs.promises.rm(staging, { force: true })
    const failed = (verified.checks || []).filter((check) => !check.ok).slice(0, 3)
    throw new Error(
      '折叠结果没通过宿主校验，未写入：' + failed.map((check) => `${check.name}：${check.detail}`).join('；'),
    )
  }
  const beforeBytes = fs.statSync(staging).size
  await commitTrim(
    {
      staging,
      backup,
      summary: {
        backup,
        before: { events: original.events.length, bytes: original.compressedBytes },
        after: { events: folded.length, bytes: beforeBytes },
        dropped: original.events.length - folded.length,
      },
    },
    logFile,
  )
  const prunedBackups = pruneBackups(logFile, config.backupKeep)
  return {
    ok: true,
    mode: 'flatten',
    before: { events: original.events.length, bytes: original.compressedBytes },
    after: { events: folded.length, bytes: beforeBytes },
    dropped: original.events.length - folded.length,
    folded: { ...stats, streamStripped: stripped.stripped },
    backup: backup.slice(backup.lastIndexOf('.precompact-') + 1),
    prunedBackups,
    modelView: { checked: config.requireModelUnchanged !== false, messages: view.beforeCount },
  }
}

/**
 * 扫一遍会话根目录，把有空闲痕迹的日志折掉。
 *
 * @param {object} config - 生效配置。
 * @param {object} options - `{ memory, persistMemory, home }`。
 * @returns {Promise<object>} 本次扫描的摘要。
 */
export async function scan(config, options = {}) {
  const summary = { startedAt: new Date().toISOString(), folded: [], skipped: [], failed: [], dryRun: config.dryRun === true }
  if (config.enabled === false) {
    summary.skippedAll = '插件已关闭'
    return summary
  }
  const memory = options.memory ?? {}
  let dirty = false
  for (const { sessionId, logFile } of listLogs(config.sessionsRoot)) {
    // 被宿主持有的会话不能改：随后的写入会覆盖掉我们的结果。
    if (isSessionLocked(logFile)) {
      summary.skipped.push({ sessionId, reason: '会话正被宿主持有（session.lock）' })
      continue
    }
    let bytes = 0
    let mtimeMs = 0
    try {
      const stat = fs.statSync(logFile)
      bytes = stat.size
      mtimeMs = stat.mtimeMs
    } catch {
      summary.skipped.push({ sessionId, reason: '读不到文件' })
      continue
    }
    if (bytes < config.minBytes) {
      summary.skipped.push({ sessionId, reason: `只有 ${Math.round(bytes / 1024)} KB，低于体积门槛` })
      continue
    }
    const known = memory[logFile]
    if (known !== undefined && known.size === bytes && known.mtimeMs === mtimeMs && known.verdict === 'empty') {
      summary.skipped.push({ sessionId, reason: '上次扫描确认没有痕迹，且文件未变' })
      continue
    }
    let carriers = 0
    try {
      carriers = await carriersIn(logFile)
    } catch (error) {
      summary.failed.push({ sessionId, reason: `读日志失败：${error instanceof Error ? error.message : String(error)}` })
      continue
    }
    if (carriers === 0) {
      if (known === undefined || known.size !== bytes || known.mtimeMs !== mtimeMs) {
        memory[logFile] = { size: bytes, mtimeMs, verdict: 'empty' }
        dirty = true
      }
      summary.skipped.push({ sessionId, reason: '没有待折叠的痕迹' })
      continue
    }
    if (config.dryRun) {
      summary.folded.push({ sessionId, would: `折叠 ${carriers} 条痕迹`, carriers, dryRun: true })
      continue
    }
    try {
      const done = await applyFlatten(logFile, config)
      summary.folded.push({
        sessionId,
        reason: `折叠 edit/rerun/delete 痕迹（${done.before.events} → ${done.after.events} 条）`,
        before: done.before,
        after: done.after,
        folded: done.folded,
        backup: done.backup,
        prunedBackups: done.prunedBackups,
      })
      const stat = fs.statSync(logFile)
      memory[logFile] = { size: stat.size, mtimeMs: stat.mtimeMs, verdict: 'folded' }
      dirty = true
    } catch (error) {
      summary.failed.push({ sessionId, reason: `折叠失败：${error instanceof Error ? error.message : String(error)}` })
    }
  }
  summary.finishedAt = new Date().toISOString()
  if (dirty && options.persistMemory !== false) writeMemory(memory, options.home)
  return summary
}

function sendJson(res, status, body) {
  try {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(body))
  } catch {
    /* the client went away; nothing to do */
  }
}

/** 只接受本机回环请求：这个插件的路由会给文件改名。 */
function isLoopback(req) {
  const remote = req.socket?.remoteAddress ?? ''
  if (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') return true
  const host = String(req.headers?.host ?? '')
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      resolve(value)
    }
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 64 * 1024) {
        finish({})
        try {
          req.destroy()
        } catch {
          /* already gone */
        }
      }
    })
    req.on('end', () => {
      if (raw === '') return finish({})
      try {
        const parsed = JSON.parse(raw)
        finish(parsed !== null && typeof parsed === 'object' ? parsed : {})
      } catch {
        finish({})
      }
    })
    req.on('error', () => finish({}))
  })
}

/**
 * 插件入口。
 *
 * @param {object} ctx - Cordis 上下文。
 * @param {object} config - profile 里那一行的 `config:` 块。
 */
export function apply(ctx, config = {}) {
  // 设置卡可以在运行中改这些值，所以生效配置放进一个盒子，路由能替换它。
  let resolved = resolveConfig({ ...config, ...readSavedConfig() })
  const state = { last: null, running: false }

  ctx.effect?.('dsh-log-flatten:boot-scan', () => {
    if (resolved.scanOnBoot !== true) return
    let cancelled = false
    // 让出一帧：第一屏还没拿到会话列表时不该跟它抢线程池。宿主会在启动后很快
    // 打开上次的会话并持有 session.lock，所以也不能拖太久。
    const timer = setTimeout(() => {
      if (cancelled) return
      void (async () => {
        if (state.running) return
        state.running = true
        try {
          const summary = await scan(resolved, { memory: readMemory() })
          state.last = summary
          if (typeof ctx.logger?.info === 'function') {
            ctx.logger.info(`[dsh-log-flatten] 折叠 ${summary.folded.length} 份、跳过 ${summary.skipped.length} 份`)
          }
        } catch (error) {
          if (typeof ctx.logger?.warn === 'function') {
            ctx.logger.warn(`[dsh-log-flatten] 启动扫描失败：${error instanceof Error ? error.message : String(error)}`)
          }
        } finally {
          state.running = false
        }
      })()
    }, 1200)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  })

  const registerRoutes = (webServer, fiber) => {
    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/status`,
        handler: (req, res) => {
          if (!isLoopback(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' })
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' })
          sendJson(res, 200, {
            ok: true,
            version: PLUGIN_VERSION,
            config: resolved,
            last: state.last,
            running: state.running,
          })
        },
      }),
    )

    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/run`,
        handler: async (req, res) => {
          if (!isLoopback(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' })
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
          if (state.running) return sendJson(res, 409, { ok: false, error: '上一次扫描还没结束' })
          const body = await readJsonBody(req)
          try {
            state.running = true
            resolved = resolveConfig({ ...resolved, ...body })
            const summary = await scan(resolved, { memory: readMemory() })
            state.last = summary
            sendJson(res, 200, { ok: true, ...summary })
          } catch (error) {
            sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
          } finally {
            state.running = false
          }
        },
      }),
    )
  }

  const webServer = ctx.get('webServer')
  if (webServer !== undefined && webServer !== null) registerRoutes(webServer, ctx)
  else ctx.inject?.('webServer', (sub) => registerRoutes(sub.webServer, sub))
}

export default { name, apply }
