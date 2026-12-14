import { spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { check } from './plan.mjs'
import { run, ffmpeg, inputFlags, encoders } from './media.mjs'
import { audioOnly, concatInput } from './streams.mjs'
import { withChapters } from './chapters.mjs'
import { validateSource } from './desktop.mjs'

const python = process.env.PYTHON_PATH || (process.platform === 'win32' ? 'python' : 'python3')
const scripts = process.env.CLIPJOIN_WORKERS || fileURLToPath(new URL('./', import.meta.url))
const worker = path.join(scripts, 'watermark.py')
const aiWorker = path.join(scripts, 'ai_repair.py')
const aiPython = process.env.CLIPJOIN_AI_HOME
  ? path.join(
      process.env.CLIPJOIN_AI_HOME,
      'propainter-env',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
    )
  : fileURLToPath(
      new URL(
        process.platform === 'win32'
          ? '../tools/propainter-env/Scripts/python.exe'
          : '../tools/propainter-env/bin/python',
        import.meta.url,
      ),
    )
const aiSetup = 'AI 组件未就绪，请运行 install-ai.cmd 并检查 NVIDIA 驱动'
const usesAI = (marks) => marks?.some((r) => r.mask === 'ai')
let probe,
  expires = 0
function aiStatus() {
  if (!existsSync(aiPython)) return Promise.resolve(null)
  if (!probe || Date.now() > expires) {
    expires = Date.now() + 60000
    probe = run(aiPython, ['-B', aiWorker], { timeout: 45000 })
      .then((output) => JSON.parse(output))
      .catch(() => {
        expires = 0
        return null
      })
  }
  return probe
}
const flags = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y']
export async function watermarkAvailable() {
  try {
    await run(python, ['-B', '-c', 'import cv2,numpy'], { timeout: 12000 })
    return true
  } catch {
    return false
  }
}

export function regionsFor(file, regions) {
  if (regions === undefined) return []
  check(Array.isArray(regions) && regions.length <= 8, '每个视频最多 8 个去水印区域')
  const { width, height, duration } = file.info
  return regions.map((r) => {
    check(
      r && ['track', 'fixed', 'linear'].includes(r.mode) && ['box', 'light', 'dark', 'ai'].includes(r.mask),
      '水印处理方式无效',
    )
    const { x, y, w, h, mode, mask, expand = 2, confidence = 0.58, start = 0, sample = 0 } = r
    const end = r.end ?? duration
    const tx = mode === 'linear' ? r.tx : x,
      ty = mode === 'linear' ? r.ty : y
    check(
      [x, y, w, h, tx, ty, start, end, sample, confidence].every(Number.isFinite) &&
        x >= 0 &&
        y >= 0 &&
        tx >= 0 &&
        ty >= 0 &&
        Math.max(x, tx) + w <= 1.000001 &&
        Math.max(y, ty) + h <= 1.000001 &&
        w * width >= 6 &&
        h * height >= 6 &&
        w * h <= 0.35 &&
        w <= 0.95 &&
        h <= 0.95,
      '请在画面内框选至少 6×6 像素且不超过画面 35% 的区域',
    )
    check(
      start >= 0 && end > start && end <= duration && sample >= 0 && sample < duration,
      '去水印时间超出原视频范围',
    )
    check(
      Number.isInteger(expand) && expand >= 0 && expand <= 10 && confidence >= 0.3 && confidence <= 0.95,
      '水印参数超出范围',
    )
    const bevel = r.bevel ?? 0
    const ink = r.ink ?? 'solid',
      threshold = r.threshold ?? 12
    check(['solid', 'light', 'dark'].includes(ink), 'AI 水印类型无效')
    check(Number.isInteger(threshold) && threshold >= 5 && threshold <= 60, 'AI 笔画阈值无效')
    check(Number.isInteger(bevel) && bevel >= 0 && bevel <= 25, '台标斜角范围无效')
    if (mask === 'ai') check(existsSync(aiPython), aiSetup, 503)
    return { x, y, w, h, tx, ty, mode, mask, start, end, sample, expand, confidence, bevel, ink, threshold }
  })
}

export function frameGeometry(f, width, height) {
  const even = (n) => Math.max(2, Math.round(n / 2) * 2)
  const w = Math.min(width, even(height * f.aspect)),
    h = Math.min(height, even(width / f.aspect))
  const left = 2 * Math.floor((width - w) / 4),
    top = 2 * Math.floor((height - h) / 4)
  const bounds = [left, top, w, h]
  const regions = (f.marks || []).map((r) => {
    const rw = Math.max(2, Math.round(r.w * w)),
      rh = Math.max(2, Math.round(r.h * h))
    check(
      rw + 2 * r.expand < w && rh + 2 * r.expand < h && (r.mode !== 'track' || Math.min(rw, rh) >= 4),
      '水印框相对输出分辨率过小或扩展过大，请调整区域或分辨率',
    )
    const point = (x, y) => [
      left + Math.min(w - rw, Math.round(x * w)),
      top + Math.min(h - rh, Math.round(y * h)),
    ]
    return { ...r, box: [...point(r.x, r.y), rw, rh], to: point(r.tx, r.ty) }
  })
  return { bounds, regions }
}

// Every decoder, worker and encoder belongs to the same cancellation scope.
// Node owns all subprocesses directly, including on Windows.
function processGroup(signal, log, cwd, ms) {
  const children = new Map()
  let failure
  function stop(reason) {
    failure ||= reason
    for (const child of children.keys()) child.kill('SIGKILL')
  }
  const abort = () => stop(signal.reason)
  signal.throwIfAborted()
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => stop(Error('水印处理超时')), ms)
  function launch(bin, args) {
    if (failure) throw failure
    log?.([bin, ...args].map((s) => JSON.stringify(s)).join(' ') + '\n')
    const child = spawn(bin, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let errors = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      errors = (errors + chunk).slice(-4096)
    })
    child.stdin.on('error', (err) => {
      if (err.code !== 'EPIPE') stop(err)
    })
    child.on('error', stop)
    const done = new Promise((resolve, reject) =>
      child.once('close', (code) => {
        children.delete(child)
        if (code !== 0) {
          log?.(errors + '\n')
          stop(Error(errors || '水印处理进程退出 ' + code))
        }
        if (failure) reject(failure)
        else resolve(errors)
      }),
    )
    done.catch(() => {})
    children.set(child, done)
    return { stdin: child.stdin, stdout: child.stdout, done }
  }
  return {
    launch,
    stop,
    async close() {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      stop(Error('处理结束'))
      await Promise.allSettled([...children.values()])
    },
  }
}

export async function renderMarked(files, plan, codec, opts) {
  const { signal, log, cwd, progress, compare = false, copyAudio = false, chapters, output } = opts
  const { width, height, fps } = plan
  const ai = files.some((file) => usesAI(file.marks))
  if (ai) {
    const gpu = await aiStatus()
    check(gpu, aiSetup, 503)
    log?.('ProPainter · ' + gpu.name + ' · 可用显存 ' + gpu.free + ' MiB\n')
  }
  const group = processGroup(signal, log, cwd, compare ? (ai ? 600000 : 120000) : 86400000)
  const stats = [],
    buffer = []
  let bytes = 0,
    elapsed = 0,
    frames = 0
  try {
    const raw = [
      '-f',
      'rawvideo',
      '-pix_fmt',
      'yuv420p',
      '-video_size',
      (compare ? 2 * width : width) + 'x' + height,
      '-framerate',
      String(fps),
      '-i',
      'pipe:0',
    ]
    const videoMap = ['-map', '0:v:0']
    const media =
      compare || !plan.hasAudio
        ? videoMap
        : copyAudio
          ? [...concatInput(), ...videoMap, '-map', '1:' + files[0].a.index, '-c:a', 'copy']
          : audioOnly(files, plan.format, videoMap)
    const encoding = compare
      ? [
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '17',
          '-threads',
          '3',
          '-movflags',
          'frag_keyframe+empty_moov+default_base_moof',
          '-f',
          'mp4',
          'pipe:1',
        ]
      : [
          '-c:v',
          ...encoders[codec].map((s) => (codec === 'NVENC' && s === 'p6' ? plan.nvPreset : s)),
          '-fps_mode',
          'cfr',
          output,
        ]
    const encoder = group.launch(ffmpeg, [
      ...flags,
      ...withChapters([...raw, ...media], chapters),
      ...encoding,
    ])
    encoder.stdout.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > 48 * 1024 ** 2) group.stop(Error('预览过大'))
      else buffer.push(chunk)
    })
    for (const file of files) {
      signal.throwIfAborted()
      const seek = file.seek || 0
      const { bounds, regions } = frameGeometry(file, width, height)
      const [x, y, sw, sh] = bounds
      const filter =
        'scale=' +
        sw +
        ':' +
        sh +
        ':flags=lanczos,format=yuv420p,setsar=1,pad=' +
        [width, height, x, y].join(':')
      function decode(at, reference = false, count = 1) {
        const args = [
          ...flags,
          ...inputFlags,
          '-threads',
          '3',
          '-ss',
          at.toFixed(6),
          ...(reference ? [] : ['-t', file.info.duration.toFixed(6)]),
          '-i',
          file.path,
          '-map',
          '0:' + file.v.index,
          '-vf',
          reference
            ? filter
            : 'setpts=PTS-STARTPTS,fps=' + fps + ',' + filter + ',tpad=stop_mode=clone:stop_duration=1',
          '-frames:v',
          String(count),
          '-threads',
          '2',
          '-pix_fmt',
          'yuv420p',
          '-f',
          'rawvideo',
          'pipe:1',
        ]
        const decoder = group.launch(ffmpeg, args)
        decoder.stdin.end()
        return decoder
      }
      const count = Math.max(1, Math.round((elapsed + file.info.duration) * fps) - frames)
      let workerProcess
      if (regions.length || compare) {
        workerProcess = group.launch(usesAI(regions) ? aiPython : python, ['-B', worker])
        workerProcess.stdin.write(
          JSON.stringify({ width, height, fps, regions, bounds, seek, compare }) + '\n',
        )
        let lastTime, reference
        for (const r of regions.filter((r) => r.mode === 'track')) {
          const at = Math.floor(r.sample * file.info.fps) / file.info.fps
          if (lastTime !== at) {
            const decoder = decode(at, true)
            const parts = []
            for await (const chunk of decoder.stdout) parts.push(chunk)
            await decoder.done
            const frame = Buffer.concat(parts)
            check(frame.length === width * height * 1.5, '无法读取水印模板，请在水印清晰处重新框选', 409)
            reference = frame.subarray(0, width * height)
            lastTime = at
          }
          await new Promise((resolve, reject) =>
            workerProcess.stdin.write(reference, (err) => (err ? reject(err) : resolve())),
          )
        }
      }
      const decoder = decode(seek, false, count)
      let written = 0
      const source = workerProcess || decoder
      const size = width * height * (compare ? 3 : 1.5)
      const copy = pipeline(source.stdout, encoder.stdin, { end: false, signal })
      source.stdout.on('data', (chunk) => {
        written += chunk.length
        progress?.((frames + written / size) / fps)
      })
      const [, , report] = await Promise.all([
        copy,
        decoder.done,
        workerProcess?.done,
        workerProcess ? pipeline(decoder.stdout, workerProcess.stdin, { signal }) : undefined,
      ])
      if (written !== count * size) throw Error('水印处理视频帧数异常')
      if (report) {
        const summary = JSON.parse(report.trim().split('\n').at(-1))
        stats.push(summary)
        log?.(
          '水印处理 · ' +
            summary
              .map((s, i) => '区域 ' + (i + 1) + ' 命中 ' + s.hits + '/' + s.frames + ' 帧')
              .join('，') +
            '\n',
        )
      }
      elapsed += file.info.duration
      frames += count
    }
    encoder.stdin.end()
    await encoder.done
    return { video: Buffer.concat(buffer), stats }
  } finally {
    await group.close()
  }
}

export function watermarkRoutes(app, lookup, available) {
  let active = 0
  app.get('/api/watermark-ai', async (_req, res) => {
    res.json({ gpu: available ? await aiStatus() : null })
  })
  app.post('/api/files/:id/watermark-preview', async (req, res) => {
    const file = lookup(req)
    check(file.info, '素材尚未就绪', 409)
    check(available, '请安装 Python、OpenCV 和 NumPy', 503)
    check(active < 2, '预览繁忙，请稍后重试', 429)
    const marks = regionsFor(file, req.body?.regions)
    const start = req.body?.start
    check(
      marks.length && Number.isFinite(start) && start >= 0 && start < file.info.duration,
      '请框选水印并选择预览时间',
    )
    const duration = Math.min(10, file.info.duration - start)
    const ratio = Math.min(1, 960 / file.info.width, 720 / file.info.height)
    const width = 2 * Math.max(1, Math.round((file.info.width * ratio) / 2))
    const height = 2 * Math.max(1, Math.round((file.info.height * ratio) / 2))
    const fps = Math.max(1, Math.min(30, file.info.fps))
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    file.refs++
    active++
    try {
      await validateSource(file)
      const { video, stats } = await renderMarked(
        [{ ...file, marks, seek: start, info: { ...file.info, duration } }],
        { width, height, fps },
        'CPU',
        { compare: true, signal: controller.signal },
      )
      if (!res.destroyed) res.type('video/mp4').set('X-ClipJoin-Hits', JSON.stringify(stats[0])).send(video)
    } catch (err) {
      if (res.destroyed) return
      if (err.status) throw err
      console.error('水印预览失败', err.message)
      check(
        false,
        usesAI(marks)
          ? 'ProPainter 预览失败，请检查显存和模型安装，或缩小水印框'
          : '水印预览失败，请检查框选位置和处理环境',
        422,
      )
    } finally {
      active--
      file.refs--
      file.touched = Date.now()
    }
  })
}
