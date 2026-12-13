import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { ffmpeg, inputFlags, run } from './media.mjs'

// Shared with intro-outro.mjs: 10 Hz audio envelope and 2 fps edge frame hashes.
// Only the first and last EDGE seconds are ever needed: an intro/outro longer than
// three minutes is already outside what the detector would ever suggest.
export const RATE = 10
export const HASH_FPS = 2
export const EDGE = 180
export const EDGE_MAX = 300
const FRAME_BYTES = 9 * 8
const AUDIO_SAMPLES = 8000 / RATE

// Stream one ffmpeg output without writing temporary media files to disk.
// The caller decides how to consume stdout chunks; timeout and abort both SIGKILL.
function pipe(args, { signal, timeout, onData }) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ['-nostdin', '-v', 'error', ...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let err = '',
      stopped = ''
    const kill = () => child.kill('SIGKILL')
    const timer = setTimeout(() => {
      stopped = '特征提取超时'
      kill()
    }, timeout)
    signal?.addEventListener('abort', kill, { once: true })
    child.stderr.setEncoding('utf8').on('data', (s) => {
      err = (err + s).slice(-800)
    })
    child.stdout.on('data', onData)
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', kill)
      if (signal?.aborted) return resolve()
      if (code !== 0 || stopped) return reject(new Error(stopped || err.trim() || '特征提取失败'))
      resolve()
    })
  })
}

// Map 16-bit RMS to 0–255 on a -60 dB–0 dB scale so quiet dialogue still differs.
function level(sum, count) {
  const rms = Math.sqrt(sum / Math.max(1, count))
  if (!(rms > 0)) return 0
  const db = 20 * Math.log10(rms / 32768)
  return Math.max(0, Math.min(255, Math.round((255 * (db + 60)) / 60)))
}

// Read one audio range into the shared envelope array. Only the head and tail
// ranges are decoded; the middle of a long file is never inspected.
async function rangeEnvelope(file, start, seconds, values, offset, signal) {
  const total = Math.max(1, Math.round(seconds * RATE))
  let index = 0,
    sum = 0,
    count = 0
  const flush = () => {
    if (index < total) values[offset + index++] = level(sum, count)
    sum = 0
    count = 0
  }
  let carry = null
  await pipe(
    [
      ...inputFlags,
      '-ss',
      start.toFixed(3),
      '-t',
      seconds.toFixed(3),
      '-i',
      file.path,
      '-map',
      '0:' + file.a.index,
      '-vn',
      '-sn',
      '-ac',
      '1',
      '-ar',
      '8000',
      // Anchor the audio to the video timeline so both arrays share one clock.
      '-af',
      'aresample=async=1:first_pts=0',
      '-f',
      's16le',
      'pipe:1',
    ],
    {
      signal,
      timeout: Math.min(900000, Math.max(120000, seconds * 2000)),
      onData(chunk) {
        const buf = carry ? Buffer.concat([carry, chunk]) : chunk
        let i = 0
        for (; i + 1 < buf.length; i += 2) {
          const v = buf.readInt16LE(i)
          sum += v * v
          if (++count >= AUDIO_SAMPLES) flush()
        }
        carry = i < buf.length ? buf.subarray(i) : null
      },
    },
  )
  if (count > 0 && index < total) flush()
}

async function envelope(file, edge, signal) {
  if (!file.a) return null
  const duration = file.info.duration
  const total = Math.max(1, Math.round(duration * RATE))
  const values = new Uint8Array(total)
  if (duration <= edge * 2) {
    await rangeEnvelope(file, 0, duration, values, 0, signal)
  } else {
    // 首尾各取 edge 秒，中间保持静音，既省解码又保持与原时间轴等长的数组。
    await Promise.all([
      rangeEnvelope(file, 0, edge, values, 0, signal),
      rangeEnvelope(
        file,
        duration - edge,
        edge,
        values,
        total - Math.round(edge * RATE),
        signal,
      ),
    ])
  }
  return values
}

// 9×8 gray frame → 64-bit horizontal difference hash (8 bytes, big-endian bits).
function dhash(buf, offset, out, index) {
  let bits = 0n
  for (let y = 0; y < 8; y++) {
    const row = offset + y * 9
    for (let x = 0; x < 8; x++) bits = (bits << 1n) | (buf[row + x] > buf[row + x + 1] ? 1n : 0n)
  }
  for (let k = 7; k >= 0; k--) {
    out[index * 8 + k] = Number(bits & 255n)
    bits >>= 8n
  }
}

async function capture(file, start, seconds, accel, signal) {
  const limit = Math.max(1, Math.round(seconds * HASH_FPS))
  const hashes = new Uint8Array(limit * 8)
  let count = 0
  let carry = Buffer.alloc(0)
  await pipe(
    [
      // GPU 解码只用于取边缘帧，失败时由 frames() 回退到软解。
      ...(accel ? ['-hwaccel', accel] : []),
      ...inputFlags,
      '-ss',
      start.toFixed(3),
      '-t',
      seconds.toFixed(3),
      '-i',
      file.path,
      '-map',
      '0:' + file.v.index,
      '-an',
      '-sn',
      '-vf',
      'fps=' + HASH_FPS + ',scale=9:8:flags=bilinear,format=gray',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    {
      signal,
      timeout: 240000,
      onData(chunk) {
        const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk
        let i = 0
        for (; i + FRAME_BYTES <= buf.length; i += FRAME_BYTES) {
          if (count < limit) dhash(buf, i, hashes, count)
          count++
        }
        carry = buf.subarray(i)
      },
    },
  )
  return hashes.subarray(0, Math.min(count, limit) * 8)
}

let accelerator
async function hardwareDecoder() {
  if (accelerator !== undefined) return accelerator
  accelerator = ''
  try {
    const output = await run(ffmpeg, ['-hide_banner', '-hwaccels'], { timeout: 10000 })
    const list = output.split(/\r?\n/).map((line) => line.trim())
    accelerator = ['cuda', 'd3d11va', 'videotoolbox'].find((name) => list.includes(name)) || ''
  } catch {
    accelerator = ''
  }
  return accelerator
}

async function frames(file, start, seconds, signal) {
  const accel = await hardwareDecoder()
  if (accel) {
    try {
      const hashes = await capture(file, start, seconds, accel, signal)
      if (hashes.length) return hashes
    } catch (error) {
      if (signal?.aborted) throw error
    }
  }
  return capture(file, start, seconds, '', signal)
}

const base64 = (bytes) => Buffer.from(bytes).toString('base64')
const bytes = (text) => new Uint8Array(Buffer.from(String(text || ''), 'base64'))

function serialize(features) {
  return {
    v: 2,
    duration: features.duration,
    stamp: features.stamp,
    audio: features.audio,
    hashFps: HASH_FPS,
    edge: features.edge,
    envelope: base64(features.envelope),
    head: { start: features.head.start, seconds: features.head.seconds, hashes: base64(features.head.hashes) },
    tail: { start: features.tail.start, seconds: features.tail.seconds, hashes: base64(features.tail.hashes) },
  }
}

function edgeOf(data, key) {
  const part = data?.[key] || {}
  const hashes = bytes(part.hashes)
  return {
    start: Number(part.start) || 0,
    seconds: Number(part.seconds) || hashes.length / 8 / HASH_FPS,
    hashes,
  }
}

function decode(data) {
  return {
    v: 2,
    duration: Number(data.duration),
    stamp: data.stamp || '',
    audio: !!data.audio,
    edge: Number(data.edge) || EDGE,
    envelope: bytes(data.envelope),
    hashFps: Number(data.hashFps) || HASH_FPS,
    head: edgeOf(data, 'head'),
    tail: edgeOf(data, 'tail'),
  }
}

// Uploaded files keep a random id for their whole life; local imports also carry a
// stat stamp so a moved or re-encoded source invalidates the cached features.
function sameFile(data, file) {
  return (
    data &&
    (data.v === 1 || data.v === 2) &&
    Math.abs(Number(data.duration) - file.info.duration) < 0.06 &&
    (data.stamp || '') === (file.stamp || '')
  )
}

const cachePath = (folder, id) => path.join(folder, id + '.json')
const readCache = (cache) =>
  readFile(cache, 'utf8')
    .then((text) => JSON.parse(text))
    .catch(() => null)

async function writeCache(cache, data, signal) {
  await mkdir(path.dirname(cache), { recursive: true })
  const temp = cache + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, JSON.stringify(data))
    signal?.throwIfAborted()
    await rename(temp, cache)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

function emptyEntry(file) {
  return {
    v: 2,
    duration: file.info.duration,
    stamp: file.local ? file.stamp : '',
    audio: false,
    hashFps: HASH_FPS,
    edge: 0,
    envelope: '',
    head: { start: 0, seconds: 0, hashes: '' },
    tail: { start: file.info.duration, seconds: 0, hashes: '' },
  }
}

const usable = (values) => values?.length >= RATE * 10 && values.some((v) => v >= 8)

// 阶段一：只提音轨。二次分析命中缓存时不再解码任何画面。
export async function loadAudio(file, folder, { signal, onProgress = () => {}, edge } = {}) {
  const cache = cachePath(folder, file.id)
  const duration = file.info.duration
  const window = Math.min(EDGE_MAX, duration, Math.max(20, Number(edge) || EDGE))
  const cached = await readCache(cache)
  if (
    sameFile(cached, file) &&
    Number(cached.edge) >= window - 0.001 &&
    usable(bytes(cached.envelope))
  ) {
    onProgress(1)
    return decode(cached)
  }
  signal?.throwIfAborted()
  onProgress(0)
  const values = await envelope(file, window, signal)
  const entry = sameFile(cached, file) ? cached : emptyEntry(file)
  Object.assign(entry, {
    v: 2,
    edge: window,
    audio: usable(values),
    envelope: base64(values || new Uint8Array(0)),
  })
  await writeCache(cache, entry, signal)
  onProgress(1)
  return decode(entry)
}

// 阶段二：只为候选区间解码画面，缓存按区间覆盖情况复用。
export async function loadVideo(file, folder, kind, { seconds, signal } = {}) {
  const cache = cachePath(folder, file.id)
  const duration = file.info.duration
  const need = Math.min(duration, Math.max(2, Number(seconds) || 0))
  const name = kind === 'intro' ? 'head' : 'tail'
  const cached = await readCache(cache)
  const entry = sameFile(cached, file) ? cached : emptyEntry(file)
  const current = edgeOf(entry, name)
  const start = kind === 'intro' ? 0 : duration - need
  const covers =
    current.seconds >= need - 0.01 &&
    (kind === 'intro' ? current.start === 0 : Math.abs(current.start - start) < 0.26)
  if (covers) return { start: current.start, seconds: current.seconds, hashes: current.hashes }
  signal?.throwIfAborted()
  const hashes = await frames(file, start, need, signal)
  entry[name] = { start, seconds: need, hashes: base64(hashes) }
  await writeCache(cache, entry, signal)
  return { start, seconds: need, hashes }
}

export async function loadFeatures(file, folder, { signal, onProgress = () => {}, edge } = {}) {
  const cache = cachePath(folder, file.id)
  const duration = file.info.duration
  const window = Math.min(EDGE_MAX, duration, Math.max(20, Number(edge) || EDGE))
  const cached = await readCache(cache)
  const decoded = cached ? decode(cached) : null
  if (
    decoded &&
    sameFile(cached, file) &&
    decoded.edge >= window - 0.001 &&
    decoded.head.seconds >= window - 0.01 &&
    decoded.tail.seconds >= window - 0.01
  ) {
    onProgress(1)
    return decoded
  }
  signal?.throwIfAborted()
  onProgress(0)
  // 音轨、片头、片尾三条流同时跑，短文件自然合并成同一次解码。
  const audioTask = envelope(file, window, signal)
  const headTask = frames(file, 0, window, signal)
  const tailTask = duration <= window ? headTask : frames(file, duration - window, window, signal)
  const [audio, headHashes, tailHashes] = await Promise.all([audioTask, headTask, tailTask])
  onProgress(audio ? 0.95 : 0.7)
  const head = { start: 0, seconds: window, hashes: headHashes }
  // Short clips cover the whole file, so the same frames serve both ends.
  const tail =
    duration <= window
      ? head
      : { start: duration - window, seconds: window, hashes: tailHashes }
  onProgress(0.96)
  const features = {
    v: 2,
    duration,
    stamp: file.local ? file.stamp : '',
    audio: !!audio,
    edge: window,
    envelope: audio || new Uint8Array(0),
    hashFps: HASH_FPS,
    head,
    tail,
  }
  signal?.throwIfAborted()
  await writeCache(cache, serialize(features), signal)
  onProgress(1)
  return features
}

export async function dropFeatures(folder, id) {
  await rm(path.join(folder, id + '.json'), { force: true }).catch(() => {})
}
