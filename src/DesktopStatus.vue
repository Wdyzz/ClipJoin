<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { MonitorDown, Laptop, CloudDownload } from 'lucide-vue-next'
import { ElDialog } from 'element-plus'
type State = { phase: string; message?: string; percent?: number; version?: string }
const bridge = (
  window as Window & {
    clipjoin?: {
      status: () => Promise<{ state: State; linked: boolean }>
      check: () => Promise<void>
      install: () => Promise<void>
      tools: () => Promise<string>
      subscribe: (fn: (s: State) => void) => () => void
    }
  }
).clipjoin
defineProps<{ version?: string }>()
const state = ref<State>({ phase: 'idle' })
const open = ref(false),
  linked = ref(false),
  note = ref('')
const label = computed(
  () =>
    (
      ({
        dev: '开发环境暂不检查更新',
        idle: '启动后自动检查更新',
        checking: '正在检查更新…',
        current: '已是最新版本',
        error: state.value.message,
        downloading: '正在下载 · ' + state.value.percent + '%',
        ready: 'v' + state.value.version + ' 已就绪',
      }) as Record<string, string | undefined>
    )[state.value.phase],
)
async function chooseTools() {
  if (bridge) note.value = await bridge.tools()
}
let off: (() => void) | undefined
onMounted(async () => {
  if (!bridge) return
  off = bridge.subscribe((s) => {
    state.value = s
  })
  const data = await bridge.status()
  linked.value = data.linked
  state.value = data.state
})
onBeforeUnmount(() => off?.())
</script>
<template>
  <template v-if="bridge">
    <button class="desktop-version" @click="open = true">
      <CloudDownload v-if="state.phase === 'ready'" /><Laptop v-else />
      {{
        state.phase === 'ready'
          ? '更新就绪'
          : state.phase === 'downloading'
            ? '更新 ' + state.percent + '%'
            : '桌面版'
      }}
    </button>
    <el-dialog v-model="open" title="ClipJoin 桌面版" width="min(480px,94vw)" append-to-body>
      <section class="status">
        <div>
          <b><MonitorDown />版本 {{ version }}</b>
          <p>{{ label }}</p>
        </div>
        <button v-if="state.phase === 'ready'" class="primary" @click="bridge.install()">重启安装</button>
        <button
          v-else
          class="secondary"
          :disabled="['checking', 'downloading', 'dev'].includes(state.phase)"
          @click="bridge.check()"
        >
          检查更新
        </button>
      </section>
      <p>从 Wdyzz/ClipJoin 的 GitHub Releases 检查正式版，发现新版本后自动下载。由你决定何时重启安装。</p>
      <section class="status ai">
        <div>
          <b>本地 AI 修复</b>
          <p>{{ linked ? '已关联 ProPainter' : '可复用已有的 AI 环境' }}</p>
        </div>
        <button class="secondary" @click="chooseTools">关联环境</button>
      </section>
      <p>{{ note || '选择已安装 ProPainter 的 tools 文件夹，重启后生效。仅限非商业使用。' }}</p>
    </el-dialog>
  </template>
</template>
<style scoped>
.desktop-version {
  color: var(--accent);
}
.status {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.status b {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--ink);
}
.status button {
  height: 36px;
  padding: 0 15px;
}
.ai {
  margin-top: 20px;
  padding-top: 20px;
  border-top: 1px solid var(--line);
}
p {
  margin: 8px 0;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.7;
}
</style>
