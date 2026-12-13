<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElDialog } from 'element-plus'
import {
  Cpu,
  Flame,
  Gauge,
  HardDrive,
  MemoryStick,
  PlugZap,
  Video,
  Zap,
} from 'lucide-vue-next'
import { api, bytes, type HardwareSample } from './api'

const MiB = 1024 * 1024
const sample = ref<HardwareSample>()
const open = ref(false)
type Series = 'enc' | 'dec' | 'cpu' | 'disk'
const history = ref<Record<Series, number[]>>({ enc: [], dec: [], cpu: [], disk: [] })
let timer = 0
let alive = true

function push(key: Series, value: number) {
  const list = history.value[key]
  list.push(value)
  if (list.length > 60) list.shift()
}

async function tick() {
  if (!alive) return
  if (!document.hidden) {
    try {
      const next = await api<HardwareSample>('monitor')
      sample.value = next
      const gpu = next.gpus[0]
      push('cpu', next.cpu.usage)
      if (gpu) {
        push('enc', gpu.enc ?? 0)
        push('dec', gpu.dec ?? 0)
      }
      if (next.disk) push('disk', (next.disk.read + next.disk.write) / MiB)
    } catch {
      // 服务未就绪时保持上一次数值，不打扰用户。
    }
  }
  timer = window.setTimeout(tick, 1000)
}

onMounted(() => {
  void tick()
})
onBeforeUnmount(() => {
  alive = false
  clearTimeout(timer)
})

const gpu = computed(() => sample.value?.gpus[0])
const cpuUsage = computed(() => sample.value?.cpu.usage ?? 0)
const memPercent = computed(() => {
  const g = gpu.value
  return g && g.memTotal ? Math.round((g.memUsed / g.memTotal) * 100) : 0
})
const memText = computed(() => {
  const g = gpu.value
  return g ? bytes(g.memUsed * MiB) + ' / ' + bytes(g.memTotal * MiB) : '—'
})
const readText = computed(() => (sample.value?.disk ? (sample.value.disk.read / MiB).toFixed(1) : '—'))
const writeText = computed(() => (sample.value?.disk ? (sample.value.disk.write / MiB).toFixed(1) : '—'))
const diskText = computed(() =>
  sample.value?.disk ? readText.value + ' / ' + writeText.value + ' MB/s' : '—',
)

function points(values: number[], max: number) {
  if (values.length < 2) return ''
  const top = Math.max(1, max)
  const step = 100 / (values.length - 1)
  return values
    .map((value, i) => {
      const x = i * step
      const y = 31 - Math.min(1, Math.max(0, value) / top) * 29
      return x.toFixed(2) + ',' + y.toFixed(2)
    })
    .join(' ')
}
const percentLine = (values: number[]) => points(values, 100)
const diskScale = computed(() => Math.max(1, ...history.value.disk))
const diskLine = computed(() => points(history.value.disk, diskScale.value))
</script>

<template>
  <button class="monitor-launch" title="实时硬件监控" @click="open = true">
    <Gauge />
    <span>硬件监控</span>
  </button>
  <ElDialog
    v-model="open"
    append-to-body
    width="min(720px, 94vw)"
    class="monitor-dialog"
  >
    <template #header>
      <h2><Gauge />实时硬件监控</h2>
    </template>
    <div class="monitor">
      <div v-if="gpu" class="gpu-line">
        <Zap />
        <b>{{ gpu.name }}</b>
        <span v-if="sample?.cpu.model" class="model">{{ sample.cpu.model }}</span>
        <span v-if="gpu.temp != null" class="meta"><Flame />{{ gpu.temp }} °C</span>
        <span v-if="gpu.power != null" class="meta"><PlugZap />{{ gpu.power }} W</span>
      </div>
      <p v-else class="empty">未检测到 NVIDIA GPU，仅显示 CPU 与磁盘</p>
      <div class="metrics">
        <template v-if="gpu">
          <article class="metric">
            <header><Zap /><span>GPU 编码</span><b>{{ gpu.enc == null ? '—' : gpu.enc + '%' }}</b></header>
            <svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none">
              <line class="base" x1="0" y1="31.5" x2="100" y2="31.5" />
              <polyline :points="percentLine(history.enc)" />
            </svg>
          </article>
          <article class="metric">
            <header><Video /><span>GPU 解码</span><b>{{ gpu.dec == null ? '—' : gpu.dec + '%' }}</b></header>
            <svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none">
              <line class="base" x1="0" y1="31.5" x2="100" y2="31.5" />
              <polyline :points="percentLine(history.dec)" />
            </svg>
          </article>
          <article class="metric">
            <header><MemoryStick /><span>显存</span><b>{{ memPercent }}%</b></header>
            <div class="bar"><i :style="{ width: memPercent + '%' }"></i></div>
            <small>{{ memText }}</small>
          </article>
        </template>
        <article class="metric">
          <header><Cpu /><span>CPU</span><b>{{ cpuUsage }}%</b></header>
          <svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none">
            <line class="base" x1="0" y1="31.5" x2="100" y2="31.5" />
            <polyline :points="percentLine(history.cpu)" />
          </svg>
          <small>{{ sample?.cpu.cores || '—' }} 线程</small>
        </article>
        <article class="metric">
          <header><HardDrive /><span>磁盘</span><b>{{ diskText }}</b></header>
          <svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none">
            <line class="base" x1="0" y1="31.5" x2="100" y2="31.5" />
            <polyline :points="diskLine" />
          </svg>
          <small>读 {{ readText }} · 写 {{ writeText }} MB/s</small>
        </article>
      </div>
      <p class="tip">每 1 秒采样 · 页面隐藏时暂停 · 数据仅来自本机</p>
    </div>
  </ElDialog>
</template>

<style scoped>
.monitor-launch {
  font-size: 13px;
  gap: 6px;
}
.monitor {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.gpu-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.4;
}
.gpu-line b {
  color: var(--ink);
  font-weight: 600;
}
.gpu-line .lucide {
  width: 16px;
  height: 16px;
  color: var(--accent);
}
.gpu-line .meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.gpu-line .meta .lucide {
  width: 15px;
  height: 15px;
}
.model {
  color: #9aa4b8;
}
.metrics {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.metric {
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 12px 14px;
  background: #fff;
}
.metric header {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--muted);
  font-size: 13px;
}
.metric header .lucide {
  width: 16px;
  height: 16px;
  color: var(--accent);
}
.metric header b {
  margin-left: auto;
  color: var(--ink);
  font-size: 15px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.spark {
  width: 100%;
  height: 34px;
  display: block;
  margin-top: 8px;
  overflow: visible;
}
.spark polyline {
  fill: none;
  stroke: var(--accent);
  stroke-width: 1.6;
  stroke-linejoin: round;
  vector-effect: non-scaling-stroke;
}
.spark .base {
  stroke: #eef0f7;
  stroke-width: 1;
  vector-effect: non-scaling-stroke;
}
.bar {
  height: 8px;
  border-radius: 5px;
  background: #eef0f7;
  margin-top: 12px;
  overflow: hidden;
}
.bar i {
  display: block;
  height: 100%;
  border-radius: 5px;
  background: var(--accent);
  transition: width 0.4s;
}
.metric small {
  display: block;
  margin-top: 7px;
  color: var(--muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.empty {
  color: var(--muted);
  font-size: 13px;
  text-align: center;
  padding: 8px 0;
}
.tip {
  color: var(--muted);
  font-size: 12px;
  text-align: center;
}
@media (max-width: 600px) {
  .metrics {
    grid-template-columns: 1fr;
  }
}
</style>
