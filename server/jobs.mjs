import { mkdir, writeFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { availableParallelism } from 'node:os'
import { encoders, deviceArgs, scaleFilter, inputFlags, run, probe, ffmpeg } from './media.mjs'

const concatInput = ['-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file', '-i', 'list.txt']
const cores = availableParallelism()

function transcode(files, plan, codec, gpuScale, cuda, copyAudio) {
  const { width: w, height: h, hasAudio, fps, format } = plan
  const filterAudio = hasAudio && !copyAudio
  const inputs = []
  const filters = []
  let labels = ''
  for (const [i, file] of files.entries()) {
    if (cuda) inputs.push('-hwaccel', 'cuda', '-hwaccel_device', 'gpu', '-hwaccel_output_format', 'cuda')
    const threads = cuda ? 1 : Math.min(16, Math.max(4, Math.floor(cores / Math.min(files.length, 4))))
    inputs.push(...inputFlags, '-threads', String(threads), '-i', file.path)
    const even = (n) => Math.max(2, Math.round(n / 2) * 2)
    const sw = Math.min(w, even(h * file.aspect))
    const sh = Math.min(h, even(w / file.aspect))
    const scale = gpuScale && (sw !== file.info.width || sh !== file.info.height) ? codec : null
    const video = ['setpts=PTS-STARTPTS']
    if (file.v.avg_frame_rate !== file.v.r_frame_rate || Math.abs(file.info.fps - fps) > 1e-6)
      video.push('fps=' + fps.toFixed(6))
    if (cuda) {
      video.push('scale_cuda=' + sw + ':' + sh + ':format=nv12:interp_algo=lanczos:passthrough=0')
    } else if (sw !== file.info.width || sh !== file.info.height) {
      video.push(scaleFilter(scale, sw, sh))
    }
    video.push('setsar=1')
    if (sw !== w || sh !== h)
      video.push((cuda ? 'pad_cuda=' : 'pad=') + w + ':' + h + ':(ow-iw)/2:(oh-ih)/2:black')
    if (!cuda) video.push('format=yuv420p')
    video.push('settb=AVTB')
    filters.push('[' + i + ':' + file.v.index + ']' + video.join(',') + '[v' + i + ']')
    labels += '[v' + i + ']'
    if (filterAudio) {
      const source = file.a
        ? '[' + i + ':' + file.a.index + ']aresample=48000:async=1:first_pts=0'
        : 'anullsrc=r=48000:cl=stereo'
      filters.push(
        source +
          ',aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=' +
          file.info.duration.toFixed(6) +
          ',asetpts=PTS-STARTPTS[a' +
          i +
          ']',
      )
      labels += '[a' + i + ']'
    }
  }
  filters.push(labels + 'concat=n=' + files.length + ':v=1:a=' + (filterAudio ? '1[v][a]' : '0[v]'))
  if (copyAudio) inputs.push(...concatInput)
  return [
    ...(cuda
      ? ['-init_hw_device', 'cuda=gpu:0', '-filter_hw_device', 'gpu']
      : gpuScale
        ? deviceArgs(codec)
        : []),
    ...inputs,
    '-filter_complex_threads',
    String(Math.min(16, Math.max(4, cores - 2))),
    '-filter_complex',
    filters.join(';'),
    '-map',
    '[v]',
    '-c:v',
    ...encoders[codec].map((value) => (codec === 'NVENC' && value === 'p6' ? plan.nvPreset : value)),
    '-fps_mode',
    'vfr',
    ...(copyAudio ? ['-map', files.length + ':' + files[0].a.index, '-c:a', 'copy'] : []),
    ...(filterAudio ? ['-map', '[a]', '-c:a', format === 'webm' ? 'libopus' : 'aac', '-b:a', '256k'] : []),
  ]
}

// Split files into two groups with roughly equal total duration (greedy bin-pack).
function splitFiles(files) {
  const ordered = [...files].sort((a, b) => b.info.duration - a.info.duration)
  const a = [],
    b = []
  let sa = 0,
    sb = 0
  for (const f of ordered) {
    if (sa <= sb) {
      a.push(f)
      sa += f.info.duration
    } else {
      b.push(f)
      sb += f.info.duration
    }
  }
  const order = new Map(files.map((f, i) => [f, i]))
  a.sort((x, y) => order.get(x) - order.get(y))
  b.sort((x, y) => order.get(x) - order.get(y))
  return { a, b, sa, sb }
}

export async function execute(job, files, dir) {
  const { state, controller } = job
  const { signal } = controller
  const p = state.plan
  const cwd = path.join(dir, 'task-' + state.id)
  const output = 'output.' + p.format
  const log = (s) => {
    job.log = (job.log + s).slice(-65536)
  }
  const opts = { cwd, signal, log }

  // --- Single-process encode with automatic downgrade chain ---
  async function encode(codec, gpuScale, cuda = false, copyAudio = false) {
    state.stage = p.copy
      ? '无损直接拼接'
      : '高质量转码 · ' +
        (cuda
          ? 'NVDEC 硬解'
          : gpuScale
            ? 'GPU 缩放'
            : ['NVENC', 'QSV', 'AMF', 'VideoToolbox'].includes(codec)
              ? 'CPU 解码 + ' + codec + ' 编码'
              : 'CPU 编码')
    if (copyAudio) state.stage += ' · 音频直拷'
    if (codec === 'NVENC') state.stage += ' · ' + p.nvPreset.toUpperCase()
    state.speed = 0
    state.eta = null
    state.percent = 0
    let lastTime = 0,
      lastSeconds = 0
    const progress = (seconds) => {
      const now = performance.now()
      if (lastTime && now - lastTime > 200 && seconds > lastSeconds) {
        const rate = ((seconds - lastSeconds) * 1000) / (now - lastTime)
        state.speed = state.speed ? state.speed * 0.75 + rate * 0.25 : rate
        state.eta = Math.max(0, Math.ceil((p.duration - seconds) / state.speed))
      }
      lastTime = now
      lastSeconds = seconds
      state.percent = Math.max(state.percent, Math.min(99, Math.floor((seconds / p.duration) * 100)))
    }
    const operation = p.copy
      ? [
          ...concatInput,
          '-map',
          '0:' + files[0].v.index,
          ...(p.hasAudio ? ['-map', '0:' + files[0].a.index] : []),
          '-c',
          'copy',
        ]
      : transcode(files, p, codec, gpuScale, cuda, copyAudio)
    await run(
      ffmpeg,
      [
        '-hide_banner',
        '-nostdin',
        '-y',
        '-loglevel',
        'warning',
        ...(p.copy || copyAudio ? [] : ['-xerror']),
        '-progress',
        'pipe:1',
        '-nostats',
        ...operation,
        '-map_chapters',
        '-1',
        output,
      ],
      { ...opts, progress, timeout: 24 * 3600000 },
    )
  }

  try {
    await mkdir(cwd)

    // ---------------------------------------------------------------
    // Parallel NVENC path: split files into 2 groups, encode both
    // concurrently on the same GPU, then losslessly concat parts.
    // Only for pure hardware transcode (no copyAudio path yet).
    // ---------------------------------------------------------------
    let ok = false
    if (p.parallel && p.cuda && !p.copyAudio) {
      try {
        const { a: groupA, b: groupB } = splitFiles(files)
        log('并行编码：' + groupA.length + ' + ' + groupB.length + ' 段\n')
        state.stage =
          'NVENC 并行编码 · ' + p.nvPreset.toUpperCase() + '（' + groupA.length + '+' + groupB.length + ' 段）'
        state.speed = 0
        state.eta = null
        state.percent = 0
        let lastTime = 0
        const totalA = groupA.reduce((s, f) => s + f.info.duration, 0)
        const totalB = groupB.reduce((s, f) => s + f.info.duration, 0)
        const partADone = { sec: 0 }
        const partBDone = { sec: 0 }
        const makeProgress = (mineRef, otherRef) => (seconds) => {
          const now = performance.now()
          mineRef.sec = Math.max(mineRef.sec, seconds)
          const combined = mineRef.sec + otherRef.sec
          const total = totalA + totalB
          state.percent = Math.max(state.percent, Math.min(99, Math.floor((combined / total) * 100)))
          if (lastTime && now - lastTime > 200) {
            state.speed = state.speed ? state.speed * 0.75 + combined * 1000 / (now - lastTime) * 0.25 : combined * 1000 / (now - lastTime)
          }
          lastTime = now
        }
        const runPart = async (partFiles, partName, progress) => {
          await run(
            ffmpeg,
            [
              '-hide_banner',
              '-nostdin',
              '-y',
              '-loglevel',
              'warning',
              '-xerror',
              '-progress',
              'pipe:1',
              '-nostats',
              ...transcode(partFiles, p, p.codec, p.gpuScale, true, false),
              '-map_chapters',
              '-1',
              partName,
            ],
            { cwd, signal, log, progress, timeout: 24 * 3600000 },
          )
        }
        // Both NVENC sessions share the GPU and run concurrently on separate queues.
        await Promise.all([
          runPart(groupA, 'part-A.' + p.format, makeProgress(partADone, partBDone)),
          runPart(groupB, 'part-B.' + p.format, makeProgress(partBDone, partADone)),
        ])
        // Lossless concat of the two part files (identical codec/params guaranteed).
        state.stage = '合并并行片段'
        await writeFile(
          path.join(cwd, 'parts-list.txt'),
          ["file 'part-A." + p.format + "'", "file 'part-B." + p.format + "'"].join('\n'),
        )
        await run(
          ffmpeg,
          [
            '-hide_banner',
            '-nostdin',
            '-y',
            '-loglevel',
            'warning',
            ...concatInput,
            '-map',
            '0:v',
            ...(p.hasAudio ? ['-map', '0:a?'] : []),
            '-c',
            'copy',
            output,
          ],
          { cwd, signal, log, timeout: 600000 },
        )
        ok = true
        state.acceleration = 'NVENC 并行编码 · ' + p.nvPreset.toUpperCase()
        log('并行编码完成\n')
      } catch (err) {
        signal.throwIfAborted()
        log('并行编码失败：' + err.message + '，切回单进程模式\n')
        state.acceleration = p.acceleration + ' · 单进程回退'
      }
    }

    // ---------------------------------------------------------------
    // Single-process downgrade chain (fallback + direct copy path).
    // ---------------------------------------------------------------
    if (!ok && (p.copy || p.copyAudio)) {
      await writeFile(
        path.join(cwd, 'list.txt'),
        files
          .map(
            (f) =>
              "file '" +
              path.relative(cwd, f.path).split(path.sep).join('/') +
              "'" +
              (p.copyAudio ? '\nduration ' + f.info.duration.toFixed(6) : ''),
          )
          .join('\n'),
      )
    }
    if (!ok && (p.cuda || p.copyAudio)) {
      try {
        await encode(p.codec, p.gpuScale, p.cuda, p.copyAudio)
        ok = true
      } catch (err) {
        signal.throwIfAborted()
        log('硬件解码或音频直拷未成功，切回兼容处理流程\n')
        state.acceleration = p.acceleration + ' · 软件解码'
      }
    }
    if (!ok && p.gpuScale) {
      try {
        await encode(p.codec, true)
        ok = true
      } catch (err) {
        signal.throwIfAborted()
        log('GPU 缩放失败，重试 CPU 缩放 + GPU 编码\n')
        state.acceleration = p.acceleration + ' · CPU 缩放'
      }
    }
    if (!ok) {
      try {
        await encode(p.codec, false)
      } catch (err) {
        signal.throwIfAborted()
        if (['copy', 'CPU', 'VP9'].includes(p.codec)) throw err
        log('GPU 编码失败，CPU 回退\n')
        state.acceleration = 'CPU 回退 · libx264'
        await encode('CPU', false)
      }
    }

    // ---------------------------------------------------------------
    // Verification and finalization.
    // ---------------------------------------------------------------
    state.stage = '校验输出文件'
    const info = (await probe(output, opts)).info
    if (
      info.width !== p.width ||
      info.height !== p.height ||
      !!info.audio !== p.hasAudio ||
      Math.abs(info.duration - p.duration) > Math.max(0.5, files.length * 0.1, p.duration * 0.01)
    )
      throw new Error('输出分辨率、音轨或时长与预期不符')
    signal.throwIfAborted()
    await rename(path.join(cwd, output), job.path)
    signal.throwIfAborted()
    state.result = { ...info, format: p.format, name: job.name }
    state.percent = 100
    state.status = 'done'
    state.stage = '合并完成'
  } catch (err) {
    await rm(job.path, { force: true }).catch((e) => log(e.message))
    log(err.message + '\n')
    state.status = signal.aborted && !job.storageError ? 'cancelled' : 'failed'
    state.stage = state.status === 'cancelled' ? '已取消' : '合并失败'
    if (job.storageError) state.error = '存储空间不足，请清理后重试'
    else if (!signal.aborted)
      state.error = p.copy
        ? '直接拼接失败，请查看日志或选择高质量转码重试'
        : '请检查素材或更换编码方式后重试'
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch((e) => log(e.message))
    state.ended = Date.now()
  }
}
