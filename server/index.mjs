import { cacheRoutes } from './cache.mjs'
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
import { mkdir, rm, readdir, stat, statfs, realpath } from 'node:fs/promises'
import { detect, probe, root } from './media.mjs'
import { getThumbnail } from './thumbnails.mjs'
import { plan, filename, check } from './plan.mjs'
import { execute } from './jobs.mjs'
import { capacity, diskSpace, MiB, outputBudget } from './capacity.mjs'

function limit(name, fallback) {
  const n = Number(process.env[name] ?? fallback)
  check(Number.isSafeInteger(n) && n > 0, name + ' 必须是正整数')
  return n
}
const host = process.env.HOST || '127.0.0.1'
const autoOpen = process.platform === 'win32' && process.argv.includes('--open')
// Bump this whenever the on-disk layout changes; old instances must not be reused.
const storage = 'cache-v1'
// Leave a previous instance and its in-memory downloads intact during a local upgrade.
async function launcherPort() {
  if (!autoOpen || host !== '127.0.0.1' || process.env.PORT || process.env.DATA_DIR) return 3000
  let vacant
  for (const candidate of [3000, 3001, 3002, 3003, 3004]) {
    try {
      const response = await fetch('http://127.0.0.1:' + candidate + '/api/config', {
        signal: AbortSignal.timeout(1500),
        redirect: 'error',
      })
      const config = await response.json()
      if (
        config.storage === storage &&
        config.version === '1.2.0' &&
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
async function main() {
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
    jobs: limit('MAX_JOBS', 2),
    hours: limit('TTL_HOURS', 2),
  }
  const ttl = limits.hours * 3600000
  // Everything the app writes lives under one visible cache folder: date folders for
  // uploads, and a per-port runtime folder for task scratch files and finished videos.
  const cacheRoot = path.resolve(process.env.CACHE_DIR || path.join(root, 'cache'))
  const dir = path.resolve(process.env.DATA_DIR || path.join(cacheRoot, '.runtime-' + port))
  await mkdir(cacheRoot, { recursive: true })
  await mkdir(dir, { recursive: true })
  const devices = await detect()
  const excluded = await Promise.all([cacheRoot, dir].map((folder) => realpath(folder)))
  const destinations = new Map()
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
  app.use(express.json({ limit: '16kb' }))
  function owned(map, id, req) {
    const x = map.get(id)
    check(x && x.owner === req.owner, '文件或任务已过期，请重新上传', 404)
    x.touched = Date.now()
    return x
  }
  function selection(req) {
    const ids = req.body?.ids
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
    // Snapshot track choices without mutating other previews or running jobs.
    const audioMap = req.body?.audioIndexes || {}
    const sources = originals.map((f) => {
      const index = audioMap[f.id] ?? 0
      check(Number.isInteger(index) && (index === 0 || f.audios[index]), '音轨选择无效')
      return { ...f, a: f.audios[index] }
    })
    const clips = segments(sources, req.body.ranges, limits.count)
    check(clips.length <= limits.count, '剪辑片段最多 ' + limits.count + ' 个')
    check(ids.length >= 2 || clips.some((f) => f.trimmed), '请至少添加两个视频，或先裁剪当前视频')
    return { originals, clips, preview: plan(clips, req.body, devices) }
  }
  const remove = (file) => rm(file, { force: true, maxRetries: 3 }).catch(console.error)
  async function forget(f) {
    files.delete(f.id)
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
      version: '1.2.0',
      timeline: true,
      desktop: desktop(req),
      smartMerge: true,
      nvPresets: ['p6', 'p4', 'p2'],
      storage,
      outputDir: dir,
      deleteResult: true,
    })
  })
  app.get('/api/session', (req, res) => {
    const clips = [...files.values()].filter((f) => f.owner === req.owner && f.info)
    const latest = [...jobs.values()].findLast((j) => j.owner === req.owner)
    for (const f of clips) f.touched = Date.now()
    if (latest) latest.touched = Date.now()
    const state = latest?.state
    res.json({
      clips: clips.map((f) => f.info),
      job: state && { ...state, elapsed: ((state.ended || Date.now()) - state.started) / 1000 },
    })
  })
  async function finishImport(f, name) {
    const media = await probe(f.path)
    delete f.writer
    Object.assign(f, media, { touched: Date.now() })
    Object.assign(f.info, {
      id: f.id,
      name,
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
  }

  app.post('/api/local/output', async (req, res) => {
    const signal = nativeRequest(req, res)
    const [selected] = await pick('output', signal)
    if (!selected) return res.sendStatus(204)
    const directory = await selectedPath(selected, excluded)
    check((await stat(directory)).isDirectory(), '请选择文件夹')
    const token = randomUUID()
    destinations.set(req.owner, { token, directory, touched: Date.now() })
    res.json({ token, directory })
  })
  app.post('/api/local/import', async (req, res) => {
    const signal = nativeRequest(req, res)
    const kind = req.body?.kind
    check(kind === 'files' || kind === 'folder', '请选择文件或文件夹')
    const paths = await pick(kind, signal)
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
  app.post('/api/plan', (req, res) => res.json(selection(req).preview))
  app.post('/api/jobs', async (req, res) => {
    const disk = await readDisk()
    const { originals, clips, preview } = selection(req)
    let destination
    if (req.body.outputToken != null) {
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
      destination = chosen.directory
    }
    check(!preview.blocked, '无法无损直接合并，请选择自动或高质量转码', 409)
    check(preview.copy || req.body.allowEncode === true, '为兼容输出格式将进行高质量转码，请先确认', 409)
    check(
      [...jobs.values()].filter((j) => !j.state.ended).length < limits.jobs && jobs.size < 512,
      '任务已满，请稍后重试',
      429,
    )
    let budget = outputBudget(
      originals.reduce((sum, f) => sum + f.size, 0),
      preview.copy,
    )
    const { headroom } = capacity(disk, files, jobs, req.owner, caps)
    if (preview.parallel) {
      if (budget * 2 <= headroom) budget *= 2
      else {
        preview.parallel = false
        preview.partial = false
      }
    }
    check(
      budget <= headroom,
      '合并预计需要 ' + mb(budget) + '，可用空间为 ' + mb(headroom) + '。请先释放空间',
      507,
    )
    const id = randomUUID()
    const state = {
      id,
      plan: preview,
      acceleration: preview.acceleration,
      status: 'running',
      stage: '准备合并',
      percent: 0,
      started: Date.now(),
    }
    const job = {
      state,
      budget,
      destination,
      name: filename(req.body.name ?? '', preview.format),
      path: path.join(dir, id + '.' + preview.format),
      owner: req.owner,
      log: '',
      controller: new AbortController(),
    }
    originals.forEach((f) => f.refs++)
    jobs.set(id, job)
    res.status(202).json(state)
    execute(job, clips, dir).finally(() => {
      job.touched = Date.now()
      for (const f of originals) {
        f.refs--
        f.touched = job.touched
      }
    })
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
    const { state } = owned(jobs, req.params.id, req)
    res.json({ ...state, elapsed: ((state.ended || Date.now()) - state.started) / 1000 })
  })
  app.get('/api/jobs/:id/log', (req, res) => res.json({ log: owned(jobs, req.params.id, req).log }))
  app.post('/api/jobs/:id/cancel', (req, res) => {
    const j = owned(jobs, req.params.id, req)
    if (j.state.status === 'running') {
      j.state.stage = '正在取消'
      j.controller.abort()
    }
    res.json(j.state)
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
  }
  await clean()
  setInterval(() => clean().catch(console.error), 60000).unref()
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
main().catch((err) => {
  console.error(err)
  process.exit(1)
})
