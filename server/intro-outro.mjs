import { check } from './plan.mjs'
import { EDGE, EDGE_MAX } from './features.mjs'

// Thresholds shared with docs/smart-cut.md. Audio leads because the same intro or
// outro usually has an identical soundtrack; picture hashes then confirm it and
// stop the edge where the plot actually begins.
const RATE = 10
const HASH_FPS = 2
const MAX_LAG = 20
const DEFAULT_SIMILAR = 0.82
const WINDOW = 2
// 片头片尾再长也不该吞掉正片：最多 35%，且绝对不超过 120 秒。
const MAX_SHARE = 0.35
const MAX_EDGE = 120
// 同一片头/片尾的画面几乎一致，不同正片的 dHash 汉明距离通常在 25 以上。
const VIDEO_FLOOR = 0.78
const VIDEO_VERIFY = 12
// 边界吸附用的画面相似阈值，与去重门限一致。
const VIDEO_SNAP = 14

const POP = new Uint8Array(256)
for (let i = 0; i < 256; i++) POP[i] = POP[i >> 1] + (i & 1)

const reverse = (bytes) => Uint8Array.from(bytes).reverse()

function reverseFrames(bytes) {
  const frames = bytes.length >> 3
  const out = new Uint8Array(frames * 8)
  for (let i = 0; i < frames; i++) out.set(bytes.subarray((frames - 1 - i) * 8, (frames - i) * 8), i * 8)
  return out
}

// 两端都从“外侧”向内度量，片尾即倒放的片头；后面的逻辑只处理同一种方向。
function trackOf(clip, kind, mode) {
  const features = clip.features || {}
  const envelope = features.envelope?.length ? features.envelope : null
  const edge = kind === 'intro' ? features.head : features.tail
  const hashes = edge?.hashes?.length ? edge.hashes : null
  const audio = mode === 'audio' && envelope
    ? kind === 'intro'
      ? envelope
      : reverse(envelope)
    : null
  const video = hashes ? (kind === 'intro' ? hashes : reverseFrames(hashes)) : null
  return { clip, audio, video }
}

function audioAt(ref, refLength, clip, second, lag) {
  let sum = 0,
    n = 0
  for (let k = 0; k < RATE; k++) {
    const i = second * RATE + k
    const j = i + lag
    if (i >= refLength || j < 0 || j >= clip.length) continue
    sum += 1 - Math.abs(ref[i] - clip[j]) / 255
    n++
  }
  return n ? sum / n : 0
}

function frameDistance(a, b, i, j) {
  let d = 0
  for (let k = 0; k < 8; k++) d += POP[a[i * 8 + k] ^ b[j * 8 + k]]
  return d
}

// 2 fps 采样存在半帧相位差，比较时取相邻三帧里最相似的一帧。
function videoAt(ref, clip, refFrames, second, lag) {
  if (!ref || !clip) return null
  const first = second * HASH_FPS
  const last = Math.min(first + HASH_FPS, refFrames)
  const frames = clip.length >> 3
  let best = null
  for (const offset of [lag, lag - 1, lag + 1]) {
    let sum = 0,
      n = 0
    for (let i = first; i < last; i++) {
      const j = i + offset
      if (j < 0 || j >= frames) continue
      sum += 1 - frameDistance(ref, clip, i, j) / 64
      n++
    }
    if (n && (best === null || sum / n > best)) best = sum / n
  }
  return best
}

function videoDistance(ref, clip, refFrames, lag, start, end) {
  if (!ref || !clip) return null
  const first = Math.max(0, Math.round(start * HASH_FPS))
  const last = Math.min(Math.round(end * HASH_FPS), refFrames)
  if (last - first < 4) return null
  const frames = clip.length >> 3
  const step = Math.max(1, Math.floor((last - first) / 24))
  let sum = 0,
    n = 0
  for (let i = first; i < last; i += step) {
    let best = null
    for (const offset of [lag, lag - 1, lag + 1]) {
      const j = i + offset
      if (j < 0 || j >= frames) continue
      const distance = frameDistance(ref, clip, i, j)
      if (best === null || distance < best) best = distance
    }
    if (best === null) continue
    sum += best
    n++
  }
  return n ? sum / n : null
}

// 一秒要同时满足“声音相似”和“画面相似”才算公共片段，避免相似配乐把正片算进片头。
function sharedSecond(ref, track, refAudioLength, refFrames, second, lag, videoLag, threshold) {
  let seen = false
  if (ref.audio && track.audio) {
    if (audioAt(ref.audio, refAudioLength, track.audio, second, lag) < threshold) return false
    seen = true
  }
  if (ref.video && track.video) {
    const value = videoAt(ref.video, track.video, refFrames, second, videoLag)
    // 取不到画面（例如滞后导致越界）时不能只凭声音就判定相同。
    if (value === null || value < VIDEO_FLOOR) return false
    seen = true
  }
  return seen
}

// 用前 40 秒的粗略相似度找出“最像其他集”的一集当参考，避免混入的个别素材带偏整批。
function edgeMean(ref, track, seconds) {
  const sample = Math.min(40, seconds)
  if (ref.audio && track.audio) {
    const limit = Math.min(ref.audio.length, sample * RATE)
    let best = 0
    for (let lagSecond = -5; lagSecond <= 5; lagSecond++) {
      let sum = 0
      for (let second = 0; second < sample; second++)
        sum += audioAt(ref.audio, limit, track.audio, second, lagSecond * RATE)
      best = Math.max(best, sum / sample)
    }
    return best
  }
  if (ref.video && track.video) {
    const limit = Math.min(ref.video.length >> 3, sample * HASH_FPS)
    let best = 0
    for (let lagFrame = -10; lagFrame <= 10; lagFrame += 2) {
      let sum = 0,
        n = 0
      for (let second = 0; second < sample; second++) {
        const value = videoAt(ref.video, track.video, limit, second, lagFrame)
        if (value === null) continue
        sum += value
        n++
      }
      if (n) best = Math.max(best, sum / n)
    }
    return best
  }
  return 0
}

function chooseRef(items, seconds) {
  if (items.length <= 12) {
    let best = null,
      bestScore = -1
    for (const candidate of items) {
      let score = 0
      for (const other of items) if (other !== candidate) score += edgeMean(candidate, other, seconds)
      if (score > bestScore) {
        best = candidate
        bestScore = score
      }
    }
    if (best) return best
  }
  const sorted = [...items].sort((a, b) => a.clip.duration - b.clip.duration)
  return sorted[Math.floor((sorted.length - 1) / 2)]
}

// 先按整秒搜索滞后，再在其邻域细化。判断“这一秒是否匹配”与共识完全一致：
// 音频和画面要同时相似，否则相似配乐会把滞后带偏。
function align(mode, ref, track, refAudioLength, refFrames, seconds, maxLag, threshold, minLength) {
  const unit = mode === 'audio' ? RATE : HASH_FPS
  const score = (lag) => {
    const videoLag = mode === 'audio' ? Math.round((lag / RATE) * HASH_FPS) : lag
    let run = 0,
      longest = 0
    for (let second = 0; second < seconds; second++)
      if (sharedSecond(ref, track, refAudioLength, refFrames, second, lag, videoLag, threshold)) {
        if (++run > longest) longest = run
      } else run = 0
    return { longest }
  }
  let best = { lag: 0, longest: 0 }
  // 同样长时优先选择更小的偏移：重复配乐里任意滞后都能匹配，不能随便偏移。
  const pick = (lag, result) => {
    const better =
      result.longest > best.longest ||
      (result.longest === best.longest && Math.abs(lag) < Math.abs(best.lag))
    if (better) best = { lag, longest: result.longest }
  }
  for (let lag = -maxLag; lag <= maxLag; lag += unit) pick(lag, score(lag))
  for (let lag = best.lag - unit; lag <= best.lag + unit; lag++)
    if (lag >= -maxLag && lag <= maxLag && lag % unit) pick(lag, score(lag))
  return best.longest >= minLength ? best.lag : 0
}

// 逐秒确认公共片段（按参考集时间轴扫描），连续两秒不像时收尾；
// 结果再按 lag 换算回本集时间轴，冷开场也不会把正片算进片头。
function edgeEnd(ref, track, refAudioLength, refFrames, lag, videoLag, sharedStart, sharedEnd, shift, duration, minLength, threshold, window) {
  const refSeconds = ref.audio ? refAudioLength / RATE : refFrames / HASH_FPS
  const limit = Math.min(
    duration - shift,
    Math.max(sharedEnd + 20, sharedEnd + WINDOW),
    Math.max(minLength, duration * MAX_SHARE) - shift,
    Math.min(MAX_EDGE, window) - shift,
    refSeconds,
  )
  const first = Math.floor(sharedStart)
  const last = Math.floor(limit)
  let boundary = sharedEnd
  let miss = 0
  for (let second = first; second < last; second++) {
    if (sharedSecond(ref, track, refAudioLength, refFrames, second, lag, videoLag, threshold)) {
      miss = 0
      continue
    }
    if (++miss >= WINDOW) {
      boundary = second - WINDOW + 1
      break
    }
  }
  const start = Math.max(0, sharedStart + shift)
  return Math.min(Math.max(boundary + shift, start + minLength), duration)
}

function detectKind(pool, kind, { mode, threshold, minLength, window }) {
  const items = pool
    .map((clip) => trackOf(clip, kind, mode))
    .filter((track) =>
      mode === 'audio'
        ? track.audio && track.audio.length >= RATE * minLength
        : track.video && (track.video.length >> 3) >= HASH_FPS * minLength,
    )
  if (items.length < 2) return null
  const seconds = Math.floor(Math.min(window, ...items.map((track) => track.clip.duration)))
  if (seconds < minLength) return null
  // 取“最像其他集”的一集作参考，避免最长或个别素材带偏整批。
  const ref = chooseRef(items, seconds)
  const refAudioLength = Math.min(ref.audio?.length || 0, seconds * RATE)
  const refFrames = Math.min(ref.video ? ref.video.length >> 3 : 0, seconds * HASH_FPS)
  const unit = mode === 'audio' ? RATE : HASH_FPS
  const maxLag = MAX_LAG * unit
  const lags = new Map()
  for (const track of items) {
    lags.set(
      track.clip.id,
      track === ref
        ? 0
        : align(mode, ref, track, refAudioLength, refFrames, seconds, maxLag, threshold, minLength),
    )
  }

  // 至少一半、且不少于两集支持才算公共片段：混合素材里允许少数集没有同一片头。
  const needed = Math.min(items.length, Math.max(2, Math.ceil(0.5 * items.length)))
  const agreements = new Array(seconds)
  for (let second = 0; second < seconds; second++) {
    let count = 0
    for (const track of items) {
      if (track === ref) {
        count++
        continue
      }
      const lag = lags.get(track.clip.id)
      const videoLag = mode === 'audio' ? Math.round((lag / RATE) * HASH_FPS) : lag
      if (sharedSecond(ref, track, refAudioLength, refFrames, second, lag, videoLag, threshold))
        count++
    }
    agreements[second] = count
  }
  // 参考集本身也可能冷开场，公共窗口可以晚于 0 开始；但片头片尾必须贴着边缘，
  // 因此只取“起点靠近外侧”的第一段，避免把中段或片尾的重复内容误认成片头。
  const maxStart = Math.min(60, seconds * 0.25)
  let shared = null
  let runStart = -1,
    runEnd = 0,
    gap = 0
  const consider = () => {
    const run = { start: runStart, end: runEnd }
    if (!shared && runStart <= maxStart && run.end - run.start >= minLength) shared = run
  }
  for (let second = 0; second < seconds; second++) {
    if (agreements[second] >= needed) {
      if (runStart < 0) runStart = second
      runEnd = second + 1
      gap = 0
    } else if (runStart >= 0 && ++gap > WINDOW) {
      consider()
      runStart = -1
      gap = 0
    }
  }
  if (runStart >= 0) consider()
  if (!shared) return null

  const found = []
  for (const track of items) {
    const lag = lags.get(track.clip.id)
    const lagSeconds = mode === 'audio' ? lag / RATE : lag / HASH_FPS
    const videoLag = mode === 'audio' ? Math.round((lag / RATE) * HASH_FPS) : lag
    const start = Math.round(Math.max(0, shared.start + lagSeconds) * 10) / 10
    const raw =
      track === ref
        ? Math.min(shared.end, track.clip.duration)
        : edgeEnd(
            ref,
            track,
            refAudioLength,
            refFrames,
            lag,
            videoLag,
            shared.start,
            shared.end,
            lagSeconds,
            track.clip.duration,
            minLength,
            threshold,
            window,
          )
    // 参考集的边界同样可以用别的集对齐后细化。
    const partner = track === ref ? items.find((item) => item !== ref) : track
    let boundary = raw
    if (partner) {
      const partnerLag = lags.get(partner.clip.id) || 0
      const partnerVideoLag =
        mode === 'audio' ? Math.round((partnerLag / RATE) * HASH_FPS) : partnerLag
      boundary = refine(
        ref,
        partner,
        refAudioLength,
        refFrames,
        raw,
        partnerLag,
        partnerVideoLag,
        threshold,
      )
    }
    if (boundary - start < minLength) boundary = raw
    const length = boundary - start
    if (length + 1e-8 < minLength) continue
    let agree = 0,
      total = 0
    // 边界是片段（外侧）时间，比较时要换回参考集时间轴。
    const refStart = Math.max(0, start - lagSeconds)
    const refEnd = Math.max(refStart, boundary - lagSeconds)
    for (let second = Math.floor(refStart); second < refEnd; second++) {
      total++
      if (
        !ref.audio ||
        !track.audio ||
        audioAt(ref.audio, refAudioLength, track.audio, second, lag) >= threshold
      )
        agree++
    }
    const distance = videoDistance(
      ref.video,
      track.video,
      refFrames,
      videoLag,
      refStart,
      refEnd,
    )
    found.push({
      clip: track.clip,
      start,
      end: boundary,
      audio: track.audio ? (total ? agree / total : 0) : 1,
      video: distance == null ? 0.5 : Math.max(0, Math.min(1, 1 - distance / 48)),
      verified: distance != null && distance <= VIDEO_VERIFY,
    })
  }
  return found.length ? found : null
}

// 把 1 秒精度的边界收窄到 0.1 秒：先用 2 fps 画面找到最后一致的一帧，
// 再用 10 Hz 音轨在半个画面间隔内细化。最多只调整 ±1 秒，避免带偏。
function refine(ref, track, refAudioLength, refFrames, boundary, lag, videoLag, threshold) {
  let end = boundary
  const frames = track.video ? track.video.length >> 3 : 0
  const distance = (index) => {
    if (index < 0 || index >= refFrames || index + videoLag < 0 || index + videoLag >= frames) return null
    return frameDistance(ref.video, track.video, index, index + videoLag)
  }
  if (ref.video && track.video) {
    const center = Math.round(boundary * HASH_FPS)
    let last = null
    for (let i = center - 2; i <= center + 3; i++) {
      const d = distance(i)
      if (d != null && d <= VIDEO_SNAP) last = i
    }
    if (last != null) {
      const next = distance(last + 1)
      if (next == null || next > VIDEO_SNAP) end = (last + 1) / HASH_FPS
    }
  }
  if (ref.audio && track.audio) {
    const sample = (t) => {
      const i = Math.round(t * RATE)
      const j = i + lag
      if (i >= refAudioLength || j < 0 || j >= track.audio.length) return null
      return 1 - Math.abs(ref.audio[i] - track.audio[j]) / 255
    }
    let lastOk = null
    for (let k = Math.max(0, Math.round((end - 0.5) * RATE)); k <= Math.round((end + 0.5) * RATE); k++) {
      const t = k / RATE
      const value = sample(t)
      if (value == null || value < threshold) continue
      if (ref.video && track.video) {
        const d = distance(Math.floor(t * HASH_FPS))
        if (d != null && d > VIDEO_SNAP) continue
      }
      lastOk = t
    }
    if (lastOk != null) end = Math.min(end + 0.5, lastOk + 0.1)
  }
  return Math.min(boundary + 1, Math.max(boundary - 1, end))
}

function round(value) {
  return Math.round(value * 10) / 10
}

export function detect(clips, options = {}) {
  const {
    intro = true,
    outro = true,
    keepFirstIntro = true,
    keepLastOutro = true,
    minLength = 5,
    threshold = DEFAULT_SIMILAR,
    edge = EDGE,
  } = options || {}
  check(typeof intro === 'boolean' && typeof outro === 'boolean', '分析选项无效')
  check(
    Number.isFinite(minLength) && minLength >= 2 && minLength <= 300,
    '最小识别长度需在 2 到 300 秒之间',
  )
  check(
    Number.isFinite(threshold) && threshold >= 0.5 && threshold <= 0.99,
    '相似度阈值需在 0.50 到 0.99 之间',
  )
  check(
    Number.isFinite(edge) && edge >= 20 && edge <= EDGE_MAX,
    '分析范围需在 20 到 ' + EDGE_MAX + ' 秒之间',
  )
  check(edge >= minLength, '分析范围不能小于最小识别长度')
  const warnings = []
  const summary = { introCount: 0, outroCount: 0, savedSeconds: 0, estimatedBytes: 0 }
  const result = {
    clips: clips.map(({ id, name, duration }) => ({ id, name, duration })),
    suggestions: [],
    summary,
    warnings,
  }
  if (clips.length < 2) {
    warnings.push('样本不足：至少需要 2 集视频才能识别重复片头片尾')
    return result
  }
  // Silent tracks cannot identify a shared segment, so treat them as missing.
  const audio = clips.filter((c) => {
    const envelope = c.features?.envelope
    return envelope?.length >= RATE * 10 && envelope.some((v) => v >= 8)
  })
  const video = clips.filter((c) => (c.features?.head?.hashes?.length || 0) >= HASH_FPS * 8 * 10)
  let mode = 'audio'
  let pool = audio
  if (audio.length < 2) {
    if (video.length < 2) {
      warnings.push('可用音轨或画面特征不足，暂不支持识别')
      return result
    }
    mode = 'video'
    pool = video
    warnings.push('音轨样本不足，已降级为纯画面校验，置信度可能偏低')
  } else if (audio.length < clips.length) {
    warnings.push(clips.length - audio.length + ' 集缺少可用音轨，未参与识别')
  }

  const sides = {}
  for (const kind of ['intro', 'outro']) {
    if (kind === 'intro' ? !intro : !outro) continue
    const found = detectKind(pool, kind, { mode, threshold, minLength, window: edge })
    if (found?.length) sides[kind] = found
    else warnings.push(kind === 'intro' ? '未识别到重复片头' : '未识别到重复片尾')
  }

  const order = new Map(clips.map((c, i) => [c.id, i]))
  const list = []
  const medians = {}
  for (const kind of ['intro', 'outro']) {
    const found = sides[kind]
    if (!found) continue
    const lengths = found.map((edge) => edge.end - edge.start).sort((a, b) => a - b)
    medians[kind] = lengths[Math.floor(lengths.length / 2)]
  }
  for (const kind of ['intro', 'outro']) {
    for (const edge of sides[kind] || []) {
      const index = order.get(edge.clip.id)
      if (kind === 'intro' && keepFirstIntro && index === 0) continue
      if (kind === 'outro' && keepLastOutro && index === clips.length - 1) continue
      const length = edge.end - edge.start
      const median = medians[kind]
      const difference = Math.abs(length - median)
      const consistency = Math.max(0, 1 - difference / Math.max(3, median * 0.25))
      let confidence = 0.5 * edge.audio + 0.3 * edge.video + 0.2 * consistency
      // Picture-only checks cannot prove the audio matches, so cap them lower.
      confidence = Math.min(mode === 'video' ? 0.72 : 0.99, confidence, edge.verified ? 0.99 : 0.74)
      // Below 0.60 the border is too uncertain to show; see docs/smart-cut.md.
      if (confidence < 0.6) continue
      const name = clips[index]?.name || ''
      const note = difference > 2.5 ? (length > median ? '比多数集长 ' : '比多数集短 ') + round(difference) + 's' : ''
      list.push({
        clipId: edge.clip.id,
        kind,
        start: round(kind === 'intro' ? edge.start : edge.clip.duration - edge.end),
        end: round(kind === 'intro' ? edge.end : edge.clip.duration - edge.start),
        confidence: Math.round(confidence * 100) / 100,
        verified: edge.verified,
        note: note || undefined,
        name,
      })
    }
  }
  list.sort(
    (a, b) =>
      order.get(a.clipId) - order.get(b.clipId) ||
      (a.kind === b.kind ? 0 : a.kind === 'intro' ? -1 : 1),
  )

  // Drop a pair when both ends overlap: never guess in a way that could cut plot.
  const kept = []
  for (const item of list) {
    const clip = clips[order.get(item.clipId)]
    // A suggestion that eats the whole episode is a detection failure, not a tip.
    if (item.end - item.start > clip.duration - minLength) {
      warnings.push('「' + item.name + '」建议去除的区间过长，已跳过')
      continue
    }
    const overlap = kept.find((x) => x.clipId === item.clipId && x.kind !== item.kind)
    if (overlap) {
      const conflict =
        item.kind === 'intro' ? item.end > overlap.start : overlap.end > item.start
      if (conflict) {
        kept.splice(kept.indexOf(overlap), 1)
        warnings.push('「' + item.name + '」片头与片尾重叠，已跳过该集')
        continue
      }
    }
    kept.push(item)
  }
  // Even when both ends look valid, enough main content must remain.
  const byClip = new Map()
  for (const item of kept) {
    const group = byClip.get(item.clipId) || []
    group.push(item)
    byClip.set(item.clipId, group)
  }
  for (const [id, group] of byClip) {
    const clip = clips[order.get(id)]
    const removed = group.reduce((sum, item) => sum + (item.end - item.start), 0)
    if (clip.duration - removed >= minLength) continue
    warnings.push('「' + clip.name + '」去除后剩余正片过短，已跳过该集')
    for (const item of group) kept.splice(kept.indexOf(item), 1)
  }
  const sizes = new Map(clips.map((c) => [c.id, c.size || 0]))
  let saved = 0,
    estimated = 0
  for (const item of kept) {
    const length = item.end - item.start
    saved += length
    const clip = clips[order.get(item.clipId)]
    if (clip?.duration > 0) estimated += (sizes.get(item.clipId) / clip.duration) * length
    if (item.kind === 'intro') summary.introCount++
    else summary.outroCount++
  }
  summary.savedSeconds = round(saved)
  summary.estimatedBytes = Math.round(estimated)
  result.suggestions = kept.map(({ name: ignored, ...item }) => item)
  return result
}
