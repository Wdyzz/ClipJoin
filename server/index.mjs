import { cacheRoutes } from './cache.mjs'
import pkg from '../package.json' with { type: 'json' }
import { segments } from './timeline.mjs'
import { previewRoutes } from './preview.mjs'
import { localInputs, pick, selectedPath, videoExtension, validateSource } from './desktop.mjs'
import express from 'express'
import { execFileSync } from 'node:child_process'
import { isIP } from 'node:net'
import os from 'node:os'
import { randomUUID, randomBytes, createHmac, timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, statfs, writeFile, realpath } from 'node:fs/promises'
import { detect, probe, root } from './media.mjs'
import { getThumbnail } from './thumbnails.mjs'
import { monitor } from './monitor.mjs'
import { createAnalyzer } from './analyze.mjs'
import { inspectRoute } from './inspect.mjs'
import { dropFeatures, EDGE, loadAudio, loadVideo } from './features.mjs'
import { plan, filename, check } from './plan.mjs'
import { estimate } from './estimate.mjs'
import { capacity, diskSpace, MiB } from './capacity.mjs'
import { groupClips } from './groups.mjs'
import { chapterList } from './chapters.mjs'
import { createQueue, statusOf } from './queue.mjs'
import { regionsFor, frameGeometry, watermarkAvailable, watermarkRoutes } from './watermark.mjs'

function limit(name, fallback) {
  const n = Number(process.env[name] ?? fallback)
  check(Number.isSafeInteger(n) && n > 0, name + ' 必须是正整数')
  return n
}
const host = process.env.HOST || '127.0.0.1'
const autoOpen = process.platform === 'win32' && process.argv.includes('--open')
// Bump this whenever the on-disk layout changes; old instances must not be reused.
const storage = 'cache-v1'
const version = pkg.version
// Leave a previous instance and its in-memory downloads intact during a local upgrade.
async function launcherPort() {
  if (!autoOpen || host !== '127.0.0.1' || process.env.PORT || process.env.DATA_DIR) return 3000
  let vacant
  for (const candidate of [3000, 3001, 3002, 3003, 3004, 3005, 3006, 3007, 3008]) {
    try {
      const response = await fetch('http://127.0.0.1:' + candidate + '/api/config', {
        signal: AbortSignal.timeout(1500),
        redirect: 'error',
      })
      const config = await response.json()
      if (
        config.storage === storage &&
        config.version === version &&
        Array.isArray(config.devices) &&
        Number.isFinite(config.limits?.parallelUploads) &&
        config.deleteResult
      )
        return candidate
    } catch (err) {
      if (err.cause?.code === 'ECONNREFUSED') vacant ??= candidate
    }
  }
  return vacant ?? 3000
}

async function isClipJoinReady(localUrl) {
  try {
    const response = await fetch(localUrl, { signal: AbortSignal.timeout(2500), redirect: 'error' })
    return response.ok && (await response.text()).includes('<title>ClipJoin')
  } catch {
    return false
  }
}

function openBrowser(localUrl) {
  console.log('Opening ' + localUrl.href)
  try {
    execFileSync('cmd.exe', ['/d', '/c', 'start', '', localUrl.href], {
      windowsHide: true,
      stdio: 'inherit',
    })
  } catch {
    console.error('Could not open the default browser. Open this URL manually: ' + localUrl.href)
    process.exitCode = 1
  }
}

// All startup code runs inside main() so this file is free of top-level await.
// That lets esbuild bundle it into CJS format for the Node SEA single-executable build.
export async function startService(shell) {
  const port = limit('PORT', await launcherPort())
  const cookieName = 'clipjoin_v2_' + port
  const cookiePattern = new RegExp('(?:^|; )' + cookieName + '=([0-9a-f-]{36})[.]([a-f0-9]{64})')
  const localHost = host === '::' || host === '0.0.0.0' ? '127.0.0.1' : host
  const localUrl = new URL(
    'http://' + (isIP(localHost) === 6 ? '[' + localHost + ']' : localHost) + ':' + port + '/',
  )

  if (autoOpen) {
    check(localHost === 'localhost' || isIP(localHost), '自动打开页面时 HOST 需为 localhost 或 IP 地址')
    if (await isClipJoinReady(localUrl)) {
      openBrowser(localUrl)
      process.exit(process.exitCode || 0)
    }
  }
  function optionalBytes(name) {
    return process.env[name] == null ? Infinity : limit(name) * MiB
  }
  const caps = {
    file: optionalBytes('FILE_MB'),
    total: optionalBytes('TOTAL_MB'),
    storage: optionalBytes('STORAGE_MB'),
  }
  const limits = {
    parallelUploads: 4,
    count: limit('MAX_FILES', 32),
    // 剪辑片段数独立于素材数：30 集去头去尾会超过 MAX_FILES。
    segments: limit('MAX_SEGMENTS', 128),
    jobs: limit('MAX_JOBS', 2),
    queue: limit('MAX_QUEUE', 32),
    hours: limit('TTL_HOURS', 2),
  }
  const ttl = limits.hours * 3600000
  // Everything the app writes lives under one visible cache folder: date folders for
  // uploads, and a per-port runtime folder for task scratch files and finished videos.
  const cacheRoot = path.resolve(process.env.CACHE_DIR || path.join(root, 'cache'))
  const dir = path.resolve(process.env.DATA_DIR || path.join(cacheRoot, '.runtime-' + port))
  await mkdir(cacheRoot, { recursive: true })
  await mkdir(dir, { recursive: true })
  // Analysis metadata lives outside the day folders and never mixes with uploads.
  const analysisFolder = path.join(cacheRoot, '.analysis')
  const prefsFile = shell?.prefsFile ?? path.join(analysisFolder, 'prefs.json')
  const prefs = { warm: true }
  try {
    const stored = await readFile(prefsFile, 'utf8').catch((err) => {
      if (err.code === 'ENOENT' && shell?.legacyPrefs) return readFile(shell.legacyPrefs, 'utf8')
      throw err
    })
    Object.assign(prefs, JSON.parse(stored))
  } catch {
    // 没有设置文件时使用默认值。
  }
  const analysis = createAnalyzer({
    folder: analysisFolder,
    ttl,
    concurrency: limit('ANALYZE_JOBS', 1),
  })
  // 导入完成后在空闲时预热音轨和首尾画面，用户点“开始分析”时直接命中缓存。
  const warm = []
  let warmTimer = null
  const scheduleWarm = (f) => {
    if (!prefs.warm) return
    warm.push(f)
    clearTimeout(warmTimer)
    warmTimer = setTimeout(runWarm, 8000)
  }
  async function runWarm() {
    warmTimer = null
    const f = warm.shift()
    if (!f || !files.has(f.id)) return
    const busy = [...jobs.values()].some(
      (job) => job.state.status === 'running' || job.state.status === 'queued',
    )
    if (busy) {
      warm.unshift(f)
      warmTimer = setTimeout(runWarm, 15000)
      return
    }
    try {
      await loadAudio(f, analysisFolder, { edge: EDGE })
      await loadVideo(f, analysisFolder, 'intro', { seconds: 60 })
      await loadVideo(f, analysisFolder, 'outro', { seconds: 60 })
    } catch {
      // 预分析只是加速，失败不影响正常分析。
    }
    if (warm.length) warmTimer = setTimeout(runWarm, 4000)
  }
  const [devices, watermark] = await Promise.all([detect(), watermarkAvailable()])
  const excluded = await Promise.all([cacheRoot, dir].map((folder) => realpath(folder)))
  const destinations = new Map()
  // prefs 持久化输出目录：进程重启后所有 owner 仍可复用同一保存位置。
  function persistOutput(dir, token) {
    prefs.outputDir = dir
    if (token) prefs.outputToken = token
    else prefs.outputToken = prefs.outputToken || randomUUID()
    prefs.outputTouched = Date.now()
    writeFile(prefsFile, JSON.stringify(prefs)).catch(() => {})
  }
  // 启动恢复：如果 prefs 里有有效目录，给新 session 懒加载时用同一个 token 兜底。
  if (prefs.outputDir && prefs.outputToken) {
    stat(prefs.outputDir)
      .then((s) => {
        if (s.isDirectory())
          destinations.set('__persisted__', {
            token: prefs.outputToken,
            directory: prefs.outputDir,
            touched: prefs.outputTouched || Date.now(),
          })
      })
      .catch(() => {})
  }
  const desktop = (req) =>
    process.platform === 'win32' &&
    process.env.CLIPJOIN_NATIVE !== '0' &&
    host === '127.0.0.1' &&
    req.socket.remoteAddress === '127.0.0.1' &&
    req.headers.host === localUrl.host
  function nativeRequest(req, res) {
    check(desktop(req) && req.headers.origin === localUrl.origin, '仅限本机窗口使用', 403)
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    return controller.signal
  }
  const files = new Map(),
    jobs = new Map()
  const queue = createQueue({ jobs, limits, dir })
  const pad = (n) => String(n).padStart(2, '0')
  function uploadFolder() {
    const now = new Date()
    return path.join(
      cacheRoot,
      now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()),
    )
  }
  async function readDisk() {
    try {
      return await statfs(dir)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      await mkdir(dir, { recursive: true })
      return statfs(dir)
    }
  }
  function mb(bytes) {
    return (bytes / MiB).toFixed(1) + ' MB'
  }
  const secret = randomBytes(32)
  const sign = (id) => createHmac('sha256', secret).update(id).digest('hex')
  const app = express()
  app.disable('x-powered-by')
  if (shell)
    app.use((req, res, next) => {
      if (req.headers.host !== localUrl.host || req.headers['x-clipjoin-window'] !== shell.token)
        return res.sendStatus(403)
      res.set(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
      )
      next()
    })
  app.use('/api', (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    check(
      !req.headers.origin || new URL(req.headers.origin).host === req.headers.host,
      '仅支持同源请求',
      403,
    )
    if (req.method !== 'GET') check(req.headers['x-clipjoin'] === '1', '请求头无效', 403)
    let [, id, sig] = req.headers.cookie?.match(cookiePattern) || []
    if (!id || sig !== sign(id)) {
      id = randomUUID()
      res.cookie(cookieName, id + '.' + sign(id), { httpOnly: true, sameSite: 'strict', path: '/api' })
    }
    req.owner = id
    next()
  })
  app.use('/api/cache/clear', express.json({ limit: '96kb' }))
  app.use('/api/batches', express.json({ limit: '96kb' }))
  app.use(['/api/jobs', '/api/plan', '/api/inspect'], express.json({ limit: '96kb' }))
  app.use(express.json({ limit: '16kb' }))
  function owned(map, id, req) {
    const x = map.get(id)
    check(x && x.owner === req.owner, '文件或任务已过期，请重新上传', 404)
    x.touched = Date.now()
    return x
  }
  function sourcesFor(req, ids) {
    check(
      Array.isArray(ids) &&
        ids.length >= 1 &&
        ids.length <= limits.count &&
        new Set(ids).size === ids.length,
      '请选择 1 至 ' + limits.count + ' 个不同的视频',
    )
    const originals = ids.map((id) => owned(files, id, req))
    check(
      originals.every((f) => f.info),
      '请等待上传完成',
    )
    check(originals.reduce((sum, f) => sum + f.size, 0) <= caps.total, '超出任务大小限制', 413)
    return originals
  }
  function selection(req, body = req.body, inspecting = false) {
    const originals = sourcesFor(req, body?.ids)
    // Snapshot track choices without mutating other previews or running jobs.
    const audioMap = body.audioIndexes || {}
    const marks = body.watermarks ?? {}
    check(
      typeof marks === 'object' &&
        !Array.isArray(marks) &&
        Object.keys(marks).every((id) => body.ids.includes(id)),
      '水印素材无效',
    )
    const sources = originals.map((f) => {
      const index = audioMap[f.id] ?? 0
      check(Number.isInteger(index) && (index === 0 || f.audios[index]), '音轨选择无效')
      return { ...f, info: { ...f.info }, a: f.audios[index], marks: regionsFor(f, marks[f.id]) }
    })
    const clips = segments(sources, body.ranges, limits.segments)
    check(clips.length <= limits.segments, '剪辑片段最多 ' + limits.segments + ' 个')
    const marked = clips.some((f) => f.marks.length)
    check(!marked || watermark, '去水印需要安装 Python、OpenCV 和 NumPy', 503)
    check(
      inspecting || originals.length >= 2 || marked || clips.some((f) => f.trimmed),
      '请至少添加两个视频，或先裁剪当前视频',
    )
    const preview = plan(clips, body, devices)
    if (marked) for (const clip of sources) frameGeometry(clip, preview.width, preview.height)
    return { originals, clips, preview }
  }
  const remove = (file) => rm(file, { force: true, maxRetries: 3 }).catch(console.error)
  async function forget(f) {
    files.delete(f.id)
    const queued = warm.indexOf(f)
    if (queued >= 0) warm.splice(queued, 1)
    analysis.abortFile(f.id)
    await dropFeatures(analysisFolder, f.id)
    f.thumbnailController?.abort()
    if (f.thumbnailTask) await f.thumbnailTask
    try {
      await rm(f.thumb, { force: true })
      if (!f.local) await rm(f.path, { force: true })
    } catch (error) {
      if (!f.info) {
        console.error('清理失败', error.code)
        return
      }
      delete f.thumbnailTask
      delete f.thumbnailController
      files.set(f.id, f)
      check(false, '无法清理缓存，请关闭占用该文件的程序后重试', 409)
    }
  }
  let uploads = 0
  app.get('/api/config', async (req, res) => {
    const { file, total, remaining, free, reserve, used, count } = capacity(
      await readDisk(),
      files,
      jobs,
      req.owner,
      caps,
    )
    res.json({
      limits: {
        ...limits,
        file,
        total,
        remaining,
        free,
        reserve,
        used,
        slots: Math.max(0, limits.count - count),
      },
      devices,
      version,
      batches: true,
      watermark,
      timeline: true,
      desktop: desktop(req),
      desktopApp: !!shell,
      smartMerge: true,
      smartCut: true,
      inspect: true,
      nvPresets: ['p6', 'p4', 'p2'],
      storage,
      outputDir: dir,
      deleteResult: true,
    })
  })
  // Live hardware telemetry for the header widget (GPU/CPU/disk).
  app.get('/api/monitor', async (req, res) => res.json(await monitor()))
  app.get('/api/session', (req, res) => {
    const clips = [...files.values()].filter((f) => f.owner === req.owner && f.info)
    const latest = [...jobs.values()].findLast((j) => j.owner === req.owner && !j.state.batchId)
    for (const f of clips) f.touched = Date.now()
    if (latest) latest.touched = Date.now()
    // 懒加载：如果当前 owner 还没选保存位置，但 prefs 里有持久化的，给这 owner 也建一份。
    const mine = destinations.get(req.owner)
    let output = null
    if (mine) output = { token: mine.token, directory: mine.directory }
    else if (prefs.outputDir && prefs.outputToken) {
      const entry = { token: prefs.outputToken, directory: prefs.outputDir, touched: Date.now() }
      destinations.set(req.owner, entry)
      output = { token: entry.token, directory: entry.directory }
    }
    res.json({
      clips: clips.map((f) => f.info),
      job: latest && statusOf(latest),
      output,
    })
  })
  async function finishImport(f, name) {
    const media = await probe(f.path)
    delete f.writer
    Object.assign(f, media, { touched: Date.now() })
    Object.assign(f.info, {
      id: f.id,
      name,
      folder: f.folder,
      thumbnail: true,
      local: !!f.local,
      format: path.extname(name).slice(1).toUpperCase(),
      audios: media.audios.map((t) => ({
        index: t.index,
        codec: t.codec_name,
        channels: t.channels,
        language: t.language || '',
        duration: Number(t.duration?.toFixed(2) || 0),
      })),
    })
    scheduleWarm(f)
  }

  app.post('/api/local/output', async (req, res) => {
    const signal = nativeRequest(req, res)
    const [selected] = await (shell?.pick ?? pick)('output', signal)
    if (!selected) return res.sendStatus(204)
    const directory = await selectedPath(selected, excluded)
    check((await stat(directory)).isDirectory(), '请选择文件夹')
    const token = randomUUID()
    destinations.set(req.owner, { token, directory, touched: Date.now() })
    persistOutput(directory, token)
    res.json({ token, directory })
  })
  // 清除当前 owner 的保存位置，并从 prefs 中持久化移除。下次 connect 不会再恢复。
  app.delete('/api/local/output', (req, res) => {
    destinations.delete(req.owner)
    if (destinations.size === 0) destinations.delete('__persisted__')
    if (prefs.outputDir) {
      prefs.outputDir = ''
      prefs.outputToken = ''
      prefs.outputTouched = 0
      writeFile(prefsFile, JSON.stringify(prefs)).catch(() => {})
    }
    res.sendStatus(204)
  })
  app.post('/api/local/import', async (req, res) => {
    const signal = nativeRequest(req, res)
    const kind = req.body?.kind
    check(kind === 'files' || kind === 'folder', '请选择文件或文件夹')
    const paths = await (shell?.pick ?? pick)(kind, signal)
    if (!paths.length) return res.json({ clips: [], failed: [] })
    const input = await localInputs(paths, kind, excluded, limits.count, signal)
    const folder = uploadFolder()
    await mkdir(folder, { recursive: true })
    signal.throwIfAborted()
    const own = [...files.values()].filter((f) => f.owner === req.owner)
    check(
      input.length + own.length <= limits.count && input.length + files.size <= 512,
      '素材数量达到上限，请减少选择',
      413,
    )
    check(
      input.every((f) => f.size <= caps.file) &&
        [...own, ...input].reduce((n, f) => n + f.size, 0) <= caps.total,
      '超过手动配置的素材上限',
      413,
    )
    const batch = input.map((source) => {
      const id = randomUUID()
      const f = {
        ...source,
        folder:
          kind === 'folder'
            ? [path.basename(paths[0]), path.relative(paths[0], path.dirname(source.path))]
                .filter(Boolean)
                .join('/')
                .split(path.sep)
                .join('/')
            : undefined,
        id,
        owner: req.owner,
        refs: 0,
        thumb: path.join(folder, port + '-' + id + '.jpg'),
      }
      files.set(id, f)
      return f
    })
    const failed = []
    let cursor = 0
    async function worker() {
      while (cursor < batch.length) {
        const f = batch[cursor++]
        const name = path.basename(f.path)
        try {
          signal.throwIfAborted()
          await finishImport(f, name)
        } catch {
          await forget(f)
          failed.push(name)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(batch.length, 4) }, worker))
    res.json({ clips: batch.filter((f) => files.has(f.id)).map((f) => f.info), failed })
  })
  app.post('/api/files', async (req, res) => {
    check(req.is('application/octet-stream'), '请使用二进制文件流')
    const name = req.query.name
    const label = req.query.folder
    if (label !== undefined)
      check(
        typeof label === 'string' &&
          label.length <= 1024 &&
          !/[\\:\x00-\x1f]/.test(label) &&
          label.split('/').every((s) => s && s !== '.' && s !== '..'),
        '文件夹标签无效',
      )
    check(
      typeof name === 'string' &&
        name.length <= 255 &&
        !/[\\/<>:*?"|\x00-\x1f]/.test(name) &&
        videoExtension.test(name),
      '视频文件名或扩展名无效',
    )
    const size = Number(req.headers['content-length'])
    check(Number.isSafeInteger(size) && size > 0, '请选择非空视频，上传需包含文件大小', 400)
    // Check and reserve in one event-loop turn, before accepting any request bytes.
    const space = capacity(await readDisk(), files, jobs, req.owner, caps)
    check(space.count < limits.count && files.size < 512, '文件数达到上限，请先移除文件', 413)
    check(uploads < limits.parallelUploads, '上传服务繁忙，请稍后重试', 429)
    check(size <= caps.file && space.used + size <= caps.total, '超过手动配置的上传上限', 413)
    check(
      size <= space.remaining,
      '磁盘空间不足，还可上传 ' + mb(space.remaining) + '，请释放空间后重试',
      507,
    )
    check(size <= space.file, '当前单个文件上限为 ' + mb(space.file), 413)
    const id = randomUUID()
    const folder = uploadFolder()
    const f = {
      id,
      owner: req.owner,
      size,
      folder: label,
      path: path.join(folder, port + '-' + id + '.media'),
      thumb: path.join(folder, port + '-' + id + '.jpg'),
      refs: 0,
    }
    files.set(id, f)
    uploads++
    try {
      await mkdir(folder, { recursive: true })
      // Batch socket chunks into larger writes, with backpressure for slow volumes.
      f.writer = createWriteStream(f.path, { flags: 'wx', highWaterMark: 2 * MiB })
      await pipeline(req, f.writer)
      check((await stat(f.path)).size === size, '上传不完整')
      await finishImport(f, name)
      res.status(201).json(f.info)
    } catch (err) {
      await forget(f)
      if (err.status) throw err
      console.error('探测失败', err.message)
      res.status(422).json({ error: '上传或探测失败，请检查视频文件和可用空间' })
    } finally {
      uploads--
    }
  })
  app.get('/api/files/:id', (req, res) => res.json(owned(files, req.params.id, req).info))
  app.patch('/api/files/:id', async (req, res) => {
    const f = owned(files, req.params.id, req)
    check(f.info, '文件仍在上传', 409)
    const { name } = req.body || {}
    check(typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 200, '文件名无效')
    // Preserve the original extension so format display stays accurate.
    const ext = (f.info.format || '').toLowerCase()
    const trimmed = name.trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    const dot = trimmed.lastIndexOf('.')
    const withExt =
      ext && (!ext.includes('.') || dot === -1) ? trimmed.replace(/\.$/, '') + '.' + ext : trimmed
    f.info.name = withExt
    res.json(f.info)
  })
  previewRoutes(app, (req) => owned(files, req.params.id, req))
  watermarkRoutes(app, (req) => owned(files, req.params.id, req), watermark)
  app.get('/api/files/:id/thumb', async (req, res) => {
    const file = owned(files, req.params.id, req)
    check(file.info, '文件仍在上传', 409)
    if (file.clearing) return res.sendStatus(204)
    if (file.local) await validateSource(file)
    const ready = await getThumbnail(file)
    if (!ready || !files.has(file.id)) return res.sendStatus(204)
    res.sendFile(file.thumb, { dotfiles: 'allow' })
  })
  app.delete('/api/files/:id', async (req, res) => {
    const f = owned(files, req.params.id, req)
    check(f.info && !f.refs, '文件正在使用', 409)
    await forget(f)
    res.sendStatus(204)
  })
  function forecast(req, { clips, preview }) {
    if (!preview.blocked) preview.estimate = estimate(clips, preview, jobs.values(), req.owner)
    return preview
  }
  app.post('/api/plan', (req, res) => res.json(forecast(req, selection(req))))
  app.post('/api/inspect', inspectRoute(selection, devices))
  app.post('/api/groups', (req, res) => {
    const sources = sourcesFor(req, req.body?.ids)
    res.json(
      groupClips(
        sources.map((f) => f.info),
        req.body.mode,
        req.body.size,
      ),
    )
  })
  // Smart intro/outro detection: only returns suggestions, never edits ranges.
  app.post('/api/analyze', async (req, res) => {
    const sources = sourcesFor(req, req.body?.ids)
    check(sources.length >= 2, '请至少选择 2 个视频再识别片头片尾')
    const local = sources.filter((f) => f.local)
    if (local.length) await Promise.all(local.map(validateSource))
    res.status(202).json(analysis.submit(sources, req.body?.options, req.owner))
  })
  app.get('/api/analyze/:id', (req, res) => res.json(analysis.status(req.params.id, req.owner)))
  app.get('/api/analyze/:id/result', (req, res) => res.json(analysis.result(req.params.id, req.owner)))
  app.post('/api/analyze/:id/cancel', (req, res) => res.json(analysis.cancel(req.params.id, req.owner)))
  app.post('/api/analyze/:id/apply', async (req, res) =>
    res.json(await analysis.apply(req.params.id, req.owner)),
  )
  // 本机偏好：是否在导入后空闲时预分析。
  app.get('/api/prefs', (req, res) => res.json(prefs))
  app.post('/api/prefs', async (req, res) => {
    if (typeof req.body?.warm === 'boolean') {
      prefs.warm = req.body.warm
      if (!prefs.warm) {
        warm.length = 0
        clearTimeout(warmTimer)
        warmTimer = null
      }
      await writeFile(prefsFile, JSON.stringify(prefs)).catch(() => {})
    }
    res.json(prefs)
  })
  function destinationFor(req) {
    if (req.body.outputToken == null) return
    const chosen = destinations.get(req.owner)
    check(
      desktop(req) &&
        req.headers.origin === localUrl.origin &&
        chosen &&
        chosen.token === req.body.outputToken,
      '保存目录选择已失效，请重新选择',
      409,
    )
    chosen.touched = Date.now()
    return chosen.directory
  }
  function prepare(req, body, submit) {
    const { originals, clips, preview } = selection(req, body)
    if (submit) {
      check(!preview.blocked, '无法无损直接合并，请选择自动或高质量转码', 409)
      check(preview.copy || body.allowEncode === true, '为兼容输出格式将进行高质量转码，请先确认', 409)
    }
    const name = filename(body.name ?? '', preview.format)
    const chapters = body.chapters === true ? chapterList(clips) : undefined
    return { originals, clips, preview, name, chapters, request: body }
  }
  function batchItems(req, submit) {
    const {
      groups,
      ids: ignored,
      ranges = {},
      audioIndexes = {},
      watermarks = {},
      ...common
    } = req.body || {}
    check(Array.isArray(groups) && groups.length && groups.length <= limits.count, '请选择有效分组')
    const ids = groups.flatMap((g) => g?.ids)
    check(ids.length <= limits.count && new Set(ids).size === ids.length, '每个素材只能分配一次')
    check(
      watermarks &&
        typeof watermarks === 'object' &&
        !Array.isArray(watermarks) &&
        Object.keys(watermarks).every((id) => ids.includes(id)),
      '水印素材无效',
    )
    check(
      ranges &&
        typeof ranges === 'object' &&
        !Array.isArray(ranges) &&
        Object.keys(ranges).every((id) => ids.includes(id)),
      '剪辑素材无效',
    )
    const names = new Set()
    return groups.map((group, i) => {
      try {
        check(
          Array.isArray(group?.ids) && typeof group.name === 'string' && group.name.trim(),
          '请输入分组名称',
        )
        const pick = (map) =>
          Object.fromEntries(
            group.ids.filter((id) => Object.hasOwn(map || {}, id)).map((id) => [id, map[id]]),
          )
        const item = prepare(
          req,
          {
            ...common,
            name: group.name,
            ids: group.ids,
            ranges: pick(ranges),
            audioIndexes: pick(audioIndexes),
            watermarks: pick(watermarks),
          },
          submit,
        )
        const key = item.name.toLowerCase()
        check(!names.has(key), '成品文件名重复')
        names.add(key)
        return item
      } catch (err) {
        if (err.status) err.message = '第 ' + (i + 1) + ' 组 · ' + err.message
        throw err
      }
    })
  }
  app.post('/api/batches/plan', (req, res) => {
    res.json(
      batchItems(req, false).map((item) => ({
        plan: forecast(req, item), name: item.name, chapters: item.chapters,
      })),
    )
  })
  async function enqueue(req, batch, retryId) {
    const disk = await readDisk()
    let items, destination
    if (retryId) {
      const old = owned(jobs, retryId, req)
      check(
        old.state.batchId && ['cancelled', 'failed'].includes(old.state.status),
        '仅支持重试已取消或失败的批量任务',
        409,
      )
      if (old.destination)
        check(desktop(req) && req.headers.origin === localUrl.origin, '仅限本机重试', 403)
      destination = old.destination
      items = [prepare(req, old.request, true)]
    } else {
      items = batch ? batchItems(req, true) : [prepare(req, req.body, true)]
      destination = destinationFor(req)
    }
    const { headroom } = capacity(disk, files, jobs, req.owner, caps)
    return queue.submit(items, req.owner, destination, headroom, batch)
  }
  app.post('/api/jobs', async (req, res) => res.status(202).json((await enqueue(req, false))[0]))
  app.post('/api/batches', async (req, res) => res.status(202).json(await enqueue(req, true)))
  app.post('/api/jobs/:id/retry', async (req, res) =>
    res.status(202).json((await enqueue(req, true, req.params.id))[0]),
  )
  app.get('/api/jobs', (req, res) => {
    res.json(
      [...jobs.values()]
        .filter((j) => j.owner === req.owner)
        .map(statusOf)
        .reverse(),
    )
  })
  // Also bound ongoing output growth. The storage volume should have its own hard quota.
  let checking = false
  setInterval(async () => {
    if (checking) return
    const running = [...jobs.values()].filter((j) => j.state.status === 'running')
    if (!running.length && !uploads) return
    checking = true
    try {
      const { free, reserve } = diskSpace(await readDisk())
      let bytes = [...files.values()].reduce((s, f) => s + (f.local ? 0 : f.size), 0)
      for (const j of jobs.values()) bytes += j.state.result?.size || 0
      for (const j of running) {
        const folder = path.join(dir, 'task-' + j.state.id)
        const names = await readdir(folder).catch(() => [])
        const sizes = await Promise.all(
          names.map((name) =>
            stat(path.join(folder, name)).then(
              (s) => s.size,
              () => 0,
            ),
          ),
        )
        j.written = sizes.reduce((sum, size) => sum + size, 0)
        bytes += j.written
      }
      if (bytes > caps.storage || free <= reserve) {
        for (const f of files.values()) {
          if (f.writer && !f.writer.closed) f.writer.destroy(new Error('磁盘剩余空间不足，已停止上传'))
        }
        for (const j of running)
          if (j.state.status === 'running') {
            j.storageError = true
            j.controller.abort(new Error('已达存储上限或磁盘空间不足'))
          }
      }
    } catch (err) {
      console.error(err)
    } finally {
      checking = false
    }
  }, 2000).unref()
  app.get('/api/jobs/:id', (req, res) => {
    res.json(statusOf(owned(jobs, req.params.id, req)))
  })
  app.get('/api/jobs/:id/log', (req, res) => res.json({ log: owned(jobs, req.params.id, req).log }))
  app.post('/api/jobs/:id/cancel', (req, res) => {
    const j = owned(jobs, req.params.id, req)
    queue.cancel(j)
    res.json(statusOf(j))
  })
  app.get('/api/jobs/:id/download', (req, res) => {
    const j = owned(jobs, req.params.id, req)
    check(j.state.status === 'done', '结果尚未就绪', 409)
    check(!j.deleting, '文件正在删除', 409)
    j.downloads = (j.downloads || 0) + 1
    res.once('close', () => {
      j.downloads--
    })
    res.download(j.path, j.name, { dotfiles: 'allow' })
  })
  app.delete('/api/jobs/:id', async (req, res) => {
    const job = owned(jobs, req.params.id, req)
    check(job.state.status === 'done', '只能删除已完成的合并视频', 409)
    check(!job.downloads, '视频正在下载，请稍后再删除', 409)
    check(!job.deleting, '文件正在删除', 409)
    try {
      await deleteJob(job)
      res.sendStatus(204)
    } catch {
      res.status(500).json({ error: '无法删除成品，请检查文件是否被占用后重试' })
    }
  })
  async function deleteJob(job) {
    job.deleting = true
    try {
      await rm(job.path, { force: true })
      // Also revoke any share tokens pointing to this job.
      for (const [t, ref] of shares) if (ref.jobId === job.state.id) shares.delete(t)
      jobs.delete(job.state.id)
    } finally {
      job.deleting = false
    }
  }
  cacheRoutes(app, { files, jobs, forget, deleteJob })

  // --- Local LAN share (phone scan QR → download) ---
  const shares = new Map() // token → { jobId, expiresAt }
  function lanIps() {
    const ips = []
    for (const net of Object.values(os.networkInterfaces()))
      for (const iface of net || [])
        if (!iface.internal && isIP(iface.address) === 4) ips.push(iface.address)
    return [...new Set(ips)]
  }
  // Token is a random 24-char hex string. Shared access is a direct file download
  // by path, no session cookie needed — so phones on the same Wi-Fi can reach it.
  app.post('/api/jobs/:id/share', (req, res) => {
    const job = owned(jobs, req.params.id, req)
    check(job.state.status === 'done', '视频尚未就绪', 409)
    check(!job.deleting, '文件正在删除', 409)
    const existing = [...shares.entries()].find(([, r]) => r.jobId === job.state.id)
    if (existing) {
      return res.json({ token: existing[0], ips: lanIps() })
    }
    const token = randomBytes(12).toString('hex')
    const expiresAt = Date.now() + 2 * 3600 * 1000 // 2h
    shares.set(token, { jobId: job.state.id, expiresAt })
    // Sweep expired tokens lazily.
    if (shares.size > 32) {
      for (const [t, r] of shares) if (r.expiresAt < Date.now()) shares.delete(t)
    }
    res.json({ token, ips: lanIps() })
  })
  // The public share endpoint — no cookie, no auth. A simple file download.
  app.get('/s/:token', (req, res) => {
    const ref = shares.get(req.params.token)
    check(ref && ref.expiresAt > Date.now(), '分享链接无效或已过期', 404)
    const job = jobs.get(ref.jobId)
    check(job && job.state.status === 'done', '视频已被清理或删除', 410)
    check(!job.deleting, '文件正在删除', 409)
    job.downloads = (job.downloads || 0) + 1
    res.once('close', () => {
      job.downloads--
    })
    res.download(job.path, job.name, { dotfiles: 'allow' })
  })
  // Tell the frontend what LAN addresses the phone can reach.
  app.get('/api/lan-ip', (req, res) => res.json({ ips: lanIps() }))
  app.use('/api', (req, res) => res.status(404).json({ error: '未知接口' }))
  app.use(express.static(path.join(root, 'dist')))
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err)
    if (!err.status) console.error(err)
    res.status(err.status || 500).json({ error: err.status && !err.path ? err.message : '服务器处理失败' })
  })

  // A single process owns this private directory. Only sweep generated names.
  async function clean() {
    analysis.sweep()
    const cutoff = Date.now() - ttl
    for (const [owner, choice] of destinations) if (choice.touched < cutoff) destinations.delete(owner)
    for (const f of [...files.values()])
      if (f.info && !f.refs && f.touched < cutoff) await forget(f).catch(console.error)
    for (const [id, j] of jobs)
      if (j.state.ended && !j.downloads && !j.deleting && j.touched < cutoff) {
        jobs.delete(id)
        await remove(j.path)
      }
    for (const name of await readdir(dir)) {
      const match = /^(?:task-([\da-f-]{36})|([\da-f-]{36})\.(?:media|jpg|mp4|mov|mkv|webm))$/.exec(name)
      if (!match) continue
      const id = match[1] || match[2]
      if (files.has(id) || jobs.has(id)) continue
      const file = path.join(dir, name)
      if ((await stat(file)).mtimeMs < cutoff) await rm(file, { force: true, recursive: !!match[1] })
    }
    // Sweep this port's uploads in the shared date folders, leaving other instances alone.
    const owned = new RegExp('^' + port + '-([\\da-f-]{36})\\.(?:media|jpg)$')
    for (const day of await readdir(cacheRoot).catch(() => [])) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
      const folder = path.join(cacheRoot, day)
      for (const name of await readdir(folder).catch(() => [])) {
        const match = owned.exec(name)
        if (!match || files.has(match[1])) continue
        const file = path.join(folder, name)
        if ((await stat(file).catch(() => null))?.mtimeMs < cutoff) await rm(file, { force: true })
      }
    }
    // Feature caches are dropped with their clip; sweep leftovers after expiry.
    for (const name of await readdir(analysisFolder).catch(() => [])) {
      if (!/^[\da-f-]{36}\.json$/.test(name) || files.has(name.slice(0, -5))) continue
      const file = path.join(analysisFolder, name)
      if ((await stat(file).catch(() => null))?.mtimeMs < cutoff) await rm(file, { force: true })
    }
  }
  await clean()
  setInterval(() => clean().catch(console.error), 60000).unref()
  if (shell) {
    return new Promise((resolve, reject) => {
      const server = app.listen(port, host, (err) => {
        if (err) return reject(err)
        resolve({
          url: localUrl.href,
          busy: () =>
            uploads > 0 ||
            [...jobs.values()].some((j) => j.downloads || ['queued', 'running'].includes(j.state.status)) ||
            [...files.values()].some((f) => f.refs > 0 || f.writer),
          hasWork: () => files.size > 0 || jobs.size > 0,
        })
      })
      server.requestTimeout = 3600000
    })
  }
  const server = app.listen(port, host, async (error) => {
    if (error) {
      // Another double-click may have started the service during hardware detection.
      if (autoOpen && error.code === 'EADDRINUSE' && (await isClipJoinReady(localUrl)))
        return openBrowser(localUrl)
      console.error(error.code === 'EADDRINUSE' ? 'Port ' + port + ' is already in use.' : error)
      process.exitCode = 1
      return
    }
    console.log('ClipJoin ' + localUrl.href, devices)
    if (autoOpen) {
      console.log('Keep this window open. Press Ctrl+C to stop ClipJoin.')
      openBrowser(localUrl)
    }
  })
  server.requestTimeout = 3600000
}

// Go.
if (!process.versions.electron)
  startService().catch((err) => {
    console.error(err)
    process.exit(1)
  })
