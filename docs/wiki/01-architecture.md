# 01 整体架构

## 1. 运行时拓扑

ClipJoin 是**两段式单机应用**：构建后的静态前端由同一个 Express 进程托管，媒体处理通过 `spawn` 调用本机可执行文件完成。

```mermaid
flowchart TB
    subgraph Client["浏览器"]
        Page["index.html + dist/assets/*<br/>（生产）或 Vite dev server（开发）"]
        Cookie["clipjoin_v2_&lt;port&gt; Cookie<br/>HttpOnly / SameSite=Strict / path=/api"]
    end

    subgraph Proc["node server/index.mjs"]
        MW["/api 中间件<br/>同源校验 / X-ClipJoin / 会话签名"]
        Routes["路由层<br/>config session files plan jobs"]
        Domain["领域逻辑<br/>plan / jobs / capacity / thumbnails"]
        Maps["内存状态<br/>Map&lt;id,file&gt; Map&lt;id,job&gt;"]
        Timer["后台定时器<br/>2s 存储监控 / 60s TTL 清理"]
    end

    subgraph OS["操作系统"]
        FFmpeg["ffmpeg(.exe)"]
        FFprobe["ffprobe(.exe)"]
        Work["cache/<br/>年-月-日 上传缓存<br/>.runtime-&lt;port&gt; 任务与成品"]
    end

    Client -->|"HTTP /api 同源"| MW
    MW --> Routes --> Domain
    Routes <--> Maps
    Domain --> Maps
    Domain -->|"spawn + signal"| FFmpeg
    Domain -->|"spawn"| FFprobe
    Domain -->|"流式写 / rename / rm"| Work
    Timer --> Maps
    Timer --> Work
    Proc -->|"express.static"| Page
```

要点：

- **无数据库、无消息队列**。素材与任务仅存在进程内存，进程退出即丢失；磁盘上只有以 UUID 命名的文件与任务目录。
- **单进程假设**写进了实现：`capacity()` 需要看到全量内存记录，`upgrade-delete.mjs` 也只在「每个端口一个进程」的前提下工作。
- **前端不做任何媒体解析**：尺寸、时长、编码、旋转全部由服务端 FFprobe 探测后缓存在 `file.info` / `file.v` / `file.a`。

## 2. 分层职责

| 层 | 模块 | 职责 | 不应做的事 |
| --- | --- | --- | --- |
| 表现层 | `src/App.vue`、`src/ClipList.vue`、`src/Artwork.vue`、`src/style.css` | 参数表单、预判展示、上传队列、排序、进度、结果与删除交互 | 解析媒体、拼接命令行 |
| 客户端契约层 | `src/api.ts` | 类型定义、`fetch`/XHR 封装、格式化与自然排序工具 | 保存业务状态 |
| HTTP 层 | `server/index.mjs` | 启动参数、会话、路由、校验、配额、静态托管、清理定时器 | 拼装 FFmpeg 滤镜 |
| 方案层 | `server/plan.mjs` | 纯函数：容器兼容表、参数一致性比较、输出分辨率、编码器/加速方式决策、文件名净化 | 执行 I/O |
| 执行层 | `server/jobs.mjs` | concat 清单、滤镜图、编码尝试与回退、进度、成品校验、清理 | 校验 HTTP 输入 |
| 适配层 | `server/media.mjs` | 定位二进制、受控的 `spawn` 封装、探测、编码器/缩放器参数表、设备探测 | 业务决策 |
| 资源层 | `server/capacity.mjs`、`server/thumbnails.mjs` | 动态额度计算；缩略图并发与取消 | 修改会话归属 |

## 3. 目录结构

`docs/` 下的截图与 [ffmpeg.md](../ffmpeg.md) 是面向用户的资料；本 Wiki 位于 `docs/wiki/`。

```text
ClipJoin/
├── src/
│   ├── main.ts            应用入口：挂载 App，引入 Element Plus 与全局样式
│   ├── App.vue            全局状态：输出设置、预判、任务轮询、结果与日志
│   ├── ClipList.vue       素材库：上传队列、限额刷新、排序、缩略图、移除
│   ├── Artwork.vue        纯 SVG 空状态插画（无逻辑）
│   ├── api.ts             类型、HTTP 封装、上传、格式化、自然排序、扩展名表
│   └── style.css          设计令牌、布局、组件样式与 4 组响应式断点
├── server/
│   ├── index.mjs          启动、会话、路由、配额、静态托管、清理
│   ├── capacity.mjs       磁盘预留、动态额度、输出空间预算
│   ├── thumbnails.mjs     缩略图按需生成、并发 2、可取消、结果复用
│   ├── media.mjs          二进制定位、run/probe、编码器与缩放器参数、设备试跑
│   ├── plan.mjs           容器兼容表、兼容性判定、分辨率/编码器/加速决策
│   ├── jobs.mjs           清单与滤镜图、降级链、进度、成品校验
│   └── upgrade-delete.mjs 仅本机滚动升级用的删除代理（独立进程，3129 端口）
├── tests/
│   ├── capacity.test.mjs  容量公式单元测试
│   ├── merge.test.mjs     文件名/方案单元测试 + 真实 FFmpeg HTTP 集成测试
│   └── browser.mjs        Playwright 浏览器验收脚本
├── docs/                  截图、FFmpeg 命令说明、本 Wiki
├── tools/                 可选本地 ffmpeg.exe / ffprobe.exe（被 .gitignore 忽略）
├── dist/                  npm run build 产物（被 .gitignore 忽略）
├── cache/                 唯一的写入根目录（被 .gitignore 忽略）
│   ├── <YYYY-MM-DD>/      上传原件与缩略图
│   └── .runtime-<port>/   任务临时目录与成品（DATA_DIR）
├── index.html             Vite 入口，标题含 “ClipJoin”
├── vite.config.ts         开发代理与手动分包
├── tsconfig.json          仅覆盖 src（strict、noEmit）
├── package.json           scripts、依赖、engines
├── start.cmd              Windows 双击启动器
└── README.md              面向用户的使用/部署说明
```

## 4. 端到端数据流

```mermaid
sequenceDiagram
    participant U as 浏览器
    participant S as Express
    participant P as plan.mjs
    participant J as jobs.mjs
    participant F as FFmpeg/FFprobe
    participant D as DATA_DIR / CACHE_DIR

    U->>S: GET /api/config
    S-->>U: limits + devices + nvPresets（下发会话 Cookie）
    U->>S: GET /api/session
    S-->>U: 本会话 clips + 最近 job

    U->>S: POST /api/files?name=1.mp4（octet-stream + Content-Length）
    S->>D: 流式写 cache/年-月-日/端口-UUID.media（highWaterMark 2 MiB）
    S->>F: ffprobe -show_streams -show_format -show_data_hash
    F-->>S: 流信息 JSON
    S->>S: 计算显示宽高/aspect/layout，缓存 info
    S-->>U: 201 + id/name/width/height/duration/fps/codec/audio

    U->>S: POST /api/plan {ids, format, mode, resolution, engine, hardware, nvPreset}
    S->>P: plan(clips, options, devices)
    P-->>S: copy/blocked/reasons/width/height/codec/cuda/copyAudio...
    S-->>U: 预判结果

    U->>S: POST /api/jobs（同上 + name + allowEncode）
    S->>P: 重新 plan 复核
    S->>S: 校验 blocked / allowEncode / 并发数 / 输出预算
    S-->>U: 202 + 初始 state
    S->>J: execute(job, clips, dir)（异步）
    J->>D: 写 list.txt 和/或 task-<id>/
    J->>F: ffmpeg -progress pipe:1 ...
    F-->>J: out_time_us=...
    J->>J: 平滑速度、ETA、percent（上限 99）
    J->>F: ffprobe 校验成品
    J->>D: rename 到 UUID.<format>，删除 task 目录
    J-->>S: 更新 state 为 done/failed/cancelled

    U->>S: GET /api/jobs/:id（每 550 ms）
    S-->>U: status/stage/percent/elapsed/speed/eta/result/error

    U->>S: GET /api/jobs/:id/download
    S-->>U: res.download(成品, 用户文件名)
```

## 5. 模块依赖关系

依赖方向严格自上而下，`capacity.mjs` 不依赖任何模块，`media.mjs` 是唯一的系统适配点。

```mermaid
flowchart TD
    IDX["server/index.mjs"] --> MED["server/media.mjs"]
    IDX --> PLN["server/plan.mjs"]
    IDX --> JOB["server/jobs.mjs"]
    IDX --> THM["server/thumbnails.mjs"]
    IDX --> CAP["server/capacity.mjs"]
    PLN --> MED
    JOB --> MED
    THM --> MED
    UPG["server/upgrade-delete.mjs"] --> MED
    APP["src/App.vue"] --> SAPI["src/api.ts"]
    APP --> CL["src/ClipList.vue"]
    CL --> SAPI
    CL --> ART["src/Artwork.vue"]
    MAIN["src/main.ts"] --> APP
```

`server/index.mjs` 是唯一把各领域模块串起来的地方；`plan()` 与 `filename()` 都是纯函数，因此可被单元测试直接调用（见 [merge.test.mjs](../../tests/merge.test.mjs#L13-L50)）。

## 6. 并发与进程模型

| 资源 | 上限 | 实现 |
| --- | --- | --- |
| 前端上传并发 | 4 | `Math.min(files, config.limits.parallelUploads ?? 1, 4)`，[ClipList.vue](../../src/ClipList.vue#L111) |
| 服务端在传请求 | 4 | `uploads` 计数器与 `limits.parallelUploads`，[index.mjs](../../server/index.mjs#L209) |
| 同时运行任务 | 默认 2（`MAX_JOBS`） | 创建任务前统计未结束任务，[index.mjs](../../server/index.mjs#L268) |
| 缩略图渲染 | 2 | 独立信号量队列，[thumbnails.mjs](../../server/thumbnails.mjs#L4-L22) |
| 单任务 FFmpeg 子进程 | 1（顺序重试） | 每次 `encode()` 结束才进入下一档回退 |
| 上传请求超时 | 1 小时 | `server.requestTimeout = 3600000` |
| 单次 FFmpeg 超时 | 24 小时 | `run(..., { timeout: 24 * 3600000 })`，[jobs.mjs](../../server/jobs.mjs#L136) |

取消与中止统一走 `AbortController`：HTTP 层调用 `job.controller.abort()`，`media.run()` 监听 `abort` 并对子进程发送 `SIGKILL`，`execute()` 在关键步骤前后调用 `signal.throwIfAborted()`。

## 7. 状态与文件生命周期

```mermaid
stateDiagram-v2
    [*] --> Uploading: POST /api/files（先占额度）
    Uploading --> Ready: 探测成功，info 写入
    Uploading --> [*]: 失败/中断（删除半成品）
    Ready --> Referenced: POST /api/jobs（refs++）
    Referenced --> Ready: 任务结束（refs--）
    Ready --> [*]: DELETE 或 TTL 清理
    Referenced --> [*]: 任务结束且 TTL 到期

    [*] --> Running: POST /api/jobs 202
    Running --> Done: 成品校验通过并 rename
    Running --> Failed: 子进程失败/校验失败/存储不足
    Running --> Cancelled: POST cancel
    Done --> [*]: DELETE 或 TTL 清理
    Failed --> [*]: TTL 清理记录
    Cancelled --> [*]: TTL 清理记录
```

磁盘命名约定（清理逻辑只识别这些生成名）：

| 名称 | 含义 |
| --- | --- |
| `cache/<YYYY-MM-DD>/<port>-<uuid>.media` | 上传的原始素材（按上传日期分文件夹） |
| `cache/<YYYY-MM-DD>/<port>-<uuid>.jpg` | 按需生成的 160×90 缩略图 |
| `<uuid>.<扩展名>` | 已完成成品（mp4/mov/mkv/webm），位于 `cache/.runtime-<port>/` |
| `task-<uuid>/` | 任务工作目录（`list.txt`、`output.*`） |

## 8. 安全边界与关键不变量

**边界**

- 仅同源：`Origin` 存在时必须与 `Host` 完全一致，否则 403。
- 所有非 GET 请求必须携带 `X-ClipJoin: 1`，用于阻断简单跨站表单提交。
- 会话 Cookie 由 `HMAC-SHA256(随机密钥, uuid)` 签名；密钥每次启动重新生成，因此重启后旧 Cookie 自动失效（内存状态本来就已丢失）。
- FFmpeg 入参全部走参数数组，不经过 shell；输入侧限制 `-protocol_whitelist file` 与格式白名单，禁止网络协议与播放列表。
- 磁盘路径从不使用用户提供的文件名：上传落盘用 UUID，下载通过 `res.download(path, name)` 指定显示名。

**不变量**

1. 一个 `DATA_DIR` 只对应一个 Node 进程；默认运行目录为 `cache/.runtime-<port>`，端口不同互不干扰。上传缓存默认集中在项目根 `cache/`，文件名带端口前缀，清理时各进程只扫自己的文件。
2. 任务开始后素材 `refs > 0`，`DELETE /api/files/:id` 会返回 409，保证执行期间文件不被删除。
3. `plan()` 是任务能否执行的唯一判定来源：HTTP 层只检查 `blocked` 与 `copy`/`allowEncode`，不在别处复制兼容性逻辑。
4. 进度在成品校验通过前不会到达 100%，任何回退都会把 `percent` 重置后再计算。
5. 任务结束后一定删除 `task-<id>/`（`finally`），失败时同时删除可能残留的成品。

## 9. 版本与兼容性标记

服务端通过 `GET /api/config` 暴露 `storage`、`devices`、`limits.parallelUploads`、`deleteResult` 四个字段，用于识别「磁盘布局为 cache、支持并行上传与按需缩略图/删除成品」的新版本。前端据此做两件事：

- `legacyLocal`：本机访问旧服务时提示改用 `start.cmd` 打开新版本。
- `deleteResult`：为 `false` 时改走 `VITE_UPGRADE_PORT` 的升级删除代理（见 [05 容量、会话与生命周期](./05-capacity-and-lifecycle.md#6-滚动升级删除代理)）。

`launcherPort()` 会用同样四个字段探测 3000–3003 上是否已有兼容实例，从而在双击启动时复用旧进程并保留其内存任务；旧进程没有 `storage` 标记，升级后不会被复用，避免继续在项目根创建 `.data-*`。
