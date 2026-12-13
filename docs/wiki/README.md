# ClipJoin Code Wiki

本 Wiki 基于当前工作区代码生成，描述 ClipJoin 的整体架构、模块职责、关键类型与函数、模块依赖以及运行方式。文档与源码同步维护，代码是最终事实来源。

## 项目定位

ClipJoin 是一个本机/内网使用的**多视频合并工具**。浏览器负责素材管理、参数设置与进度展示；Node.js 服务负责流式接收上传、调用本机 FFprobe 探测、计算合并方案，并调用本机 FFmpeg 完成「无损直接拼接」或「统一编码转码」。视频不会发往第三方服务。

核心设计取向：

| 取向 | 体现 |
| --- | --- |
| 无损优先 | 参数完全兼容时直接 `-c copy` 拼接；不兼容时先给出原因，再要求用户显式授权转码 |
| 减损而非增强 | 转码只做必要的统一（分辨率、帧率、像素格式、立体声），统一使用高质量参数（CRF/CQ 15–16） |
| 渐进降级 | NVDEC 硬解 → GPU 缩放 → GPU 编码 → CPU 编码，逐级回退并记录实际加速方式 |
| 单进程、单实例 | 素材与任务保存在内存 `Map`，运行目录按端口隔离，一个 `DATA_DIR` 只允许一个 Node 进程；上传缓存按 年-月-日 集中存放 |
| 空间自保 | 上传前、任务前、运行中三层磁盘校验；写入超限时主动中止上传与任务 |

## 技术栈

| 层次 | 技术 | 版本约束 |
| --- | --- | --- |
| 前端框架 | Vue 3（`<script setup>` + TypeScript） | `^3.5.17` |
| UI 组件 | Element Plus | `^2.10.0` |
| 图标 | lucide-vue-next | `^0.525.0` |
| 拖拽排序 | vuedraggable | `^4.1.0` |
| 构建 | Vite + `@vitejs/plugin-vue` + vue-tsc | `^7.1.0` / `^3.0.0` |
| 服务端 | Node.js + Express 5 | Node `>=22.12`，Express `^5.1.0` |
| 媒体处理 | 本机 FFmpeg / FFprobe 可执行文件 | 推荐 FFmpeg 7 或 8 |
| 测试 | `node:test` + playwright-core | Playwright `^1.55.0` |

## 文档导航

| 文档 | 内容 | 主要源码 |
| --- | --- | --- |
| [01 整体架构](./01-architecture.md) | 运行时拓扑、分层、目录结构、端到端数据流、模块依赖图、关键不变量 | 全局 |
| [02 前端模块](./02-frontend.md) | 组件树、`api.ts` 客户端与类型、`App.vue` 状态机、`ClipList.vue` 上传队列、样式体系 | `src/` |
| [03 服务端与 HTTP API](./03-http-api.md) | 启动流程、会话与安全中间件、全部路由、请求校验、状态码、内存数据模型 | `server/index.mjs` |
| [04 媒体处理与合并引擎](./04-media-pipeline.md) | 探测、兼容性判定、编码器探测、滤镜图、回退链、进度、成品校验、缩略图 | `server/media.mjs`、`plan.mjs`、`jobs.mjs`、`thumbnails.mjs` |
| [05 容量、会话与生命周期](./05-capacity-and-lifecycle.md) | 磁盘预留、动态上传额度、三层空间校验、TTL 清理、滚动升级删除代理 | `server/capacity.mjs`、`index.mjs` |
| [06 开发、测试与运维](./06-development-and-operations.md) | 启动方式、环境变量、构建、测试矩阵、部署与排错、已知限制 | `package.json`、`start.cmd`、`tests/` |

## 系统全景

```mermaid
flowchart LR
    subgraph Browser["浏览器（Vue 3 SPA）"]
        UI["App.vue<br/>输出设置 / 预判 / 任务"]
        CL["ClipList.vue<br/>上传 / 排序 / 缩略图"]
        API["api.ts<br/>fetch + XHR"]
        UI <--> CL
        CL --> API
        UI --> API
    end

    subgraph Node["Node.js 单进程（Express 5）"]
        IDX["index.mjs<br/>路由 / 会话 / 配额 / 清理"]
        CAP["capacity.mjs<br/>动态额度"]
        PLN["plan.mjs<br/>兼容性与输出方案"]
        JOB["jobs.mjs<br/>清单 / 滤镜图 / 回退"]
        MED["media.mjs<br/>子进程 / 探测 / 编码器"]
        THM["thumbnails.mjs<br/>缩略图并发控制"]
        IDX --> CAP
        IDX --> PLN
        IDX --> JOB
        IDX --> THM
        PLN --> MED
        JOB --> MED
        THM --> MED
    end

    subgraph Disk["磁盘（cache：上传日期目录 + 运行目录）"]
        FILES[("cache/年-月-日/端口-UUID.media / .jpg")]
        TASKS[("task-UUID/")]
        RESULT[("UUID.mp4 等成品")]
    end

    API -- "HTTP /api/*" --> IDX
    IDX -- "流式写盘" --> FILES
    JOB -- "临时输出" --> TASKS
    JOB -- "校验后 rename" --> RESULT
    MED -- "spawn" --> FF["ffmpeg / ffprobe"]
```

## 五分钟速览：一次合并的完整链路

1. 页面加载后 `GET /api/config` 建立 HttpOnly 会话 Cookie，并拿到动态限额与可用编码设备；随后 `GET /api/session` 恢复本会话的素材与最近任务。
2. 选择文件或拖放后，前端按扩展名过滤、自然排序，按最多 4 路并发调用 `POST /api/files?name=...` 流式上传；服务端边写盘边探测，返回媒体信息。
3. 列表顺序或输出参数变化时，前端调用 `POST /api/plan` 获取预判结果（能否无损、输出分辨率、编码器、加速方式、阻止/警告原因）。
4. 点击开始时，`POST /api/jobs` 服务端重新计算方案并复核空间，返回 `202` 与初始状态；前端每 550 ms 轮询 `GET /api/jobs/:id`。
5. 服务端在 `task-<id>/` 内生成 concat 清单与/或滤镜图，调用 FFmpeg；失败时按硬解 → GPU 缩放 → CPU 编码 → `libx264` 顺序降级。
6. 完成后重新探测成品，校验分辨率、音轨、时长，`rename` 到最终路径并置为 `done`；前端展示结果并提供 `/api/jobs/:id/download`。
7. 素材、成品与临时目录按 TTL（默认 2 小时）与引用计数清理；服务重启会扫描并删除过期的内部命名文件。

## 关键概念速查

| 概念 | 含义 | 位置 |
| --- | --- | --- |
| 会话（owner） | HMAC 签名 Cookie 中的 UUID，隔离素材、任务与下载权限 | [index.mjs](../../server/index.mjs#L114-L129) |
| 素材（file） | 上传后保存在内存的记录，指向 `cache/年-月-日/端口-UUID.media` 与可选 `.jpg` | [index.mjs](../../server/index.mjs#L225-L245) |
| 预判（plan） | 纯函数计算的输出方案，同时用于预览与任务复核 | [plan.mjs](../../server/plan.mjs#L55) |
| 任务（job） | 内存记录 + `task-<id>/` 工作目录 + 最终成品文件 | [index.mjs](../../server/index.mjs#L282-L311) |
| 直接拼接（copy） | 所有检查通过时用 concat demuxer `-c copy`，不调用编码器 | [jobs.mjs](../../server/jobs.mjs#L107-L115) |
| 降级链 | 硬解/直拷 → GPU 缩放 → GPU 编码 → CPU 编码 | [jobs.mjs](../../server/jobs.mjs#L156-L187) |
| 动态额度 | 按工作盘可用空间与系统预留实时计算的文件/会话上限 | [capacity.mjs](../../server/capacity.mjs#L17) |
