<script setup lang="ts">
import { computed, onMounted, ref, watch, nextTick, reactive } from 'vue'
import {
  ElDialog,
  ElInput,
  ElInputNumber,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElProgress,
  ElSelect,
} from 'element-plus'
import {
  ScanLine,
  CircleHelp,
  ShieldCheck,
  Settings2,
  RotateCcw,
  Info,
  Zap,
  Cpu,
  Combine,
  Download,
  Trash2,
  CheckCircle2,
  TriangleAlert,
  FileText,
  HardDrive,
  XCircle,
  ArrowRight,
  MonitorPlay,
  Scissors,
  ListVideo,
  GripVertical,
  CircleDashed,
  QrCode,
  Copy,
  Check,
  Smartphone,
  FolderOpen,
} from 'lucide-vue-next'
import ClipList from './ClipList.vue'
import HardwareMonitor from './HardwareMonitor.vue'
import DesktopStatus from './DesktopStatus.vue'
import InspectClips from './InspectClips.vue'
import MergeEstimate from './MergeEstimate.vue'
import { applyCuts, compact, edited, type Ranges } from './timeline'
import TimelineEditor from './TimelineEditor.vue'
import WatermarkEditor from './WatermarkEditor.vue'
import { currentMarks, type MarkMap } from './watermark'
import SmartCut from './SmartCut.vue'
import BatchEditor from './BatchEditor.vue'
import TaskCenter from './TaskCenter.vue'
import CacheManager from './CacheManager.vue'
import QRCode from 'qrcode'
import {
  api,
  bytes,
  clock,
  collator,
  type Clip,
  type Config,
  type Job,
  type Plan,
  type SmartCutSuggestion,
} from './api'

const PREFS_KEY = 'clipjoin.prefs'
const loadedPrefs = (() => {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')
  } catch {
    return {}
  }
})()
const config = ref<Config>()
const clips = ref<Clip[]>([])
const batching = ref(false)
const chapters = ref(false)
const center = ref<InstanceType<typeof TaskCenter>>()
function submitted(batch: Job[]) {
  batching.value = false
  ElMessage.success('已提交 ' + batch.length + ' 个任务')
  center.value?.show()
}
const ranges = ref<Ranges>({})
const editorId = ref('')
const reviewAt = ref<number>()
const inspecting = ref(false)
function applySuggestion(container: string) {
  format.value = container
  resolution.value = mode.value = 'auto'
  inspecting.value = false
  ElMessage.success('已应用推荐的容器、智能合并和自动分辨率')
}
watch(editorId, (id) => {
  if (!id) reviewAt.value = undefined
})
const markId = ref('')
const marks = ref<MarkMap>({})
function openMarks(id: string) {
  if (!config.value?.watermark) {
    void ElMessageBox.alert(
      '请安装 Python 3、opencv-python-headless 和 numpy 后重启 ClipJoin。安装命令见 README。其他功能可以继续使用。',
      '去水印组件未就绪',
    )
    return
  }
  markId.value = id
}
function applyTimeline(order: Clip[], value: Ranges) {
  clips.value = order
  ranges.value = compact(order, value)
  editorId.value = ''
}
const smartcut = ref(false)
// Turn confirmed suggestions into the same Ranges model the editor uses.
function applySmartCut(list: SmartCutSuggestion[]) {
  const grouped = new Map<string, { start: number; end: number }[]>()
  for (const item of list) {
    const cuts = grouped.get(item.clipId) || []
    cuts.push({ start: item.start, end: item.end })
    grouped.set(item.clipId, cuts)
  }
  const next: Ranges = { ...ranges.value }
  let target = ''
  for (const [id, cuts] of grouped) {
    const clip = clips.value.find((c) => c.id === id)
    if (!clip) continue
    const kept = applyCuts(clip, ranges.value, cuts)
    if (!kept) continue
    next[id] = kept
    target ||= id
  }
  ranges.value = compact(clips.value, next)
  smartcut.value = false
  // Open the editor so every suggested border can still be reviewed.
  if (target && config.value?.timeline) editorId.value = target
}
const busy = ref(false)
const nvPreset = ref<'p2' | 'p4' | 'p6'>(loadedPrefs.nvPreset || 'p6')
const hardware = ref<'auto' | 'gpu' | 'cpu'>(loadedPrefs.hardware || 'auto')
const legacyLocal = computed(
  () => config.value && config.value.watermark === undefined && location.hostname === '127.0.0.1',
)
const outputDir = computed(() => config.value?.outputDir || 'cache/.runtime-' + (location.port || 3000))
const help = ref(false),
  logs = ref(false),
  log = ref(''),
  share = ref(false),
  shareQr = ref(''),
  shareUrl = ref(''),
  shareCopied = ref(false),
  shareBusy = ref(false)
const format = ref(loadedPrefs.format || 'mp4'),
  mode = ref(loadedPrefs.mode || 'auto'),
  resolution = ref(loadedPrefs.resolution || 'auto'),
  engine = ref(loadedPrefs.engine || 'auto')
const name = ref(''),
  fallback = ref('merged_' + Date.now())
const width = ref(loadedPrefs.width || 1920),
  height = ref(loadedPrefs.height || 1080)
const preview = ref<Plan>(),
  planError = ref(''),
  loading = ref(false)
const job = ref<Job>(),
  submitting = ref(false),
  interrupted = ref(false)
const destination = ref<{ token: string; directory: string }>()
const choosing = ref(false)
async function chooseOutput() {
  choosing.value = true
  try {
    const folder = await api<{ token: string; directory: string } | undefined>('local/output', {})
    if (folder) destination.value = folder
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    choosing.value = false
  }
}
async function clearOutput() {
  destination.value = undefined
  await api('local/output', undefined, 'DELETE').catch(() => {})
}
async function cleaned(removed: string[]) {
  void center.value?.refresh()
  clips.value = clips.value.filter((c) => !removed.includes(c.id))
  if (job.value && removed.includes(job.value.id)) {
    job.value = undefined
    share.value = false
    log.value = ''
  }
  const setup = await api<Config>('config').catch(() => undefined)
  if (config.value && setup) config.value.limits = setup.limits
}
const audioIndexes = ref<Record<string, number>>({})
// 后端偏好：导入后空闲时是否预分析特征。
const warm = ref(true)
async function setWarm(value: boolean) {
  warm.value = value
  await api('prefs', { warm: value }).catch(() => {})
}
function selectedTracks(tracks: Record<string, number>) {
  const valid: Record<string, number> = {}
  for (const clip of clips.value) {
    const i = tracks?.[clip.id]
    if (Number.isInteger(i) && i > 0 && clip.audios?.[i]) valid[clip.id] = i
  }
  return valid
}
const running = computed(() => job.value?.status === 'running')
const deleting = ref(false)
const locked = computed(() => running.value || submitting.value || deleting.value || choosing.value)
const presets = [
  ['auto', '自动（最大分辨率）'],
  ['1920x1080', '1080p · 1920 × 1080'],
  ['2560x1440', '2K · 2560 × 1440'],
  ['3840x2160', '4K · 3840 × 2160'],
  ['custom', '自定义宽高'],
]
const strategies = [
  ['auto', '智能合并（优先无损）'],
  ['copy', '仅无损直接合并'],
  ['encode', '统一编码（高质量转码）'],
]
const ids = computed(() => clips.value.map((c) => c.id))
const singleMarked = computed(() => clips.value.length === 1 && !!marks.value[clips.value[0].id]?.length)
const singleCut = computed(
  () => clips.value.length === 1 && (singleMarked.value || edited(clips.value[0], ranges.value)),
)
const options = computed(() => {
  const [w, h] = resolution.value.split('x').map(Number)
  return {
    ids: ids.value,
    watermarks: config.value?.watermark ? currentMarks(clips.value, marks.value) : undefined,
    ranges: config.value?.timeline ? compact(clips.value, ranges.value) : undefined,
    format: format.value,
    mode: mode.value,
    engine: engine.value,
    hardware: hardware.value,
    nvPreset: nvPreset.value,
    audioIndexes: selectedTracks(audioIndexes.value),
    resolution:
      resolution.value === 'auto'
        ? 'auto'
        : resolution.value === 'custom'
          ? { width: width.value, height: height.value }
          : { width: w, height: h },
  }
})
const canStart = computed(
  () =>
    (clips.value.length >= 2 || singleCut.value) &&
    !!preview.value &&
    !preview.value.blocked &&
    !loading.value &&
    !busy.value &&
    !locked.value &&
    !!config.value,
)
const eta = computed(() => {
  const j = job.value
  if (j?.eta != null) return clock(j.eta)
  return j?.percent && j.elapsed ? clock(Math.ceil((j.elapsed * (100 - j.percent)) / j.percent)) : '计算中'
})
function reset() {
  chapters.value = false
  destination.value = undefined
  nvPreset.value = 'p6'
  hardware.value = 'auto'
  format.value = 'mp4'
  mode.value = engine.value = resolution.value = 'auto'
  width.value = 1920
  height.value = 1080
  name.value = ''
  fallback.value = 'merged_' + Date.now()
}
let revision = 0
const completed = ref(0)
// Persist user-chosen output params so a page refresh doesn't reset them.
watch(
  [nvPreset, hardware, format, mode, resolution, engine, width, height],
  () => {
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        nvPreset: nvPreset.value,
        hardware: hardware.value,
        format: format.value,
        mode: mode.value,
        resolution: resolution.value,
        engine: engine.value,
        width: width.value,
        height: height.value,
      }),
    )
  },
  { flush: 'post' },
)
watch([options, busy, completed], async () => {
  const version = ++revision
  preview.value = undefined
  planError.value = ''
  loading.value = false
  if (busy.value || (clips.value.length < 2 && !singleCut.value)) return
  loading.value = true
  try {
    const p = await api<Plan>('plan', options.value)
    if (version === revision) preview.value = p
  } catch (e) {
    if (version === revision) planError.value = (e as Error).message
  } finally {
    if (version === revision) loading.value = false
  }
})
async function connect() {
  try {
    const setup = await api<Config>('config')
    const session = await api<{
      clips: Clip[]
      job?: Job
      output?: { token: string; directory: string } | null
    }>('session')
    const order = sessionStorage.getItem('order')?.split(',') || []
    const rank = (c: Clip) => (order.includes(c.id) ? order.indexOf(c.id) : Infinity)
    clips.value = session.clips.sort((a, b) => rank(a) - rank(b) || collator.compare(a.name, b.name))
    if (setup.timeline) {
      if (setup.watermark) {
        try {
          marks.value = currentMarks(
            clips.value,
            JSON.parse(sessionStorage.getItem('clipjoin.marks') || '{}'),
          )
        } catch {
          marks.value = {}
        }
      }
      try {
        ranges.value = compact(clips.value, JSON.parse(sessionStorage.getItem('clipjoin.timeline') || '{}'))
      } catch {
        ranges.value = {}
      }
      try {
        audioIndexes.value = selectedTracks(JSON.parse(sessionStorage.getItem('clipjoin.tracks') || '{}'))
      } catch {
        audioIndexes.value = {}
      }
    }
    job.value = session.job
    // 恢复持久化的保存位置（prefs.outputDir 跨进程保留，每次 connect 都会懒加载进当前 owner）
    if (session.output) destination.value = session.output
    // Old instances cache their latest job until expiry even after its file is removed.
    if (!setup.deleteResult && session.job?.id === localStorage.getItem('clipjoin.lastDeleted'))
      job.value = undefined
    const preset = session.job?.plan.nvPreset
    if (preset === 'p2' || preset === 'p4' || preset === 'p6') nvPreset.value = preset
    config.value = setup
    void api<{ warm: boolean }>('prefs')
      .then((value) => {
        warm.value = value.warm !== false
      })
      .catch(() => {})
    if (running.value) void poll()
  } catch {
    setTimeout(connect, 3500)
  }
}
watch(ids, (list) => sessionStorage.setItem('order', list.join(',')))
watch([ids, marks], () => {
  if (config.value?.watermark)
    sessionStorage.setItem('clipjoin.marks', JSON.stringify(currentMarks(clips.value, marks.value)))
})
watch([ids, ranges, audioIndexes], () => {
  if (config.value?.timeline) {
    sessionStorage.setItem('clipjoin.timeline', JSON.stringify(compact(clips.value, ranges.value)))
    sessionStorage.setItem('clipjoin.tracks', JSON.stringify(selectedTracks(audioIndexes.value)))
  }
})
onMounted(connect)
async function poll() {
  if (!job.value || !running.value) return
  const id = job.value.id
  try {
    const prevStatus = job.value.status
    const state = await api<Job>('jobs/' + id)
    if (job.value?.id !== id) return
    job.value = state
    interrupted.value = false
    if (prevStatus === 'running' && job.value.status === 'done') {
      completed.value++
      void cleanUpUsed()
    }
  } catch (e) {
    if (job.value?.id !== id) return
    if ((e as Error).message.includes('过期')) {
      job.value.status = 'failed'
      job.value.stage = '任务已过期'
      job.value.error = '请重新上传文件'
    } else interrupted.value = true
  }
  if (running.value) setTimeout(poll, interrupted.value ? 2500 : 550)
}
async function start() {
  if (!canStart.value) return
  submitting.value = true
  const usedIds = ids.value
  try {
    job.value = await api<Job>('jobs', {
      ...options.value,
      chapters: config.value?.batches && chapters.value,
      name: name.value.trim() || fallback.value,
      outputToken: destination.value?.token,
      allowEncode: !preview.value?.copy,
    })
    ;(job.value as unknown as { usedIds: string[] }).usedIds = usedIds
    void center.value?.refresh()
    interrupted.value = false
    await nextTick()
    document.querySelector('.job')?.scrollIntoView({ behavior: 'smooth', block: 'end' })
    void poll()
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    submitting.value = false
  }
}
async function cleanUpUsed() {
  const j = job.value as (Job & { usedIds?: string[] }) | undefined
  const ids = j?.usedIds
  if (!ids?.length) return
  const toRemove = ids.filter((id) => clips.value.some((c) => c.id === id))
  if (!toRemove.length) return
  try {
    await ElMessageBox.confirm(
      '合并完成。是否从列表中移除这 ' + toRemove.length + ' 个已使用的视频，以释放磁盘空间？',
      '清理已用素材',
      { confirmButtonText: '立即移除', cancelButtonText: '保留', type: 'info' },
    )
  } catch {
    return
  }
  busy.value = true
  try {
    for (const id of toRemove) {
      try {
        await api('files/' + id, undefined, 'DELETE')
      } catch (e) {
        if (!(e as Error).message.includes('过期')) ElMessage.error((e as Error).message)
      }
    }
    clips.value = clips.value.filter((c) => !toRemove.includes(c.id))
    ElMessage.success('已清理 ' + toRemove.length + ' 个素材')
  } finally {
    busy.value = false
  }
}
async function cancel() {
  try {
    await api('jobs/' + job.value?.id + '/cancel', {})
  } catch (e) {
    ElMessage.error((e as Error).message)
  }
}
async function showLog(id = job.value?.id) {
  try {
    log.value = (await api<{ log: string }>('jobs/' + id + '/log')).log
    logs.value = true
  } catch (e) {
    ElMessage.error((e as Error).message)
  }
}
async function deleteResult() {
  const target = job.value
  if (locked.value || !target?.result) return
  deleting.value = true
  try {
    await ElMessageBox.confirm(
      '将从服务器永久删除「' +
        target.result.name +
        '」（' +
        bytes(target.result.size) +
        '）。原片、已下载和已另存的成品会保留。',
      '删除合并视频？',
      {
        type: 'warning',
        confirmButtonText: '确认删除',
        cancelButtonText: '取消',
        confirmButtonClass: 'el-button--danger',
        autofocus: false,
      },
    )
    const route = 'jobs/' + target.id
    if (config.value?.deleteResult) {
      await api(route, undefined, 'DELETE')
    } else if (import.meta.env.VITE_UPGRADE_PORT && location.hostname === '127.0.0.1') {
      const res = await fetch('http://127.0.0.1:' + import.meta.env.VITE_UPGRADE_PORT + '/api/' + route, {
        method: 'DELETE',
        credentials: 'include',
        headers: { 'X-ClipJoin': '1' },
        signal: AbortSignal.timeout(15000),
      })
      if (!res.ok) throw new Error('删除失败，请确认视频已完成下载后重试')
      localStorage.setItem('clipjoin.lastDeleted', target.id)
    } else {
      throw new Error('当前服务版本不支持删除，请先保存下载，再重启服务')
    }
    if (job.value?.id === target.id) job.value = undefined
    void center.value?.refresh()
    log.value = ''
    ElMessage.success('已删除合并视频')
  } catch (e) {
    if (e !== 'cancel' && e !== 'close') ElMessage.error((e as Error).message)
  } finally {
    deleting.value = false
  }
}

async function onShare() {
  const target = job.value
  if (!target?.result || shareBusy.value) return
  shareBusy.value = true
  try {
    const res = await fetch('/api/jobs/' + target.id + '/share', {
      method: 'POST',
      headers: { 'X-ClipJoin': '1' },
      credentials: 'include',
    })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || '生成分享链接失败')
    const port = location.port ? ':' + location.port : ''
    const host = data.ips?.[0] || location.hostname || 'localhost'
    shareUrl.value = `${location.protocol}//${host}${port}/s/${data.token}`
    shareQr.value = await QRCode.toDataURL(shareUrl.value, { margin: 2, width: 256 })
    shareCopied.value = false
    share.value = true
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    shareBusy.value = false
  }
}

async function copyShareUrl() {
  try {
    await navigator.clipboard.writeText(shareUrl.value)
    shareCopied.value = true
    setTimeout(() => (shareCopied.value = false), 2000)
  } catch {
    ElMessage.warning('浏览器不支持自动复制，请手动选中链接复制')
  }
}
</script>

<template>
  <header class="top">
    <div class="wrap">
      <div class="brand">
        <svg width="37" height="37" viewBox="0 0 40 40" aria-hidden="true">
          <path fill="#a8adff" d="M3 11Q3 4 10 4H22Q29 4 29 11V24Q29 31 22 31H10Q3 31 3 24Z" />
          <rect x="10" y="10" width="28" height="27" rx="7" fill="#5954ed" />
          <path d="M20 18Q20 16 22 17L31 22.5Q32 23.5 31 24.5L22 30Q20 31 20 29Z" fill="white" /></svg
        >ClipJoin <small v-if="config?.version" class="version">v{{ config.version }}</small>
      </div>
      <div class="links">
        <span class="online" :class="{ waiting: !config }">{{
          config ? '服务已连接' : '正在连接服务'
        }}</span><i></i>
        <HardwareMonitor />
        <DesktopStatus :version="config?.version" />
        <TaskCenter
          v-if="config?.batches"
          ref="center"
          :hours="config.limits.hours"
          @removed="(id) => cleaned([id])"
          @log="showLog"
        />
        <CacheManager v-if="config?.version" :disabled="locked || busy" @cleaned="cleaned" />
        <button @click="help = true"><CircleHelp />使用帮助</button>
      </div>
    </div>
  </header>
  <main class="wrap">
    <div class="intro">
      <div>
        <h1>视频合并</h1>
        <p>将多个视频按顺序合并为一个文件，优先保留原始画质。</p>
      </div>
      <div class="analysis-tools">
        <button
          v-if="config?.inspect && clips.length"
          class="secondary inspect-trigger"
          :disabled="busy || locked"
          @click="inspecting = true"
        >
          <ScanLine />智能分析
        </button>
        <span v-if="config" class="chip"
          ><Cpu />{{
            config.devices[0]?.engine ? config.devices[0].engine + ' GPU 加速可用' : 'CPU 回退可用'
          }}</span
        >
      </div>
    </div>
    <p v-if="legacyLocal" class="note legacy">
      <Info />当前窗口使用旧版服务。双击 start.cmd 可打开新版网页。
    </p>
    <div class="layout">
      <ClipList
        v-model="clips"
        v-model:busy="busy"
        v-model:audioIndexes="audioIndexes"
        :config="config"
        :ranges="ranges"
        :marks="marks"
        @watermark="openMarks"
        @edit="editorId = $event"
        @batch="batching = true"
        @smartcut="smartcut = true"
        :locked="locked"
        @limits="config && (config.limits = $event)"
      />
      <section class="card settings">
        <div class="card-head">
          <h2><Settings2 />输出设置</h2>
          <button :disabled="locked" @click="reset"><RotateCcw />重置</button>
        </div>
        <div class="controls">
          <div class="field">
            <label>输出格式</label>
            <div class="segments">
              <button
                v-for="ext in ['mp4', 'mkv', 'mov', 'webm']"
                :key="ext"
                :aria-pressed="format === ext"
                :disabled="locked"
                @click="format = ext"
              >
                {{ ext === 'webm' ? 'WebM' : ext.toUpperCase() }}
              </button>
            </div>
          </div>
          <div class="field">
            <label for="filename">文件名</label>
            <el-input
              id="filename"
              v-model="name"
              :placeholder="fallback"
              :disabled="locked"
              maxlength="120"
              clearable
            >
              <template #suffix>.{{ format }}</template>
            </el-input>
          </div>
          <div v-if="config?.desktop" class="field">
            <div class="destination-head">
              <label>保存位置</label>
              <button v-if="destination" :disabled="locked" @click="clearOutput">恢复默认</button>
            </div>
            <button
              class="destination"
              :title="destination?.directory"
              :disabled="locked || busy"
              @click="chooseOutput"
            >
              <FolderOpen /><span>{{
                choosing ? '等待选择文件夹…' : destination?.directory || '临时缓存，完成后下载'
              }}</span>
              <b>{{ destination ? '更改' : '选择' }}</b>
            </button>
          </div>
          <div class="field">
            <label for="resolution">输出分辨率</label>
            <el-select id="resolution" v-model="resolution" :disabled="locked">
              <el-option
                v-for="[v, t] of presets"
                :key="v"
                :value="v"
                :label="
                  v === 'auto' && preview ? '自动（' + preview.width + ' × ' + preview.height + '）' : t
                "
              />
            </el-select>
            <div class="dimensions" v-if="resolution === 'custom'">
              <el-input-number
                v-model="width"
                :controls="false"
                :min="2"
                :max="8192"
                :step="2"
                :disabled="locked"
                aria-label="宽度"
              />
              ×
              <el-input-number
                v-model="height"
                :controls="false"
                :min="2"
                :max="8192"
                :step="2"
                :disabled="locked"
                aria-label="高度"
              />
            </div>
          </div>
          <div class="field">
            <label for="mode">合并策略</label>
            <el-select id="mode" v-model="mode" :disabled="locked">
              <el-option v-for="[v, t] of strategies" :key="v" :value="v" :label="t" />
            </el-select>
          </div>
          <div class="field">
            <label for="engine">硬件加速</label>
            <el-select id="engine" v-model="engine" :disabled="locked">
              <template #prefix><Zap class="bolt" /></template>
              <el-option value="auto" label="自动选择" />
              <el-option
                v-for="d of config?.devices"
                :key="d.engine"
                :value="d.engine"
                :label="d.engine + ' GPU 加速'"
              />
              <el-option value="CPU" label="仅使用 CPU" />
            </el-select>
          </div>
          <div class="field">
            <label>后台预分析</label>
            <label class="warm">
              <input
                type="checkbox"
                :checked="warm"
                @change="setWarm(($event.target as HTMLInputElement).checked)"
              />
              <span>导入后空闲时预提取特征，关闭可减少占用</span>
            </label>
          </div>
          <div
            v-if="
              preview &&
              !preview.copy &&
              !preview.copyVideo &&
              !preview.blocked &&
              preview.codec !== 'CPU' &&
              preview.codec !== 'VP9'
            "
            class="field"
          >
            <label>处理方式</label>
            <div class="segments">
              <button
                :disabled="locked"
                :aria-pressed="hardware === 'auto'"
                title="需要补帧/改帧率时自动改用 CPU 解码，避免显存往返"
                @click="hardware = 'auto'"
              >
                自动
              </button>
              <button
                :disabled="locked"
                :aria-pressed="hardware === 'gpu'"
                title="强制使用 NVDEC 与 GPU 缩放，占用显卡更多"
                @click="hardware = 'gpu'"
              >
                GPU 优先
              </button>
              <button
                :disabled="locked"
                :aria-pressed="hardware === 'cpu'"
                title="解码、缩放与补帧交给 CPU 多线程，GPU 只负责编码"
                @click="hardware = 'cpu'"
              >
                CPU 优先
              </button>
            </div>
          </div>
          <div v-if="preview?.nvPreset && !preview.blocked" class="field">
            <label>NVENC 转码速度</label>
            <div class="segments">
              <button :disabled="locked" :aria-pressed="nvPreset === 'p6'" @click="nvPreset = 'p6'">
                画质优先 P6
              </button>
              <button :disabled="locked" :aria-pressed="nvPreset === 'p4'" @click="nvPreset = 'p4'">
                速度优先 P4
              </button>
              <button :disabled="locked" :aria-pressed="nvPreset === 'p2'" @click="nvPreset = 'p2'">
                极速 P2
              </button>
            </div>
          </div>
          <label v-if="config?.batches" class="chapter-option">
            <ListVideo />自动章节
            <small>按素材名写入成片</small>
            <input v-model="chapters" type="checkbox" :disabled="locked" />
          </label>
          <div class="note" :class="{ warn: planError || preview?.blocked || (preview && !preview.copy) }">
            <TriangleAlert v-if="planError || preview?.blocked" /><Info v-else />
            <div v-if="planError">{{ planError }}</div>
            <div v-else-if="loading">正在检查视频兼容性…</div>
            <div v-else-if="preview?.blocked">
              无法无损直接合并。{{ preview.reasons.join('，') }}，请改用智能合并或高质量转码。
            </div>
            <div v-else-if="preview?.copyVideo">
              <b>视频原画直出，仅转码音频</b>
              <div>
                {{ preview.reasons.join('，') }}。视频流直接复制，音频统一为
                {{ format === 'webm' ? 'Opus' : 'AAC' }}。
              </div>
            </div>
            <div v-else-if="preview && !preview.copy">
              <b>为兼容输出格式将进行高质量转码</b>
              <div>
                {{ preview.reasons.join('，') }} ·
                {{ preview.cuda ? 'NVDEC 硬解 · NVENC 编码' : preview.acceleration
                }}{{
                  !preview.cuda && preview.decode === 'cpu' && preview.codec !== 'CPU' ? ' · CPU 解码' : ''
                }}{{ preview.gpuScale ? ' · GPU 缩放' : '' }}{{ preview.copyAudio ? ' · 音频直拷' : '' }}
              </div>
              <div v-if="preview.partial">
                优先转码需要缩放的片段，保留兼容片段的原画。校验失败时按所选预设完整转码。
              </div>
              <div v-if="preview.parallel">空间充足时最多两路 NVENC 并行处理。</div>
              <div v-if="preview.nvPreset === 'p2'">P2 为极速预设，保持 CQ 16，编码更快，文件会更大。</div>
              <div v-else-if="preview.nvPreset === 'p4'">
                P4 保持 CQ 16，编码更快，细节和文件大小可能变化。
              </div>
              <div v-if="preview.warning">{{ preview.warning }}</div>
            </div>
            <div v-else-if="preview">可无损直接合并，无需重新编码或 GPU 加速。</div>
            <div v-else>
              {{
                mode === 'encode' || resolution !== 'auto'
                  ? '指定编码或分辨率时将进行高质量转码。'
                  : '参数兼容时直接拼接，保留原始画质。'
              }}
            </div>
          </div>
          <MergeEstimate v-if="!running && preview?.estimate" :estimate="preview.estimate" />
          <button v-if="!running" class="primary start" :disabled="!canStart" @click="start">
            <Combine />{{
              submitting
                ? '正在创建任务'
                : singleMarked
                  ? '导出去水印视频'
                  : singleCut
                    ? '导出剪辑'
                    : job?.status === 'failed'
                      ? '重试合并'
                      : '开始合并'
            }}
          </button>
          <button v-else class="secondary start danger" @click="cancel"><XCircle />取消合并</button>
        </div>
      </section>
    </div>
    <div v-if="job" class="card job" role="status">
      <div class="job-head">
        <h2>
          <CheckCircle2 v-if="job.status === 'done'" color="#16a879" /><CircleDashed
            v-else-if="running"
            class="spin"
          /><TriangleAlert v-else />{{ job.stage }}
        </h2>
        <button @click="showLog()"><FileText />查看日志</button>
      </div>
      <el-progress v-if="running" :percentage="job.percent" :stroke-width="8" />
      <div class="stats">
        <span>{{ job.acceleration }}</span><span>已用 {{ clock(job.elapsed) }}</span
        ><span v-if="running">预计剩余 {{ eta }}</span>
        <span v-if="running && job.speed">处理速度 {{ job.speed.toFixed(1) }}×</span>
        <span v-if="interrupted">连接中断，正在重新查询…</span><span v-if="job.error">{{ job.error }}</span>
      </div>
      <div v-if="job.savedPath" class="saved-path"><FolderOpen />已保存到 {{ job.savedPath }}</div>
      <button v-if="job.result && job.chapters?.length" class="chapter-link" @click="center?.show()">
        <ListVideo />已写入 {{ job.chapters.length }} 个章节 · 前往任务中心导出
      </button>
      <div v-if="job.watermarkStats?.length" class="stats">
        <span
          >去水印 · 区域命中 {{ job.watermarkStats.reduce((n, s) => n + s.hits, 0) }} /
          {{ job.watermarkStats.reduce((n, s) => n + s.frames, 0) }} 帧次，未匹配时保留原画</span
        >
      </div>
      <div v-if="job.saveError" class="note warn">{{ job.saveError }}</div>
      <div v-if="job.result" class="result">
        <span
          ><b>{{ job.result.name }}</b
          >　{{ job.result.format.toUpperCase() }} · {{ job.result.width }}×{{ job.result.height }} ·
          {{ clock(job.result.duration) }} · {{ bytes(job.result.size) }}</span
        >
        <div class="result-actions">
          <button class="secondary remove-result" :disabled="locked" @click="deleteResult">
            <Trash2 />{{ job.savedPath ? '删除缓存' : '删除' }}
          </button>
          <button v-if="!config?.desktopApp" class="secondary" :disabled="locked || shareBusy" @click="onShare">
            <Smartphone />扫码分享
          </button>
          <a
            class="primary"
            :href="'/api/jobs/' + job.id + '/download'"
            download
            @click="deleting && $event.preventDefault()"
            ><Download />下载视频</a
          >
        </div>
      </div>
    </div>
    <footer class="privacy">
      <span class="privacy-line">
        <ShieldCheck />文件仅在当前服务器处理，闲置 {{ config?.limits.hours || 2 }} 小时后自动清理
      </span>
      <span class="privacy-line"
        >临时缓存目录 <code>{{ outputDir }}</code></span
      >
    </footer>
  </main>
  <WatermarkEditor
    v-if="markId"
    :clips="clips"
    :initial="markId"
    :marks="marks"
    @close="markId = ''"
    @apply="
      (m) => {
        marks = m
        markId = ''
      }
    "
  />
  <BatchEditor
    v-if="batching && config"
    :clips="clips"
    :settings="options"
    :destination="destination"
    :concurrency="config.limits.jobs"
    @created="submitted"
    @close="batching = false"
  />
  <InspectClips
    v-if="inspecting"
    :clips="clips"
    :options="options"
    @close="inspecting = false"
    @apply="applySuggestion"
    @review="
      (id, at) => {
        inspecting = false
        reviewAt = at
        editorId = id
      }
    "
  />
  <SmartCut
    v-if="smartcut && config?.smartCut"
    :clips="clips"
    @apply="applySmartCut"
    @close="smartcut = false"
  />
  <TimelineEditor
    v-if="editorId"
    :initial-time="reviewAt"
    :initial="editorId"
    :clips="clips"
    :ranges="ranges"
    :audio-indexes="audioIndexes"
    :limit="config?.limits.segments || 128"
    @apply="applyTimeline"
    @close="editorId = ''"
  />
  <el-dialog v-model="logs" append-to-body title="任务日志" width="min(760px,92vw)">
    <pre>{{ log || '暂无日志' }}</pre>
  </el-dialog>
  <el-dialog v-model="share" title="📱 手机扫码下载" width="min(420px,92vw)">
    <div class="share-body">
      <p class="share-hint">请确保手机和电脑连接同一个 Wi-Fi</p>
      <div class="share-qr">
        <img v-if="shareQr" :src="shareQr" alt="扫码下载" />
        <div v-else class="share-loading">生成中…</div>
      </div>
      <div class="share-link">
        <code>{{ shareUrl }}</code>
      </div>
      <div class="share-actions">
        <button class="secondary" @click="copyShareUrl">
          <component :is="shareCopied ? Check : Copy" />{{ shareCopied ? '已复制' : '复制链接' }}
        </button>
        <a class="primary" :href="shareUrl" target="_blank"><Download />直接打开</a>
      </div>
      <p class="share-note">分享链接 2 小时内有效 · 文件仅在当前电脑处理，不经过任何服务器</p>
    </div>
  </el-dialog>
  <el-dialog v-model="help" class="guide-dialog" title="使用帮助" width="min(680px,94vw)">
    <div class="guide">
      <h3><MonitorPlay />添加视频</h3>
      <p v-if="config?.desktop">
        极速导入通过系统窗口直接读取原片，合并前请勿移动或修改。拖放会上传副本。在保存位置选择文件夹后，合并完成会自动保存，同名文件自动编号。关闭或刷新页面后需重新选择保存位置。
      </p>
      <p>
        合并需要至少两个视频，也可以剪辑并导出单个视频。选择文件夹会包含子目录中的视频。每次最多
        {{ config?.limits.count }} 个文件。请在合并结束前保留本页。
      </p>
      <h3><Scissors />预览与剪辑</h3>
      <p>
        点击「预览与剪辑」或视频缩略图打开剪辑窗口。拖动波形两端设置起止点，或在要去掉的部分前后各分割一次，选中中间片段并删除。
        拖动时间轴上的文件名可以调整顺序。点击「预览接缝」检查衔接，完成后点击「应用剪辑」。
      </p>
      <p>
        剪辑不会修改原片。实际剪去内容后，导出时会对所有保留片段进行高质量转码。仅调整视频顺序仍可使用无损合并。
      </p>
      <h3><ListVideo />智能分组与自动章节</h3>
      <p>
        添加多个视频后点击「智能分组」。选择分组方式，核对每组顺序和成品名，使用素材右侧的下拉框移组。「暂不处理」里的视频不会提交。分组使用当前输出设置和保存位置，成品可从「任务中心」下载。
      </p>
      <p>
        自动章节按每个素材剪辑后的时长计算起点，使用去掉扩展名的素材名。可先在列表重命名。支持章节的播放器可直接跳转，也可在任务中心导出时间表。
      </p>
      <h3><HardDrive />磁盘与上传额度</h3>
      <p v-if="config?.limits.free != null">
        工作盘当前可用 {{ bytes(config.limits.free) }}，系统预留 {{ bytes(config.limits.reserve) }}。 每上传
        1 GB，另预留约 2 GB 用于合并。单个视频最多占总额度的 80%，追加时还受剩余额度限制。
        上传和合并前都会重新检查。转码成品可能比预估更大。
      </p>
      <h3><GripVertical />安排顺序</h3>
      <p>
        文件名中的数字按 1、2、10
        排序。拖动行首手柄调整顺序，也可选中手柄后按上下键。手动排序后，新增视频会追加到末尾。
      </p>
      <h3><MonitorPlay />去水印</h3>
      <p>
        请在有权处理的视频中框选水印。固定台标选「固定」，会移动或跳位时选「自动跟踪」，匀速移动也可以设置起点和终点。选择「预览
        10 秒」核对效果。低置信度时保留原画，命中帧数仅表示执行了修复。
      </p>
      <p>
        单个视频也可直接导出。批量套用会在各视频同一时间和相对位置取样，请逐个检查。修复由 CPU 处理，可用
        GPU 编码，无法无损直出。
      </p>
      <h3><ArrowRight />选择输出</h3>
      <p>
        默认按最大像素面积确定画布。手动指定分辨率会等比缩放并补黑边。仅处理首个视频流和首条音轨，转码音频为立体声。转码会有损耗，需完全保留画质时请选择仅无损直接合并。
      </p>
      <h3><Zap />硬件加速</h3>
      <p>
        无损拼接无需 GPU。支持的素材会使用 NVDEC 硬解和 CUDA 缩放。需要补帧或统一帧率时，「自动」会改用 CPU
        解码与缩放，再交给 NVENC 编码，避免显存与内存之间逐帧往返；也可以手动选择 GPU 优先或 CPU 优先。NVENC
        默认画质优先 P6，可选速度优先 P4 或极速 P2，三者都使用 CQ 16。兼容的 AAC
        音轨直接保留。硬件处理失败时自动回退。WebM 转码使用 CPU 编码 VP9。
      </p>
    </div>
  </el-dialog>
</template>
