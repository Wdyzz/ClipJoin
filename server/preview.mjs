import { spawn } from 'node:child_process'
import { ffmpeg, ffprobe, inputFlags, run } from './media.mjs'
import { validateSource } from './desktop.mjs'
import { check } from './plan.mjs'

function track(file, req) {
  const index = Number(req.query.track ?? 0)
  check(Number.isInteger(index) && (index === 0 || file.audios[index]), '预览音轨无效')
  return file.audios[index]
}
function time(file, req) {
  const value = Number(req.query.start ?? 0)
  check(Number.isFinite(value) && value >= 0 && value <= file.info.duration, '预览时间无效')
  return value
}

// The proxy and waveform never write a preview copy to disk.
let active = 0
async function binary(args, signal, timeout, consume) {
  check(active < 4, '预览繁忙，请稍后重试', 429)
  signal.throwIfAborted()
  const child = spawn(ffmpeg, ['-nostdin', '-v', 'error', ...args], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  active++
  const kill = () => child.kill('SIGKILL')
  const timer = setTimeout(kill, timeout)
  signal.addEventListener('abort', kill, { once: true })
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) =>
        code === 0 || signal.aborted ? resolve() : reject(new Error('预览失败')),
      )
      consume(child.stdout)
    })
  } finally {
    signal.removeEventListener('abort', kill)
    clearTimeout(timer)
    active--
  }
}

export function previewRoutes(app, lookup) {
  function get(name, handler) {
    app.get('/api/files/:id/' + name, async (req, res) => {
      const file = lookup(req)
      check(file.info, '素材尚未就绪', 409)
      const controller = new AbortController()
      file.refs++
      res.once('close', () => {
        file.refs--
        file.touched = Date.now()
        controller.abort()
      })
      await validateSource(file)
      if (!res.destroyed) await handler(file, req, res, controller.signal)
    })
  }

  get('preview', (file, req, res) => {
    const mime = {
      MP4: 'video/mp4',
      M4V: 'video/mp4',
      MOV: 'video/quicktime',
      WEBM: 'video/webm',
      OGV: 'video/ogg',
    }
    res.type(mime[file.info.format] || 'application/octet-stream')
    res.sendFile(file.path, { dotfiles: 'allow', acceptRanges: true, cacheControl: false })
  })

  get('proxy', async (file, req, res, signal) => {
    const audio = track(file, req)
    const start = time(file, req)
    res.type('video/mp4')
    await binary(
      [
        ...inputFlags,
        '-ss',
        start.toFixed(6),
        '-t',
        '45',
        '-threads',
        '2',
        '-i',
        file.path,
        '-map',
        '0:' + file.v.index,
        ...(audio ? ['-map', '0:' + audio.index, '-c:a', 'aac', '-ac', '2', '-b:a', '128k'] : ['-an']),
        '-vf',
        'scale=960:540:force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p',
        '-c:v',
        'libx264',
        '-threads',
        '2',
        '-preset',
        'ultrafast',
        '-crf',
        '24',
        '-g',
        '30',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof',
        '-f',
        'mp4',
        'pipe:1',
      ],
      signal,
      120000,
      (stream) => stream.pipe(res, { end: false }),
    )
    if (!res.destroyed) res.end()
  })

  get('waveform', async (file, req, res, signal) => {
    const audio = track(file, req)
    if (!audio) return res.json([])
    if (file.wave?.index === audio.index) return res.json(file.wave.values)
    const peaks = new Uint8Array(480)
    const samples = Math.max(1, Math.round(file.info.duration * 8000))
    let offset = 0
    await binary(
      [
        ...inputFlags,
        '-vn',
        '-i',
        file.path,
        '-map',
        '0:' + audio.index,
        '-ac',
        '1',
        '-ar',
        '8000',
        '-t',
        String(file.info.duration),
        '-f',
        'u8',
        'pipe:1',
      ],
      signal,
      90000,
      (stream) => {
        stream.on('data', (chunk) => {
          for (let i = 0; i < chunk.length; i++) {
            const bin = Math.min(peaks.length - 1, Math.floor((offset++ * peaks.length) / samples))
            peaks[bin] = Math.max(peaks[bin], Math.abs(chunk[i] - 128))
          }
        })
      },
    )
    if (signal.aborted) return
    file.wave = { index: audio.index, values: [...peaks] }
    res.json(file.wave.values)
  })

  get('keyframe', async (file, req, res, signal) => {
    const at = time(file, req)
    const packets = JSON.parse(
      await run(
        ffprobe,
        [
          '-v',
          'error',
          ...inputFlags,
          '-select_streams',
          String(file.v.index),
          '-read_intervals',
          at.toFixed(6) + '%+#1',
          '-show_entries',
          'packet=flags,pts_time',
          '-of',
          'json',
          file.path,
        ],
        { signal, timeout: 8000 },
      ),
    ).packets
    const first = packets?.[0]
    const seconds = Number(first?.pts_time) - (Number(file.v.start_time) || 0)
    check(
      first?.flags.includes('K') &&
        Number.isFinite(seconds) &&
        seconds >= 0 &&
        seconds <= file.info.duration,
      '此处未找到可用关键帧',
      422,
    )
    res.json({ seconds })
  })
}
