import { encoders } from './media.mjs'

const containers = {
  mp4: [
    ['h264', 'hevc', 'av1', 'mpeg4', 'vp9'],
    ['aac', 'mp3', 'ac3', 'eac3', 'alac', 'opus', 'flac'],
  ],
  mov: [
    ['h264', 'hevc', 'mpeg4', 'prores', 'mjpeg', 'dnxhd'],
    ['aac', 'alac', 'mp3', 'ac3', 'pcm_s16le', 'pcm_s24le', 'pcm_s32le'],
  ],
  mkv: [
    ['h264', 'hevc', 'av1', 'vp8', 'vp9', 'mpeg4', 'mpeg2video', 'prores', 'mjpeg', 'theora', 'ffv1'],
    [
      'aac',
      'opus',
      'vorbis',
      'flac',
      'mp3',
      'mp2',
      'ac3',
      'eac3',
      'alac',
      'dts',
      'pcm_s16le',
      'pcm_s24le',
      'pcm_s32le',
    ],
  ],
  webm: [
    ['vp8', 'vp9', 'av1'],
    ['opus', 'vorbis'],
  ],
}

export function check(ok, msg, status = 400) {
  if (!ok) throw Object.assign(new Error(msg), { status })
}
export function filename(raw, format) {
  check(typeof raw === 'string' && raw.length < 140, '文件名无效')
  const name = raw.trim().replace(/\.(mp4|mkv|mov|webm)$/i, '') || 'merged_' + Date.now()
  check(
    Buffer.byteLength(name) <= 190 &&
      !/[\\/:*?"<>|\x00-\x1f\x7f]/.test(name) &&
      !/^[.]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name),
    '文件名含保留名称或非法字符',
  )
  return name + '.' + format
}

function mismatch(files, stream, fields) {
  return fields.split(' ').some((k) => files.some((f) => f[stream]?.[k] !== files[0][stream]?.[k]))
}

export function sameVideo(files) {
  return (
    !mismatch(
      files,
      'v',
      'codec_name profile level width height pix_fmt time_base r_frame_rate avg_frame_rate sample_aspect_ratio color_space color_transfer color_range color_primaries field_order extradata_hash',
    ) && files.every((f) => f.rotation === files[0].rotation)
  )
}

// Only bypass Annex B conversion for matching length-prefixed AVC packets.
export function nativeAvc(files, format) {
  return (
    ['mp4', 'mov'].includes(format) &&
    files.every(
      ({ v }) =>
        v.codec_name === 'h264' &&
        v.codec_tag_string === 'avc1' &&
        String(v.is_avc) === 'true' &&
        Number(v.nal_length_size) === 4 &&
        v.extradata_hash &&
        v.extradata_hash === files[0].v.extradata_hash,
    )
  )
}

export function plan(files, options, devices) {
  const {
    format = 'mp4',
    mode = 'auto',
    resolution = 'auto',
    engine = 'auto',
    hardware = 'auto',
    nvPreset = 'p6',
  } = options
  check(['p2', 'p4', 'p6'].includes(nvPreset), '未知 NVENC 预设')
  check(['auto', 'gpu', 'cpu'].includes(hardware), '未知处理方式')
  check(typeof format === 'string' && Object.hasOwn(containers, format), '未知容器格式')
  check(['auto', 'copy', 'encode'].includes(mode), '未知合并策略')
  check(['auto', 'CPU', ...devices.map((d) => d.engine)].includes(engine), '不可用的加速器')
  const first = files[0]
  const largest = files.reduce((a, b) =>
    a.info.width * a.info.height >= b.info.width * b.info.height ? a : b,
  )
  const reasons = []
  const watermark = files.some((f) => f.marks?.length)
  if (watermark) reasons.push('去水印需要逐帧修复画面')
  const trimmed = files.some((f) => f.trimmed)
  if (trimmed) reasons.push('已精确裁剪，需同步处理画面和音频')
  if (mode === 'encode') reasons.push('已选择统一编码')
  if (resolution !== 'auto') reasons.push('已指定输出分辨率')
  if (files.some((f) => f.info.width !== first.info.width || f.info.height !== first.info.height))
    reasons.push('分辨率不一致')
  if (!sameVideo(files) || files.some((f) => f.v.index !== first.v.index))
    reasons.push('视频编码或帧参数不同')
  const [video, audio] = containers[format]
  const videoCompatible = !reasons.length && video.includes(first.v.codec_name)
  // Some MP4s omit the stereo label even when their AAC AudioSpecificConfig is identical.
  const stereoAAC =
    first.a?.codec_name === 'aac' &&
    !!first.a.extradata_hash &&
    files.every(
      (f) =>
        f.a?.codec_name === 'aac' &&
        f.a.channels === 2 &&
        f.a.extradata_hash === first.a.extradata_hash &&
        (!f.a.channel_layout || f.a.channel_layout === 'stereo'),
    )
  const audioMismatch = mismatch(
    files,
    'a',
    'index codec_name profile sample_fmt time_base sample_rate channels extradata_hash' +
      (stereoAAC ? '' : ' channel_layout'),
  )
  if (audioMismatch || files.some((f) => f.layout !== first.layout)) reasons.push('音频或轨道结构不同')
  if (files.some((f) => !video.includes(f.v.codec_name) || (f.a && !audio.includes(f.a.codec_name))))
    reasons.push(format.toUpperCase() + ' 与源编码不兼容或未验证')
  const copy = !reasons.length
  const blocked = !copy && mode === 'copy'
  const hasAudio = files.some((f) => f.a)
  const copyVideo =
    !copy &&
    !blocked &&
    videoCompatible &&
    hasAudio &&
    files.every(
      (f) =>
        f.v.index === 0 &&
        f.v.extradata_hash &&
        Number(f.v.start_time) === 0 &&
        Number(f.v.duration) > 0 &&
        (!f.a || Number(f.a.start_time) === 0),
    )
  const specified = resolution !== 'auto'
  let { width, height } = specified ? resolution || {} : largest.info
  if (!specified && !copy && !copyVideo) {
    width += width % 2
    height += height % 2
  }
  check(
    [width, height].every(
      (n) => Number.isInteger(n) && n >= 2 && n <= 8192 && (copy || copyVideo || n % 2 === 0),
    ) && width * height <= 35389440,
    '宽高需为 2 至 8192 的偶数，总像素不超过 35389440',
  )
  const device = devices.find((d) => engine === 'auto' || d.engine === engine)
  const codec = copy || copyVideo ? 'copy' : format === 'webm' ? 'VP9' : device?.engine || 'CPU'
  const useGPU = !copy && codec === device?.engine
  const fps = Math.max(...files.map((f) => f.info.fps))
  check(copy || copyVideo || (fps >= 1 && fps <= 240), '转码支持 1 至 240 fps')
  const needsRate = files.some(
    (f) => f.v.avg_frame_rate !== f.v.r_frame_rate || Math.abs(f.info.fps - fps) > 1e-6,
  )
  // In auto mode do not force GPU frames when a software frame-rate filter is required:
  // NVDEC frames would be downloaded and uploaded again for every frame.
  const hwPath = !watermark && hardware !== 'cpu' && !(hardware === 'auto' && needsRate)
  // Keep decoder surfaces bounded. Unsupported streams stay on the existing mixed path.
  const cuda = !!(
    hwPath &&
    codec === 'NVENC' &&
    device.cuda &&
    files.length <= 6 &&
    files.every(
      (f) =>
        ['h264', 'hevc', 'av1', 'vp9'].includes(f.v.codec_name) &&
        f.v.pix_fmt === 'yuv420p' &&
        !f.rotation &&
        (!f.v.field_order || ['unknown', 'progressive'].includes(f.v.field_order)) &&
        (device.cudaPad || Math.abs(f.aspect - width / height) < 1e-6),
    )
  )
  const duration = files.reduce((sum, f) => sum + f.info.duration, 0)
  // Independent encoders must agree on the frame grid. Short batches cost more to remux.
  const parallel =
    !trimmed &&
    !blocked &&
    cuda &&
    ['mp4', 'mov'].includes(format) &&
    !needsRate &&
    fps <= 60 &&
    files.length >= 2 &&
    duration >= 20 &&
    duration >= files.length * 3 &&
    files.every(
      (f) =>
        Number(f.v.start_time) === 0 &&
        Number(f.v.nb_frames) === Math.round(f.info.duration * fps) &&
        Math.abs(f.info.duration * fps - Number(f.v.nb_frames)) < 0.01 &&
        !/smpte2084|arib-std-b67/.test(f.v.color_transfer),
    )
  const partial =
    parallel &&
    mode === 'auto' &&
    !specified &&
    ['mp4', 'mov'].includes(format) &&
    files.some(
      (f) =>
        f.info.width === width && f.info.height === height && f.v.index === 0 && nativeAvc([f], format),
    ) &&
    files.some((f) => f.info.width !== width || f.info.height !== height)
  // Only copy tightly aligned AAC tracks. Explicit durations anchor each audio join to video.
  const copyAudio =
    !trimmed &&
    !copy &&
    !copyVideo &&
    !blocked &&
    format !== 'webm' &&
    !audioMismatch &&
    first.a?.codec_name === 'aac' &&
    !!first.a.extradata_hash &&
    files.every(
      (f) =>
        f.a.index === first.a.index &&
        f.layout === first.layout &&
        Number(f.a.start_time) === 0 &&
        Number(f.v.start_time) === 0 &&
        Math.abs(Number(f.a.duration) - f.info.duration) < 0.03 &&
        Math.abs(f.info.fps - fps) < 0.00001 &&
        f.v.r_frame_rate === f.v.avg_frame_rate,
    )
  return {
    format,
    copy,
    trimmed,
    watermark,
    blocked,
    reasons,
    width,
    height,
    hasAudio,
    fps,
    duration,
    codec,
    nvPreset: codec === 'NVENC' ? nvPreset : undefined,
    cuda,
    parallel,
    partial,
    copyVideo,
    decode: copy || copyVideo ? undefined : cuda ? 'gpu' : 'cpu',
    copyAudio,
    encoder: copy || copyVideo ? first.info.codec : encoders[codec][0],
    acceleration: copyVideo
      ? '视频原画直出 · 仅转码音频'
      : copy
        ? '直接拼接 · 无需 GPU'
        : useGPU
          ? codec + ' GPU 加速'
          : engine === 'CPU'
            ? 'CPU 编码'
            : 'CPU 回退' + (codec === 'VP9' ? ' · VP9' : ''),
    gpuScale: !!(
      hwPath &&
      useGPU &&
      device.scale &&
      files.some((f) => f.info.width !== width || f.info.height !== height)
    ),
    warning:
      !copy &&
      !copyVideo &&
      files.some(
        (f) =>
          /smpte2084|arib-std-b67/.test(f.v.color_transfer) ||
          !['yuv420p', 'nv12', 'yuvj420p'].includes(f.v.pix_fmt),
      )
        ? '将转换为 8 位 4:2:0，HDR 或透明度可能丢失'
        : '',
  }
}
