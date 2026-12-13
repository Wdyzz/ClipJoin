<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { Sparkles, X, Play, RotateCcw, Scissors } from 'lucide-vue-next'
import {
  api,
  bytes,
  clock,
  type AnalyzeState,
  type Clip,
  type SmartCutResult,
  type SmartCutSuggestion,
} from './api'

const props = defineProps<{ clips: Clip[] }>()
const emit = defineEmits<{ close: []; apply: [list: SmartCutSuggestion[]] }>()

const KEY = 'clipjoin.analyze'
const dialog = ref<HTMLDialogElement>()
const comparePanel = ref<HTMLElement>()
const stage = ref<'options' | 'running' | 'result' | 'failed'>('options')
const task = ref<AnalyzeState>()
const result = ref<SmartCutResult>()
const error = ref('')
const advanced = ref(false)
const chosen = ref(new Set<string>())
const active = ref('')
const left = ref<HTMLVideoElement>()
const right = ref<HTMLVideoElement>()
const progress = ref(0)
const preview = ref<{
  id: string
  name: string
  duration: number
  cuts: { start: number; end: number }[]
}>()
let timer: number | undefined

const options = ref({
  intro: true,
  outro: true,
  keepFirstIntro: true,
  keepLastOutro: true,
  minLength: 5,
  threshold: 0.82,
})
// 只解码首尾这段时间；片头片尾不会超过所选范围，范围越小分析越快。
const ranges = [
  { value: 60, label: '1 分钟' },
  { value: 120, label: '2 分钟' },
  { value: 180, label: '3 分钟' },
]
const range = ref(180)
const custom = ref(60)
const edgeSeconds = computed(() => {
  const value = range.value || Number(custom.value)
  return Math.min(300, Math.max(20, Number.isFinite(value) ? value : 180))
})
const running = computed(() => stage.value === 'running')
const canStart = computed(
  () =>
    props.clips.length >= 2 &&
    (options.value.intro || options.value.outro) &&
    edgeSeconds.value >= options.value.minLength,
)
const key = (item?: SmartCutSuggestion) => (item ? item.clipId + ':' + item.kind : '')
const selected = computed(
  () => result.value?.suggestions.filter((item) => chosen.value.has(key(item))) || [],
)
const rows = computed(() => {
  const value = result.value
  if (!value) return []
  const found = new Map<string, { intro?: SmartCutSuggestion; outro?: SmartCutSuggestion }>()
  for (const item of value.suggestions) {
    const row = found.get(item.clipId) || {}
    row[item.kind] = item
    found.set(item.clipId, row)
  }
  return value.clips.map((clip, index) => {
    const row = found.get(clip.id) || {}
    return {
      clip,
      index,
      intro: row.intro,
      outro: row.outro,
      keep:
        clip.duration -
        (row.intro ? row.intro.end - row.intro.start : 0) -
        (row.outro ? row.outro.end - row.outro.start : 0),
    }
  })
})
const summary = computed(() => {
  let saved = 0
  let size = 0
  for (const item of selected.value) {
    const clip = result.value?.clips.find((c) => c.id === item.clipId)
    const length = item.end - item.start
    saved += length
    const source = props.clips.find((c) => c.id === item.clipId)
    if (clip && source && clip.duration > 0) size += (source.size / clip.duration) * length
  }
  return { saved, size }
})
// 对比面板：左为完整原片，右为跳过红色区段后的成片顺序。
const source = computed(() => (preview.value ? '/api/files/' + preview.value.id + '/preview' : ''))
const cuts = computed(() => [...(preview.value?.cuts || [])].sort((a, b) => a.start - b.start))
const keep = computed(() => {
  const value = preview.value
  if (!value) return []
  const out: { start: number; end: number }[] = []
  let at = 0
  for (const cut of cuts.value) {
    if (cut.start > at + 0.05) out.push({ start: at, end: cut.start })
    at = Math.max(at, cut.end)
  }
  if (at < value.duration - 0.05) out.push({ start: at, end: value.duration })
  return out
})
const keepStart = computed(() => keep.value[0]?.start ?? 0)
const keepEnd = computed(() => keep.value.at(-1)?.end ?? preview.value?.duration ?? 0)
const removedSeconds = computed(
  () => cuts.value.reduce((sum, cut) => sum + (cut.end - cut.start), 0),
)
const keptSeconds = computed(() =>
  preview.value ? Math.max(0, preview.value.duration - removedSeconds.value) : 0,
)

function short(seconds: number) {
  if (seconds < 1) return '0 秒'
  if (seconds < 60) return (Math.round(seconds * 10) / 10).toFixed(seconds % 1 ? 1 : 0) + ' 秒'
  return Math.floor(seconds / 60) + ' 分 ' + Math.round(seconds % 60) + ' 秒'
}
function pieces(row: (typeof rows.value)[number]) {
  const list: { kind: string; from: number; to: number }[] = []
  let at = 0
  for (const item of [row.intro, row.outro]) {
    if (!item) continue
    if (item.start > at + 0.05) list.push({ kind: 'keep', from: at, to: item.start })
    list.push({ kind: item.kind, from: item.start, to: item.end })
    at = Math.max(at, item.end)
  }
  if (at < row.clip.duration - 0.05) list.push({ kind: 'keep', from: at, to: row.clip.duration })
  return list
}
function badge(row: (typeof rows.value)[number]) {
  const list = [row.intro, row.outro].filter(Boolean) as SmartCutSuggestion[]
  if (!list.length) return { text: '无重复', tone: 'none' }
  const best = Math.min(...list.map((item) => item.confidence))
  return best >= 0.8
    ? { text: '高置信 ' + Math.round(best * 100) + '%', tone: 'high' }
    : { text: '待确认 ' + Math.round(best * 100) + '%', tone: 'low' }
}
function toggle(item?: SmartCutSuggestion) {
  if (!item) return
  const next = new Set(chosen.value)
  const id = key(item)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  chosen.value = next
}
// 自动识别只切“与其他集完全一致”的部分，片头后半段若因集数画面不同没被识别，
// 可以按 0.5 秒手动微调去除范围，再应用。
function adjust(item: SmartCutSuggestion | undefined, seconds: number) {
  const clip = result.value?.clips.find((value) => value.id === item?.clipId)
  if (!item || !clip) return
  if (item.kind === 'intro') {
    item.end =
      Math.round(
        Math.max(item.start + 0.5, Math.min(clip.duration - 1, item.end + seconds)) * 10,
      ) / 10
  } else {
    item.start =
      Math.round(Math.max(0, Math.min(item.end - 0.5, item.start - seconds)) * 10) / 10
  }
  item.note = '已手动微调'
  if (!chosen.value.has(key(item))) toggle(item)
  if (preview.value?.id === item.clipId)
    preview.value.cuts = (result.value?.suggestions || [])
      .filter((value) => value.clipId === item.clipId)
      .map((value) => ({ start: value.start, end: value.end }))
}
function zone(cut: { start: number; end: number }) {
  const duration = preview.value?.duration || 1
  return {
    left: (cut.start / duration) * 100 + '%',
    width: ((cut.end - cut.start) / duration) * 100 + '%',
  }
}
function compare(row: (typeof rows.value)[number]) {
  const list = [row.intro, row.outro].filter(Boolean) as SmartCutSuggestion[]
  if (!list.length) return
  preview.value = {
    id: row.clip.id,
    name: row.clip.name,
    duration: row.clip.duration,
    cuts: list.map((item) => ({ start: item.start, end: item.end })),
  }
  progress.value = 0
  void nextTick(() => comparePanel.value?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }))
}
function timeOf(element?: HTMLVideoElement) {
  return element?.currentTime || 0
}
function seekLeft() {
  const element = left.value
  if (!element || !preview.value) return
  element.currentTime = Math.max(0, (cuts.value[0]?.start ?? 0) - 3)
  progress.value = element.currentTime / preview.value.duration
}
function seekKept() {
  const element = right.value
  if (!element || !preview.value) return
  element.currentTime = keepStart.value
}
function onLeftTime() {
  if (!preview.value || !left.value) return
  progress.value = left.value.currentTime / preview.value.duration
}
function onKeptTime() {
  const element = right.value
  if (!element || !keep.value.length) return
  const time = element.currentTime
  const inside = keep.value.find((part) => time >= part.start - 0.08 && time <= part.end + 0.08)
  if (inside) {
    if (time >= inside.end - 0.08) {
      const next = keep.value[keep.value.indexOf(inside) + 1]
      if (next) element.currentTime = next.start + 0.04
      else element.pause()
    }
    return
  }
  // 用户把进度拖进了被去除的区段：自动跳到下一个保留片段。
  const next = keep.value.find((part) => part.start > time)
  if (next) element.currentTime = next.start + 0.04
  else element.pause()
}
function pauseOther(side: 'left' | 'right') {
  const other = side === 'left' ? right.value : left.value
  other?.pause()
}
function seekTrack(event: MouseEvent) {
  const element = left.value
  const track = event.currentTarget as HTMLElement
  if (!element || !preview.value || !track) return
  const box = track.getBoundingClientRect()
  const ratio = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width))
  element.currentTime = ratio * preview.value.duration
  progress.value = ratio
}
function jumpToCut() {
  const element = left.value
  if (!element || !cuts.value.length) return
  element.currentTime = Math.max(0, cuts.value[0].start - 1)
}
function replayKept() {
  const element = right.value
  if (!element) return
  element.currentTime = keepStart.value
  element.play().catch(() => {})
}
function close() {
  if (!running.value) sessionStorage.removeItem(KEY)
  emit('close')
}
function reset() {
  clearTimeout(timer)
  active.value = ''
  sessionStorage.removeItem(KEY)
  stage.value = 'options'
  task.value = undefined
  result.value = undefined
  error.value = ''
  preview.value = undefined
}
async function start() {
  if (!canStart.value) return
  error.value = ''
  stage.value = 'running'
  task.value = undefined
  result.value = undefined
  chosen.value = new Set()
  preview.value = undefined
  try {
    const state = await api<AnalyzeState>('analyze', {
      ids: props.clips.map((clip) => clip.id),
      options: { ...options.value, edge: edgeSeconds.value },
    })
    active.value = state.id
    task.value = state
    sessionStorage.setItem(KEY, state.id)
    void poll(state.id)
  } catch (e) {
    error.value = (e as Error).message
    stage.value = 'failed'
  }
}
async function cancel() {
  const id = active.value
  active.value = ''
  clearTimeout(timer)
  sessionStorage.removeItem(KEY)
  if (id) await api('analyze/' + id + '/cancel', {}).catch(() => {})
  stage.value = 'options'
}
async function poll(id: string) {
  clearTimeout(timer)
  try {
    const state = await api<AnalyzeState>('analyze/' + id)
    if (active.value !== id) return
    task.value = state
    if (state.status === 'done') {
      result.value = await api<SmartCutResult>('analyze/' + id + '/result')
      chosen.value = new Set(
        result.value.suggestions.filter((item) => item.confidence >= 0.8).map(key),
      )
      stage.value = 'result'
      active.value = ''
      sessionStorage.removeItem(KEY)
      return
    }
    if (state.status === 'failed' || state.status === 'cancelled') {
      error.value =
        state.error || (state.status === 'cancelled' ? '分析已取消' : '分析失败，请重试')
      stage.value = state.status === 'cancelled' ? 'options' : 'failed'
      active.value = ''
      sessionStorage.removeItem(KEY)
      return
    }
    timer = window.setTimeout(() => void poll(id), 600)
  } catch (e) {
    if (active.value !== id) return
    error.value = (e as Error).message
    stage.value = 'failed'
    active.value = ''
    sessionStorage.removeItem(KEY)
  }
}
function apply() {
  if (!selected.value.length) return
  emit('apply', selected.value)
  // 记住这次确认的长度，下次同剧集可以缩小分析范围。
  if (active.value) void api('analyze/' + active.value + '/apply', {}).catch(() => {})
}
function resume() {
  const saved = sessionStorage.getItem(KEY)
  if (!saved) return
  active.value = saved
  stage.value = 'running'
  void poll(saved)
}

onMounted(() => {
  dialog.value?.showModal()
  resume()
})
onBeforeUnmount(() => {
  clearTimeout(timer)
  dialog.value?.close()
})
</script>

<template>
  <dialog class="smart" ref="dialog" aria-label="智能去片头片尾" @cancel.prevent="close">
    <header>
      <h2><Sparkles />智能去片头片尾</h2>
      <button class="sc-close" @click="close" aria-label="关闭"><X /></button>
    </header>
    <div class="sc-body">
      <section v-if="stage === 'options'" class="sc-panel">
        <p class="sc-lead">
          自动比对 {{ clips.length }} 集视频，找出重复的片头与片尾。结果只作为建议，应用后仍可在剪辑窗口逐段确认。
        </p>
        <div class="sc-options">
          <label class="sc-option">
            <input v-model="options.intro" type="checkbox" />
            <span>自动识别重复片头</span>
          </label>
          <label class="sc-option">
            <input v-model="options.outro" type="checkbox" />
            <span>自动识别重复片尾</span>
          </label>
          <label class="sc-option">
            <input v-model="options.keepFirstIntro" type="checkbox" />
            <span>保留第一集片头</span>
          </label>
          <label class="sc-option">
            <input v-model="options.keepLastOutro" type="checkbox" />
            <span>保留最后一集片尾</span>
          </label>
        </div>
        <div class="sc-range">
          <span class="sc-range-label">分析范围</span>
          <div class="sc-seg">
            <button
              v-for="item in ranges"
              :key="item.value"
              type="button"
              :class="{ on: range === item.value }"
              @click="range = item.value"
            >
              {{ item.label }}
            </button>
            <button type="button" :class="{ on: range === 0 }" @click="range = 0">自定义</button>
          </div>
          <label v-if="range === 0" class="sc-custom">
            <input v-model.number="custom" type="number" min="20" max="300" step="10" />
            秒
          </label>
          <small>只解码首尾这段时间，片头片尾不会超过所选范围，越短越快</small>
        </div>
        <button class="sc-link" @click="advanced = !advanced">
          {{ advanced ? '收起高级设置' : '高级设置' }}
        </button>
        <div v-if="advanced" class="sc-advanced">
          <label>
            最小识别长度
            <input v-model.number="options.minLength" type="number" min="2" max="300" step="1" />
            秒
          </label>
          <label>
            相似度阈值
            <input
              v-model.number="options.threshold"
              type="number"
              min="0.5"
              max="0.99"
              step="0.01"
            />
          </label>
        </div>
        <p v-if="!canStart" class="sc-note">至少需要 2 个视频，并勾选片头或片尾识别。</p>
        <p v-if="error" class="sc-note warn">{{ error }}</p>
      </section>

      <section v-else-if="stage === 'running'" class="sc-panel">
        <div class="sc-progress"><span :style="{ width: (task?.percent || 0) + '%' }"></span></div>
        <p class="sc-stage">{{ task?.stage || '正在准备分析' }} · {{ task?.percent || 0 }}%</p>
        <p class="sc-note">正在读取音轨包络与关键画面，集数较多时需要一些时间。可随时取消。</p>
      </section>

      <section v-else-if="stage === 'result'" class="sc-panel">
        <section v-if="preview" class="sc-compare" ref="comparePanel">
          <div class="sc-compare-head">
            <b :title="preview.name">{{ preview.name }}</b>
            <span class="sc-compare-note">红色区段为建议去除，右侧播放去除后的效果</span>
            <button class="sc-link" @click="preview = undefined"><X />关闭对比</button>
          </div>
          <div class="sc-compare-grid">
            <figure>
              <figcaption>
                <span class="sc-dot original">原视频</span>
                <em>{{ clock(preview.duration) }}</em>
              </figcaption>
              <video
                ref="left"
                :key="preview.id + '-left'"
                :src="source"
                controls
                playsinline
                preload="metadata"
                @loadedmetadata="seekLeft"
                @timeupdate="onLeftTime"
                @play="pauseOther('left')"
              ></video>
              <div class="sc-track" @click="seekTrack" title="点击跳转">
                <span
                  v-for="(cut, i) in cuts"
                  :key="i"
                  class="sc-zone"
                  :style="zone(cut)"
                  :title="'去除 ' + short(cut.end - cut.start)"
                ></span>
                <i class="sc-needle" :style="{ left: progress * 100 + '%' }"></i>
              </div>
              <div class="sc-legend">
                <span><i class="sc-swatch removed"></i>红色 = 建议去除 {{ short(removedSeconds) }}</span>
                <button class="sc-link" @click="jumpToCut"><Scissors />跳到去除处</button>
              </div>
            </figure>
            <figure v-if="keep.length">
              <figcaption>
                <span class="sc-dot kept">去除后</span>
                <em>保留 {{ short(keptSeconds) }}</em>
              </figcaption>
              <video
                ref="right"
                :key="preview.id + '-right'"
                :src="source"
                controls
                playsinline
                preload="metadata"
                @loadedmetadata="seekKept"
                @timeupdate="onKeptTime"
                @play="pauseOther('right')"
              ></video>
              <div class="sc-after">
                <span v-for="(part, i) in keep" :key="i" class="sc-after-part">
                  {{ clock(part.start) }} – {{ clock(part.end) }}
                </span>
              </div>
              <div class="sc-legend">
                <span>自动跳过红色区段，可拖动进度查看</span>
                <button class="sc-link" @click="replayKept"><RotateCcw />重播保留部分</button>
              </div>
            </figure>
            <div v-else class="sc-empty-keep">
              去除后没有剩余正片，这份建议不可信，请调整最小识别长度或相似度阈值后重新分析。
            </div>
          </div>
        </section>

        <div v-if="result?.suggestions.length" class="sc-rows">
          <article v-for="row in rows" :key="row.clip.id" class="sc-row">
            <div class="sc-line">
              <span class="sc-index">{{ row.index + 1 }}</span>
              <b :title="row.clip.name">{{ row.clip.name }}</b>
              <span class="sc-badge" :class="badge(row).tone">{{ badge(row).text }}</span>
            </div>
            <div class="sc-bar">
              <span
                v-for="(piece, i) in pieces(row)"
                :key="i"
                class="sc-piece"
                :class="piece.kind"
                :style="{ flexGrow: Math.max(0.4, piece.to - piece.from) }"
                :title="
                  piece.kind === 'keep'
                    ? '保留 ' + short(piece.to - piece.from)
                    : (piece.kind === 'intro' ? '片头 ' : '片尾 ') + short(piece.to - piece.from)
                "
              >
                <template v-if="piece.kind !== 'keep' && piece.to - piece.from > row.clip.duration / 12">
                  {{ piece.kind === 'intro' ? '片头' : '片尾' }}
                </template>
              </span>
            </div>
            <div class="sc-actions">
              <label v-if="row.intro" class="sc-pick" :class="{ low: row.intro.confidence < 0.8 }">
                <input
                  type="checkbox"
                  :checked="row.intro ? chosen.has(key(row.intro)) : false"
                  @change="toggle(row.intro)"
                />
                去除片头 {{ short(row.intro.end - row.intro.start) }}
                <em v-if="row.intro.note">{{ row.intro.note }}</em>
              </label>
              <span v-if="row.intro" class="sc-adjust">
                <button title="少去除 0.5 秒" @click="adjust(row.intro, -0.5)">−</button>
                <button title="多去除 0.5 秒" @click="adjust(row.intro, 0.5)">+</button>
              </span>
              <label v-if="row.outro" class="sc-pick" :class="{ low: row.outro.confidence < 0.8 }">
                <input
                  type="checkbox"
                  :checked="row.outro ? chosen.has(key(row.outro)) : false"
                  @change="toggle(row.outro)"
                />
                去除片尾 {{ short(row.outro.end - row.outro.start) }}
                <em v-if="row.outro.note">{{ row.outro.note }}</em>
              </label>
              <span v-if="row.outro" class="sc-adjust">
                <button title="少去除 0.5 秒" @click="adjust(row.outro, -0.5)">−</button>
                <button title="多去除 0.5 秒" @click="adjust(row.outro, 0.5)">+</button>
              </span>
              <span v-if="!row.intro && !row.outro" class="sc-empty">未发现重复片段</span>
              <span class="sc-keep">保留 {{ short(row.keep) }}</span>
              <button v-if="row.intro || row.outro" class="sc-link" @click="compare(row)">
                <Play />查看对比
              </button>
            </div>
          </article>
        </div>
        <p v-else class="sc-note">未发现足够一致的重复片头片尾，可调整最小识别长度或相似度阈值后重试。</p>
        <p v-for="warning in result?.warnings" :key="warning" class="sc-note">{{ warning }}</p>
      </section>

      <section v-else class="sc-panel">
        <p class="sc-note warn">{{ error || '分析失败，请重试' }}</p>
      </section>
    </div>
    <footer>
      <div class="sc-total">
        <template v-if="stage === 'result' && result">
          发现 {{ result.summary.introCount }} 处片头、{{ result.summary.outroCount }} 处片尾 ·
          已选 {{ selected.length }} 段 · 预计节省 {{ clock(summary.saved) }}
          <span v-if="summary.size"> · 约 {{ bytes(summary.size) }}</span>
        </template>
        <template v-else-if="stage === 'running'">分析进行中，请保持本页打开</template>
        <template v-else>只建议，不自动删除</template>
      </div>
      <div class="sc-tools">
        <button v-if="stage === 'running'" @click="cancel">取消分析</button>
        <button v-else-if="stage === 'result'" @click="close">保留全部</button>
        <button v-else-if="stage === 'failed'" @click="reset">返回设置</button>
        <button v-else @click="close">取消</button>
        <button v-if="stage === 'options'" class="primary" :disabled="!canStart" @click="start">
          <Sparkles />开始分析
        </button>
        <button v-else-if="stage === 'result'" class="primary" :disabled="!selected.length" @click="apply">
          应用建议
        </button>
        <button v-else-if="stage === 'failed'" class="primary" @click="start">重新分析</button>
      </div>
    </footer>
  </dialog>
</template>
<style scoped>
.smart {
  width: min(980px, 96vw);
  max-width: none;
  max-height: 92dvh;
  overflow: auto;
  border: 0;
  border-radius: 18px;
  padding: 0;
  color: var(--ink);
  background: #fff;
  box-shadow: 0 24px 90px #12172a4d;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.smart::backdrop {
  background: #121d3e80;
  backdrop-filter: blur(3px);
}
header,
footer,
.sc-tools,
.sc-line,
.sc-actions,
.sc-badge,
.sc-pick,
.sc-compare-head,
figcaption,
.sc-legend,
.sc-after {
  display: flex;
  align-items: center;
}
header,
footer,
.sc-compare-head,
figcaption,
.sc-legend {
  justify-content: space-between;
}
header {
  padding: 16px 22px;
  border-bottom: 1px solid var(--line);
}
header h2 {
  display: flex;
  align-items: center;
  gap: 9px;
  font-size: 16px;
}
header h2 svg {
  color: var(--accent);
}
.sc-close svg {
  width: 20px;
  height: 20px;
}
.sc-body {
  padding: 18px 22px;
}
.sc-panel {
  display: grid;
  gap: 14px;
}
.sc-lead {
  color: #4e5b72;
  line-height: 1.7;
}
.sc-options {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 10px;
}
.sc-option {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 11px 13px;
  border: 1px solid var(--line);
  border-radius: 10px;
  cursor: pointer;
  background: #fbfcff;
}
.sc-option input,
.sc-pick input {
  width: 17px;
  height: 17px;
  margin: 0;
  accent-color: var(--accent);
  cursor: pointer;
}
.sc-advanced {
  display: flex;
  flex-wrap: wrap;
  gap: 18px;
  padding: 12px 14px;
  border-radius: 10px;
  background: #f6f7fb;
}
.sc-range {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 10px 13px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: #fbfcff;
}
.sc-range-label {
  color: #4e5b72;
}
.sc-seg {
  display: flex;
  gap: 3px;
  padding: 3px;
  border-radius: 8px;
  background: #eef1f8;
}
.sc-seg button {
  padding: 5px 11px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #56627a;
  font-size: 12px;
  cursor: pointer;
}
.sc-seg button.on {
  background: #fff;
  color: var(--accent);
  box-shadow: 0 1px 3px rgba(30, 40, 70, 0.12);
}
.sc-custom {
  display: flex;
  align-items: center;
  gap: 6px;
  color: #55627a;
}
.sc-custom input {
  width: 76px;
  height: 30px;
  padding: 0 8px;
  border: 1px solid #dce1eb;
  border-radius: 7px;
  background: #fff;
  color: var(--ink);
}
.sc-range small {
  flex-basis: 100%;
  margin-top: -2px;
  color: #7b8699;
  font-size: 11px;
}
.sc-advanced label {
  display: flex;
  align-items: center;
  gap: 8px;
  color: #55627a;
}
.sc-advanced input {
  width: 86px;
  height: 34px;
  padding: 0 10px;
  border: 1px solid #dce1eb;
  border-radius: 8px;
  background: #fff;
  color: var(--ink);
}
.sc-link {
  color: var(--accent);
  font-size: 13px;
  gap: 5px;
}
.sc-progress {
  height: 8px;
  border-radius: 999px;
  background: #eceefb;
  overflow: hidden;
}
.sc-progress span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--accent);
  transition: width 0.4s;
}
.sc-stage {
  font-weight: 600;
}
.sc-note {
  padding: 11px 13px;
  border-radius: 9px;
  background: #f3f5ff;
  color: #58669a;
  line-height: 1.6;
}
.sc-note.warn {
  background: #fff7e8;
  color: #986014;
}
.sc-rows {
  display: grid;
  gap: 9px;
}
.sc-row {
  display: grid;
  grid-template-columns: 1fr;
  gap: 9px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
}
.sc-line {
  gap: 10px;
}
.sc-line b {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}
.sc-index {
  color: #9aa4b8;
  min-width: 18px;
}
.sc-badge {
  margin-left: auto;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 12px;
  white-space: nowrap;
}
.sc-badge.high {
  color: #147953;
  background: #e8f7f0;
}
.sc-badge.low {
  color: #986014;
  background: #fff3dd;
}
.sc-badge.none {
  color: #7b8598;
  background: #f1f3f8;
}
.sc-bar {
  display: flex;
  gap: 2px;
  height: 26px;
  border-radius: 7px;
  overflow: hidden;
  background: #eef1f8;
}
.sc-piece {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 4px;
  font-size: 11px;
  color: #fff;
  overflow: hidden;
  transition: flex-grow 0.2s;
}
.sc-piece.keep {
  background: #dfe4f0;
}
.sc-piece.intro {
  background: #ff8f6b;
}
.sc-piece.outro {
  background: #8f8bef;
}
.sc-actions {
  flex-wrap: wrap;
  gap: 14px;
}
.sc-pick {
  gap: 7px;
  color: #3d4a63;
  cursor: pointer;
}
.sc-pick.low {
  color: #986014;
}
.sc-adjust {
  display: inline-flex;
  gap: 4px;
  align-items: center;
}
.sc-adjust button {
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid #dfe4ee;
  border-radius: 7px;
  background: #fff;
  color: #55627a;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s;
}
.sc-adjust button:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.sc-pick em {
  font-style: normal;
  font-size: 12px;
  color: #a07a34;
}
.sc-empty {
  color: #8b95a9;
}
.sc-keep {
  color: #7b8598;
}
.sc-actions .sc-link {
  margin-left: auto;
}
.sc-compare {
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 12px 14px;
  background: #fbfcff;
  display: grid;
  gap: 10px;
}
.sc-compare-head {
  gap: 12px;
}
.sc-compare-head b {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-compare-note {
  color: #7b8598;
  font-size: 12px;
  margin-left: auto;
}
.sc-compare-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}
.sc-compare-grid figure {
  margin: 0;
  display: grid;
  gap: 8px;
  min-width: 0;
}
figcaption {
  gap: 8px;
}
figcaption em {
  font-style: normal;
  color: #7b8598;
  font-size: 12px;
}
.sc-dot {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  color: #3d4a63;
}
.sc-dot::before {
  content: '';
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #b9c1d2;
}
.sc-dot.original::before {
  background: #5653e9;
}
.sc-dot.kept::before {
  background: #16a879;
}
.sc-compare-grid video {
  display: block;
  width: 100%;
  aspect-ratio: 16 / 9;
  background: #0d1220;
  border-radius: 8px;
}
.sc-track {
  position: relative;
  height: 12px;
  border-radius: 6px;
  background: #e4e8f2;
  overflow: hidden;
  cursor: pointer;
}
.sc-zone {
  position: absolute;
  top: 0;
  bottom: 0;
  background: #ef5350;
  opacity: 0.85;
}
.sc-zone:hover {
  opacity: 1;
}
.sc-needle {
  position: absolute;
  top: -2px;
  bottom: -2px;
  width: 2px;
  background: #192238;
  transform: translateX(-1px);
}
.sc-legend {
  font-size: 12px;
  color: #7b8598;
  gap: 10px;
  line-height: 1.5;
}
.sc-swatch {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 3px;
  margin-right: 5px;
  vertical-align: -1px;
}
.sc-swatch.removed {
  background: #ef5350;
}
.sc-empty-keep {
  display: grid;
  place-items: center;
  min-height: 200px;
  padding: 18px;
  border-radius: 8px;
  background: #fff7e8;
  color: #986014;
  line-height: 1.7;
  text-align: center;
}
.sc-after {
  flex-wrap: wrap;
  gap: 6px;
}
.sc-after-part {
  padding: 2px 8px;
  border-radius: 999px;
  background: #e8f7f0;
  color: #147953;
  font-size: 12px;
}
.sc-total {
  color: #66738a;
}
.sc-tools {
  gap: 10px;
}
footer {
  gap: 12px;
  padding: 14px 22px;
  border-top: 1px solid var(--line);
  position: sticky;
  bottom: 0;
  background: #fff;
}
@media (max-width: 720px) {
  .sc-body {
    padding: 16px;
  }
  header,
  footer {
    padding: 12px 16px;
  }
  .sc-compare-grid {
    grid-template-columns: 1fr;
  }
  footer {
    flex-direction: column;
    align-items: stretch;
  }
  .sc-tools {
    justify-content: flex-end;
  }
}
</style>
