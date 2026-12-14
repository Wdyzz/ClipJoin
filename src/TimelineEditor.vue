<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch, nextTick } from 'vue'
import Draggable from 'vuedraggable'
import {
  X,
  Scissors,
  Undo2,
  Redo2,
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Diamond,
  Trash2,
  RotateCcw,
  Check,
  GripVertical,
  StepBack,
  StepForward,
  AudioLines,
  ListVideo,
} from 'lucide-vue-next'
import MediaPreview from './MediaPreview.vue'
import { api, type Clip } from './api'
import { full, kept, lengthOf, minSpan, readTime, stamp, type Ranges } from './timeline'

const props = defineProps<{
  clips: Clip[]
  ranges: Ranges
  initial: string
  initialTime?: number
  limit: number
  audioIndexes: Record<string, number>
}>()
const emit = defineEmits<{ close: []; apply: [order: Clip[], ranges: Ranges] }>()
const dialog = ref<HTMLDialogElement>()
const order = ref([...props.clips])
const cuts = ref<Ranges>(
  Object.fromEntries(
    props.clips.map((c) => [c.id, (props.ranges[c.id] || full(c)).map((r) => ({ ...r }))]),
  ),
)
const selected = ref(props.initial)
const part = ref(0)
const muted = ref(false)
const current = computed(() => order.value.find((c) => c.id === selected.value)!)
const track = computed(() => props.audioIndexes[selected.value] || 0)
const sections = computed(() => cuts.value[selected.value])
const range = computed(() => sections.value[part.value])
const minimum = computed(() => minSpan(current.value))
const all = computed(() =>
  order.value.flatMap((c) => cuts.value[c.id].map((r, i) => ({ id: c.id, i, ...r }))),
)
const index = computed(() => all.value.findIndex((s) => s.id === selected.value && s.i === part.value))
const total = computed(() => all.value.reduce((sum, c) => sum + lengthOf(c), 0))
const original = computed(() => order.value.reduce((sum, c) => sum + c.duration, 0))
const cursor = ref(range.value.start)
const request = ref({ time: cursor.value, play: false })
const playing = computed(() => request.value.play)
const message = ref('')
const waves = ref<number[]>([])
const waveStatus = ref('')
const prior = computed(() => sections.value[part.value - 1]?.end ?? 0)
const following = computed(() => sections.value[part.value + 1]?.start ?? current.value.duration)
const clipTime = computed(
  () =>
    all.value.slice(0, index.value).reduce((t, c) => t + lengthOf(c), 0) +
    Math.max(0, Math.min(cursor.value, range.value.end) - range.value.start),
)
const canSplit = computed(
  () =>
    cursor.value - range.value.start + 1e-8 >= minimum.value &&
    range.value.end - cursor.value + 1e-8 >= minimum.value &&
    all.value.length < props.limit,
)
const pct = (v: number) => (100 * v) / current.value.duration + '%'
const frame = computed(() => 1 / (current.value.fps || 25))
const timeline = ref<HTMLDivElement>()
const round = (s: number) => Math.round(s * 1e6) / 1e6
const clamp = (t: number, from: number, to: number) => Math.max(from, Math.min(to, t))

watch(
  selected,
  (_, __, cleanup) => {
    const controller = new AbortController()
    cleanup(() => controller.abort())
    waves.value = []
    if (!current.value.audio) {
      waveStatus.value = '无音轨'
      return
    }
    waveStatus.value = '分析波形…'
    fetch('/api/files/' + selected.value + '/waveform?track=' + track.value, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw Error()
        return res.json()
      })
      .then((data) => {
        if (!controller.signal.aborted) {
          waves.value = data
          waveStatus.value = ''
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) waveStatus.value = '波形不可用'
      })
  },
  { immediate: true },
)
const wavePath = computed(() => {
  const max = Math.max(...waves.value, 1)
  return waves.value
    .map((peak, i) => 'M' + i + ' ' + (25 - (23 * peak) / max) + 'v' + Math.max(1, (46 * peak) / max))
    .join('')
})

function move(time: number, play = false) {
  cursor.value = clamp(time, 0, current.value.duration)
  request.value = { time: cursor.value, play }
  message.value = ''
}
function select(id: string, i = 0, play = false, at?: number) {
  selected.value = id
  part.value = i
  move(at ?? range.value.start, play)
  nextTick(() => {
    const button = dialog.value?.querySelector('.pieces button.active')
    const strip = dialog.value?.querySelector('.movies')
    if (!button || !strip) return
    const a = button.getBoundingClientRect(),
      b = strip.getBoundingClientRect()
    if (a.right > b.right) strip.scrollLeft += a.right - b.right + 6
    if (a.left < b.left) strip.scrollLeft -= b.left - a.left + 6
  })
}
function go(i: number, play = false) {
  const segment = all.value[i]
  if (segment) select(segment.id, segment.i, play)
}
function toggle() {
  if (playing.value) {
    move(cursor.value)
    return
  }
  if (index.value === all.value.length - 1 && cursor.value >= range.value.end - 0.001) {
    go(0, true)
    return
  }
  move(
    cursor.value < range.value.start || cursor.value >= range.value.end - 0.001
      ? range.value.start
      : cursor.value,
    true,
  )
}
function finish() {
  if (index.value + 1 < all.value.length) go(index.value + 1, true)
  else move(range.value.end)
}
function join() {
  const i = Math.min(all.value.length - 2, index.value)
  const s = all.value[i]
  if (s) select(s.id, s.i, true, Math.max(s.start, s.end - 2))
}
function step(n: number) {
  move(round(cursor.value + n * frame.value))
}
async function snap() {
  const id = selected.value,
    t = cursor.value
  try {
    const key = await api<{ seconds: number }>('files/' + id + '/keyframe?start=' + t)
    if (id === selected.value && cursor.value === t) move(key.seconds)
  } catch {
    message.value = '此处没有可定位的关键帧'
  }
}

type Revision = { order: Clip[]; cuts: Ranges; id: string; part: number; time: number }
const past = ref<Revision[]>([]),
  future = ref<Revision[]>([])
function capture(): Revision {
  return {
    order: [...order.value],
    cuts: JSON.parse(JSON.stringify(cuts.value)),
    id: selected.value,
    part: part.value,
    time: cursor.value,
  }
}
function remember() {
  past.value.push(capture())
  if (past.value.length > 50) past.value.shift()
  future.value = []
  move(cursor.value)
}
function restore(undo: boolean) {
  const item = (undo ? past : future).value.pop()
  if (!item) return
  ;(undo ? future : past).value.push(capture())
  order.value = item.order
  cuts.value = item.cuts
  select(item.id, item.part, false, item.time)
}
function split() {
  if (!canSplit.value) return
  const { start, end } = range.value
  const time = cursor.value
  remember()
  sections.value.splice(part.value, 1, { start, end: time }, { start: time, end })
  select(selected.value, part.value + 1)
}
function removePart() {
  if (sections.value.length < 2) return
  remember()
  sections.value.splice(part.value, 1)
  select(selected.value, Math.min(part.value, sections.value.length - 1))
}
function resetClip() {
  remember()
  cuts.value[selected.value] = full(current.value)
  select(selected.value)
}
type Edge = 'start' | 'end'
function setEdge(edge: Edge, t: number) {
  const min = edge === 'start' ? prior.value : range.value.start + minimum.value
  const max = edge === 'start' ? range.value.end - minimum.value : following.value
  if (!Number.isFinite(t) || t < min - 0.00051 || t > max + 0.00051) {
    message.value = '请输入 ' + stamp(min) + ' 至 ' + stamp(max) + ' 之间的时间'
    return
  }
  remember()
  const value = clamp(round(t), min, max)
  range.value[edge] = value
  move(value)
}
function enter(edge: Edge, event: Event) {
  const input = event.target as HTMLInputElement
  if (input.value !== stamp(range.value[edge])) setEdge(edge, readTime(input.value))
  input.value = stamp(range.value[edge])
}
function drag(event: PointerEvent, edge?: Edge) {
  if (event.button !== 0 || !timeline.value) return
  event.preventDefault()
  const rail = timeline.value
  const bounds = rail.getBoundingClientRect()
  rail.setPointerCapture(event.pointerId)
  if (edge) remember()
  function update(e: PointerEvent, done = false) {
    const at = clamp(
      round(((e.clientX - bounds.left) / bounds.width) * current.value.duration),
      0,
      current.value.duration,
    )
    if (edge) {
      const low = edge === 'start' ? prior.value : range.value.start + minimum.value
      const high = edge === 'start' ? range.value.end - minimum.value : following.value
      range.value[edge] = clamp(at, low, high)
      cursor.value = range.value[edge]
    } else {
      const i = sections.value.findIndex((r) => r.start <= at && r.end > at)
      if (i !== -1) part.value = i
      cursor.value = at
    }
    if (done) move(cursor.value)
  }
  move(cursor.value)
  if (!edge) update(event)
  rail.onpointermove = (e) => update(e)
  rail.onpointerup = (e) => {
    update(e, true)
    rail.onpointermove = rail.onpointerup = rail.onpointercancel = null
  }
  rail.onpointercancel = () => {
    move(cursor.value)
    rail.onpointermove = rail.onpointerup = rail.onpointercancel = null
  }
}

function hotkey(e: KeyboardEvent) {
  if (e.target instanceof HTMLInputElement) return
  if (e.ctrlKey || e.metaKey) {
    if (e.key.toLowerCase() === 'z') {
      e.preventDefault()
      restore(!e.shiftKey)
    }
    return
  }
  switch (e.key.toLowerCase()) {
    case ' ':
      toggle()
      break
    case 'arrowleft':
      step(-1)
      break
    case 'arrowright':
      step(1)
      break
    case 'i':
      setEdge('start', cursor.value)
      break
    case 'o':
      setEdge('end', cursor.value)
      break
    case 's':
      split()
      break
    default:
      return
  }
  e.preventDefault()
}
onMounted(() => {
  dialog.value?.showModal()
  const time = props.initialTime
  const i = time === undefined ? 0 : sections.value.findIndex((s) => time >= s.start && time < s.end)
  select(selected.value, Math.max(i, 0), false, i < 0 ? undefined : time)
})
onBeforeUnmount(() => dialog.value?.close())
</script>
<template>
  <dialog
    class="studio"
    ref="dialog"
    aria-label="预览与剪辑"
    @keydown="hotkey"
    @cancel.prevent="emit('close')"
  >
    <header>
      <h2><Scissors />预览与剪辑</h2>
      <div class="tools">
        <button @click="restore(true)" :disabled="!past.length" title="撤销 Ctrl+Z"><Undo2 />撤销</button>
        <button @click="restore(false)" :disabled="!future.length" title="重做 Ctrl+Shift+Z">
          <Redo2 />重做
        </button>
        <button class="close" @click="emit('close')" aria-label="关闭剪辑"><X /></button>
      </div>
    </header>
    <div class="body">
      <div class="stage">
        <section class="player">
          <MediaPreview
            v-model:muted="muted"
            :key="selected"
            :clip="current"
            :track="track"
            :request="request"
            :end="range.end"
            @point="cursor = $event"
            @finish="finish"
            @pause="move(cursor)"
            @toggle="toggle"
          />
          <div class="transport">
            <button @click="go(index - 1)" :disabled="index === 0" title="上一段"><SkipBack /></button>
            <button @click="step(-1)" title="后退一帧 ←"><StepBack /></button>
            <button
              class="play"
              @click="toggle"
              :title="playing ? '暂停' : '连续播放'"
              :aria-label="playing ? '暂停' : '连续播放'"
            >
              <component :is="playing ? Pause : Play" fill="currentColor" />
            </button>
            <button @click="step(1)" title="前进一帧 →"><StepForward /></button>
            <button @click="go(index + 1)" :disabled="index + 1 === all.length" title="下一段">
              <SkipForward />
            </button>
            <span class="counter-time"
              >{{ stamp(clipTime) }} <small>/ {{ stamp(total) }}</small></span
            >
          </div>
        </section>
        <aside>
          <div class="eyebrow">当前素材 · {{ order.indexOf(current) + 1 }} / {{ order.length }}</div>
          <h3 :title="current.name">{{ current.name }}</h3>
          <p>
            {{ current.width }} × {{ current.height }}　{{ Number(current.fps.toFixed(2)) }} fps　{{
              current.format
            }}
          </p>
          <div class="mark" v-for="edge in ['start', 'end'] as const" :key="edge">
            <label :for="'edit-' + edge">{{ edge === 'start' ? '起点' : '终点' }}</label>
            <input
              :id="'edit-' + edge"
              type="text"
              :value="stamp(range[edge])"
              @change="enter(edge, $event)"
              @keydown.enter="($event.target as HTMLInputElement).blur()"
            />
            <button @click="setEdge(edge, cursor)" :title="edge === 'start' ? '设为起点 I' : '设为终点 O'">
              {{ edge === 'start' ? '设为起点' : '设为终点' }}
            </button>
          </div>
          <div class="length">
            <span>本段保留</span><b>{{ stamp(lengthOf(range)) }}</b>
          </div>
          <div class="cut-actions">
            <button :disabled="!canSplit" @click="split" title="在播放头处分割 S"><Scissors />分割</button>
            <button
              class="remove"
              :disabled="sections.length < 2"
              @click="removePart"
              title="只移除所选片段，每个素材至少保留一段"
            >
              <Trash2 />删除片段
            </button>
            <button @click="resetClip" title="恢复当前素材的完整范围"><RotateCcw />还原</button>
          </div>
          <p class="hint" :class="{ warn: message }">
            {{
              message ||
              (all.length >= limit
                ? '已达到片段数量上限'
                : '拖动两侧手柄裁剪，或输入时间。分割两次可删除中间片段。')
            }}
          </p>
        </aside>
      </div>
      <div class="line-head">
        <b
          ><AudioLines />素材时间轴 <span>{{ stamp(cursor) }} / {{ stamp(current.duration) }}</span></b
        >
        <button @click="snap" :disabled="playing" title="定位到当前位置前的关键帧">
          <Diamond />吸附关键帧
        </button>
      </div>
      <div class="rail" ref="timeline" @pointerdown="drag($event)">
        <div
          class="portion"
          v-for="(r, i) in sections"
          :key="i"
          :class="{ selected: i === part }"
          :style="{ left: pct(r.start), width: pct(lengthOf(r)) }"
        ></div>
        <svg v-if="wavePath" viewBox="0 0 480 50" preserveAspectRatio="none">
          <path :d="wavePath" stroke="currentColor" stroke-width=".72" />
        </svg>
        <small v-else>{{ waveStatus }}</small>
        <div class="needle" :style="{ left: pct(cursor) }"></div>
        <button
          v-for="edge in ['start', 'end'] as const"
          :key="edge"
          class="handle"
          :class="edge"
          :style="{ left: pct(range[edge]) }"
          :aria-label="edge === 'start' ? '拖动起点' : '拖动终点'"
          @pointerdown.stop="drag($event, edge)"
          @keydown.left.stop.prevent="setEdge(edge, range[edge] - frame)"
          @keydown.right.stop.prevent="setEdge(edge, range[edge] + frame)"
        ></button>
      </div>
      <div class="line-head">
        <b
          ><ListVideo />合并顺序 <span>共 {{ all.length }} 段 · 拖动调整顺序</span></b
        >
        <button @click="join" :disabled="all.length < 2"><Play />预览接缝</button>
      </div>
      <Draggable
        v-model="order"
        item-key="id"
        handle=".block-grip"
        :animation="140"
        class="movies"
        @start="remember"
      >
        <template #item="{ element: c, index: n }">
          <div
            class="movie"
            :class="{ active: c.id === selected }"
            :style="{ flexGrow: kept(c, cuts) / total }"
          >
            <div class="block-grip" :title="c.name" @click="select(c.id)">
              <GripVertical /><span>{{ n + 1 }}　{{ c.name }}</span>
            </div>
            <div class="pieces">
              <button
                v-for="(r, i) in cuts[c.id]"
                :key="i"
                :class="{ active: c.id === selected && i === part }"
                :style="{ flexGrow: lengthOf(r) / kept(c, cuts) }"
                :title="stamp(r.start) + ' – ' + stamp(r.end)"
                @click="select(c.id, i)"
              >
                <img v-if="c.thumbnail" :src="'/api/files/' + c.id + '/thumb'" loading="lazy" alt="" />
                <span>{{ stamp(lengthOf(r)).replace(/^00:/, '').slice(0, -2) }}</span>
              </button>
            </div>
          </div>
        </template>
      </Draggable>
    </div>
    <footer>
      <div>
        成片时长 <b>{{ stamp(total) }}</b>
        <span v-if="original - total > 1e-8">已剪去 {{ stamp(original - total) }}</span>
      </div>
      <div class="tools">
        <button @click="emit('close')">取消</button>
        <button class="primary apply" @click="emit('apply', order, cuts)"><Check />应用剪辑</button>
      </div>
    </footer>
  </dialog>
</template>
<style scoped>
.studio {
  width: min(1040px, 95vw);
  max-width: none;
  max-height: 94dvh;
  overflow: auto;
  border: 0;
  border-radius: 18px;
  padding: 0;
  color: var(--ink);
  background: #fff;
  box-shadow: 0 24px 90px #12172a4d;
  font-variant-numeric: tabular-nums;
  font-size: 13px;
}
.studio::backdrop {
  background: #121d3e80;
  backdrop-filter: blur(3px);
}
header,
footer,
.tools,
.transport,
.length,
.cut-actions,
.line-head,
.line-head b,
.block-grip,
.pieces,
.movies {
  display: flex;
  align-items: center;
}
header,
footer,
.length,
.line-head {
  justify-content: space-between;
}
header,
footer {
  padding: 16px 24px;
  gap: 10px;
}
header {
  border-bottom: 1px solid var(--line);
}
header h2 {
  font-size: 17px;
}
.tools {
  gap: 18px;
}
.close {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: #f2f4fa;
}
.body {
  padding: 20px 24px;
}
.stage {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 308px;
  gap: 20px;
}
.player {
  display: grid;
  grid-template-rows: 1fr auto;
  min-width: 0;
  gap: 11px;
}
.player :deep(.monitor) {
  height: clamp(235px, 32vh, 375px);
  min-height: 100%;
}
.transport {
  gap: 16px;
  padding: 0 3px;
}
.transport button {
  height: 30px;
}
.transport .play,
.transport .play:hover {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  color: #fff;
  background: var(--accent);
}
.counter-time {
  margin-left: auto;
  font-size: 13px;
  color: var(--accent);
  font-weight: 600;
}
.counter-time small {
  font-size: 12px;
  color: #76829b;
  font-weight: 400;
}
aside {
  min-width: 0;
  padding: 17px;
  background: #f7f8fd;
  border: 1px solid var(--line);
  border-radius: 12px;
}
.eyebrow {
  color: var(--accent);
  font-weight: 600;
  font-size: 12px;
}
aside h3 {
  display: block;
  margin: 7px 0 3px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 16px;
}
aside p {
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 18px;
}
.mark {
  display: grid;
  grid-template-columns: 32px 1fr auto;
  align-items: center;
  gap: 8px;
  margin-top: 9px;
}
.mark input {
  border: 1px solid #d9dff0;
  border-radius: 7px;
  width: 100%;
  min-width: 0;
  padding: 8px;
  color: #27365a;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.mark button,
.line-head button {
  font-size: 12px;
  color: var(--accent);
}
.length {
  margin: 12px 0 15px;
  color: #69768e;
}
.length b {
  color: var(--ink);
}
.cut-actions {
  gap: 14px;
  border-top: 1px solid #e2e5ee;
  padding-top: 12px;
  justify-content: space-between;
}
.cut-actions button {
  font-size: 12px;
  gap: 4px;
}
.remove:hover:not(:disabled) {
  color: #cb4242;
}
.hint {
  font-size: 12px;
  line-height: 1.65;
  margin: 12px 0 0;
}
.hint.warn {
  color: #ac5418;
}
.line-head {
  margin: 17px 0 10px;
  gap: 8px;
}
.line-head b {
  gap: 8px;
  font-size: 14px;
}
.line-head b svg {
  color: var(--accent);
}
.line-head span {
  font-size: 12px;
  font-weight: 400;
  color: var(--muted);
}
.line-head button:disabled {
  color: #acb4c7;
}
.rail {
  height: 64px;
  position: relative;
  margin: 0 8px;
  background: repeating-linear-gradient(to right, #e2e6ef 0 1px, transparent 1px 2.5%), #f4f6fa;
  border-radius: 6px;
  touch-action: none;
  user-select: none;
  cursor: crosshair;
}
.portion,
.rail svg,
.rail small {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.portion {
  box-shadow: inset 0 0 0 1px #bcc4f5;
  background: #e5e9ffbd;
  border-radius: 5px;
}
.portion.selected {
  box-shadow: inset 0 0 0 2px var(--accent);
  background: #d8dcffbf;
}
.rail svg {
  width: 100%;
  height: 100%;
  color: #7574d8;
}
.rail small {
  display: grid;
  place-items: center;
  color: #7d83a7;
}
.handle {
  position: absolute;
  background: var(--accent);
  transform: translateX(-50%);
  width: 14px;
  border-radius: 4px;
  top: 0;
  height: 100%;
  touch-action: none;
  cursor: ew-resize;
}
.handle:after {
  content: '';
  width: 2px;
  height: 17px;
  border-radius: 2px;
  background: white;
}
.needle {
  position: absolute;
  top: -4px;
  bottom: -4px;
  width: 2px;
  background: #f67442;
  pointer-events: none;
  z-index: 1;
}
.needle:before {
  content: '';
  position: absolute;
  top: 0;
  left: -4px;
  border: 5px solid transparent;
  border-top: 7px solid #f67442;
}
.movies {
  align-items: stretch;
  gap: 6px;
  overflow: auto;
  padding: 2px 1px 5px;
}
.movie {
  flex-basis: 0;
  min-width: max-content;
  display: flex;
  flex-direction: column;
  border-radius: 9px;
  padding: 4px;
  background: #f2f5fa;
  border: 1px solid #e2e7f3;
}
.movie.active {
  border-color: #9490ff;
  background: #f0efff;
}
.block-grip {
  cursor: grab;
  gap: 4px;
  padding: 3px 4px 7px;
  height: 28px;
  color: #52607b;
  position: relative;
}
.block-grip span {
  position: absolute;
  left: 24px;
  right: 5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
}
.pieces {
  gap: 3px;
}
.pieces button {
  flex-basis: 0;
  min-width: 104px;
  gap: 5px;
  height: 36px;
  font-size: 11px;
  border-radius: 5px;
  background: white;
  padding: 4px;
}
.pieces button.active {
  color: white;
  background: var(--accent);
}
.pieces img {
  width: 36px;
  height: 26px;
  object-fit: cover;
  border-radius: 3px;
}
footer {
  border-top: 1px solid var(--line);
  background: #fff;
}
footer b {
  font-size: 16px;
  margin: 0 10px 0 5px;
}
footer span {
  font-size: 12px;
  color: #717d95;
}
.apply {
  height: 37px;
  font-size: 14px;
}
@media (max-width: 800px) {
  .studio {
    max-height: 96dvh;
  }
  .stage {
    grid-template-columns: 1fr;
    gap: 12px;
  }
  .body,
  header,
  footer {
    padding: 12px;
  }
  .player :deep(.monitor) {
    height: 26vh;
    min-height: 160px;
  }
  .transport,
  .tools {
    gap: 10px;
  }
  .transport {
    flex-wrap: wrap;
  }
  aside {
    padding: 12px;
  }
  aside h3 {
    font-size: 14px;
  }
  aside p {
    margin-bottom: 10px;
  }
  .hint,
  .line-head b span {
    font-size: 11px;
  }
  .line-head b {
    flex-wrap: wrap;
    font-size: 13px;
    gap: 4px;
  }
  .line-head span {
    width: 100%;
  }
  .counter-time,
  .counter-time small {
    font-size: 11px;
  }
  footer {
    flex-wrap: wrap;
    position: sticky;
    bottom: 0;
    z-index: 2;
  }
  footer .tools {
    margin-left: auto;
  }
  footer b {
    font-size: 14px;
  }
  header h2 {
    font-size: 15px;
  }
  header button {
    font-size: 12px;
    gap: 3px;
  }
}
</style>
