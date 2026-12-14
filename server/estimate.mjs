import { nativeAvc } from './plan.mjs'

const FULL_HD = 1920 * 1080
const MiB = 1024 ** 2
const clamp = (n, min, max) => Math.max(min, Math.min(max, n))
const bitrate = (stream) => {
  const n = Number(stream?.bit_rate)
  return n > 0 && Number.isFinite(n) ? n : 0
}
const audioRate = (stream) => (stream ? bitrate(stream) || 160000 : 0)

// Use the original duration even when several disjoint ranges reference the same file.
function videoRate(file) {
  const { info, v, audios = [] } = file
  const gross = (info.size * 8) / (file.sourceDuration || info.duration)
  const net = gross - audios.reduce((n, a) => n + audioRate(a), 0)
  return bitrate(v) || (net > 0 ? net : gross * 0.7)
}

// CRF/CQ encoders have no fixed target bitrate. Source density is a proxy for
// detail, with diminishing returns for upscaling or already high-rate sources.
function encodedRate(file, p) {
  const { width, height, fps } = file.info
  const efficiency = ['hevc', 'vp9', 'av1'].includes(file.v.codec_name) ? 1.45 : 1
  const density = (videoRate(file) * efficiency) / (width * height * fps)
  const scale = (p.width * p.height) / (width * height)
  const preset = { p2: 1.28, p4: 1.1, p6: 1 }[p.nvPreset] || 1
  const factor = p.codec === 'VP9' ? 0.78 : p.codec === 'CPU' ? 1 : 1.15
  return (
    clamp(density, 0.003, 0.32) ** 0.72 *
    0.7 *
    width *
    height *
    scale ** 0.76 *
    fps *
    (p.fps / fps) ** 0.55 *
    preset *
    factor
  )
}

// Baselines in output frames/s at 1080p, used only until comparable work finishes.
function throughput(p) {
  const nv = { p2: 440, p4: 320, p6: 220 }[p.nvPreset] || 220
  const rate = { NVENC: nv, AMF: 165, QSV: 170, VideoToolbox: 135, CPU: 36, VP9: 9 }[p.codec]
  return rate * (p.codec === 'NVENC' && !p.cuda ? 0.75 : 1) * (p.parallel ? 1.45 : 1)
}

// Count overlapping repair windows once, and ignore marks outside a retained cut.
function activeSeconds(file, aiOnly) {
  const start = file.seek || 0
  const end = start + file.info.duration
  let cursor = start,
    active = 0
  const windows = file.marks.filter((m) => !aiOnly || m.mask === 'ai')
  for (const mark of windows.sort((a, b) => (a.start || 0) - (b.start || 0))) {
    const until = Math.min(mark.end ?? end, end)
    active += Math.max(0, until - Math.max(cursor, mark.start || 0))
    cursor = Math.max(cursor, until)
  }
  return active
}

function recentSpeeds(jobs, owner, p) {
  if (p.watermark || p.partial) return []
  const rates = []
  for (const job of jobs) {
    const s = job.state
    if (job.owner !== owner || job.destination || s.status !== 'done' || !s.result) continue
    const prev = s.plan
    const seconds = (s.ended - s.started) / 1000
    if (
      !(seconds >= 3) ||
      s.acceleration !== prev.acceleration ||
      ![
        'copy',
        'copyVideo',
        'codec',
        'nvPreset',
        'cuda',
        'parallel',
        'partial',
        'watermark',
        'copyAudio',
        'width',
        'height',
        'hasAudio',
      ].every((k) => prev[k] === p[k])
    )
      continue
    const rate = (p.copy ? s.result.size : prev.duration * prev.fps) / seconds
    if (rate > 0 && Number.isFinite(rate)) rates.push(rate)
  }
  return rates.slice(-5).sort((a, b) => a - b)
}

export function estimate(files, p, jobs = [], owner) {
  let bytes = 0,
    encodeTime = 0,
    repairTime = 0
  const pixels = (p.width * p.height) / FULL_HD
  for (const file of files) {
    const { info, v, a } = file
    const seconds = info.duration
    const passthrough =
      p.copy ||
      p.copyVideo ||
      (p.partial &&
        info.width === p.width &&
        info.height === p.height &&
        v.index === 0 &&
        nativeAvc([file], p.format))
    if (p.copy && file.layout?.split(',').length === (a ? 2 : 1)) {
      bytes += info.size
    } else {
      const video = passthrough ? videoRate(file) : encodedRate(file, p)
      const audio = !p.hasAudio ? 0 : p.copy || p.copyAudio ? audioRate(a) : 256000
      bytes += (((video + audio) * seconds) / 8) * 1.008
    }
    if (!passthrough) {
      const load = Math.max(pixels, ((info.width * info.height) / FULL_HD) * 0.55)
      encodeTime += (seconds * p.fps * Math.max(0.18, load ** 0.83)) / throughput(p)
    }
    if (file.marks?.length) {
      const ai = activeSeconds(file, true)
      const regular = activeSeconds(file, false) - ai
      repairTime += p.fps * Math.max(0.25, pixels) * (ai / 5 + regular / 42)
    }
  }

  // Reading, muxing and writing may overlap encoding. Parallel joins remux again.
  const io = bytes / (240 * MiB)
  const startup = 0.5 + 0.08 * files.length + (p.watermark ? 2 : 0)
  let work = Math.max(io, p.copyVideo ? p.duration / 75 : encodeTime + repairTime)
  if (p.parallel) work += io
  const speeds = recentSpeeds(jobs, owner, p)
  if (speeds.length) {
    const mid = Math.floor(speeds.length / 2)
    const median = speeds.length % 2 ? speeds[mid] : (speeds[mid - 1] + speeds[mid]) / 2
    work = (p.copy ? bytes : p.duration * p.fps) / median
  }
  const center = startup + work
  const spread = p.watermark ? 2.7 : speeds.length ? 1.35 : 1.8
  // Partial stream reuse is conditional on keyframe and bitstream checks.
  const fallback = p.partial ? (p.duration * p.fps * pixels ** 0.83) / throughput(p) : 0
  const direct = p.copy || p.copyVideo
  return {
    seconds: [Math.max(1, Math.floor(center / spread)), Math.ceil((center + fallback) * spread)],
    bytes: direct
      ? [Math.round(bytes), Math.round(bytes)]
      : [Math.round(bytes * 0.65), Math.ceil(bytes * 1.55)],
    samples: speeds.length,
  }
}
