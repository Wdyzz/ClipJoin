import path from 'node:path'
import { rm } from 'node:fs/promises'
import { ffmpeg, ffprobe, inputFlags, probe, run } from './media.mjs'
import { sameVideo, nativeAvc } from './plan.mjs'
import { audioOnly, concatInput, writeList } from './streams.mjs'
import { withChapters } from './chapters.mjs'

const flags = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'warning']
const progressFlags = ['-progress', 'pipe:1', '-nostats']

async function keyframe(file, opts, near = 0) {
  const packet = await run(
    ffprobe,
    [
      '-v',
      'error',
      ...inputFlags,
      '-select_streams',
      'v:0',
      '-read_intervals',
      (near ? near.toFixed(6) : '') + '%+#1',
      '-show_entries',
      'packet=flags,pts_time',
      '-of',
      'json',
      file.path,
    ],
    opts,
  )
  const first = JSON.parse(packet).packets?.[0]
  return first?.flags.includes('K') ? Number(first.pts_time) : null
}

// Split only a dominant CFR encode. Audio always follows the original, unsplit inputs.
async function balance(files, parts, opts) {
  let longest = -1,
    total = 0
  for (const [i, file] of files.entries()) {
    if (parts[i]) continue
    total += file.info.duration
    if (longest < 0 || file.info.duration > files[longest].info.duration) longest = i
  }
  const source = files[longest]
  if (!source || source.info.duration < 30 || source.info.duration < total * 0.65) return
  const { duration, fps } = source.info
  const cut = await keyframe(source, opts, total / 2)
  if (!cut || cut < 5 || duration - cut < 5 || Math.abs(cut * fps - Math.round(cut * fps)) > 0.001) return
  const frames = Math.round(cut * fps)
  const slice = (start, count) => ({
    ...source,
    seek: start,
    frameLimit: count,
    info: { ...source.info, duration: count / fps },
    v: { ...source.v, nb_frames: count },
  })
  // Seek just before the keyframe to tolerate microsecond rounding of fractional rates.
  files.splice(longest, 1, slice(0, frames), slice(cut - 0.1 / fps, Number(source.v.nb_frames) - frames))
  parts.splice(longest, 1, undefined, undefined)
  opts.log('按关键帧分段，第 ' + (longest + 1) + ' 段第 ' + frames + ' 帧开始第二路编码\n')
}

async function checkJoins(output, parts, opts) {
  const media = await probe(output, opts)
  const count = parts.reduce((total, f) => total + Number(f.v.nb_frames), 0)
  if (Number(media.v.nb_frames) !== count) throw new Error('拼接帧数异常')
  if (media.a && Math.abs(media.a.duration - media.info.duration) > 0.1) throw new Error('音画时长不符')
  let at = 0
  for (const part of parts.slice(0, -1)) {
    at += part.info.duration
    await run(
      ffmpeg,
      [
        '-nostdin',
        '-v',
        'error',
        '-xerror',
        '-err_detect',
        'explode',
        '-ss',
        String(Math.max(0, at - 0.2)),
        '-i',
        output,
        '-t',
        '0.5',
        '-an',
        '-f',
        'null',
        '-',
      ],
      opts,
    )
  }
}

// Each worker owns its output. The muxer always consumes the indexed array in list order.
export async function parallelEncode(originals, state, opts, output, transcode) {
  const files = [...originals]
  const p = state.plan
  const { cwd, log } = opts
  const stop = new AbortController()
  const signal = AbortSignal.any([opts.signal, stop.signal])
  const task = { ...opts, signal, timeout: 24 * 3600000 }
  const scratch = new Set()
  const local = (name) => {
    const file = path.join(cwd, name)
    scratch.add(file)
    return file
  }
  const parts = new Array(files.length)
  const audio = p.hasAudio && !p.copyAudio ? local('audio.m4a') : null
  const encode = (i, target, progress) =>
    run(
      ffmpeg,
      [
        ...flags,
        '-xerror',
        ...progressFlags,
        ...transcode([files[i]], { ...p, hasAudio: false }, 'NVENC', p.gpuScale, true, false),
        ...(files[i].frameLimit ? ['-frames:v', String(files[i].frameLimit)] : []),
        '-map_chapters',
        '-1',
        target,
      ],
      { ...task, progress },
    )
  const workers = []
  try {
    // Encode required segments first. Their actual bitstream is the compatibility test.
    if (p.partial) {
      for (const [i, file] of files.entries()) {
        if (
          file.info.width === p.width &&
          file.info.height === p.height &&
          file.v.index === 0 &&
          nativeAvc([file], p.format) &&
          (await keyframe(file, opts)) === 0
        )
          parts[i] = file
      }
    }
    await balance(files, parts, opts)
    const pending = () =>
      files
        .map((_, i) => i)
        .filter((i) => !parts[i])
        .sort((a, b) => files[b].info.duration - files[a].info.duration)
    const candidates = parts.filter(Boolean).length
    const preset = p.nvPreset.toUpperCase()
    const encodeMissing = async (from, to) => {
      const queue = pending()
      const total = queue.reduce((s, i) => s + files[i].info.duration, 0)
      const position = files.map(() => 0)
      const start = performance.now()
      const progress = (i) => (seconds) => {
        position[i] = Math.max(position[i], Math.min(files[i].info.duration, seconds))
        const done = position.reduce((s, n) => s + n, 0)
        state.percent = from + Math.floor((done / total) * (to - from))
        const elapsed = (performance.now() - start) / 1000
        if (elapsed > 0.3 && done > 0) {
          state.speed = done / elapsed
          state.eta = Math.ceil((total - done) / state.speed)
        }
      }
      const worker = async () => {
        while (queue.length) {
          signal.throwIfAborted()
          const i = queue.shift()
          const target = local('part-' + i + '.mp4')
          await encode(i, target, progress(i))
          const media = await probe(target, { ...opts, signal })
          if (Number(media.v.nb_frames) !== Number(files[i].v.nb_frames)) throw new Error('分段帧数异常')
          parts[i] = { ...media, path: target }
          progress(i)(files[i].info.duration)
        }
      }
      const batch = [worker(), worker()]
      workers.push(...batch)
      await Promise.all(batch)
    }
    state.acceleration = (pending().length > 1 ? 'NVENC 并行编码 · ' : 'NVENC 编码 · ') + preset
    state.stage =
      (candidates ? '优先转码不兼容片段 · ' + preset : state.acceleration) +
      (p.copyAudio ? ' · 音频直拷' : '')
    log(state.stage + '\n')
    const firstShare = Math.max(
      1,
      Math.round((94 * pending().reduce((s, i) => s + files[i].info.duration, 0)) / p.duration),
    )
    const sampleIndex = pending()[0]
    const audioTask = audio
      ? run(ffmpeg, [...flags, '-xerror', ...audioOnly(originals, p.format), audio], task)
      : Promise.resolve()
    workers.push(audioTask)
    await Promise.all([encodeMissing(0, firstShare), audioTask])
    if (candidates) {
      const sample = parts[sampleIndex]
      let reused = 0
      for (const [i, file] of files.entries()) {
        if (parts[i] !== file) continue
        if (
          file.v.has_b_frames === sample.v.has_b_frames &&
          sameVideo([sample, file]) &&
          nativeAvc([sample, file], p.format)
        )
          reused++
        else parts[i] = undefined
      }
      if (pending().length) {
        state.stage = '编码参数不同 · 补充转码 ' + preset
        log(state.stage + '\n')
        await encodeMissing(firstShare, 94)
      }
      if (reused) {
        state.acceleration = '局部转码 · ' + reused + ' 段原画直出 · ' + preset
        log(state.acceleration + '\n')
      }
    }
    if (!sameVideo(parts)) throw new Error('各段编码参数不一致')
    await writeList(cwd, 'parts-list.txt', parts, true)
    state.stage = '按列表顺序无损拼接'
    state.eta = null
    const audioInput = audio ? ['-i', audio] : p.copyAudio ? concatInput() : []
    const mapAudio = p.hasAudio ? ['-map', audio ? '1:a:0' : '1:' + files[0].a.index, '-c:a', 'copy'] : []
    await run(
      ffmpeg,
      [
        ...flags,
        ...progressFlags,
        ...withChapters(
          [
            ...concatInput('parts-list.txt', nativeAvc(parts, p.format)),
            ...audioInput,
            '-map',
            '0:v:0',
            '-c:v',
            'copy',
            ...mapAudio,
          ],
          state.chapters,
        ),
        output,
      ],
      {
        ...task,
        progress: (s) => {
          state.percent = Math.min(99, 94 + Math.floor((s / p.duration) * 5))
        },
      },
    )
    state.stage = '校验拼接点'
    await checkJoins(output, parts, opts)
    log('帧数和拼接点校验通过\n')
  } finally {
    stop.abort()
    await Promise.allSettled(workers)
    await Promise.all([...scratch].map((file) => rm(file, { force: true })))
  }
}
