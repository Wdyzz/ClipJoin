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
} from 'lucide-vue-next'
import Artwork from './Artwork.vue'
import { api, bytes, clock, collator, extensions, upload, type Clip, type Config } from './api'

const props = defineProps<{ config?: Config; locked: boolean }>()
const clips = defineModel<Clip[]>({ required: true })
const busy = defineModel<boolean>('busy', { required: true })
const fileInput = ref<HTMLInputElement>()
const folderInput = ref<HTMLInputElement>()
const manual = ref(false)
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
const percent = ref(0)
const disabled = computed(() => busy.value || props.locked || !props.config)
const total = computed(() => clips.value.reduce((s, f) => s + f.size, 0))
const duration = computed(() => clips.value.reduce((s, f) => s + f.duration, 0))
const emit = defineEmits<{ limits: [value: Config['limits']] }>()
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
async function add(files: File[]) {
  hovering.value = false
  if (disabled.value || !props.config) return
  const input = files
    .filter((f) => extensions.includes(f.name.split('.').pop()!.toLowerCase()))
    .sort((a, b) => collator.compare(a.name, b.name))
  if (!input.length) return ElMessage.warning('没有找到支持的视频文件')
  const size = input.reduce((s, f) => s + f.size, 0)
  busy.value = true
  let loaded = 0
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
    for (const [i, file] of input.entries()) {
      pending.value = '上传与探测 ' + (i + 1) + ' / ' + input.length + '　' + file.name
      try {
        const clip = await upload(file, (n) => (percent.value = Math.floor(((loaded + n) / size) * 100)))
        const next = [...clips.value, clip]
        clips.value = manual.value ? next : next.sort((a, b) => collator.compare(a.name, b.name))
      } catch (e) {
        failed.push(file.name + ' · ' + (e as Error).message)
      }
      loaded += file.size
    }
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
        '将删除已上传的 ' + items.length + ' 个视频，电脑上的原文件会保留。',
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
        @click.self="!disabled && fileInput?.click()"
      >
        <template v-if="!clips.length">
          <Artwork />
          <strong>拖拽视频文件到这里</strong>
          <p>支持 MP4、MOV、MKV、WebM 等多种视频格式</p>
        </template>
        <span class="drop-label" v-else><Upload />拖拽视频到这里追加</span>
        <div class="pickers">
          <button class="primary" :disabled="disabled" @click="fileInput?.click()">
            <Plus />{{ clips.length ? '追加视频' : '添加视频' }}
          </button>
          <button class="secondary" :disabled="disabled" @click="folderInput?.click()">
            <FolderOpen />选择文件夹
          </button>
        </div>
        <small v-if="!clips.length && limits" class="capacity">
          <span v-if="stale">可用空间暂时无法更新，上传前会重新检查</span>
          <span v-else-if="!limits.file" class="space-low">可用空间不足，请先清理磁盘或移除素材</span>
          <template v-else>
            <span>单个文件 ≤ {{ bytes(limits.file) }}　·　总大小 ≤ {{ bytes(limits.total) }}</span>
            <span v-if="limits.free != null"
              >磁盘可用 {{ bytes(limits.free) }}，已为系统和合并成品预留空间</span
            >
          </template>
        </small>
      </div>
      <div v-if="clips.length && limits && limits.remaining != null" class="space-info">
        <HardDrive />
        <span v-if="stale">可用空间暂时无法更新</span>
        <span v-else-if="!limits.slots">已达到 {{ limits.count }} 个视频的数量上限</span>
        <span v-else-if="!limits.file" class="space-low">上传额度不足，请先释放磁盘空间或移除素材</span>
        <template v-else>
          <span>还可上传 {{ bytes(limits.remaining) }}</span>
          <span>单个文件 ≤ {{ bytes(limits.file) }}</span>
          <span>磁盘可用 {{ bytes(limits.free) }}</span>
        </template>
      </div>
      <div class="upload" v-if="pending">
        <span>{{ pending }}</span><el-progress :percentage="percent" />
      </div>
      <div v-if="clips.length" class="clip-table">
        <div class="row cols">
          <span></span><span>序号</span><span>文件名</span><span>格式</span><span>分辨率</span
          ><span>时长</span><span>大小</span><span></span>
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
                <img v-if="c.thumbnail" :src="'/api/files/' + c.id + '/thumb'" alt="" /><Film v-else /><span
                  :title="c.name"
                  >{{ c.name }}</span
                >
              </div>
              <span>{{ c.format }}</span><span>{{ c.width }}×{{ c.height }}</span
              ><span>{{ clock(c.duration) }}</span
              ><span>{{ bytes(c.size) }}</span>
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
        ><Clock3 />总时长 <b>{{ clock(duration) }}</b></span
      >
      <span
        ><HardDrive />总大小 <b>{{ bytes(total) }}</b></span
      >
    </footer>
  </section>
</template>
