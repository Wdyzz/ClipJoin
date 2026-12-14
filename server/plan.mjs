import { encoders } from './media.mjs'

// 经验目标码率 (Mbps)：从分辨率和编码路径反推预估输出大小。
// CQ 16 在 NVENC P6 下大致落在这个区间里，CPU / VP9 各自有偏移。
const bitrateMbsp = {
  // height → [low, high]
  nvenc: {
    2160: [16, 36],
    1440: [9, 20],
    1080: [5, 12],
    720: [2.5, 6],
    default: [1.5, 4],
  },
  cpu: {
    2160: [12, 28],
    1440: [7, 16],
    1080: [4, 10],
    720: [2, 5],
    default: [1.2, 3.5],
  },
  vp9: {
    2160: [10, 24],
    1440: [6, 14],
    1080: [3.5, 9],
    720: [1.8, 4.5],
    default: [1, 3],
  },
  qsv: { 2160: [12, 28], 1440: [7, 16], 1080: [4, 10], 720: [2, 5], default: [1.2, 3.5] },
  amf: { 2160: [12, 28], 1440: [7, 16], 1080: [4, 10], 720: [2, 5], default: [1.2, 3.5] },
  videotoolbox: { 2160: [10, 24], 1440: [6, 14], 1080: [3.5, 9], 720: [1.8, 4.5], default: [1, 3] },
}

function tier(height) {
  return Object.keys(bitrateMbsp.nvenc)
    .map(Number)
    .sort((a, b) => a - b)
    .find((t) => height >= t)
}

function chooseTier(height, table) {
  const match = tier(height)
  return table[match] || table.default
}

// 编码耗时因子：总秒数 × 这个 ≈ 预估耗时（秒）。经验值，NVENC / VP9 / CPU 差异很大。
const timeFactor = {
  nvenc: {
    p2: [0.15, 0.3],
    p4: [0.25, 0.45],
    p6: [0.35, 0.6],
  },
  vp9: [1.5, 3.5],
  cpu: [0.8, 1.8],
  gpuOther: [0.35, 0.9], // QSV / AMF / VideoToolbox
  copy: [0.05, 0.2],      // 无损 concat
  copyVideo: [0.1, 0.3],  // 视频直拷 + 音频 AAC
}

export function estimateSizeAndTime(files, p) {
  if (p.blocked) return
  const totalInput = files.reduce((s, f) => s + Number(f.size || f.info?.size || 0), 0)
  const duration = p.duration
  let bytesLow, bytesHigh, timeLow, timeHigh

  if (p.copy) {
    bytesLow = Math.round(totalInput * 0.97)
    bytesHigh = Math.round(totalInput * 1.03)
    ;[timeLow, timeHigh] = timeFactor.copy
  } else if (p.copyVideo) {
    // 视频不重编码，输出 ≈ 输入大小；只替换了容器和可能的音频轨
    bytesLow = Math.round(totalInput * 0.98)
    bytesHigh = Math.round(totalInput * 1.02)
    ;[timeLow, timeHigh] = timeFactor.copyVideo
    if (p.copyAudio) {
      // 音频也直拷，纯 mux
      ;[timeLow, timeHigh] = [timeLow * 0.6, timeHigh * 0.6]
    }
  } else {
    const table =
      p.codec === 'NVENC'
        ? bitrateMbsp.nvenc
        : p.codec === 'VP9'
          ? bitrateMbsp.vp9
          : p.codec === 'CPU'
            ? bitrateMbsp.cpu
            : bitrateMbsp[p.codec.toLowerCase()] || bitrateMbsp.qsv
    const [brLow, brHigh] = chooseTier(p.height || 1080, table)
    // preset / partial / parallel 微调
    const presetMul =
      p.codec === 'NVENC'
        ? p.nvPreset === 'p2'
          ? [1.2, 1.4] // P2 更激进，码率可能更高
          : p.nvPreset === 'p4'
            ? [1.1, 1.25]
            : [0.9, 1.05] // P6 CQ 16 质量高但码率适中
        : [0.9, 1.1]
    const parallelMul = p.parallel || p.partial ? [0.85, 0.95] : [1, 1]
    const watermarkMul = p.watermark ? [1.1, 1.2] : [1, 1]
    bytesLow = Math.round((duration * brLow) / 8 * presetMul[0] * parallelMul[0] * watermarkMul[0])
    bytesHigh = Math.round((duration * brHigh) / 8 * presetMul[1] * parallelMul[1] * watermarkMul[1])
    if (p.copyAudio) {
      bytesLow = Math.round(bytesLow * 0.98)
      bytesHigh = Math.round(bytesHigh * 0.98)
    }

    // 耗时
    let factor
    if (p.codec === 'NVENC') factor = timeFactor.nvenc[p.nvPreset] || timeFactor.nvenc.p6
    else if (p.codec === 'VP9') factor = timeFactor.vp9
    else if (p.codec === 'CPU') factor = timeFactor.cpu
    else factor = timeFactor.gpuOther
    const [fLow, fHigh] = factor
    const timeMulP = p.parallel || p.partial ? [0.55, 0.75] : [1, 1] // 两路并行或部分重编码都能快 25–45%
    const timeMulW = p.watermark ? [1.2, 1.5] : [1, 1] // 去水印更费时
    ;[timeLow, timeHigh] = [
      Math.max(1, Math.round(duration * fLow * timeMulP[0] * timeMulW[0])),
      Math.max(1, Math.round(duration * fHigh * timeMulP[1] * timeMulW[1])),
    ]
  }

  return {
    seconds: [timeLow, timeHigh],
    bytes: [bytesLow, bytesHigh],
    samples: 0,
  }
}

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
        /^(avc1|H264|h264|iso5|x264|V210|v210)$/.test(v.codec_tag_string || '') &&
        (!v.nal_length_size || Number(v.nal_length_size) === 2 || Number(v.nal_length_size) === 4) &&
        v.extradata_hash &&
        v.extradata_hash === files[0].v.extradata_hash &&
        v.pix_fmt === files[0].v.pix_fmt &&
        Number(v.width) === Number(files[0].v.width) &&
        Number(v.height) === Number(files[0].v.height),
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
    nvPreset = 'p2',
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
  // 差异收集：把出现过的不同值列出来，让用户一眼看到哪部分不匹配。
  const collect = (key) => Array.from(new Set(files.map((f) => key(f)))).filter((v) => v != null && v !== '')
  const resList = collect((f) => f.info.width + '×' + f.info.height)
  if (resList.length > 1) reasons.push('分辨率不一致（' + resList.join('、') + '）')
  const videoCodecs = collect((f) => f.v?.codec_name?.toUpperCase())
  const pixFmts = collect((f) => f.v?.pix_fmt)
  const vidMismatch = !sameVideo(files) || files.some((f) => f.v.index !== first.v.index)
  if (vidMismatch) {
    const bits = []
    if (videoCodecs.length > 1) bits.push('编码 ' + videoCodecs.join(' / '))
    if (pixFmts.length > 1) bits.push('像素格式 ' + pixFmts.join(' / '))
    bits.push('帧参数不统一')
    reasons.push('视频 ' + bits.join('，'))
  }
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
  if (audioMismatch || files.some((f) => f.layout !== first.layout)) {
    const audioCodecs = collect((f) => f.a?.codec_name?.toUpperCase())
    const chans = collect((f) => (f.a?.channels ? f.a.channels + 'ch' : null))
    const bits = []
    if (audioCodecs.length > 1) bits.push('编码 ' + audioCodecs.join(' / '))
    if (chans.length > 1) bits.push('声道 ' + chans.join(' / '))
    reasons.push((bits.length ? '音频 ' + bits.join('，') : '音频或轨道结构不同'))
  }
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
  const sameFps = (files, refFps) => {
    const parse = (ratio) => {
      if (!ratio) return 0
      const [a, b] = ratio.split('/').map(Number)
      return b ? a / b : a
    }
    return files.every((f) => {
      const avg = parse(f.v.avg_frame_rate)
      const r = parse(f.v.r_frame_rate)
      const base = avg || r || f.info.fps
      return Math.abs(base - refFps) < 0.05 && Math.abs(avg - r) < 0.05
    })
  }
  const needsRate = !sameFps(files, fps)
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
        Math.abs(f.info.duration * fps - Number(f.v.nb_frames)) < 0.5 &&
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
  // copyAudio：所有源音频参数完全一致时跳过重编码，走 stream copy。
  // 去掉 !copyVideo 限制——copyVideo 也能音频直拷（视频直拷 + 音频直拷 = 真正零成本）。
  const copyAudio =
    !trimmed &&
    !copy &&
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
        Math.abs(Number(f.a.duration) - f.info.duration) < 0.2 &&
        Math.abs(f.info.fps - fps) < 0.01,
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
    needsRate,
    duration,
    codec,
    nvPreset: codec === 'NVENC' ? nvPreset : undefined,
    cuda,
    parallel,
    partial,
    copyVideo,
    decode: copy || copyVideo ? undefined : cuda ? 'gpu' : 'cpu',
    copyAudio,
    estimate: estimateSizeAndTime(files, {
      blocked,
      copy,
      copyVideo,
      copyAudio,
      codec,
      nvPreset,
      parallel,
      partial,
      watermark,
      height,
      duration,
    }),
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
    warning: (() => {
      if (copy || copyVideo) return ''
      const flagged = files
        .map((f, i) => ({ i, transfer: f.v?.color_transfer || '', pix: f.v?.pix_fmt || '' }))
        .filter(
          (p) =>
            /smpte2084|arib-std-b67/.test(p.transfer) ||
            !['yuv420p', 'nv12', 'yuvj420p'].includes(p.pix),
        )
      if (!flagged.length) return ''
      const list = flagged.map((p) => '第' + (p.i + 1) + '段').join('、')
      const uniquePix = Array.from(new Set(flagged.map((p) => p.pix))).join(' / ')
      const hasHDR = flagged.some((p) => /smpte2084|arib-std-b67/.test(p.transfer))
      return (
        list +
        ' 可能有损：' +
        uniquePix +
        (hasHDR ? ' 包含 HDR 色彩标签，' : ' 像素格式将转成 8bit yuv420p，') +
        '请确认是否接受。'
      )
    })(),
  }
}
