<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import {
  Eraser,
  X,
  Trash2,
  Play,
  Pause,
  ScanLine,
  Pin,
  MoveRight,
  Copy,
  Save,
  RotateCcw,
  Check,
  LoaderCircle,
  ArrowLeft,
  MousePointer2,
  Film,
  StepBack,
  StepForward,
  ChevronRight,
} from 'lucide-vue-next'
import MediaPreview from './MediaPreview.vue'
import type { Clip } from './api'
import { stamp } from './timeline'
import { clamp, clone, currentMarks, validate, type Mark, type MarkMap } from './watermark'

const props = defineProps<{ clips: Clip[]; initial: string; marks: MarkMap }>()
const emit = defineEmits<{ close: []; apply: [marks: MarkMap] }>()
const dialog = ref<HTMLDialogElement>()
const draft = ref<MarkMap>(clone(currentMarks(props.clips, props.marks)))
const active = ref(props.initial),
  index = ref(0)
const clip = computed(() => props.clips.find((c) => c.id === active.value)!)
const list = computed(() => draft.value[active.value] || [])
const region = computed(() => list.value[index.value])
const modes = [
  { id: 'fixed', title: '固定', icon: Pin },
  { id: 'track', title: '自动跟踪', icon: ScanLine },
  { id: 'linear', title: '直线移动', icon: MoveRight },
] as const
const mode = ref<Mark['mode']>('fixed')
const masks = [
  ['box', '整框填补'],
  ['ai', 'AI 多帧修复 · ProPainter'],
  ['light', '亮色文字'],
  ['dark', '暗色文字'],
]
const gpu = ref<{ name: string; free: number; total: number } | null>()
const aiActive = computed(() => list.value.some((r) => r.mask === 'ai'))
const aiRequired = computed(() => Object.values(draft.value).some((rs) => rs.some((r) => r.mask === 'ai')))
watch(
  aiRequired,
  async (required) => {
    if (!required || gpu.value) return
    gpu.value = undefined
    try {
      const res = await fetch('/api/watermark-ai', { headers: { 'X-ClipJoin': '1' } })
      gpu.value = res.ok ? ((await res.json()).gpu ?? null) : null
    } catch {
      gpu.value = null
    }
  },
  { immediate: true },
)
const color = ['#9188ff', '#23d5c3', '#ffb13c', '#ff7198', '#77b8ff', '#e599ed', '#d6eb58', '#6ade90']
const cursor = ref(0)
const request = ref({ time: 0, play: false })
const playing = computed(() => request.value.play)
const board = ref<HTMLElement>()
const message = ref('')
const templateName = ref('')
const showTemplates = ref(false)
const templateKey = 'clipjoin.watermark.templates.v1'
type Template = { name: string; regions: Mark[] }
const templates = ref<Template[]>([])
const progress = ref(false)
const previewURL = ref('')
const player = ref<HTMLVideoElement>()
const replay = ref(0),
  duration = ref(0),
  paused = ref(false)
function replayToggle() {
  const video = player.value
  if (!video) return
  if (video.paused) void video.play()
  else video.pause()
}
function replaySeek(e: Event) {
  if (!player.value) return
  player.value.pause()
  player.value.currentTime = Number((e.target as HTMLInputElement).value)
}
const stats = ref<{ hits: number; frames: number }[]>([])
const view = ref('both')
const history = ref<MarkMap[]>([])
const endPoint = ref(false)
const invalid = computed(() => {
  if (aiRequired.value && !gpu.value)
    return gpu.value === undefined
      ? '正在检测 AI 模型与显卡…'
      : 'AI 组件未就绪，请运行 install-ai.cmd 并检查 NVIDIA 驱动，或改用整框填补。'
  for (const c of props.clips) {
    const marks = draft.value[c.id] || []
    for (let i = 0; i < marks.length; i++) {
      const error = validate(marks[i], c)
      if (error) return c.name + ' · 区域 ' + (i + 1) + ' · ' + error
    }
  }
  return ''
})
const total = computed(() => Object.values(draft.value).filter((v) => v.length).length)
let controller: AbortController | undefined
function previewClose() {
  controller?.abort()
  controller = undefined
  progress.value = false
  if (previewURL.value) URL.revokeObjectURL(previewURL.value)
  previewURL.value = ''
}
function seek(time: number, play = false) {
  cursor.value = clamp(time, 0, Math.max(0, clip.value.duration - 0.001))
  request.value = { time: cursor.value, play }
}
function toggle() {
  seek(!playing.value && cursor.value >= clip.value.duration - 0.01 ? 0 : cursor.value, !playing.value)
}
function select(i: number, follow = true) {
  index.value = i
  endPoint.value = false
  message.value = ''
  const m = region.value
  if (m) {
    mode.value = m.mode
    if (follow) seek(m.mode === 'track' ? m.sample : m.start)
  }
}
function switchClip(id: string) {
  previewClose()
  active.value = id
  seek(0)
  select(0)
}
function record() {
  history.value.push(clone(draft.value))
  if (history.value.length > 30) history.value.shift()
  message.value = ''
}
function undo() {
  const prev = history.value.pop()
  if (!prev) return
  draft.value = prev
  select(Math.max(0, Math.min(index.value, list.value.length - 1)))
}
function remove(i: number) {
  record()
  list.value.splice(i, 1)
  select(Math.max(0, Math.min(index.value, list.value.length - 1)), false)
}
function applyMode(value: Mark['mode']) {
  mode.value = value
  endPoint.value = false
  const m = region.value
  if (m && m.mode !== value) {
    record()
    m.mode = value
    if (value === 'track') m.sample = cursor.value
    if (value === 'linear') {
      m.tx = m.x
      m.ty = m.y
    }
  }
}
function endpoint(end: boolean) {
  endPoint.value = end
  seek(end ? (region.value.end ?? clip.value.duration) - 1 / clip.value.fps : region.value.start)
}
function patch(changes: Partial<Mark>) {
  record()
  Object.assign(region.value, changes)
}
function capture() {
  const m = region.value
  patch({ sample: cursor.value })
  seek(cursor.value)
  message.value = '已更新取样时间，请确认水印在框内'
}
function style(m: Mark, i: number) {
  const end = i === index.value && endPoint.value && m.mode === 'linear'
  return {
    left: 100 * (end ? m.tx : m.x) + '%',
    top: 100 * (end ? m.ty : m.y) + '%',
    width: m.w * 100 + '%',
    height: m.h * 100 + '%',
    '--shade': color[i],
  }
}
function pointer(e: PointerEvent, i = -1, resize = false) {
  if (!board.value || e.button !== 0 || progress.value) return
  if (i < 0 && list.value.length >= 8) {
    message.value = '每个视频最多 8 个区域'
    return
  }
  e.preventDefault()
  const el = board.value
  const b = el.getBoundingClientRect()
  const xy = (event: PointerEvent) => [
    clamp((event.clientX - b.left) / b.width, 0, 1),
    clamp((event.clientY - b.top) / b.height, 0, 1),
  ]
  const [x, y] = xy(e)
  seek(cursor.value)
  if (i >= 0 && i !== index.value) select(i, false)
  const previous = i < 0 ? undefined : clone(region.value)
  const shot = clone(draft.value)
  let changed = false
  el.setPointerCapture(e.pointerId)
  const update = (p: PointerEvent) => {
    if (p.pointerId !== e.pointerId) return
    const [a, d] = xy(p)
    if (!changed && Math.abs(a - x) * b.width + Math.abs(d - y) * b.height < 3) return
    if (!changed) {
      changed = true
      record()
      if (!previous) {
        const current = (draft.value[active.value] ??= [])
        current.push({
          x,
          y,
          w: 0,
          h: 0,
          tx: x,
          ty: y,
          sample: cursor.value,
          start: 0,
          end: null,
          mode: mode.value,
          mask: 'box',
          expand: 2,
          confidence: 0.58,
        })
        select(current.length - 1, false)
      }
    }
    const m = region.value
    if (!previous) {
      m.x = m.tx = Math.min(a, x)
      m.y = m.ty = Math.min(d, y)
      m.w = Math.abs(a - x)
      m.h = Math.abs(d - y)
    } else if (resize) {
      m.w = clamp(a - m.x, 0, 1 - m.x)
      m.h = clamp(d - m.y, 0, 1 - m.y)
      m.tx = Math.min(m.tx, 1 - m.w)
      m.ty = Math.min(m.ty, 1 - m.h)
    } else if (endPoint.value && m.mode === 'linear') {
      m.tx = clamp(previous.tx + a - x, 0, 1 - m.w)
      m.ty = clamp(previous.ty + d - y, 0, 1 - m.h)
    } else {
      m.x = clamp(previous.x + a - x, 0, 1 - m.w)
      m.y = clamp(previous.y + d - y, 0, 1 - m.h)
      if (m.mode === 'track') m.sample = cursor.value
    }
  }
  function finish(p: PointerEvent) {
    if (p.pointerId !== e.pointerId) return
    if (p.type === 'pointerup') update(p)
    el.onpointermove = el.onpointerup = el.onpointercancel = null
    if (changed) {
      const error = validate(region.value, clip.value)
      if (error || p.type === 'pointercancel') {
        draft.value = shot
        history.value.pop()
        select(Math.max(0, list.value.length - 1), false)
        message.value = error
      }
    }
  }
  el.onpointermove = update
  el.onpointerup = el.onpointercancel = finish
}
function saveLibrary(next: Template[]) {
  try {
    localStorage.setItem(templateKey, JSON.stringify(next))
    templates.value = next
  } catch {
    message.value = '无法保存模板，请检查浏览器存储空间'
  }
}
function saveTemplate() {
  const name = templateName.value.trim()
  if (!name || !list.value.length || invalid.value) return
  if (templates.value.some((t) => t.name === name)) {
    message.value = '名称重复，请使用新名称'
    return
  }
  if (templates.value.length >= 20) {
    message.value = '模板已满，请先移除不用的模板'
    return
  }
  saveLibrary([...templates.value, { name, regions: clone(list.value) }])
  templateName.value = ''
}
function loadTemplate(t: Template) {
  if (
    !Array.isArray(t.regions) ||
    !t.regions.length ||
    t.regions.length > 8 ||
    t.regions.some((m) => validate(m, clip.value))
  ) {
    message.value = '模板与素材尺寸或时长不匹配'
    return
  }
  record()
  draft.value[active.value] = clone(t.regions)
  select(0)
  showTemplates.value = false
}
function applyAll() {
  if (!list.value.length || invalid.value) return
  const bad = props.clips.find((c) => list.value.some((m) => validate(m, c)))
  if (bad) {
    message.value = '请检查区域时间和大小，无法套用到 ' + bad.name
    return
  }
  record()
  for (const c of props.clips) draft.value[c.id] = clone(list.value)
  message.value =
    '已覆盖全部 ' +
    props.clips.length +
    ' 个视频的区域，可撤销。跟踪模式从每个视频的相同位置和时间重新取样。'
}
async function compare() {
  if (progress.value || !list.value.length || invalid.value) return
  seek(cursor.value)
  const ctrl = new AbortController()
  controller = ctrl
  progress.value = true
  message.value = ''
  view.value = 'both'
  try {
    const res = await fetch('/api/files/' + active.value + '/watermark-preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ClipJoin': '1' },
      signal: ctrl.signal,
      body: JSON.stringify({
        start: Math.min(cursor.value, Math.max(0, clip.value.duration - 1 / clip.value.fps)),
        regions: list.value,
      }),
    })
    if (!res.ok) throw Error((await res.json()).error || '预览失败')
    const blob = await res.blob()
    if (ctrl.signal.aborted) return
    stats.value = JSON.parse(res.headers.get('X-ClipJoin-Hits') || '[]')
    replay.value = 0
    duration.value = 0
    previewURL.value = URL.createObjectURL(blob)
  } catch (e) {
    if (!ctrl.signal.aborted) message.value = (e as Error).message
  } finally {
    if (controller === ctrl) progress.value = false
  }
}
onMounted(() => {
  dialog.value?.showModal()
  try {
    const parsed = JSON.parse(localStorage.getItem(templateKey) || '[]')
    if (Array.isArray(parsed))
      templates.value = parsed.filter((t) => t && typeof t.name === 'string' && Array.isArray(t.regions))
  } catch {}
  select(0)
})
onBeforeUnmount(() => {
  previewClose()
  dialog.value?.close()
})
watch(active, () => {
  showTemplates.value = false
})
</script>
<template>
  <dialog
    ref="dialog"
    class="watermark-editor"
    aria-label="去水印"
    @cancel.prevent="previewURL || progress ? previewClose() : emit('close')"
  >
    <header>
      <h2><Eraser />{{ previewURL ? '去水印效果对比' : '去水印' }}</h2>
      <div class="tools">
        <button v-if="!previewURL" :disabled="!history.length || progress" @click="undo">
          <RotateCcw />撤销
        </button>
        <button v-if="!previewURL" :disabled="progress" @click="showTemplates = !showTemplates">
          <Save />模板库
        </button>
        <button aria-label="关闭" @click="emit('close')"><X /></button>
      </div>
    </header>
    <div v-if="previewURL" class="comparison">
      <div class="row-mode">
        <button @click="previewClose"><ArrowLeft />返回调整</button>
        <div class="switch">
          <button
            v-for="s in [
              ['both', '左右对比'],
              ['original', '原片'],
              ['fixed', '修复后'],
            ]"
            :key="s[0]"
            :aria-pressed="view === s[0]"
            @click="view = s[0]"
          >
            {{ s[1] }}
          </button>
        </div>
      </div>
      <div class="compare-film" :class="view" :style="{ '--ratio': clip.width / clip.height }">
        <video
          ref="player"
          :src="previewURL"
          autoplay
          muted
          loop
          playsinline
          @click="replayToggle"
          @play="paused = false"
          @pause="paused = true"
          @timeupdate="replay = player?.currentTime || 0"
          @durationchange="duration = player && Number.isFinite(player.duration) ? player.duration : 0"
        />
        <span v-if="view !== 'fixed'">原片</span
        ><span v-if="view !== 'original'" class="after">修复后</span>
      </div>
      <div class="transport">
        <button class="playback" :aria-label="paused ? '播放对比' : '暂停对比'" @click="replayToggle">
          <component :is="paused ? Play : Pause" fill="currentColor" />
        </button>
        <input
          type="range"
          aria-label="对比进度"
          min="0"
          :max="duration"
          step="0.01"
          :value="replay"
          @input="replaySeek"
        />
        <small>{{ stamp(replay) }} / {{ stamp(duration) }}</small>
      </div>
      <p>
        从 {{ stamp(cursor) }} 开始 · 静音循环 ·
        取自原视频，导出时再应用剪辑。预览分辨率、帧率可能低于成片。
      </p>
      <p v-if="stats.some((s) => s.frames > 0 && !s.hits)" class="notice">
        有区域未命中。请在水印清晰时重新取样，或改用固定位置、直线移动。
      </p>
      <div class="hits">
        <span v-for="(s, i) of stats" :key="i" :class="{ low: s.hits < s.frames || !s.frames }"
          >区域 {{ i + 1 }} · {{ !s.frames ? '此时段未启用' : s.hits + ' / ' + s.frames + ' 帧命中' }}</span
        >
      </div>
    </div>
    <fieldset v-else :disabled="progress">
      <div v-if="showTemplates" class="templates">
        <div class="tools">
          <input type="text" v-model="templateName" maxlength="40" placeholder="输入模板名称" />
          <button @click="saveTemplate" :disabled="!!invalid || !list.length || !templateName.trim()">
            <Save />保存当前区域
          </button>
        </div>
        <p>模板只在此浏览器中保存位置、参数和取样时间。套用时请核对水印位置。</p>
        <div class="library">
          <div class="tools" v-for="t of templates" :key="t.name">
            <button @click="loadTemplate(t)">{{ t.name }} ({{ t.regions.length }})</button
            ><button @click="saveLibrary(templates.filter((n) => n !== t))" title="删除模板"><X /></button>
          </div>
        </div>
      </div>
      <div class="workspace-mark">
        <section class="screen">
          <div class="source-line">
            <Film />
            <select
              :value="active"
              @change="switchClip(($event.target as HTMLSelectElement).value)"
              aria-label="当前视频"
            >
              <option v-for="(c, i) of clips" :key="c.id" :value="c.id">
                {{ i + 1 }}　{{ c.name }} {{ draft[c.id]?.length ? '· 已设置' : '' }}
              </option>
            </select>
            <small>{{ clip.width }} × {{ clip.height }}</small>
          </div>
          <div class="mat">
            <div
              class="viewer"
              :style="{
                aspectRatio: clip.width + '/' + clip.height,
                width: 'min(100%, ' + (clip.width / clip.height) * 45 + 'dvh)',
              }"
            >
              <MediaPreview
                :key="active"
                :clip="clip"
                :track="0"
                :request="request"
                :end="clip.duration"
                muted
                @point="cursor = $event"
                @finish="seek(clip.duration)"
                @pause="seek(cursor)"
              />
              <div ref="board" class="mark-board" @pointerdown="pointer($event)">
                <div
                  v-for="(m, i) in list"
                  :key="i"
                  class="rectangle"
                  :class="{ chosen: index === i }"
                  :style="style(m, i)"
                  @pointerdown.stop="pointer($event, i)"
                >
                  <svg
                    v-if="m.mask === 'ai' && (m.ink ?? 'solid') === 'solid'"
                    class="ai-shape"
                    viewBox="0 0 100 100"
                    preserveAspectRatio="none"
                  >
                    <polygon
                      :points="`0,50 ${m.bevel || 0},0 ${100 - (m.bevel || 0)},0 100,50 ${100 - (m.bevel || 0)},100 ${m.bevel || 0},100`"
                      vector-effect="non-scaling-stroke"
                    />
                  </svg>
                  <b>{{ i + 1 }}</b>
                  <i v-if="index === i && !endPoint" @pointerdown.stop="pointer($event, i, true)"></i>
                </div>
              </div>
            </div>
          </div>
          <div class="transport">
            <button aria-label="上一帧" @click="seek(cursor - 1 / clip.fps)"><StepBack /></button>
            <button class="playback" :aria-label="playing ? '暂停' : '播放'" @click="toggle">
              <component :is="playing ? Pause : Play" fill="currentColor" />
            </button>
            <button aria-label="下一帧" @click="seek(cursor + 1 / clip.fps)"><StepForward /></button>
            <input
              aria-label="定位时间"
              type="range"
              :value="cursor"
              min="0"
              :max="clip.duration"
              step="0.001"
              @input="seek(Number(($event.target as HTMLInputElement).value))"
            />
            <small>{{ stamp(cursor) }} / {{ stamp(clip.duration) }}</small>
          </div>
          <div class="hint">
            <MousePointer2 />在画面上拖动框选，拖动已有框可移位，拉右下角调整大小。框线仅表示取样位置。
          </div>
          <div class="tools review">
            <button class="secondary" @click="compare" :disabled="!list.length || !!invalid">
              <Play />预览 10 秒
            </button>
            <button v-if="clips.length > 1" @click="applyAll" :disabled="!list.length || !!invalid">
              <Copy />套用到全部 {{ clips.length }} 个视频
            </button>
          </div>
        </section>
        <section class="panel">
          <div class="row-mode">
            <h3>
              修复区域 <small>{{ list.length }} / 8</small>
            </h3>
            <button v-if="region" @click="remove(index)" class="danger"><Trash2 />删除区域</button>
          </div>
          <div class="chips" v-if="list.length">
            <button v-for="(_, i) of list" :key="i" :aria-pressed="i === index" @click="select(i)">
              <i :style="{ background: color[i] }" />{{ i + 1 }}
            </button>
          </div>
          <div class="switch">
            <button v-for="m of modes" :key="m.id" :aria-pressed="mode === m.id" @click="applyMode(m.id)">
              <component :is="m.icon" />{{ m.title }}
            </button>
          </div>
          <p>
            {{
              mode === 'fixed'
                ? '适合位置不变的台标。框选时保留少量边缘。'
                : mode === 'track'
                  ? '在标记最清晰时框选。逐帧匹配，丢失后全画面查找，低于阈值时保留原画。'
                  : '设置生效时段，在起点、终点分别拖动水印框，按直线匀速移动。'
            }}
          </p>
          <template v-if="region">
            <div v-if="mode === 'track'" class="tracking">
              <div class="row-mode">
                <button @click="select(index)">定位 {{ stamp(region.sample) }}<ChevronRight /></button>
                <button @click="capture">用当前帧取样</button>
              </div>
              <label
                >匹配阈值
                <input
                  type="range"
                  min="0.3"
                  max="0.95"
                  step="0.01"
                  :value="region.confidence"
                  @change="patch({ confidence: Number(($event.target as HTMLInputElement).value) })"
                />{{ Math.round(region.confidence * 100) }}%</label
              >
            </div>
            <div v-if="mode === 'linear'" class="switch">
              <button @click="endpoint(false)" :aria-pressed="!endPoint">调整起点</button>
              <button @click="endpoint(true)" :aria-pressed="endPoint">调整终点</button>
            </div>
            <label
              >修复方式<select
                :value="region.mask"
                @change="patch({ mask: ($event.target as HTMLSelectElement).value as Mark['mask'] })"
              >
                <option v-for="s in masks" :key="s[0]" :value="s[0]">{{ s[1] }}</option>
              </select></label
            >
            <template v-if="region.mask === 'ai'">
              <p v-if="gpu" class="ai-device">
                {{ gpu.name }} · 可用显存 {{ (gpu.free / 1024).toFixed(1) }} GB
              </p>
              <label
                >水印类型
                <select
                  :value="region.ink ?? 'solid'"
                  @change="patch({ ink: ($event.target as HTMLSelectElement).value as Mark['ink'] })"
                >
                  <option value="solid">不透明台标 · 整块补全</option>
                  <option value="light">半透明浅色字 · 保留背景</option>
                  <option value="dark">半透明深色字 · 保留背景</option>
                </select>
              </label>
              <p v-if="(region.ink ?? 'solid') === 'solid'">
                仅限非商业使用。整块补全可能改变五官。能透过文字看见背景时，请选择半透明模式。
              </p>
              <p v-else>
                仅限非商业使用。按多帧笔画减淡水印。漏字时调低阈值，误伤背景时调高。固定字选「固定」。
              </p>
              <label v-if="(region.ink ?? 'solid') === 'solid'"
                >台标斜角
                <input
                  type="range"
                  min="0"
                  max="25"
                  step="1"
                  :value="region.bevel ?? 0"
                  @change="patch({ bevel: Number(($event.target as HTMLInputElement).value) })"
                />
                {{ region.bevel || 0 }}%</label
              >
              <label v-else
                >笔画阈值
                <input
                  type="range"
                  min="5"
                  max="60"
                  step="1"
                  :value="region.threshold ?? 12"
                  @change="patch({ threshold: Number(($event.target as HTMLInputElement).value) })"
                />
                {{ region.threshold ?? 12 }}</label
              >
            </template>
            <p v-else-if="region.mask !== 'box'">
              根据局部明暗识别笔画，复杂背景也可能被修复。建议先预览。
            </p>
            <label
              >边缘扩展
              <input
                type="range"
                min="0"
                max="10"
                step="1"
                :value="region.expand"
                @change="patch({ expand: Number(($event.target as HTMLInputElement).value) })"
              />{{ region.expand }} px</label
            >
            <div class="row-mode">
              <h3>生效时段</h3>
              <button @click="patch({ start: 0, end: null })">恢复全片</button>
            </div>
            <div class="interval">
              <button @click="patch({ start: cursor })">
                设为开始 <b>{{ stamp(region.start) }}</b>
              </button>
              <button @click="patch({ end: cursor })">
                设为结束 <b>{{ stamp(region.end ?? clip.duration) }}</b>
              </button>
            </div>
          </template>
          <div v-else class="empty">
            <ScanLine /><b>请先框选水印</b>
            <p>多个水印可分别设置跟踪方式、修复方式和生效时段。</p>
          </div>
        </section>
      </div>
    </fieldset>
    <div v-if="message || invalid" class="notice">{{ invalid || message }}</div>
    <footer>
      <div>
        已设置 <b>{{ total }}</b> 个视频 · 高质量转码，保留原文件
      </div>
      <div v-if="progress" class="tools">
        <LoaderCircle class="spin" />{{ aiActive ? 'AI 多帧修复中，请稍候' : '正在生成对比预览'
        }}<button class="secondary" @click="previewClose">取消预览</button>
      </div>
      <div v-else class="tools">
        <button @click="emit('close')">取消</button>
        <button class="primary" :disabled="!!invalid" @click="emit('apply', currentMarks(clips, draft))">
          <Check />应用去水印
        </button>
      </div>
    </footer>
  </dialog>
</template>
<style scoped>
.watermark-editor {
  width: min(1100px, 96vw);
  max-width: none;
  max-height: 94dvh;
  border: 0;
  padding: 0;
  border-radius: 18px;
  overflow: auto;
  color: var(--ink);
  background: #fff;
  font-size: 13px;
}
.watermark-editor::backdrop {
  background: #11193288;
  backdrop-filter: blur(3px);
}
header,
footer,
.tools,
.transport,
.row-mode,
.source-line,
.hint,
.switch,
.chips,
label,
.library,
.hits,
.interval {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
header,
footer,
.row-mode,
.source-line,
label {
  justify-content: space-between;
}
header,
footer {
  padding: 16px 22px;
  background: white;
  position: sticky;
  z-index: 3;
}
header {
  top: 0;
  border-bottom: 1px solid var(--line);
}
footer {
  bottom: 0;
  border-top: 1px solid var(--line);
  color: var(--muted);
  flex-wrap: wrap;
}
footer b,
.review button,
.panel button:not(.danger),
header h2 svg,
.hint svg {
  color: var(--accent);
}
fieldset {
  border: 0;
  padding: 0;
  min-width: 0;
  margin: 0;
}
fieldset:disabled {
  pointer-events: none;
  opacity: 0.65;
}
.workspace-mark {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 332px;
  gap: 22px;
  padding: 20px 22px;
}
.screen,
.panel,
.comparison {
  min-width: 0;
}
input,
select {
  accent-color: var(--accent);
  color: var(--ink);
  min-width: 0;
}
select,
input[type='text'] {
  font: inherit;
  background: white;
  border: 1px solid #dce1eb;
  border-radius: 8px;
  padding: 8px;
}
.source-line select,
input[type='range'] {
  flex: 1;
  cursor: pointer;
}
small {
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
  font-weight: 400;
}
.mat {
  background: #101421;
  display: grid;
  place-items: center;
  margin: 12px 0;
  min-height: 200px;
  border-radius: 12px;
  overflow: hidden;
  grid-template-columns: minmax(0, 1fr);
}
.viewer {
  position: relative;
  min-width: 0;
  overflow: hidden;
}
.viewer :deep(.monitor),
.mark-board {
  position: absolute;
  inset: 0;
  min-height: 0;
  border-radius: 0;
}
.viewer :deep(.quality),
.viewer :deep(.mute) {
  display: none;
}
.mark-board {
  cursor: crosshair;
  touch-action: none;
  user-select: none;
  overflow: hidden;
}
.rectangle {
  position: absolute;
  cursor: move;
  border: 2px dashed var(--shade);
  background: color-mix(in srgb, var(--shade) 12%, transparent);
}
.rectangle.chosen {
  border-style: solid;
  box-shadow: 0 0 0 1px #10132055;
}
.rectangle:has(.ai-shape) {
  border: none;
  box-shadow: none;
  background: transparent;
}
.ai-shape {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  fill: color-mix(in srgb, var(--shade) 12%, transparent);
  stroke: var(--shade);
  stroke-width: 2px;
  pointer-events: none;
}
.rectangle b,
.rectangle i {
  position: absolute;
  background: var(--shade);
}
.rectangle b {
  left: -1px;
  top: -1px;
  padding: 1px 5px;
  color: #101321;
  font-size: 11px;
  border-radius: 0 0 5px 0;
}
.rectangle i {
  right: -3px;
  bottom: -3px;
  width: 12px;
  height: 12px;
  border: 2px solid white;
  cursor: nwse-resize;
}
.transport {
  gap: 10px;
  font-variant-numeric: tabular-nums;
}
.playback,
.playback:hover:not(:disabled) {
  background: var(--accent);
  color: #fff;
  border-radius: 50%;
  height: 34px;
  width: 34px;
}
.hint,
p,
.notice {
  font-size: 12px;
  line-height: 1.6;
  color: var(--muted);
}
.hint {
  gap: 6px;
  margin: 15px 0;
}
.review {
  flex-wrap: wrap;
}
.review button:disabled,
.panel button:disabled {
  color: #a5acc0;
}
.review .secondary {
  height: 36px;
  background: #f4f4ff;
  border-color: #dcdcff;
  font-size: 13px;
  padding: 0 12px;
}
.panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: #f8f9fd;
}
.panel h3 {
  font-size: 14px;
}
.panel h3 small {
  margin-left: 6px;
}
.panel .danger {
  color: #cb4d53;
  font-size: 12px;
}
.switch {
  background: #eaeef7;
  border-radius: 9px;
  padding: 4px;
  gap: 3px;
}
.panel .switch button,
.switch button {
  gap: 4px;
  flex: 1;
  color: #52607c;
  font-size: 12px;
  padding: 9px 5px;
  border-radius: 7px;
}
.switch svg {
  width: 14px;
}
.switch button[aria-pressed='true'],
.chips button[aria-pressed='true'] {
  background: white;
  box-shadow: 0 1px 5px #20204820;
  color: var(--accent);
}
.chips,
.library,
.tools,
.hits {
  flex-wrap: wrap;
  gap: 8px;
}
.chips button,
.library .tools,
.hits span {
  border: 1px solid var(--line);
  padding: 5px 9px;
  border-radius: 7px;
  background: white;
}
.chips button[aria-pressed='true'] {
  border-color: #9996ff;
}
.chips i {
  width: 9px;
  height: 9px;
  border-radius: 50%;
}
.tracking {
  background: #efefff;
  padding: 12px;
  display: grid;
  gap: 12px;
  border-radius: 8px;
  font-size: 12px;
}
.tracking button {
  gap: 2px;
}
.interval button {
  display: grid;
  gap: 4px;
  font-size: 12px;
  flex: 1;
  min-width: 0;
  background: white;
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 8px;
}
.interval b {
  color: var(--ink);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.empty {
  margin: auto;
  text-align: center;
  padding: 28px;
}
.empty svg {
  color: #7c78f4;
  width: 42px;
  height: 42px;
  display: block;
  margin: 0 auto 16px;
}
.empty p {
  margin-top: 8px;
}
.notice,
.templates,
.comparison {
  padding: 14px 22px;
}
.notice,
.hits .low {
  background: #fff5e2;
  color: #9b520d;
}
.templates {
  background: #f5f6ff;
}
.templates p,
.comparison p {
  margin: 8px 0;
}
.compare-film {
  margin: 12px auto;
  position: relative;
  background: #121524;
  overflow: hidden;
  border-radius: 12px;
  width: min(100%, calc(54dvh * var(--ratio)));
}
.compare-film.both {
  width: min(100%, calc(108dvh * var(--ratio)));
}
.compare-film video {
  display: block;
  width: 200%;
  cursor: pointer;
  max-width: none;
}
.both video {
  width: 100%;
}
.fixed video {
  transform: translateX(-50%);
}
.compare-film span {
  position: absolute;
  left: 8px;
  top: 8px;
  background: #121932b0;
  color: white;
  font-size: 11px;
  padding: 4px 8px;
  border-radius: 6px;
}
.compare-film .after {
  left: auto;
  right: 8px;
  background: #4843d8dc;
}
@media (max-width: 840px) {
  .workspace-mark {
    grid-template-columns: 1fr;
    gap: 12px;
    padding: 12px;
  }
  header,
  footer,
  .comparison,
  .templates {
    padding: 12px;
  }
  .panel {
    padding: 12px;
    gap: 10px;
  }
  .empty {
    padding: 10px;
  }
  .empty svg {
    display: none;
  }
  .transport {
    flex-wrap: wrap;
    gap: 6px;
  }
  .transport small {
    font-size: 10px;
  }
  .mat {
    min-height: 120px;
  }
  footer {
    font-size: 12px;
    gap: 8px;
  }
  footer .tools {
    margin-left: auto;
  }
  footer .primary {
    font-size: 13px;
    height: 36px;
    padding: 0 14px;
  }
  h2 {
    font-size: 16px;
  }
  header .tools button,
  .switch button,
  .row-mode button {
    font-size: 12px;
    gap: 3px;
  }
}
</style>
