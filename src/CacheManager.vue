<script setup lang="ts">
import { ref, computed } from 'vue'
import { ElDialog, ElMessageBox, ElMessage } from 'element-plus'
import { FolderOpen, HardDrive, Trash2, ShieldCheck } from 'lucide-vue-next'
import { api, bytes } from './api'

defineProps<{ disabled: boolean }>()
const emit = defineEmits<{ cleaned: [ids: string[]] }>()
const groups = [
  { key: 'previews', label: '本机视频缩略图', hint: '再次预览时自动生成' },
  { key: 'uploads', label: '上传副本', hint: '移除对应列表项及缩略图' },
  { key: 'results', label: '已完成的合并结果', hint: '清理后下载和分享链接失效' },
]
type Item = { kind: string; id: string; size: number; linked?: boolean }
type LocationInfo = {
  current: string
  next: string
  fallback: string
  warning: string
  free: number | null
  nextFree: number | null
}
type LocationAction = () => Promise<LocationInfo | { error: string } | null>
const desktop = (
  window as Window & {
    clipjoin?: {
      cache: () => Promise<LocationInfo>
      chooseCache: LocationAction
      undoCache: LocationAction
      resetCache: LocationAction
      restartCache: () => Promise<void>
    }
  }
).clipjoin
const locationInfo = ref<LocationInfo>()
const pending = computed(() => locationInfo.value?.current !== locationInfo.value?.next)
async function changeLocation(action: LocationAction) {
  loading.value = true
  try {
    const result = await action()
    if (!result) return
    if ('error' in result) return ElMessage.error(result.error)
    locationInfo.value = result
    ElMessage.success(pending.value ? '缓存位置已保存，重启后生效' : '已保留当前缓存目录')
  } catch {
    ElMessage.error('无法修改缓存位置，请重试')
  } finally {
    loading.value = false
  }
}
const visible = ref(false),
  loading = ref(false)
const items = ref<Item[]>([]),
  protectedBytes = ref(0)
const selected = ref<string[]>([])
const chosen = computed(() => items.value.filter((i) => selected.value.includes(i.kind)))
const sum = (rows: Item[]) => rows.reduce((n, i) => n + i.size, 0)
const rows = computed(() =>
  groups.map((g) => ({ ...g, entries: items.value.filter((i) => i.kind === g.key) })),
)
const saving = computed(() => sum(chosen.value.filter((i) => !i.linked)))
async function refresh() {
  loading.value = true
  try {
    const data = await api<{ items: Item[]; protectedBytes: number }>('cache')
    if (desktop?.cache) locationInfo.value = await desktop.cache()
    items.value = data.items
    protectedBytes.value = data.protectedBytes
    selected.value = data.items.some((i) => i.kind === 'previews') ? ['previews'] : []
    visible.value = true
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    loading.value = false
  }
}
async function clear() {
  const list = chosen.value.map(({ id, kind }) => ({ id, kind }))
  if (!list.length) return
  try {
    await ElMessageBox.confirm(
      '将清理' +
        groups
          .filter((g) => selected.value.includes(g.key))
          .map((g) => '「' + g.label + '」')
          .join('、') +
        '，共 ' +
        list.length +
        ' 项。原片和已另存的成品会保留。',
      '确认清理缓存？',
      { confirmButtonText: '确认清理', cancelButtonText: '取消', type: 'warning' },
    )
  } catch {
    return
  }
  loading.value = true
  try {
    const data = await api<{ removed: string[]; failed: string[] }>('cache/clear', { items: list })
    emit(
      'cleaned',
      data.removed.filter((id) => list.some((i) => i.id === id && i.kind !== 'previews')),
    )
    if (data.removed.length === list.length) ElMessage.success('已清理 ' + list.length + ' 项缓存')
    else ElMessage.warning('已清理 ' + data.removed.length + ' 项，其余项目正在使用、已过期或无法删除')
    await refresh()
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <button :disabled="disabled || loading" @click="refresh"><HardDrive />缓存管理</button>
  <el-dialog
    v-model="visible"
    title="缓存管理"
    append-to-body
    :width="locationInfo ? 'min(540px,94vw)' : 'min(460px,94vw)'"
    :close-on-click-modal="false"
  >
    <div class="cache-summary">
      <HardDrive />
      <div>
        当前会话缓存<b>{{ bytes(sum(items) + protectedBytes) }}</b>
      </div>
      <span>使用中 {{ bytes(protectedBytes) }}</span>
    </div>
    <section v-if="desktop && locationInfo" class="cache-location">
      <div class="cache-line">
        <strong>临时缓存目录</strong>
        <small v-if="locationInfo.free !== null">磁盘可用 {{ bytes(locationInfo.free) }}</small>
      </div>
      <div class="cache-path">{{ locationInfo.current }}</div>
      <div class="cache-line">
        <button
          class="secondary"
          :disabled="loading || disabled"
          @click="changeLocation(desktop.chooseCache)"
        >
          <FolderOpen />更改目录
        </button>
        <button
          v-if="locationInfo.next !== locationInfo.fallback || locationInfo.warning"
          :disabled="loading || disabled"
          @click="changeLocation(desktop.resetCache)"
        >
          恢复默认
        </button>
      </div>
      <p v-if="locationInfo.warning" class="cache-warning">{{ locationInfo.warning }}</p>
      <div v-else-if="pending" class="cache-pending">
        <div class="cache-line">
          <strong>下次启动使用</strong>
          <small v-if="locationInfo.nextFree !== null">磁盘可用 {{ bytes(locationInfo.nextFree) }}</small>
        </div>
        <div class="cache-path">{{ locationInfo.next }}</div>
        <div class="cache-line">
          <button class="primary" :disabled="loading || disabled" @click="desktop.restartCache()">
            重启生效
          </button>
          <button :disabled="loading || disabled" @click="changeLocation(desktop.undoCache)">
            撤销更改
          </button>
        </div>
      </div>
      <p class="cache-caption">
        自定义位置使用 ClipJoinCache 子目录。重启后切换，旧缓存不会自动搬移或删除。下方清理仅针对当前目录。
      </p>
    </section>
    <label v-for="row in rows" :key="row.key" class="cache-row" :class="{ empty: !row.entries.length }">
      <input
        type="checkbox"
        :disabled="loading || !row.entries.length"
        v-model="selected"
        :value="row.key"
      />
      <div>
        {{ row.label }} · {{ row.entries.length }} 项<small>{{ row.hint }}</small>
      </div>
      <b>{{ bytes(sum(row.entries)) }}</b>
    </label>
    <div class="safe"><ShieldCheck />仅清理当前会话的闲置缓存，不影响原片或已保存的成品。</div>
    <div v-if="items.some((i) => i.linked)" class="safe">
      同盘保存的成品与缓存共享数据，清理缓存不会释放这部分空间。
    </div>
    <template #footer>
      <div class="cache-footer">
        <span>预计释放 {{ bytes(saving) }}</span>
        <button class="primary" @click="clear" :disabled="!chosen.length || loading || disabled">
          <Trash2 />清理所选
        </button>
      </div>
    </template>
  </el-dialog>
</template>
<style scoped>
.cache-location {
  margin-top: 18px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--line);
  color: var(--ink);
}
.cache-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.cache-line small,
.cache-caption {
  color: var(--muted);
  font-size: 12px;
}
.cache-path {
  overflow-wrap: anywhere;
  margin: 8px 0 12px;
  font-size: 13px;
  line-height: 1.5;
  user-select: text;
}
.cache-caption,
.cache-warning {
  margin: 10px 0 0;
  line-height: 1.6;
}
.cache-warning {
  color: #a15c10;
}
.cache-pending {
  margin-top: 12px;
  padding: 12px;
  background: #f4f5ff;
  border-radius: 10px;
}
.cache-pending strong {
  color: var(--accent);
}
.cache-line button {
  font-size: 13px;
}
.cache-line .secondary,
.cache-line .primary {
  height: 34px;
  padding: 0 13px;
}
.cache-row,
.cache-summary,
.cache-footer,
.safe {
  display: flex;
  align-items: center;
  gap: 12px;
}
.cache-summary {
  padding: 16px;
  background: #f3f4ff;
  border-radius: 12px;
  color: #514be3;
}
.cache-summary svg {
  width: 26px;
  height: 26px;
}
.cache-summary b {
  display: block;
  font-size: 23px;
  margin-top: 4px;
}
.cache-summary span,
.cache-row b {
  margin-left: auto;
  font-size: 13px;
}
.cache-row {
  padding: 16px 4px;
  border-bottom: 1px solid #e9ecf5;
  cursor: pointer;
  color: #182649;
}
.cache-row input {
  width: 16px;
  height: 16px;
  accent-color: #5954ed;
}
.cache-row small {
  display: block;
  color: #74819b;
  margin-top: 5px;
}
.cache-row.empty {
  opacity: 0.6;
  cursor: default;
}
.safe {
  font-size: 12px;
  color: #687799;
  margin-top: 12px;
  gap: 6px;
  line-height: 1.6;
}
.safe svg {
  flex: none;
}
.cache-footer {
  justify-content: space-between;
  font-size: 13px;
}
</style>
