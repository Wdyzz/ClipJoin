import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
export { root }

// Look for ffmpeg/ffprobe in this order: FFMPEG_PATH env → <root>/tools → PATH.
function binary(name) {
  const exe = name + (process.platform === 'win32' ? '.exe' : '')
  if (process.env[name.toUpperCase() + '_PATH']) return process.env[name.toUpperCase() + '_PATH']
  const local = path.join(root, 'tools', exe)
  if (existsSync(local)) return local
  return exe
}
export const ffmpeg = binary('ffmpeg')
export const ffprobe = binary('ffprobe')
export const inputFlags = [
  '-protocol_whitelist',
  'file',
  '-format_whitelist',
  'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpeg,mpegts,asf,ogg',
]

export function run(bin, args, { cwd, signal, log, progress, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    log?.([bin, ...args].map((s) => JSON.stringify(s)).join(' ') + '\n')
    const child = spawn(bin, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '',
      err = '',
      stopped = ''
    const stop = () => {
      child.kill('SIGKILL')
    }
    const timer = setTimeout(() => {
      stopped = '处理超时'
      stop()
    }, timeout)
    signal?.addEventListener('abort', stop, { once: true })
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      out += chunk
      if (progress) {
        const lines = out.split(/\r?\n/)
        out = lines.pop()
        for (const line of lines) {
          if (/^out_time_us=\d+$/.test(line)) progress(Number(line.slice(12)) / 1e6)
        }
      }
      if (out.length > 4e6) {
        stopped = '媒体信息过大'
        stop()
      }
    })
    child.stderr.setEncoding('utf8').on('data', (s) => {
      err = (err + s).slice(-3000)
      log?.(s)
    })
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      if (signal?.aborted) return reject(signal.reason)
      if (code !== 0 || stopped) return reject(new Error(stopped || err || 'FFmpeg 退出码 ' + code))
      resolve(out)
    })
  })
}

export function ratio(s) {
  const [a, b] = String(s).split(/[:/]/).map(Number)
  return a > 0 && b > 0 ? a / b : 0
}

export async function probe(file, opts) {
  const data = JSON.parse(
    await run(
      ffprobe,
      [
        '-v',
        'error',
        ...inputFlags,
        '-show_streams',
        ...(opts?.chapters ? ['-show_chapters'] : []),
        '-show_format',
        '-show_data_hash',
        'sha256',
        '-of',
        'json',
        file,
      ],
      opts,
    ),
  )
  const v = data.streams.find((s) => s.codec_type === 'video' && !s.disposition.attached_pic)
  const audios = data.streams
    .filter((s) => s.codec_type === 'audio')
    .map((s) => ({
      index: s.index,
      codec_name: s.codec_name,
      channels: s.channels,
      channel_layout: s.channel_layout,
      sample_rate: s.sample_rate, // keep original string like upstream a
      bit_rate: s.bit_rate,
      duration: Number(s.duration || 0),
      language: s.tags?.language || (s.tags?.title ? String(s.tags.title).slice(0, 20) : ''),
      extradata_hash: s.extradata_hash,
      sample_fmt: s.sample_fmt,
      profile: s.profile,
      time_base: s.time_base,
      start_time: s.start_time,
    }))
  const defaultAudio = audios[0]
  const duration = Number(v?.duration || data.format.duration)
  if (
    !v?.width ||
    !v.height ||
    !v.codec_name ||
    !(duration > 0 && duration <= 86400) ||
    v.width * v.height > 35389440 ||
    v.width > 8192 ||
    v.height > 8192
  )
    throw new Error('无法识别视频流，或尺寸、时长超出限制')
  const rotation = Number(
    v.side_data_list?.find((s) => s.rotation != null)?.rotation ?? v.tags?.rotate ?? 0,
  )
  const turn = Math.abs(rotation) % 180 === 90
  const width = turn ? v.height : v.width
  const height = turn ? v.width : v.height
  const sar = ratio(v.sample_aspect_ratio) || 1
  return {
    v,
    chapters: data.chapters,
    a: defaultAudio,
    audios,
    rotation,
    aspect: (width / height) * (turn ? 1 / sar : sar),
    layout: data.streams.map((s) => s.codec_type + ':' + s.codec_name).join(','),
    info: {
      width,
      height,
      duration,
      size: Number(data.format.size),
      codec: v.codec_name,
      audio: defaultAudio?.codec_name,
      audios: audios.length,
      fps: ratio(v.avg_frame_rate) || ratio(v.r_frame_rate) || 30,
    },
  }
}

export const encoders = {
  NVENC: ['h264_nvenc', '-preset', 'p6', '-rc', 'vbr', '-cq', '16', '-b:v', '0'],
  QSV: ['h264_qsv', '-preset', 'slow', '-global_quality', '16'],
  AMF: ['h264_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', '15', '-qp_p', '17', '-qp_b', '19'],
  VideoToolbox: ['h264_videotoolbox', '-allow_sw', '0', '-q:v', '85'],
  CPU: ['libx264', '-preset', 'slow', '-crf', '16'],
  VP9: ['libvpx-vp9', '-crf', '15', '-b:v', '0', '-row-mt', '1', '-cpu-used', '2'],
}
export const scalers = {
  NVENC: [
    'scale_cuda',
    'format=nv12,hwupload_cuda,scale_cuda=W:H:interp_algo=lanczos,hwdownload,format=nv12',
  ],
  QSV: ['scale_qsv', 'format=nv12,hwupload=extra_hw_frames=32,scale_qsv=w=W:h=H,hwdownload,format=nv12'],
  AMF: ['vpp_amf', 'format=nv12,hwupload,vpp_amf=w=W:h=H,hwdownload,format=nv12'],
  VideoToolbox: ['scale_vt', 'format=nv12,hwupload,scale_vt=w=W:h=H,hwdownload,format=nv12'],
}
export function deviceArgs(engine) {
  const type = { QSV: 'qsv', AMF: 'amf', VideoToolbox: 'videotoolbox' }[engine]
  return type ? ['-init_hw_device', type + '=dev', '-filter_hw_device', 'dev'] : []
}
export function scaleFilter(engine, w, h) {
  return engine
    ? scalers[engine][1].replace('W', w).replace('H', h)
    : 'scale=' + w + ':' + h + ':flags=lanczos'
}

export async function detect() {
  const available = await run(ffmpeg, ['-hide_banner', '-encoders'])
  const filters = await run(ffmpeg, ['-hide_banner', '-filters'])
  await run(ffprobe, ['-version'])
  const devices = []
  for (const [engine, [filter]] of Object.entries(scalers)) {
    if (!available.includes(encoders[engine][0])) continue
    const test = (scale) =>
      run(
        ffmpeg,
        [
          '-v',
          'error',
          ...(scale ? deviceArgs(engine) : []),
          '-f',
          'lavfi',
          '-i',
          'color=s=640x360:r=25',
          '-frames:v',
          '2',
          ...(scale ? ['-vf', scaleFilter(engine, 320, 240)] : []),
          '-c:v',
          ...encoders[engine],
          '-f',
          'null',
          '-',
        ],
        { timeout: 12000 },
      )
    try {
      await test(false)
      const scale =
        filters.includes(filter) &&
        (await test(true).then(
          () => true,
          () => false,
        ))
      const cuda = engine === 'NVENC' && scale && filters.includes('scale_cuda')
      devices.push({ engine, scale, cuda, cudaPad: cuda && filters.includes('pad_cuda') })
    } catch (error) {
      console.info(engine + ' 不可用', error.message.slice(0, 160))
    }
  }
  return devices
}
