import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import { check } from './plan.mjs'
import { EDGE, EDGE_MAX, RATE, loadAudio, loadFeatures, loadVideo } from './features.mjs'
import { detect } from './intro-outro.mjs'

// 片头模板：确认过一次的剧集，下次导入只需比较首尾 10 秒音轨就能沿用长度。
const TEMPLATE_SECONDS = 10
const TEMPLATE_AUDIO = RATE * TEMPLATE_SECONDS
const TEMPLATE_MATCH = 0.92
const TEMPLATE_MAX = 20

function similarity(a, b) {
  const length = Math.min(a.length, b.length, TEMPLATE_AUDIO)
  if (length < RATE * 4) return 0
  let sum = 0
  for (let i = 0; i < length; i++) sum += 1 - Math.abs(a[i] - b[i]) / 255
  return sum / length
}

async function readTemplates(folder) {
  const text = await readFile(path.join(folder, 'templates.json'), 'utf8').catch(() => '')
  try {
    const list = JSON.parse(text)
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

async function writeTemplates(folder, list) {
  await mkdir(folder, { recursive: true })
  const file = path.join(folder, 'templates.json')
  const temp = file + '.' + randomUUID() + '.tmp'
  await writeFile(temp, JSON.stringify(list.slice(0, TEMPLATE_MAX)))
  await rename(temp, file)
}

function matchTemplates(templates, audios) {
  const hint = {}
  for (const kind of ['intro', 'outro']) {
    let best = null
    for (const template of templates) {
      const stored = template[kind]
      if (!stored?.audio) continue
      const ref = new Uint8Array(Buffer.from(stored.audio, 'base64'))
      let hits = 0
      for (const features of audios) {
        const envelope = features.envelope
        if (!envelope.length) continue
        const part =
          kind === 'intro'
            ? envelope.subarray(0, TEMPLATE_AUDIO)
            : envelope.subarray(Math.max(0, envelope.length - TEMPLATE_AUDIO))
        if (similarity(part, ref) >= TEMPLATE_MATCH) hits++
      }
      if (hits >= 2 && (!best || hits > best.hits))
        best = { hits, seconds: Number(stored.seconds) || 0 }
    }
    if (best?.seconds) hint[kind] = best.seconds
  }
  return hint
}

// Feature extraction has its own small pool so a long analysis never blocks the
// merge queue. Tasks are owned by the session cookie like files and jobs.
export function createAnalyzer({ folder, ttl, concurrency = 1 }) {
  const tasks = new Map()
  const pending = []
  let active = 0

  function status(task) {
    return {
      id: task.id,
      status: task.status,
      stage: task.stage,
      percent: task.percent,
      processed: task.processed,
      total: task.total,
      error: task.error || undefined,
      warnings: task.result?.warnings || [],
    }
  }

  function pump() {
    while (active < concurrency) {
      const task = pending.shift()
      if (!task) return
      if (task.status !== 'queued') continue
      active++
      void run(task).finally(() => {
        active--
        pump()
      })
    }
  }

  async function run(task) {
    task.status = 'running'
    task.stage = '准备分析'
    task.touched = Date.now()
    const signal = task.controller.signal
    try {
      const sources = task.sources
      const clips = sources.map((source) => ({
        id: source.id,
        name: source.info.name,
        duration: source.info.duration,
        size: source.size,
      }))
      const options = { ...(task.options || {}) }
      const window = Math.min(EDGE_MAX, Math.max(20, Number(options.edge) || EDGE))
      const workers = Math.max(
        1,
        Math.min(4, Math.ceil((availableParallelism() || 4) / 2), clips.length),
      )
      const ratios = new Array(clips.length).fill(0)
      const progress = (base, span) => {
        const sum = ratios.reduce((a, b) => a + b, 0)
        task.percent = Math.min(base + span, Math.round(base + (sum / clips.length) * span))
      }
      const pool = async (fn) => {
        let next = 0
        await Promise.all(
          Array.from({ length: workers }, async () => {
            for (let i = next++; i < clips.length; i = next++) await fn(i)
          }),
        )
      }
      const finish = (features) => {
        task.stage = '比对片头片尾'
        task.percent = 93
        task.result = detect(
          clips.map((clip, i) => ({ ...clip, features: features[i] })),
          { ...options, edge: window },
        )
      }

      // 阶段一：只提音轨（很便宜），先用它粗定片头片尾的位置。
      task.stage = '正在提取音轨'
      ratios.fill(0)
      const audios = new Array(clips.length)
      await pool(async (i) => {
        audios[i] = await loadAudio(sources[i], folder, {
          signal,
          edge: window,
          onProgress: (ratio) => {
            ratios[i] = ratio
            progress(0, 40)
          },
        })
        task.processed = ratios.filter((value) => value >= 1).length
      })
      if (audios.filter((features) => features.audio).length < 2) {
        // 没有可用音轨时无法先定位，退回整窗提取纯画面校验。
        task.stage = '正在提取画面特征'
        ratios.fill(0)
        const features = new Array(clips.length)
        await pool(async (i) => {
          features[i] = await loadFeatures(sources[i], folder, {
            signal,
            edge: window,
            onProgress: (ratio) => {
              ratios[i] = ratio
              progress(0, 90)
            },
          })
          task.processed = ratios.filter((value) => value >= 1).length
        })
        finish(features)
      } else {
        const templates = await readTemplates(folder)
        const hint = templates.length ? matchTemplates(templates, audios) : {}
        // 阶段一只看音轨：缓存里可能残留预热时的画面范围，必须显式清空。
        const audioOnly = audios.map((features, i) => ({
          ...features,
          head: { start: 0, seconds: 0, hashes: new Uint8Array(0) },
          tail: { start: clips[i].duration, seconds: 0, hashes: new Uint8Array(0) },
        }))
        const probe = detect(clips.map((clip, i) => ({ ...clip, features: audioOnly[i] })), {
          ...options,
          threshold: Math.min(0.99, Math.max(0.92, Number(options.threshold) || 0.82)),
          edge: window,
        })
        // 只解码候选区间附近的画面，通常只有几十秒；确认过模板的剧集范围更小。
        const need = {
          intro: hint.intro ? Math.min(window, Math.max(30, hint.intro + 15)) : 60,
          outro: hint.outro ? Math.min(window, Math.max(30, hint.outro + 15)) : 60,
        }
        for (const item of probe.suggestions) {
          const clip = clips.find((candidate) => candidate.id === item.clipId)
          const size =
            item.kind === 'intro' ? item.end + 25 : (clip?.duration || 0) - item.start + 25
          need[item.kind] = Math.max(need[item.kind], size)
        }
        need.intro = Math.min(window, need.intro)
        need.outro = Math.min(window, need.outro)
        task.stage = '正在校验片头片尾画面'
        ratios.fill(0)
        const videos = new Array(clips.length)
        await pool(async (i) => {
          const intro = await loadVideo(sources[i], folder, 'intro', {
            seconds: need.intro,
            signal,
          })
          ratios[i] = 0.5
          progress(40, 50)
          const outro = await loadVideo(sources[i], folder, 'outro', {
            seconds: need.outro,
            signal,
          })
          videos[i] = { intro, outro }
          ratios[i] = 1
          progress(40, 50)
          task.processed = ratios.filter((value) => value >= 1).length
        })
        finish(
          audios.map((features, i) => ({
            ...features,
            head: videos[i].intro,
            tail: videos[i].outro,
          })),
        )
      }
      task.status = 'done'
      task.stage = task.result.suggestions.length ? '分析完成' : '未发现可去除的片段'
      task.percent = 100
    } catch (error) {
      if (task.controller.signal.aborted) {
        task.status = 'cancelled'
        task.stage = '已取消'
        task.percent = 0
      } else {
        task.status = 'failed'
        task.stage = '分析失败'
        task.error = error.message || '分析失败'
      }
    }
    task.touched = Date.now()
  }

  function cancel(task) {
    if (task.status !== 'queued' && task.status !== 'running') return status(task)
    task.controller.abort(new Error('分析已取消'))
    task.status = 'cancelled'
    task.stage = '已取消'
    task.percent = 0
    task.touched = Date.now()
    const index = pending.indexOf(task)
    if (index >= 0) pending.splice(index, 1)
    return status(task)
  }

  function get(id, owner) {
    const task = tasks.get(id)
    check(task && task.owner === owner, '分析任务已过期，请重新分析', 404)
    task.touched = Date.now()
    return task
  }

  return {
    submit(sources, options, owner) {
      const task = {
        id: randomUUID(),
        owner,
        sources,
        options,
        status: 'queued',
        stage: '等待分析',
        percent: 0,
        processed: 0,
        total: sources.length,
        error: '',
        result: null,
        controller: new AbortController(),
        touched: Date.now(),
      }
      tasks.set(task.id, task)
      pending.push(task)
      pump()
      return status(task)
    },
    status(id, owner) {
      return status(get(id, owner))
    },
    result(id, owner) {
      const task = get(id, owner)
      check(
        task.status === 'done' && task.result,
        task.status === 'failed' ? task.error : '分析尚未完成，请稍候',
        409,
      )
      return task.result
    },
    cancel(id, owner) {
      return cancel(get(id, owner))
    },
    // 用户确认应用后记住这次的长度，下次同剧集可以直接缩小分析范围。
    async apply(id, owner) {
      const task = get(id, owner)
      check(task.status === 'done' && task.result, '分析尚未完成，请稍候', 409)
      const window = Math.min(EDGE_MAX, Math.max(20, Number(task.options?.edge) || EDGE))
      const list = await readTemplates(folder)
      for (const kind of ['intro', 'outro']) {
        const items = task.result.suggestions.filter((item) => item.kind === kind)
        if (!items.length) continue
        const lengths = items.map((item) => item.end - item.start).sort((a, b) => a - b)
        const seconds = Math.round(lengths[Math.floor(lengths.length / 2)] * 10) / 10
        const source = task.sources.find((candidate) => candidate.id === items[0].clipId)
        if (!source) continue
        const features = await loadAudio(source, folder, { edge: window })
        const envelope = features.envelope
        const part =
          kind === 'intro'
            ? envelope.subarray(0, TEMPLATE_AUDIO)
            : envelope.subarray(Math.max(0, envelope.length - TEMPLATE_AUDIO))
        if (part.length < RATE * 4) continue
        for (let i = list.length - 1; i >= 0; i--) {
          const old = list[i][kind]?.audio
          if (!old) continue
          const oldBytes = new Uint8Array(Buffer.from(old, 'base64'))
          if (similarity(oldBytes, part) >= 0.96) list.splice(i, 1)
        }
        list.unshift({
          [kind]: { seconds, audio: Buffer.from(part).toString('base64') },
          updated: Date.now(),
        })
      }
      await writeTemplates(folder, list)
      return { templates: list.length }
    },
    abortFile(fileId) {
      for (const task of tasks.values())
        if (task.sources.some((source) => source.id === fileId)) cancel(task)
    },
    sweep() {
      const cutoff = Date.now() - ttl
      for (const [id, task] of tasks) {
        if (task.status === 'queued' || task.status === 'running') continue
        if (task.touched < cutoff) tasks.delete(id)
      }
    },
  }
}
