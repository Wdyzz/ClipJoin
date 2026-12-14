import { mkdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { availableParallelism } from 'node:os'
import { encoders, deviceArgs, scaleFilter, inputFlags, run, probe, ffmpeg } from './media.mjs'

import { audioFilter, concatInput, direct, writeList } from './streams.mjs'
import { parallelEncode } from './parallel.mjs'
import { withChapters, writeChapters } from './chapters.mjs'
import { renderMarked } from './watermark.mjs'
import { saveResult, validateSource } from './desktop.mjs'
const cores = availableParallelism()

function transcode(files, plan, codec, gpuScale, cuda, copyAudio) {
  const { width: w, height: h, hasAudio, fps, format } = plan
  const filterAudio = hasAudio && !copyAudio
  const inputs = []
  const filters = []
  let labels = ''
  for (const [i, file] of files.entries()) {
    if (cuda) inputs.push('-hwaccel', 'cuda', '-hwaccel_device', 'gpu', '-hwaccel_output_format', 'cuda')
    if (file.seek) inputs.push('-ss', file.seek.toFixed(6))
    if (file.trimmed) inputs.push('-t', file.info.duration.toFixed(6))
    const threads = cuda ? 1 : Math.min(16, Math.max(4, Math.floor(cores / Math.min(files.length, 4))))
    inputs.push(...inputFlags, '-threads', String(threads), '-i', file.path)
    const even = (n) => Math.max(2, Math.round(n / 2) * 2)
    const sw = Math.min(w, even(h * file.aspect))
    const sh = Math.min(h, even(w / file.aspect))
    const scale = gpuScale && (sw !== file.info.width || sh !== file.info.height) ? codec : null
    const video = ['setpts=PTS-STARTPTS']
    if (file.trimmed) video.push('trim=duration=' + file.info.duration.toFixed(6))
    if (file.v.avg_frame_rate !== file.v.r_frame_rate || Math.abs(file.info.fps - fps) > 1e-6)
      video.push('fps=' + fps.toFixed(6))
    if (cuda && (sw !== file.info.width || sh !== file.info.height)) {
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
      filters.push(audioFilter(file, i))
      labels += '[a' + i + ']'
    }
  }
  filters.push(labels + 'concat=n=' + files.length + ':v=1:a=' + (filterAudio ? '1[v][a]' : '0[v]'))
  if (copyAudio) inputs.push(...concatInput())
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
    state.stage = p.copyVideo
      ? '视频原画直出 · 转换音频'
      : p.copy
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
    if (p.watermark) {
      state.stage =
        (files.some((f) => f.marks?.some((r) => r.mask === 'ai'))
          ? 'ProPainter 多帧修复 · '
          : '去水印 · ') + state.stage
      const result = await renderMarked(files, p, codec, {
        ...opts,
        copyAudio,
        chapters: state.chapters,
        output,
        progress,
      })
      state.watermarkStats = result.stats.flat()
      return
    }
    const operation =
      p.copy || p.copyVideo ? direct(files, p) : transcode(files, p, codec, gpuScale, cuda, copyAudio)
    await run(
      ffmpeg,
      [
        '-hide_banner',
        '-nostdin',
        '-y',
        '-loglevel',
        'warning',
        ...(p.copy || p.copyVideo || copyAudio ? [] : ['-xerror']),
        '-progress',
        'pipe:1',
        '-nostats',
        ...withChapters(operation, state.chapters),
        output,
      ],
      { ...opts, progress, timeout: 24 * 3600000 },
    )
  }

  try {
    await mkdir(cwd)
    await Promise.all(files.map(validateSource))
    if (state.chapters?.length) await writeChapters(cwd, state.chapters)

    if (p.copy || p.copyVideo || p.copyAudio)
      await writeList(cwd, 'list.txt', files, p.copyVideo || p.copyAudio)
    let ok = false
    if (p.parallel) {
      try {
        await parallelEncode(files, state, opts, output, transcode)
        ok = true
      } catch (err) {
        signal.throwIfAborted()
        log('并行处理未通过：' + err.message + '，切回单进程完整转码\n')
        state.acceleration = p.acceleration + ' · 单进程回退'
        await rm(path.join(cwd, output), { force: true })
      }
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
    const { info, v, chapters } = await probe(output, { ...opts, chapters: !!state.chapters?.length })
    if (
      state.chapters?.length &&
      (chapters?.length !== state.chapters.length ||
        state.chapters.some(
          (c, i) =>
            chapters[i].tags?.title !== c.title ||
            Math.abs(Number(chapters[i].start_time) * 1000 - c.start) > 2,
        ))
    )
      throw new Error('输出章节校验失败')
    if (
      (p.copy || p.copyVideo) &&
      v.nb_frames &&
      files.every((f) => Number(f.v.nb_frames) > 0) &&
      Number(v.nb_frames) !== files.reduce((sum, f) => sum + Number(f.v.nb_frames), 0)
    )
      throw new Error('直接复制后视频帧数不符')
    if (
      info.width !== p.width ||
      info.height !== p.height ||
      !!info.audio !== p.hasAudio ||
      Math.abs(info.duration - p.duration) > Math.max(0.5, files.length * 0.1, p.duration * 0.01)
    )
      throw new Error('输出分辨率、音轨或时长与预期不符')
    await Promise.all(files.map(validateSource))
    signal.throwIfAborted()
    await rename(path.join(cwd, output), job.path)
    signal.throwIfAborted()
    if (job.destination) {
      state.stage = '保存到指定文件夹'
      state.percent = 99
      try {
        Object.assign(state, await saveResult(job.path, job.destination, job.name, signal))
      } catch (err) {
        signal.throwIfAborted()
        log('保存失败 ' + err.message + '\n')
        state.saveError = '未能写入所选文件夹，请在缓存到期前下载视频。'
      }
    }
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
    else if (!signal.aborted && err.status === 409) state.error = err.message
    else if (!signal.aborted)
      state.error = p.copyVideo
        ? '视频直拷或音频转换失败，请检查音轨或选择统一编码重试'
        : p.copy
          ? '直接拼接失败，请查看日志或选择高质量转码重试'
          : '请检查素材或更换编码方式后重试'
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch((e) => log(e.message))
    state.ended = Date.now()
  }
}
