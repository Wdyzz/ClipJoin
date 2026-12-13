# 02 前端模块

## 1. 入口与组件树

```text
index.html
└── src/main.ts            createApp(App).mount('#app')
    └── App.vue            全局状态与页面骨架
        ├── ClipList.vue   素材库（v-model clips / v-model:busy）
        │   └── Artwork.vue 空状态 SVG 插画
        ├── Element Plus    ElInput / ElSelect / ElProgress / ElDialog / ElMessage...
        └── lucide-vue-next 图标
```

[main.ts](../../src/main.ts) 仅做三件事：引入 `element-plus/dist/index.css`、引入全局 `style.css`、挂载 `App`。Element Plus 组件在 `App.vue` 与 `ClipList.vue` 中按需显式导入，未使用全量注册。

构建期分包由 [vite.config.ts](../../vite.config.ts#L6-L13) 控制：`@vue/*` 与 `vue` 合并为 `vue` chunk，`vuedraggable` 单独为 `draggable` chunk；开发服务器把 `/api` 代理到 `http://127.0.0.1:3000`。

## 2. 数据契约：`src/api.ts`

### 2.1 类型

| 类型 | 字段 | 来源 |
| --- | --- | --- |
| `Clip` | `id name format width height duration size codec thumbnail` | `POST /api/files`、`GET /api/session`、任务 `result` |
| `Config` | `limits`（`parallelUploads file total count hours remaining free reserve used slots`）、`devices: {engine, scale}[]`、`nvPresets?`、`storage?`、`outputDir?`、`deleteResult?` | `GET /api/config` |
| `Plan` | `copy blocked width height reasons acceleration encoder codec nvPreset cuda decode copyAudio gpuScale warning` | `POST /api/plan`、任务 `plan` |
| `Job` | `id plan acceleration status stage percent elapsed speed? eta? error? result?` | `POST /api/jobs`、轮询 |

`Job.status` 为 `'running' | 'done' | 'failed' | 'cancelled'`，与 [jobs.mjs](../../server/jobs.mjs#L207-L208) 的赋值一致。

### 2.2 函数

| 函数 | 行 | 行为 |
| --- | --- | --- |
| `api<T>(path, body?, method?)` | [L56](../../src/api.ts#L56) | `fetch('/api/' + path)`，自动带 `X-ClipJoin: 1`；有 body 时 `POST` + JSON；15 s 超时；`204` 返回 `undefined`；响应解析失败转为 `{error:'服务响应异常'}`；`!res.ok` 或业务 `error` 时抛出 `Error` |
| `upload(file, progress)` | [L68](../../src/api.ts#L68) | XHR 上传，`Content-Type: application/octet-stream`，`responseType='json'`；`upload.onprogress` 回调已发送字节；仅 `201` 视为成功 |
| `bytes(n)` | [L82](../../src/api.ts#L82) | 1024 进位，保留 2 位小数，单位 B/KB/MB/GB/TB |
| `clock(n)` | [L87](../../src/api.ts#L87) | 秒 → `HH:MM:SS`，用于时长与计时 |
| `collator` | [L93](../../src/api.ts#L93) | `Intl.Collator('zh-CN', {numeric:true, sensitivity:'base'})`，实现 1/2/10 自然排序 |
| `extensions` | [L94](../../src/api.ts#L94) | 15 种容器扩展名，前端筛选与 `<input accept>` 共用 |

上传使用 XHR 而非 `fetch` 的唯一原因是需要上传进度事件。

## 3. `App.vue`：全局状态与任务生命周期

### 3.1 状态划分

| 分类 | 变量 | 说明 |
| --- | --- | --- |
| 服务端状态 | `config`、`clips`、`preview`、`job`、`log` | 分别对应 config/session/plan/jobs/log 接口 |
| 表单状态 | `format`、`mode`、`resolution`、`engine`、`hardware`、`nvPreset`、`name`、`width`、`height` | 默认 MP4 / auto / auto / auto / auto / p6 |
| 交互状态 | `busy`、`loading`、`submitting`、`deleting`、`interrupted`、`logs`、`help` | 用于禁用与提示 |
| 派生状态 | `ids`、`options`、`canStart`、`locked`、`running`、`eta`、`legacyLocal` | 全部 `computed` |

`locked = running || submitting || deleting`，作为「任务进行中」的统一闸门，透传给 `ClipList` 的 `locked` prop，禁用添加、拖拽、排序、删除与所有设置项。

### 3.2 关键逻辑

**参数聚合**（[L77](../../src/App.vue#L77)）：`options` 把界面状态转换成 API 请求体，分辨率按 `auto` / 预设 `1920x1080` / `custom{width,height}` 三种形态输出。

**预判与防过期响应**（[L117-L133](../../src/App.vue#L117-L133)）：

```ts
let revision = 0
watch([options, busy], async () => {
  const version = ++revision          // 每次触发递增
  preview.value = undefined
  ...
  const p = await api<Plan>('plan', options.value)
  if (version === revision) preview.value = p   // 只接受最新一次结果
})
```

`revision` 闭包计数器保证快速切换参数时，旧请求即使后返回也不会覆盖新结果；`busy`（上传中）时跳过预判，避免无意义请求。

**连接与恢复**（[L134-L151](../../src/App.vue#L134)）：先 `config` 后 `session`，失败则 3.5 s 后无限重试（页面在服务启动前打开也能自愈）。恢复顺序为：

1. 读 `sessionStorage.order`（上次拖拽后的 ID 序列），按该序列排序，缺失的按文件名自然排序；
2. 恢复 `job`；若服务端 `deleteResult` 为假且 `localStorage.clipjoin.lastDeleted` 等于该任务 ID，则丢弃（旧实例删除成品后仍会缓存任务）；
3. `nvPreset` 沿用最近任务的 `plan.nvPreset`，其他输出设置不恢复；
4. 若任务仍在运行，立即开始轮询。

**顺序持久化**（[L152](../../src/App.vue#L152)）：`watch(ids)` 把当前顺序写入 `sessionStorage`，因此同一标签页刷新可恢复排序；跨标签页不共享。

**轮询**（[L154-L167](../../src/App.vue#L154)）：运行时每 550 ms 请求一次；网络异常置 `interrupted` 并把间隔放宽到 2500 ms；若错误信息含「过期」则直接把任务标为 `failed`。

**开始合并**（[L168-L186](../../src/App.vue#L168)）：提交 `{...options, name: name.trim() || fallback, allowEncode: !preview.copy}`。`allowEncode` 的语义是「用户已在预判中看到并接受转码」；随后滚动到任务卡片并开始轮询。

**取消 / 日志**（[L187-L201](../../src/App.vue#L187)）：`POST /api/jobs/:id/cancel`；日志走 `GET /api/jobs/:id/log` 后在 `ElDialog` 中展示。

**删除成品**（[L202-L245](../../src/App.vue#L202)）：

```mermaid
flowchart TD
    A["点击删除"] --> B["ElMessageBox 二次确认"]
    B -->|取消| Z["结束"]
    B -->|确认| C{"config.deleteResult ?"}
    C -->|是| D["DELETE /api/jobs/:id"]
    C -->|否| E{"VITE_UPGRADE_PORT 且 127.0.0.1 ?"}
    E -->|是| F["fetch 127.0.0.1:3129/api/jobs/:id<br/>credentials:include"]
    E -->|否| G["报错：当前服务版本不支持删除"]
    D --> H["清空 job / 日志，提示成功"]
    F --> H
```

旧服务路径成功后写入 `localStorage.clipjoin.lastDeleted`，用于下次连接时忽略已删除任务。

### 3.3 模板结构

| 区块 | 要点 |
| --- | --- |
| `header.top` | 品牌、连接状态（`config` 是否存在）、使用帮助入口 |
| `intro` | 标题与设备 chip：有 `devices[0].engine` 显示「XX GPU 加速可用」，否则「CPU 回退可用」 |
| `note.legacy` | 旧版服务提示，仅本机 + 缺 `parallelUploads` 时出现 |
| `ClipList` | `v-model="clips"`、`v-model:busy="busy"`、`:config`、`:locked`，`@limits` 回写 `config.limits` |
| 输出设置卡片 | 格式分段按钮、文件名（后缀显示 `.{{format}}`）、分辨率下拉 + 自定义宽高、策略、加速器、处理方式（自动 / GPU 优先 / CPU 优先，仅 GPU 编码且需转码时显示）、NVENC P6/P4/P2（仅 `preview.nvPreset && !preview.blocked`） |
| 预判提示 | 优先级：`planError` → 加载中 → `blocked` → 需转码（含原因、解码/加速方式、预设说明、HDR 警告）→ 可无损 → 默认说明 |
| 任务卡片 | 阶段标题与状态图标、进度条、加速方式/已用/剩余/速度、中断提示、错误、结果信息与删除/下载按钮 |
| 底部 | 隐私说明：文件仅当前服务器处理、闲置 `limits.hours` 小时自动清理；下一行显示合并成品的实际存放目录 `outputDir`，不可用时回退为 `cache/.runtime-<port>` |
| 对话框 | 任务日志 `<pre>`、使用帮助（分 5 节说明添加、额度、排序、输出、加速） |

`eta` 优先使用服务端 `job.eta`，否则按已用时间与百分比线性外推，两者都没有时显示「计算中」。

## 4. `ClipList.vue`：上传队列与素材管理

### 4.1 接口

```ts
const props = defineProps<{ config?: Config; locked: boolean }>()
const clips = defineModel<Clip[]>({ required: true })
const busy = defineModel<boolean>('busy', { required: true })
const emit = defineEmits<{ limits: [value: Config['limits']] }>()
```

- `v-model` 双向绑定素材数组，父组件是唯一数据源；
- `busy` 由子组件在整批上传/删除期间置真，父组件用它参与 `locked` 与预判节流；
- `limits` 事件把最新限额回写父组件的 `config.limits`，避免两处各存一份。

### 4.2 限额刷新

`readLimits()`（[L45](../../src/ClipList.vue#L45)）同样使用 `revision` 计数器丢弃过期响应，失败时置 `stale=true` 并在 UI 提示「可用空间暂时无法更新，上传前会重新检查」。刷新时机：

- 每 15 s 定时（`onMounted`）；
- `visibilitychange`（切回标签页）；
- `busy` 或 `locked` 由真变假后；
- 每次添加文件前强制读取一次。

页面隐藏时跳过后台刷新，避免无意义请求。

### 4.3 添加文件流程

`pick()` 读取 `<input>` 后清空 `value`（保证同一文件可再次选择），随后进入 `add()`（[L85](../../src/ClipList.vue#L85)）：

```mermaid
flowchart TB
    A["add(files)"] --> B["按扩展名过滤 + 自然排序"]
    B --> C{"有可上传文件?"}
    C -->|否| W1["警告：没有找到支持的视频文件"]
    C -->|是| D["busy = true，读取最新限额"]
    D --> E{"限额可读?"}
    E -->|否| W2["错误：无法读取可用空间"]
    E -->|是| F{"数量 ≤ slots?"}
    F -->|否| W3["警告：最多 N 个视频"]
    F --> G{"总大小 ≤ remaining?"}
    G -->|否| W4["警告：本批超出剩余额度"]
    G --> H{"单个 ≤ limits.file?"}
    H -->|否| W5["警告：某文件超过单文件上限"]
    H --> I["启动 min(n, parallelUploads, 4) 个 worker"]
    I --> J["worker 从游标取任务，XHR 上传"]
    J --> K["每 100 ms 汇总 loaded 字节<br/>percent = min(99, 已传/总大小)"]
    K --> L["成功后按自然序（或手动序）重建 clips"]
    J --> M["失败收集 filename · message"]
    L --> N["settled++；全部完成后 busy=false"]
    M --> N
    N --> O{"failed 非空?"}
    O -->|是| P["错误提示：N 个文件失败 + 首条原因"]
```

细节：

- **进度按整批字节计算**，`percent` 上限 99，探测阶段单独显示「正在探测」；
- 速度是从本批开始到当前的**平均值**（`sent * 1000 / elapsed`），只在累计超过 250 ms 后显示；
- 列表顺序与上传完成先后无关：每次成功都从 `base.concat(added.filter(Boolean))` 重建；`manual` 为假时重新自然排序，为真时追加到末尾；
- `parallel` 同时受服务端 `parallelUploads`、前端硬上限 4 与文件数限制；
- 失败不清空已成功项，`ElMessage.error` 只显示第一条失败原因。

### 4.4 排序与移除

| 能力 | 实现 |
| --- | --- |
| 自然排序 | `natural()` 用 `collator.compare(a.name,b.name)` 重排并置 `manual=false` |
| 手动拖拽 | `vuedraggable`，`handle=".grip"`、`item-key="id"`、`animation=160`、`ghost-class="ghost"`，`@change` 置 `manual=true` |
| 键盘排序 | 焦点在手柄上时 `ArrowUp/ArrowDown` 调 `move(index, ±1)`（`splice` 移动单项） |
| 手动标记推断 | `watch(config)`：若存在 `clips[i-1] > clips[i]`，认为用户手动排过序，此后新增追加到末尾 |
| 移除单项 | `DELETE /api/files/:id`，忽略「过期」错误（服务端已清理）后从数组移除 |
| 清空列表 | 多于 1 项时二次确认，逐项删除；异常中断时保留剩余项并提示 |

### 4.5 模板与展示

- 隐藏 `input[type=file]`（多选）与 `webkitdirectory`（递归选文件夹的兜底）；「选择文件夹」优先调用 `showDirectoryPicker()` 递归读取，避免 Chromium 对 `<input webkitdirectory>` 额外弹出的「是否将 N 个文件上传到此站点」确认框；拖放区支持 `dragover/drop`，并有 `hovering` 高亮。
- 空状态显示 `Artwork` 插画、标题、支持格式与容量提示；有素材时变成紧凑的「拖拽视频到这里追加」。
- 容量提示两处：空状态 `.capacity`，有素材时 `.space-info`（剩余额度、单文件上限、磁盘可用、数量上限、额度不足、刷新失败）。
- 表格列：手柄、序号、缩略图+文件名、格式、分辨率、时长、大小、移除按钮。缩略图 `<img loading="lazy" decoding="async" fetchpriority="low">`，加载失败把 `c.thumbnail` 置假并回退到 `Film` 图标。
- 底部汇总：视频数、总时长、总大小。

## 5. `Artwork.vue` 与样式体系

[Artwork.vue](../../src/Artwork.vue) 是纯展示组件：一个 280×152 的 SVG 插画（胶片、播放键、上传箭头），只用渐变与滤镜，无 props、无事件。

[style.css](../../src/style.css) 的组织方式：

| 区块 | 内容 |
| --- | --- |
| `:root` | 设计令牌：`--ink/--muted/--line/--accent`，并覆写 Element Plus 的主色、圆角、边框、文本色；14 px 基准字号 |
| 基础元素 | `box-sizing`、按钮/链接复位、`focus-visible` 3 px 描边、`.lucide` 图标尺寸与描边 |
| 布局 | `.wrap` 最大 1220 px、`.layout` 为素材库 + 设置的双列网格 |
| 组件块 | 顶栏、卡片、拖放区、容量提示、素材表、按钮、任务卡、结果区、对话框指南 |
| 响应式 | `min-width:901px and max-height:830px`、`max-width:1100px`、`900px`、`600px` 四组断点；900 px 以下改为单列，600 px 以下压缩表格与操作区 |

## 6. 前端错误与降级处理汇总

| 场景 | 处理 |
| --- | --- |
| 服务未启动 | `connect()` 每 3.5 s 重试，顶栏显示「正在连接服务」 |
| 限额接口失败 | `stale=true`，提示上传前会重新检查；添加文件时强制重读 |
| 预判请求乱序返回 | `revision` 计数器丢弃过期结果 |
| 任务轮询网络中断 | 置 `interrupted`，间隔改为 2.5 s，恢复后清除提示 |
| 任务记录过期 | 本地置 `failed`，提示「请重新上传文件」 |
| 上传中某项失败 | 保留已成功项，错误提示附首个失败原因 |
| 缩略图生成失败 | 服务端返回 204，`<img @error>` 回退图标 |
| 旧版服务不支持删除 | 走 3129 升级代理；仍不支持则提示先下载再重启服务 |
