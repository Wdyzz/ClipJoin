import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { validateSource } from './desktop.mjs'
import { ffmpeg, inputFlags, run } from './media.mjs'
import { plan, check } from './plan.mjs'

// Compare real plans, including edits, watermark regions and the selected audio tracks.
export function recommend(clips, request, devices, current) {
  const formats = [...new Set([current.format, 'mp4', 'mkv', 'mov', 'webm'])]
  const rank = (p) => (p.blocked ? 0 : p.copy ? 3 : p.copyVideo ? 2 : 1)
  let best = current
  for (const format of formats) {
    const p = plan(clips, { ...request, format, mode: 'auto', resolution: 'auto' }, devices)
    if (rank(p) > rank(best)) best = p
  }
  return best === current ? null : best
}

// A partial fingerprint is a review hint only. Never delete or reorder media.
async function fingerprint(f) {
  const hash = createHash('sha256').update(String(f.size))
  const handle = await open(f.path, 'r')
  try {
    const block = Buffer.alloc(Math.min(f.size, 65536))
    for (const part of [0, 0.5, 1]) {
      const { bytesRead } = await handle.read(
        block,
        0,
        block.length,
        Math.floor((f.size - block.length) * part),
      )
      if (bytesRead !== block.length) throw Error('incomplete read')
      hash.update(block)
    }
    return hash.digest('hex')
  } finally {
    await handle.close()
  }
}

export function samplePoints(segments) {
  const duration = segments.reduce((n, f) => n + f.info.duration, 0)
  const positions =
    duration < 1 ? [0] : duration < 2.4 ? [0, duration - 0.75] : [0, (duration - 0.75) / 2, duration - 0.75]
  return positions
    .map((t) => {
      for (const f of segments) {
        if (t < f.info.duration || f === segments.at(-1))
          return { start: (f.seek || 0) + t, duration: Math.min(0.75, f.info.duration - t) }
        t -= f.info.duration
      }
    })
    .filter((p) => p.duration > 0.001)
}

async function sample(f, point, signal) {
  const { start, duration } = point
  const stats = await run(
    ffmpeg,
    [
      '-nostdin',
      '-v',
      'error',
      ...inputFlags,
      '-threads',
      '2',
      '-ss',
      String(start),
      '-t',
      String(duration),
      '-i',
      f.path,
      '-map',
      '0:' + f.v.index,
      '-vf',
      'scale=96:54,format=yuv420p,fps=4:round=up,signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG:file=-',
      ...(f.a
        ? [
            '-map',
            '0:' + f.a.index,
            '-af',
            'aresample=8000,astats=metadata=1:reset=0,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=-',
          ]
        : []),
      '-f',
      'null',
      '-',
    ],
    { signal, timeout: 18000 },
  )
  const light = Array.from(stats.matchAll(/YAVG=([\d.]+)/g), (m) => Number(m[1]))
  const rms = Array.from(stats.matchAll(/RMS_level=(-inf|[-\d.]+)/g), (m) =>
    m[1] === '-inf' ? -Infinity : Number(m[1]),
  ).at(-1)
  return {
    at: start,
    black: light.length > 0 && light.every((y) => y <= 21),
    silent: rms <= -55,
    unreadable: !light.length || (!!f.a && rms === undefined),
  }
}

export async function inspectClip(parts, seen, signal) {
  const f = parts[0],
    flags = []
  await validateSource(f)
  if (!f.a) flags.push('没有音轨')
  if (/smpte2084|arib-std-b67/.test(f.v.color_transfer)) flags.push('HDR 素材，转码前核对色彩')
  if (f.a?.duration && !f.trimmed && Math.abs(f.a.duration - f.info.duration) > 0.5)
    flags.push('音画时长差超过 0.5 秒')
  const key = await fingerprint(f)
  if (seen.has(key)) flags.push('与第 ' + seen.get(key) + ' 条原文件疑似重复')
  const samples = []
  for (const point of samplePoints(parts)) {
    signal.throwIfAborted()
    samples.push(await sample(f, point, signal))
  }
  return { key, flags, samples }
}

export function inspectRoute(selection, devices) {
  let active = 0
  return async (req, res) => {
    check(active < 2, '分析任务繁忙，请稍后再试', 429)
    const { originals, clips, preview } = selection(req, req.body, true)
    const suggestion = recommend(clips, req.body, devices, preview)
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    active++
    for (const f of originals) f.refs++
    try {
      res.type('application/x-ndjson')
      const send = (data) => res.write(JSON.stringify(data) + '\n')
      send({ preview, suggestion })
      const seen = new Map()
      for (const [i, f] of originals.entries()) {
        if (controller.signal.aborted) return
        try {
          const { key, flags, samples } = await inspectClip(
            clips.filter((c) => c.id === f.id),
            seen,
            controller.signal,
          )
          if (!seen.has(key)) seen.set(key, i + 1)
          send({ id: f.id, flags, samples })
        } catch {
          if (controller.signal.aborted) return
          send({ id: f.id, flags: ['抽查失败，请检查源文件及解码支持'], samples: [] })
        }
      }
      res.end()
    } finally {
      for (const f of originals) {
        f.refs--
        f.touched = Date.now()
      }
      active--
    }
  }
}
