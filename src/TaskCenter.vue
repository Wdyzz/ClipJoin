<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, computed } from 'vue'
import { ElDialog, ElMessage, ElMessageBox, ElProgress } from 'element-plus'
import {
  ListChecks,
  Download,
  Trash2,
  RotateCcw,
  FileText,
  RefreshCw,
  ListVideo,
  XCircle,
} from 'lucide-vue-next'
import { api, bytes, clock, type Job } from './api'
import { stamp } from './timeline'
defineProps<{ hours: number }>()
const emit = defineEmits<{ removed: [id: string]; log: [id: string] }>()
const open = ref(false)
const rows = ref<Job[]>([])
const busy = ref(false)
const error = ref('')
const filter = ref('all')
const filters = [
  ['all', '全部'],
  ['active', '进行中'],
  ['done', '已完成'],
  ['issues', '失败 / 取消'],
]
const active = (j: Job) => j.status === 'running' || j.status === 'queued'
const pending = computed(() => rows.value.filter(active))
const visible = computed(() => {
  const status = filter.value
  return rows.value
    .filter(
      (j) =>
        status === 'all' ||
        (status === 'active'
          ? active(j)
          : status === 'done'
            ? j.status === 'done'
            : ['failed', 'cancelled'].includes(j.status)),
    )
    .sort(
      (a, b) =>
        Number(active(b)) - Number(active(a)) ||
        (active(a) ? a.created - b.created : b.created - a.created),
    )
})
const date = (n: number) => new Date(n).toLocaleString('zh-CN', { hour12: false })
let timer: number,
  request = 0
async function refresh() {
  const key = ++request
  clearTimeout(timer)
  try {
    const result = await api<Job[]>('jobs')
    if (key !== request) return
    rows.value = result
    error.value = ''
  } catch (e) {
    if (key === request) error.value = (e as Error).message
  } finally {
    if (key === request && (pending.value.length || open.value))
      timer = window.setTimeout(refresh, error.value ? 3500 : pending.value.length ? 1100 : 8000)
  }
}
onMounted(refresh)
onBeforeUnmount(() => {
  request++
  clearTimeout(timer)
})
function show() {
  filter.value = 'all'
  open.value = true
  void refresh()
}
defineExpose({ show, refresh })
async function action(j: Job, kind: 'cancel' | 'retry' | 'delete') {
  if (busy.value) return
  busy.value = true
  try {
    if (kind === 'delete') {
      await ElMessageBox.confirm(
        '删除「' + j.name + '」的缓存和下载链接？原片与另存的成品会保留。',
        '删除成品缓存',
        { confirmButtonText: '确认删除', cancelButtonText: '取消', type: 'warning' },
      )
      await api('jobs/' + j.id, undefined, 'DELETE')
      emit('removed', j.id)
    } else {
      await api('jobs/' + j.id + '/' + kind, {})
      if (kind === 'retry') filter.value = 'all'
    }
    await refresh()
  } catch (e) {
    if (e instanceof Error) ElMessage.error(e.message)
  } finally {
    busy.value = false
  }
}
function exportText(j: Job) {
  const text = j.chapters!.map((c) => stamp(c.start / 1000) + ' ' + c.title).join('\r\n')
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob(['\uFEFF' + text], { type: 'text/plain;charset=utf-8' }))
  a.download = j.name.replace(/\.[^.]+$/, '') + '_章节.txt'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}
</script>
<template>
  <button class="task-launch" @click="show" title="任务中心">
    <ListChecks />任务中心<b v-if="pending.length">{{ pending.length }}</b>
  </button>
  <ElDialog v-model="open" width="min(780px,95vw)" top="6vh" class="task-dialog" append-to-body>
    <template #header
      ><h2><ListChecks />任务中心</h2></template
    >
    <div class="task-center">
      <div class="tabs">
        <button v-for="[id, text] in filters" :key="id" :aria-pressed="filter === id" @click="filter = id">
          {{ text }}
        </button>
        <button @click="refresh" aria-label="刷新任务"><RefreshCw /></button>
      </div>
      <p class="tip">
        当前会话 · 运行 {{ rows.filter((j) => j.status === 'running').length }} 个 · 排队
        {{ rows.filter((j) => j.status === 'queued').length }} 个 · 成品闲置 {{ hours }} 小时后清理
      </p>
      <p v-if="error" class="issue">{{ error }}</p>
      <div class="tasks">
        <p v-if="!visible.length" class="empty">暂无任务</p>
        <article v-for="j in visible" :key="j.id" :data-status="j.status" class="task-item">
          <div class="headline">
            <b>{{ j.name }}</b
            ><span :class="j.status">{{ j.stage }}</span>
          </div>
          <div class="meta">
            {{ date(j.created) }} · {{ j.count }} 个素材 · {{ j.plan.width }} × {{ j.plan.height }} ·
            {{ clock(j.result?.duration || j.plan.duration) }}
            <span v-if="j.result"> · {{ bytes(j.result.size) }}</span> ·
            {{ j.plan.copy ? '无损直出' : j.acceleration }}
          </div>
          <ElProgress v-if="j.status === 'running'" :percentage="j.percent" :stroke-width="6" />
          <div v-if="j.status==='running'" class="meta">
            已用 {{clock(j.elapsed)}} · 预计剩余 {{j.eta==null?'计算中':clock(j.eta)}}
            <span v-if="j.speed"> · {{j.speed.toFixed(1)}}×</span>
          </div>
          <div v-if="j.savedPath" class="saved">已保存到 {{ j.savedPath }}</div>
          <div v-if="j.error || j.saveError" class="issue">{{ j.error || j.saveError }}</div>
          <div class="commands">
            <button v-if="j.chapters?.length" @click="exportText(j)">
              <ListVideo />导出章节 ({{ j.chapters.length }})
            </button>
            <button v-if="j.status !== 'queued'" @click="emit('log', j.id)"><FileText />日志</button>
            <button v-if="active(j)" class="danger" :disabled="busy" @click="action(j, 'cancel')">
              <XCircle />取消任务
            </button>
            <button
              v-else-if="j.status !== 'done' && j.batchId"
              :disabled="busy"
              @click="action(j, 'retry')"
            >
              <RotateCcw />重试
            </button>
            <template v-if="j.status === 'done'">
              <button class="danger" :disabled="busy" @click="action(j, 'delete')">
                <Trash2 />删除缓存
              </button>
              <a :href="'/api/jobs/' + j.id + '/download'" download><Download />下载</a>
            </template>
          </div>
        </article>
      </div>
    </div>
  </ElDialog>
</template>
<style scoped>
.task-launch b {
  font-weight: 600;
  background: var(--accent);
  color: #fff;
  border-radius: 10px;
  padding: 1px 5px;
  font-size: 11px;
}
.tabs,
.headline,
.commands {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.tabs button {
  padding: 7px 12px;
  border-radius: 7px;
  font-size: 13px;
}
.tabs button:last-child {
  margin-left: auto;
}
.tabs [aria-pressed='true'] {
  color: var(--accent);
  background: #eeedff;
  font-weight: 600;
}
.tip,
.meta,
.empty,
.saved,
.issue {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.7;
  margin: 10px 0;
  overflow-wrap: anywhere;
}
.empty {
  text-align: center;
  padding: 40px;
}
.issue,
.failed {
  color: #bd4437;
}
.tasks {
  max-height: 60vh;
  overflow: auto;
}
article {
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 16px;
  margin-bottom: 10px;
}
.headline {
  justify-content: space-between;
  align-items: start;
  color: var(--ink);
}
.headline b {
  flex: 1;
  overflow-wrap: anywhere;
}
.headline span {
  font-size: 12px;
  max-width: 55%;
}
.running,
.queued,
.commands a {
  color: var(--accent);
}
.done,
.saved {
  color: #168264;
}
.cancelled {
  color: var(--muted);
}
.commands {
  justify-content: flex-end;
  margin-top: 14px;
  gap: 16px;
  font-size: 13px;
}
.commands button,
.commands a {
  gap: 4px;
}
.commands svg {
  width: 15px;
  height: 15px;
}
@media (max-width: 600px) {
  .tabs {
    gap: 4px;
  }
  .tabs button {
    padding: 6px;
    font-size: 12px;
  }
  article {
    padding: 12px;
  }
  .commands {
    gap: 10px;
    font-size: 12px;
  }
}
@media (max-width: 420px) {
  .task-launch svg {
    display: none;
  }
}
</style>
