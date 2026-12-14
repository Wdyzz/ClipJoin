<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted } from 'vue'
import Draggable from 'vuedraggable'
import { ElMessage, ElProgress, ElMessageBox } from 'element-plus'
import {
  ListVideo,
  ArrowDownAZ,
  Trash2,
  FolderOpen,
  GripVertical,
  Film,
  X,
  Plus,
  Clock3,
  HardDrive,
  Upload,
  Pencil,
  Check,
  Zap,
  Scissors,
  Sparkles,
  Eraser,
} from 'lucide-vue-next'
import Artwork from './Artwork.vue'
import { kept, edited, stamp, type Ranges } from './timeline'
import { api, bytes, clock, collator, extensions, upload, type Clip, type Config } from './api'

const props = defineProps<{
  ranges: Ranges
  marks: Record<string, unknown[]>
  config?: Config
  locked: boolean
  audioIndexes?: Record<string, number>
}>()
const clips = defineModel<Clip[]>({ required: true })
const busy = defineModel<boolean>('busy', { required: true })
const emit = defineEmits<{
  edit: [id: string]
  batch: []
  smartcut: []
  watermark: [id: string]
  limits: [value: Config['limits']]
  'update:audioIndexes': [value: Record<string, number>]
}>()
const fileInput = ref<HTMLInputElement>()
const folderInput = ref<HTMLInputElement>()
const manual = ref(false)
watch(
  () => clips.value.map((c) => c.id),
  () => {
    if (!clips.value.length) manual.value = false
    else if (
      clips.value.some((clip, i) => i > 0 && collator.compare(clips.value[i - 1].name, clip.name) > 0)
    )
      manual.value = true
  },
)
watch(
  () => props.config,
  () => {
    manual.value = clips.value.some(
      (clip, i) => i > 0 && collator.compare(clips.value[i - 1].name, clip.name) > 0,
    )
  },
)
const hovering = ref(false)
const pending = ref('')
const selecting = ref(false)
const percent = ref(0)
const disabled = computed(() => busy.value || props.locked || !props.config)
const total = computed(() => clips.value.reduce((s, f) => s + f.size, 0))
const duration = computed(() => clips.value.reduce((s, f) => s + f.duration, 0))
const keptDuration = computed(() => clips.value.reduce((s, f) => s + kept(f, props.ranges), 0))
const hasCuts = computed(() => duration.value - keptDuration.value > 1e-8)
const limits = computed(() => props.config?.limits)
const stale = ref(false)
let revision = 0
async function readLimits() {
  const current = ++revision
  try {
    const { limits } = await api<Config>('config')
    if (current === revision) {
      emit('limits', limits)
      stale.value = false
    }
    return limits
  } catch {
    if (current === revision) stale.value = true
    return null
  }
}
function refreshLimits() {
  if (props.config && !document.hidden) void readLimits()
}
let timer: number
onMounted(() => {
  timer = window.setInterval(refreshLimits, 15000)
  document.addEventListener('visibilitychange', refreshLimits)
})
onUnmounted(() => {
  clearInterval(timer)
  document.removeEventListener('visibilitychange', refreshLimits)
})
watch([busy, () => props.locked], ([working, locked]) => {
  if (!working && !locked) refreshLimits()
})

function natural() {
  clips.value = [...clips.value].sort((a, b) => collator.compare(a.name, b.name))
  manual.value = false
}
function pick(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  void add(files)
}
const browserMode = ref(false)
const direct = computed(() => props.config?.desktop && !browserMode.value)
async function choose(kind: 'files' | 'folder') {
  if (disabled.value) return
  if (!direct.value) return kind === 'files' ? fileInput.value?.click() : pickFolder()
  busy.value = true
  selecting.value = true
  pending.value = '请在系统窗口选择素材，选好后将直接读取媒体信息…'
  try {
    const result = await api<{ clips: Clip[]; failed: string[] }>('local/import', { kind })
    const next = [...clips.value, ...result.clips.sort((a, b) => collator.compare(a.name, b.name))]
    clips.value = manual.value ? next : next.sort((a, b) => collator.compare(a.name, b.name))
    if (result.failed.length)
      ElMessage.warning(result.failed.length + ' 个视频无法读取，' + result.failed[0])
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    busy.value = false
    selecting.value = false
    pending.value = ''
  }
}
type FolderPicker = (options?: {
  id?: string
  mode?: 'read' | 'readwrite'
}) => Promise<FileSystemDirectoryHandle>
const folders = new WeakMap<File, string>()
async function collectVideos(handle: FileSystemDirectoryHandle, files: File[], folder = handle.name) {
  for await (const entry of handle.values()) {
    if (entry.kind === 'directory') {
      await collectVideos(entry as FileSystemDirectoryHandle, files, folder + '/' + entry.name)
    } else if (extensions.includes(entry.name.split('.').pop()?.toLowerCase() || '')) {
      const f = await (entry as FileSystemFileHandle).getFile()
      folders.set(f, folder)
      files.push(f)
    }
  }
}
async function pickFolder() {
  if (disabled.value) return
  // Folder upload through <input webkitdirectory> makes browsers show an extra
  // "upload all files from ...?" confirmation. The File System Access API reads
  // the folder directly, so the chosen videos go straight into the upload queue.
  const picker = (window as unknown as { showDirectoryPicker?: FolderPicker }).showDirectoryPicker
  if (!picker) return folderInput.value?.click()
  try {
    const handle = await picker.call(window, { id: 'clipjoin-folder', mode: 'read' })
    const files: File[] = []
    await collectVideos(handle, files)
    if (!files.length) {
      ElMessage.warning('没有找到支持的视频文件')
      return
    }
    await add(files)
  } catch (error) {
    if ((error as DOMException)?.name === 'AbortError') return
    ElMessage.error('无法读取文件夹，请重试')
  }
}
async function add(files: File[]) {
  hovering.value = false
  if (disabled.value || !props.config) return
  const input = files
    .filter((f) => extensions.includes(f.name.split('.').pop()!.toLowerCase()))
    .sort((a, b) => collator.compare(a.name, b.name))
  if (!input.length) return ElMessage.warning('没有找到支持的视频文件')
  const size = input.reduce((s, f) => s + f.size, 0)
  busy.value = true
  const failed: string[] = []
  try {
    const current = await readLimits()
    if (!current) return ElMessage.error('无法读取可用空间，请检查服务后再试')
    if (input.length > (current.slots ?? current.count - clips.value.length))
      return ElMessage.warning('最多可添加 ' + current.count + ' 个视频，请先移除部分文件')
    const remaining = current.remaining ?? Math.max(0, current.total - total.value)
    if (!remaining) return ElMessage.warning('当前没有可用上传额度，请清理磁盘或移除素材后再试')
    if (size > remaining)
      return ElMessage.warning(
        '本批视频共 ' + bytes(size) + '，还可上传 ' + bytes(remaining) + '。请减少文件或释放磁盘空间',
      )
    const oversized = input.find((f) => f.size > current.file)
    if (oversized)
      return ElMessage.warning(
        oversized.name + ' 为 ' + bytes(oversized.size) + '，超过当前单文件上限 ' + bytes(current.file),
      )
    const parallel = Math.min(input.length, current.parallelUploads ?? 1, 4)
    const base = [...clips.value]
    const added = new Array<Clip>(input.length)
    const loaded = input.map(() => 0)
    const start = performance.now()
    let cursor = 0,
      settled = 0,
      lastUpdate = 0
    function report(force = false) {
      const now = performance.now()
      if (!force && now - lastUpdate < 100) return
      lastUpdate = now
      const sent = loaded.reduce((sum, n) => sum + n, 0)
      percent.value = Math.min(99, Math.floor((100 * sent) / Math.max(1, size)))
      const speed = sent && now - start >= 250 ? ' · ' + bytes((sent * 1000) / (now - start)) + '/s' : ''
      const stage = sent === size ? '正在探测' : parallel > 1 ? '并行上传' : '正在上传'
      pending.value = stage + ' · 已处理 ' + settled + ' / ' + input.length + speed
    }
    async function worker() {
      while (cursor < input.length) {
        const i = cursor++
        const file = input[i]
        try {
          const folder = folders.get(file) || file.webkitRelativePath?.split('/').slice(0, -1).join('/')
          added[i] = await upload(
            file,
            (n) => {
              loaded[i] = n
              report()
            },
            props.config?.batches ? folder : undefined,
          )
          loaded[i] = file.size
          // Rebuild from the original order even when several requests finish together.
          const next = base.concat(added.filter(Boolean))
          clips.value = manual.value ? next : next.sort((a, b) => collator.compare(a.name, b.name))
        } catch (e) {
          failed.push(file.name + ' · ' + (e as Error).message)
        }
        settled++
        report(true)
      }
    }
    report(true)
    await Promise.all(Array.from({ length: parallel }, worker))
  } finally {
    busy.value = false
    pending.value = ''
    percent.value = 0
  }
  if (failed.length) ElMessage.error(failed.length + ' 个文件失败，' + failed[0])
}
async function remove(items: Clip[]) {
  if (disabled.value) return
  if (items.length > 1) {
    try {
      await ElMessageBox.confirm(
        '将移除列表中的 ' + items.length + ' 个视频和上传缓存，电脑上的原文件会保留。',
        '清空列表',
        { confirmButtonText: '清空', cancelButtonText: '取消', type: 'warning' },
      )
    } catch {
      return
    }
  }
  busy.value = true
  try {
    for (const item of [...items]) {
      try {
        await api('files/' + item.id, undefined, 'DELETE')
      } catch (e) {
        if (!(e as Error).message.includes('过期')) throw e
      }
      clips.value = clips.value.filter((c) => c.id !== item.id)
    }
    if (!clips.value.length) manual.value = false
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    busy.value = false
  }
}
function move(index: number, step: number) {
  if (disabled.value || !clips.value[index + step]) return
  clips.value.splice(index + step, 0, ...clips.value.splice(index, 1))
  manual.value = true
}
const editing = ref<string | null>(null)
const editValue = ref('')
async function startEdit(c: Clip) {
  if (disabled.value) return
  editing.value = c.id
  editValue.value = c.name.replace(/\.[^.]+$/, '')
}
async function commitEdit(c: Clip) {
  if (editing.value !== c.id) return
  const raw = editValue.value.trim()
  editing.value = null
  if (!raw || raw === c.name.replace(/\.[^.]+$/, '')) return
  try {
    const updated = await api<Clip>('files/' + c.id, { name: raw }, 'PATCH')
    const idx = clips.value.findIndex((x) => x.id === c.id)
    if (idx >= 0) clips.value[idx] = updated
  } catch (e) {
    ElMessage.error((e as Error).message)
  }
}
function cancelEdit() {
  editing.value = null
}
async function removeByIds(ids: string[]) {
  if (!ids.length) return
  await remove(clips.value.filter((c) => ids.includes(c.id)))
}
</script>
<template>
  <section class="card library">
    <input
      hidden
      multiple
      type="file"
      ref="fileInput"
      :accept="extensions.map((x) => '.' + x).join(',')"
      @change="pick"
    />
    <input hidden multiple type="file" ref="folderInput" webkitdirectory directory @change="pick" />
    <div class="card-head">
      <h2>
        <ListVideo />视频列表 <span class="counter">{{ clips.length }}</span>
      </h2>
      <div class="actions">
        <button @click="natural" :disabled="disabled || clips.length < 2">
          <ArrowDownAZ />恢复默认排序
        </button>
        <i></i>
        <button class="danger" @click="remove(clips)" :disabled="disabled || !clips.length">
          <Trash2 />清空列表
        </button>
      </div>
    </div>
    <div
      class="workspace"
      @dragover.prevent="!disabled && $event.dataTransfer?.types.includes('Files') && (hovering = true)"
      @dragleave.self="hovering = false"
      @drop.prevent="$event.dataTransfer?.files.length && add(Array.from($event.dataTransfer.files))"
    >
      <div
        class="drop"
        :class="{ compact: clips.length, hovering }"
        @dragleave="hovering = false"
        @click.self="choose('files')"
      >
        <template v-if="!clips.length">
          <Artwork />
          <strong>{{ direct ? '从本机直接导入视频' : '拖拽视频文件到这里' }}</strong>
          <p>
            {{
              direct
                ? '选择视频或文件夹，原片只读，无需上传副本'
                : '支持 MP4、MOV、MKV、WebM 等多种视频格式'
            }}
          </p>
        </template>
        <span class="drop-label" v-else
          ><component :is="direct ? Zap : Upload" />{{ direct ? '本机直读' : '拖拽视频到这里追加' }}</span
        >
        <div class="pickers">
          <button class="primary" :disabled="disabled" @click="choose('files')">
            <component :is="direct ? Zap : Plus" />{{
              direct ? '极速导入' : clips.length ? '追加视频' : '添加视频'
            }}
          </button>
          <button class="secondary" :disabled="disabled" @click="choose('folder')">
            <FolderOpen />选择文件夹
          </button>
        </div>
        <small v-if="!clips.length && limits" class="capacity">
          <template v-if="direct">
            <span v-if="config?.desktopApp">拖放直读本地文件</span>
            <span v-else>拖放到此处会使用浏览器上传</span>
            <span>磁盘可用 {{ bytes(limits.free) }}，最多添加 {{ limits.count }} 个视频</span>
          </template>
          <span v-else-if="stale">可用空间暂时无法更新，上传前会重新检查</span>
          <span v-else-if="!limits.file" class="space-low">可用空间不足，请先清理磁盘或移除素材</span>
          <template v-else>
            <span>单个文件 ≤ {{ bytes(limits.file) }}　·　总大小 ≤ {{ bytes(limits.total) }}</span>
            <span v-if="limits.free != null"
              >磁盘可用 {{ bytes(limits.free) }}，已为系统和合并成品预留空间</span
            >
          </template>
        </small>
        <button
          v-if="config?.desktop && !config?.desktopApp && !clips.length"
          class="mode-link"
          :disabled="disabled"
          @click="browserMode = !browserMode"
        >
          {{ direct ? '切换到浏览器上传' : '切换到本机极速导入' }}
        </button>
      </div>
      <div v-if="clips.length && limits && limits.remaining != null" class="space-info">
        <HardDrive />
        <span v-if="stale">可用空间暂时无法更新</span>
        <span v-else-if="!limits.slots">已达到 {{ limits.count }} 个视频的数量上限</span>
        <span v-else-if="direct">
          <template v-if="config?.desktopApp">拖放直读</template>
          <template v-else>磁盘可用 {{ bytes(limits.free) }} · 拖放会上传副本</template>
        </span>
        <span v-else-if="!limits.file" class="space-low">上传额度不足，请先释放磁盘空间或移除素材</span>
        <template v-else>
          <span>还可上传 {{ bytes(limits.remaining) }}</span>
          <span>单个文件 ≤ {{ bytes(limits.file) }}</span>
          <span>磁盘可用 {{ bytes(limits.free) }}</span>
        </template>
        <button
          v-if="config?.desktop && !config?.desktopApp"
          class="mode-link"
          :disabled="disabled"
          @click="browserMode = !browserMode"
        >
          {{ direct ? '切换到浏览器上传' : '切换到本机极速导入' }}
        </button>
      </div>
      <div class="upload" v-if="pending">
        <span>{{ pending }}</span><el-progress
          :percentage="selecting ? 50 : percent"
          :indeterminate="selecting"
          :show-text="!selecting"
        />
      </div>
      <div v-if="clips.length" class="clip-table">
        <div v-if="config?.timeline" class="edit-launch">
          <button class="secondary" :disabled="disabled" @click="emit('edit', clips[0].id)">
            <Scissors />预览与剪辑
          </button>
          <button
            v-if="config.batches"
            class="secondary"
            :disabled="disabled || clips.length < 2"
            @click="emit('batch')"
          >
            <ListVideo />智能分组
          </button>
          <button
            v-if="config.smartCut"
            class="secondary"
            :disabled="disabled || clips.length < 2"
            title="至少 2 个视频才能识别重复片头片尾"
            @click="emit('smartcut')"
          >
            <Sparkles />去片头片尾
          </button>
          <button
            v-if="config.watermark !== undefined"
            class="secondary watermark-launch"
            :disabled="disabled"
            @click="emit('watermark', clips[0].id)"
          >
            <Eraser />去水印
          </button>
          <span v-if="hasCuts">已剪去 {{ stamp(duration - keptDuration) }}</span>
        </div>
        <div class="row cols">
          <span></span><span>序号</span><span>文件名</span><span>格式</span><span>分辨率</span
          ><span>时长</span><span>大小</span
          ><span v-if="clips.some((c) => (c.audios?.length || 0) > 1)">音轨</span><span></span>
        </div>
        <Draggable
          v-model="clips"
          :disabled="disabled"
          item-key="id"
          handle=".grip"
          :animation="160"
          ghost-class="ghost"
          @change="manual = true"
        >
          <template #item="{ element: c, index }">
            <div class="row clip">
              <button
                class="grip"
                :disabled="disabled"
                title="拖动调整顺序，也可用上下键调整"
                @keydown.up.prevent="move(index, -1)"
                @keydown.down.prevent="move(index, 1)"
              >
                <GripVertical />
              </button>
              <span>{{ index + 1 }}</span>
              <div class="clip-name">
                <img
                  v-if="c.thumbnail"
                  :src="'/api/files/' + c.id + '/thumb'"
                  alt=""
                  loading="lazy"
                  :class="{ playable: config?.timeline }"
                  :title="config?.timeline ? '预览与剪辑 ' + c.name : undefined"
                  @click="!disabled && config?.timeline && emit('edit', c.id)"
                  decoding="async"
                  fetchpriority="low"
                  @error="c.thumbnail = false"
                /><Film v-else />
                <template v-if="editing === c.id">
                  <input
                    class="rename-input"
                    ref="el"
                    v-model="editValue"
                    maxlength="180"
                    @blur="commitEdit(c)"
                    @keyup.enter.prevent="commitEdit(c)"
                    @keyup.escape="cancelEdit"
                    @keydown.stop
                  />
                  <button class="mini check" @click="commitEdit(c)" title="确定">
                    <Check />
                  </button>
                </template>
                <template v-else>
                  <span :title="c.name">{{ c.name }}</span>
                  <button
                    v-if="marks[c.id]?.length"
                    :disabled="disabled"
                    class="mark-count"
                    :title="'编辑去水印 · ' + c.name"
                    @click="emit('watermark', c.id)"
                  >
                    <Eraser />{{ marks[c.id].length }}
                  </button>
                  <small v-if="c.local" class="source-tag" title="本机只读，不占用上传缓存">本机</small>
                  <button class="mini" :disabled="disabled" @click.stop="startEdit(c)" title="重命名">
                    <Pencil />
                  </button>
                </template>
              </div>
              <span>{{ c.format }}</span><span>{{ c.width }}×{{ c.height }}</span
              ><span :class="{ trimmed: edited(c, ranges) }" :title="'原始时长 ' + stamp(c.duration)">{{
                edited(c, ranges) ? stamp(kept(c, ranges)).slice(0, -2) : clock(c.duration)
              }}</span
              ><span>{{ bytes(c.size) }}</span>
              <select
                v-if="(c.audios?.length || 0) > 1"
                class="audio-select"
                :aria-label="c.name + ' 的音轨'"
                :disabled="disabled"
                :value="props.audioIndexes?.[c.id] ?? 0"
                @change="
                  (e: Event) => {
                    const v = Number((e.target as HTMLSelectElement).value)
                    const next = { ...(props.audioIndexes || {}) }
                    if (v === 0) delete next[c.id]
                    else next[c.id] = v
                    emit('update:audioIndexes', next)
                  }
                "
              >
                <option v-for="(t, i) in c.audios" :key="t.index" :value="i">
                  音轨 {{ Number(i) + 1 }} · {{ (t.language || t.codec) + ' · ' + t.channels + 'ch' }}
                </option>
              </select>
              <button
                class="danger"
                :disabled="disabled"
                @click="remove([c])"
                :aria-label="'移除 ' + c.name"
              >
                <X />
              </button>
            </div>
          </template>
        </Draggable>
      </div>
    </div>
    <footer class="summary">
      <span
        ><Film />共 <b>{{ clips.length }}</b> 个视频</span
      >
      <span
        ><Clock3 />{{ hasCuts ? '剪辑后' : '总时长' }}
        <b>{{ hasCuts ? stamp(keptDuration) : clock(duration) }}</b></span
      >
      <span
        ><HardDrive />总大小 <b>{{ bytes(total) }}</b></span
      >
    </footer>
  </section>
</template>
