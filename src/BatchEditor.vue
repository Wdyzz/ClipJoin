<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ElDialog, ElMessage } from 'element-plus'
import {
  Layers,
  FolderTree,
  ListOrdered,
  Sparkles,
  Plus,
  Play,
  X,
  ListVideo,
  FolderOpen,
} from 'lucide-vue-next'
import { api, type Clip, type Group, type Plan, type Chapter, type Job } from './api'
import { edited, kept, stamp, type Ranges } from './timeline'
import type { MarkMap } from './watermark'
import MergeEstimate from './MergeEstimate.vue'
import { batchEstimate } from './estimate'

const props = defineProps<{
  clips: Clip[]
  settings: { ranges?: Ranges; format: string; audioIndexes: Record<string, number>; watermarks?: MarkMap }
  destination?: { token: string; directory: string }
  concurrency: number
}>()
const emit = defineEmits<{ close: []; created: [jobs: Job[]] }>()
const strategies = [
  { id: 'smart', title: '智能识别', icon: Sparkles },
  { id: 'folder', title: '按文件夹', icon: FolderTree },
  { id: 'fixed', title: '按数量', icon: ListOrdered },
]
const mode = ref('smart'),
  size = ref(2),
  chapters = ref(true)
const groups = ref<Group[]>([])
const matching = ref(false),
  submitting = ref(false),
  checking = ref(false)
const error = ref('')
const plans = ref<{ name: string; plan: Plan; chapters?: Chapter[] }[]>([])
const totalEstimate = computed(() =>
  batchEstimate(
    plans.value.map((p) => p.plan),
    props.concurrency,
  ),
)
const clipsById = new Map(props.clips.map((c) => [c.id, c]))
const order = new Map(props.clips.map((c, i) => [c.id, i]))
const clip = (id: string) => clipsById.get(id)!
const assigned = computed(() => new Set(groups.value.flatMap((g) => g.ids)))
const skipped = computed(() => props.clips.filter((c) => !assigned.value.has(c.id)).map((c) => c.id))
const ready = computed(
  () =>
    !checking.value &&
    !matching.value &&
    !error.value &&
    plans.value.length > 0 &&
    !plans.value.some((p) => p.plan.blocked),
)
const payload = computed(() => {
  const selected = (obj: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(obj).filter(([k]) => assigned.value.has(k)))
  return {
    ...props.settings,
    ids: undefined,
    groups: groups.value,
    chapters: chapters.value,
    ranges: selected(props.settings.ranges || {}),
    audioIndexes: selected(props.settings.audioIndexes),
    watermarks: selected(props.settings.watermarks || {}),
  }
})
const duration = (g: Group) =>
  g.ids.reduce((total, id) => total + kept(clip(id), props.settings.ranges || {}), 0)
const description = computed(() =>
  mode.value === 'smart'
    ? '识别剧集编号、Part、上下集和数字序列，同名系列按文件夹区分。'
    : mode.value === 'folder'
      ? '按所在文件夹分别合并。单独选择的文件可能没有文件夹信息。'
      : '按列表顺序连续分组，余下的素材可以手动移组。',
)
async function match(next: string) {
  if (matching.value || submitting.value) return
  mode.value = next
  matching.value = true
  error.value = ''
  try {
    const result = await api<{ groups: Group[] }>('groups', {
      ids: props.clips.map((c) => c.id),
      mode: next,
      size: size.value,
    })
    groups.value = result.groups
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    matching.value = false
  }
}
onMounted(() => match('smart'))
function addGroup() {
  let n = groups.value.length + 1
  while (groups.value.some((g) => g.name === '合并_' + n)) n++
  groups.value.push({ name: '合并_' + n, ids: [] })
}
function move(id: string, from: number, event: Event) {
  const to = Number((event.target as HTMLSelectElement).value)
  if (from === to) return
  if (from >= 0) groups.value[from].ids = groups.value[from].ids.filter((x) => x !== id)
  if (to >= 0) {
    groups.value[to].ids.push(id)
    groups.value[to].ids.sort((a, b) => order.get(a)! - order.get(b)!)
  }
  if (from >= 0 && !groups.value[from].ids.length) groups.value.splice(from, 1)
}
watch(
  payload,
  (data, _, cleanup) => {
    plans.value = []
    error.value = ''
    checking.value = false
    if (!groups.value.length) return
    const invalid = groups.value.findIndex(
      (g) =>
        !g.name.trim() ||
        !g.ids.length ||
        (g.ids.length === 1 &&
          !props.settings.watermarks?.[g.ids[0]]?.length &&
          !edited(clip(g.ids[0]), props.settings.ranges || {})),
    )
    if (invalid >= 0) {
      error.value = '第 ' + (invalid + 1) + ' 组需要名称和至少两个视频，单个视频请先裁剪或设置去水印。'
      return
    }
    checking.value = true
    let current = true
    const timer = window.setTimeout(async () => {
      try {
        const result = await api<typeof plans.value>('batches/plan', data)
        if (current) plans.value = result
      } catch (e) {
        if (current) error.value = (e as Error).message
      } finally {
        if (current) checking.value = false
      }
    }, 200)
    cleanup(() => {
      current = false
      clearTimeout(timer)
    })
  },
  { deep: true },
)
async function submit() {
  if (!ready.value || submitting.value) return
  submitting.value = true
  try {
    const jobs = await api<Job[]>('batches', {
      ...payload.value,
      allowEncode: plans.value.some((x) => !x.plan.copy),
      outputToken: props.destination?.token,
    })
    emit('created', jobs)
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    submitting.value = false
  }
}
</script>
<template>
  <ElDialog
    :model-value="true"
    width="min(820px,95vw)"
    top="5vh"
    class="batch-dialog"
    :show-close="!submitting"
    :close-on-click-modal="false"
    :close-on-press-escape="!submitting"
    @close="emit('close')"
  >
    <template #header
      ><h2><Layers />智能分组与批量合并</h2></template
    >
    <fieldset :disabled="submitting || matching" class="batch-body">
      <div class="toolbar">
        <div class="modes">
          <button v-for="s in strategies" :key="s.id" :aria-pressed="mode === s.id" @click="match(s.id)">
            <component :is="s.icon" />{{ s.title }}
          </button>
        </div>
        <label v-if="mode === 'fixed'"
          >每组
          <input
            type="number"
            aria-label="每组数量"
            v-model.number="size"
            min="2"
            :max="clips.length"
            @change="match('fixed')"
          />
          个</label
        >
        <button @click="addGroup" :disabled="!skipped.length && groups.length >= clips.length">
          <Plus />新建分组
        </button>
      </div>
      <p class="explain">{{ description }} 切换规则会重新分组。</p>
      <div class="options">
        <label><input type="checkbox" v-model="chapters" /><ListVideo />自动章节</label>
        <span>按列表顺序合并，沿用当前输出和剪辑设置</span>
      </div>
      <div class="location" :title="destination?.directory">
        <FolderOpen />{{ destination?.directory || '临时缓存，完成后从任务中心下载' }}
      </div>
      <div class="cards">
        <div v-if="matching" class="empty">正在分析素材…</div>
        <div v-else-if="!groups.length" class="empty">没有匹配的分组。可换用「按数量」或新建分组。</div>
        <section
          v-for="(g, i) in [...groups, { name: '暂不处理', ids: skipped }]"
          :key="i"
          v-show="i < groups.length || g.ids.length"
          :class="{ unmatched: i === groups.length }"
        >
          <div class="group-head">
            <template v-if="i < groups.length">
              <span class="index">{{ String(i + 1).padStart(2, '0') }}</span>
              <label class="filename"
                ><input v-model="g.name" :aria-label="'第 ' + (i + 1) + ' 组文件名'" maxlength="120" />.{{
                  settings.format
                }}</label
              >
              <span>{{ g.ids.length }} 个 · {{ stamp(duration(g)) }}</span>
              <button title="移至暂不处理" @click="groups.splice(i, 1)"><X /></button>
            </template>
            <template v-else
              ><b>暂不处理 · {{ g.ids.length }} 个</b><span>仅保留在原列表</span></template
            >
          </div>
          <div v-if="!g.ids.length" class="empty">从其他素材右侧选择此组，即可移入。</div>
          <div class="entry" v-for="(id, n) of g.ids" :key="id">
            <span class="time">{{
              plans[i]?.chapters?.[n] ? stamp(plans[i].chapters![n].start / 1000) : n + 1
            }}</span>
            <span class="source" :title="clip(id).name"
              >{{ clip(id).name }}<small v-if="clip(id).folder">{{ clip(id).folder }}</small></span
            >
            <select
              :value="i < groups.length ? i : -1"
              :aria-label="'移动 ' + clip(id).name"
              @change="move(id, i < groups.length ? i : -1, $event)"
            >
              <option v-for="(other, k) of groups" :key="k" :value="k">
                {{ k + 1 }} · {{ other.name }}
              </option>
              <option :value="-1">暂不处理</option>
            </select>
          </div>
          <div v-if="plans[i]" class="decision" :class="{ warn: !plans[i].plan.copy }">
            {{
              plans[i].plan.blocked
                ? '仅无损模式不兼容'
                : plans[i].plan.copy
                  ? '无损直出'
                  : plans[i].plan.copyVideo
                    ? '原画直出 · 转换音频'
                    : '高质量转码 · ' + plans[i].plan.acceleration
            }}
            · {{ plans[i].plan.width }} × {{ plans[i].plan.height }} {{ plans[i].plan.reasons.join('，') }}
            <MergeEstimate v-if="plans[i].plan.estimate" :estimate="plans[i].plan.estimate!" compact />
          </div>
        </section>
      </div>
    </fieldset>
    <template #footer>
      <div v-if="error" class="problem">{{ error }}</div>
      <div v-else-if="plans.some((p) => p.plan.blocked)" class="problem">
        请调整分组，或返回主页面切换合并策略。
      </div>
      <div v-else-if="plans.some((p) => !p.plan.copy && !p.plan.copyVideo)" class="problem">
        为兼容输出格式将进行高质量转码，涉及
        {{ plans.filter((p) => !p.plan.copy && !p.plan.copyVideo).length }} 组。
      </div>
      <div v-else-if="plans.some((p) => p.plan.copyVideo)" class="problem">
        部分组仅转换音频，视频保留原画。
      </div>
      <MergeEstimate v-if="ready && totalEstimate" :estimate="totalEstimate" batch />
      <div class="bottom">
        <span>{{
          checking
            ? '正在检查兼容性…'
            : assigned.size + ' / ' + clips.length + ' 个视频 · 最多 ' + concurrency + ' 个任务并行'
        }}</span>
        <button class="primary start-batch" :disabled="!ready || submitting" @click="submit">
          <Play />{{ submitting ? '正在提交…' : '提交 ' + groups.length + ' 个任务' }}
        </button>
      </div>
    </template>
  </ElDialog>
</template>
<style scoped>
.batch-body {
  border: none;
  padding: 0;
  margin: 0;
  min-width: 0;
  max-height: 65vh;
  overflow-y: auto;
  color: var(--ink);
}
.forecast {
  margin: 8px 0 12px;
}
.toolbar,
.modes,
.options,
.bottom,
.group-head,
.entry,
.options label,
.location,
.filename {
  display: flex;
  align-items: center;
  gap: 10px;
}
.toolbar,
.bottom,
.group-head {
  justify-content: space-between;
}
.toolbar,
.bottom,
.options {
  flex-wrap: wrap;
}
.toolbar > button {
  color: var(--accent);
}
.modes {
  padding: 4px;
  background: #f3f5fa;
  border-radius: 10px;
  gap: 3px;
}
.modes button {
  padding: 8px 12px;
  border-radius: 7px;
  font-size: 13px;
}
.modes [aria-pressed='true'] {
  color: var(--accent);
  background: white;
  box-shadow: 0 1px 5px #20204814;
}
.explain,
.location,
.options,
.bottom span,
.group-head > span,
.empty {
  font-size: 12px;
  color: var(--muted);
}
.explain,
.options,
.problem {
  margin: 12px 0;
  line-height: 1.6;
}
.empty {
  padding: 14px;
  text-align: center;
}
section {
  border: 1px solid var(--line);
  border-radius: 12px;
  margin: 10px 0;
  overflow: hidden;
}
.group-head,
.entry,
.decision {
  padding: 8px 14px;
}
.group-head {
  background: #f5f6ff;
}
.group-head .index {
  font-weight: 700;
  color: var(--accent);
}
.filename {
  flex: 1;
  min-width: 0;
  color: var(--muted);
  font-size: 12px;
  gap: 5px;
}
input:not([type='checkbox']),
select {
  color: var(--ink);
  background: white;
  border: 1px solid #dfe3ee;
  border-radius: 6px;
  padding: 6px;
  min-width: 0;
}
.filename input {
  width: min(100%, 240px);
  font-size: 14px;
  font-weight: 600;
}
.filename input:focus,
select:focus {
  outline: 2px solid #9d99ff;
  outline-offset: 1px;
}
.problem {
  text-align: left;
}
input[type='number'] {
  width: 56px;
}
.entry {
  border-top: 1px solid #f0f1f7;
  font-size: 13px;
}
.source {
  flex: 1;
  min-width: 0;
}
.source,
.source small,
.location {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.source small {
  display: block;
  color: var(--muted);
  margin-top: 3px;
}
.time {
  color: #79849d;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
select {
  width: min(32%, 165px);
  font-size: 12px;
}
.unmatched .group-head {
  background: #f5f6f9;
}
.decision {
  font-size: 12px;
  background: #f1fbf8;
  color: #168264;
}
.decision.warn,
.problem {
  color: #b35d0e;
  font-size: 12px;
  background: #fff8ea;
}
.problem {
  padding: 8px 12px;
  border-radius: 8px;
}
.options label {
  font-size: 14px;
  color: var(--ink);
  gap: 5px;
  cursor: pointer;
}
input[type='checkbox'] {
  accent-color: var(--accent);
  width: 16px;
  height: 16px;
}
@media (max-width: 600px) {
  .modes button {
    padding: 7px;
    font-size: 12px;
  }
  .modes svg,
  .index {
    display: none;
  }
  .group-head,
  .entry {
    padding: 8px;
    gap: 6px;
  }
  .group-head > span {
    font-size: 10px;
  }
  .bottom {
    gap: 6px;
  }
  .bottom button {
    width: 100%;
  }
  .batch-body {
    max-height: 58vh;
  }
  .time {
    font-size: 10px;
  }
  .filename input {
    font-size: 12px;
  }
}
</style>
