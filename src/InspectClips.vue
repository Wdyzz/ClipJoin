<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  ScanLine,
  X,
  CircleCheck,
  CircleAlert,
  ArrowRight,
  LoaderCircle,
  WandSparkles,
} from 'lucide-vue-next'
import { clock, bytes, type Clip, type Plan } from './api'
type Sample = { at: number; black: boolean; silent: boolean; unreadable: boolean }
type Result = { id: string; flags: string[]; samples: Sample[] }
const props = defineProps<{ clips: Clip[]; options: object }>()
defineEmits<{ close: []; apply: [format: string]; review: [id: string, at: number] }>()
const panel = ref<HTMLDialogElement>()
const message = ref(''),
  running = ref(false)
const current = ref<Plan>(),
  suggestion = ref<Plan>()
const results = ref<Result[]>([])
const totalSize = computed(() => props.clips.reduce((sum, c) => sum + c.size, 0))
const problems = (s: Sample) =>
  [s.black ? '近黑画面' : '', s.silent ? '静音' : '', s.unreadable ? '未读全' : '']
    .filter(Boolean)
    .join(' · ')
const flagged = (r: Result) => r.flags.length > 0 || r.samples.some(problems)
const count = computed(() => results.value.filter(flagged).length)
const describe = (p: Plan) =>
  p.blocked
    ? '当前设置无法合并'
    : p.copy
      ? '音视频直接拼接'
      : p.copyVideo
        ? '保留原画，仅转码音频'
        : '高质量转码'
let controller: AbortController
async function scan() {
  controller = new AbortController()
  results.value = []
  current.value = suggestion.value = undefined
  message.value = ''
  running.value = true
  try {
    const res = await fetch('/api/inspect', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'X-ClipJoin': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(props.options),
    })
    if (!res.ok || !res.body) throw Error((await res.json()).error || '无法分析')
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    let pending = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const lines = (pending + value).split('\n')
      pending = lines.pop()!
      for (const line of lines) {
        const entry = JSON.parse(line)
        if (entry.preview) {
          current.value = entry.preview
          suggestion.value = entry.suggestion
        } else results.value.push(entry)
      }
    }
    if (results.value.length !== props.clips.length) throw Error('分析中断，请重试')
  } catch (err) {
    message.value = controller.signal.aborted ? '已停止分析' : (err as Error).message
  } finally {
    running.value = false
  }
}
onMounted(() => {
  panel.value?.showModal()
  void scan()
})
onBeforeUnmount(() => {
  controller?.abort()
  panel.value?.close()
})
</script>
<template>
  <dialog ref="panel" class="inspect" @cancel.prevent="$emit('close')">
    <header>
      <h2><ScanLine />智能分析</h2>
      <button aria-label="关闭分析" @click="$emit('close')"><X /></button>
    </header>
    <section class="overview">
      <div>
        <small>原始素材</small><strong>{{ clips.length }} 个 · {{ bytes(totalSize) }}</strong>
      </div>
      <div>
        <small>保留时长</small><strong>{{ current ? clock(current.duration) : '—' }}</strong>
      </div>
      <div>
        <small>输出画面</small><strong>{{ current ? current.width + ' × ' + current.height : '—' }}</strong>
      </div>
      <div>
        <small>建议复核</small><strong :class="{ amber: count }">{{ count }} 个视频</strong>
      </div>
    </section>
    <section v-if="current" class="strategy">
      <b>{{ current.format.toUpperCase() }} · {{ describe(current) }}</b>
      <p>{{ current.reasons.join('，') || '所选素材的编码和轨道兼容。' }} {{ current.warning }}</p>
      <div v-if="suggestion" class="proposal">
        <div>
          <b><WandSparkles />建议使用 {{ suggestion.format.toUpperCase() }} · {{ describe(suggestion) }}</b>
          <p>切换为智能合并和自动分辨率，保留剪辑和水印设置。</p>
        </div>
        <button class="primary" @click="$emit('apply', suggestion.format)">应用建议</button>
      </div>
    </section>
    <div class="heading">
      <b>画面与音轨抽查</b><span>{{ results.length }} / {{ clips.length }}</span>
    </div>
    <progress :max="clips.length" :value="results.length"></progress>
    <p>
      每条素材在保留区间内抽查最多 3 处，每处最长 0.75 秒。点击时间可在原片复核，重复提示来自文件分段比对。
    </p>
    <section class="report">
      <article v-for="(row, i) in results" :key="row.id">
        <CircleAlert v-if="flagged(row)" class="amber" /><CircleCheck v-else class="good" />
        <div>
          <b>{{ clips[i].name }}</b>
          <p>
            {{ clips[i].width }} × {{ clips[i].height }} · {{ clips[i].codec.toUpperCase() }} ·
            {{ +clips[i].fps.toFixed(2) }} fps
          </p>
          <p v-for="flag in row.flags" :key="flag" class="amber">{{ flag }}</p>
        </div>
        <div class="moments">
          <button
            v-for="s of row.samples"
            :key="s.at"
            :class="{ warn: problems(s) }"
            @click="$emit('review', row.id, s.at)"
          >
            {{ clock(s.at) }}.{{ Math.floor(s.at * 10) % 10 }} {{ problems(s) }} <ArrowRight />
          </button>
        </div>
      </article>
      <article v-if="running">
        <LoaderCircle class="spin" />正在抽查 {{ clips[results.length]?.name }}
      </article>
    </section>
    <footer>
      <span>{{ message || (running ? '正在本机分析…' : '抽查完成，未修改原片') }}</span>
      <button v-if="running" @click="controller.abort()">停止分析</button>
      <button v-else-if="message" @click="scan">重新分析</button>
      <button class="secondary" @click="$emit('close')">返回</button>
    </footer>
  </dialog>
</template>
<style scoped>
.inspect {
  width: min(860px, 94vw);
  max-height: 91vh;
  border: none;
  border-radius: 18px;
  padding: 24px;
  color: var(--ink);
  overflow: auto;
}
.inspect::backdrop {
  background: #141f3a88;
  backdrop-filter: blur(3px);
}
header,
footer,
.heading,
.proposal,
.moments,
article,
.proposal b {
  display: flex;
  align-items: center;
  gap: 12px;
}
header,
.heading,
.proposal {
  justify-content: space-between;
}
.overview {
  margin: 22px 0;
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 14px;
}
.overview div {
  display: grid;
  gap: 6px;
}
small,
p,
span {
  color: var(--muted);
  font-size: 13px;
}
strong {
  font-size: 17px;
}
.strategy {
  padding: 16px;
  background: #f3f4ff;
  border-radius: 12px;
  color: #4743be;
}
p {
  margin-top: 5px;
  line-height: 1.6;
}
.proposal {
  margin-top: 12px;
  border-top: 1px solid #dadcfb;
  padding-top: 12px;
  flex-wrap: wrap;
}
.proposal button,
footer button {
  padding: 0 16px;
  height: 36px;
}
.heading,
footer {
  margin-top: 22px;
}
progress {
  accent-color: var(--accent);
  width: 100%;
  height: 7px;
}
.report {
  margin-top: 10px;
  max-height: 36vh;
  overflow: auto;
}
article {
  padding: 14px 0;
  border-top: 1px solid var(--line);
  overflow-wrap: anywhere;
}
.amber {
  color: #b3650c;
}
.good {
  color: #13a476;
}
.moments {
  flex-wrap: wrap;
  justify-content: flex-end;
  margin-left: auto;
  gap: 5px;
}
.moments button {
  background: #f4f6fa;
  border-radius: 6px;
  padding: 7px;
  font-size: 12px;
}
.moments button.warn {
  background: #fff4dc;
  color: #9f5500;
}
.moments svg {
  width: 13px;
  height: 13px;
}
footer span {
  margin-right: auto;
}
@media (max-width: 720px) {
  .overview {
    grid-template-columns: 1fr 1fr;
  }
  article {
    flex-wrap: wrap;
  }
  .moments {
    width: 100%;
    justify-content: flex-start;
  }
  .inspect {
    padding: 16px;
  }
}
</style>
