# 06 开发、测试与运维

## 1. 运行方式

### 1.1 Windows 双击启动（`start.cmd`）

[start.cmd](../../start.cmd) 的流程：

```text
检查 node.exe → node_modules\express 不存在则 npm ci
             → dist\index.html 不存在则 npm run build
             → node server\index.mjs --open
```

- 首次运行会安装依赖并构建前端，之后直接启动；
- `--open` 使服务在硬件探测完成后打开默认浏览器；若检测到已有兼容服务则只打开网页并退出；
- 任一步失败都会提示检查 Node.js、FFmpeg、FFprobe 与端口；
- 服务窗口需保持打开，Ctrl+C 停止。

双击的兼容性依赖四项探测（`storage`、`devices`、`limits.parallelUploads`、`deleteResult`），见 [01 整体架构](./01-architecture.md#9-版本与兼容性标记)。

### 1.2 源码安装与命令

```sh
npm ci
npm run build
npm start
```

开发模式：

```sh
npm run dev
```

`dev` 用 `concurrently -k` 同时启动 `node --watch server/index.mjs` 与 `vite`；Vite 在 5173 提供带 HMR 的前端，并把 `/api` 代理到 `127.0.0.1:3000`。改后端端口需同步修改 [vite.config.ts](../../vite.config.ts#L15)。生产环境由 Express 直接托管 `dist/`。

### 1.3 npm scripts

| 脚本 | 命令 | 说明 |
| --- | --- | --- |
| `dev` | `concurrently -k "node --watch server/index.mjs" "vite"` | 后端热重启 + 前端 HMR |
| `build` | `vue-tsc --noEmit && vite build` | 先做严格类型检查，再产出 `dist/` |
| `start` | `node server/index.mjs` | 生产启动（需先 `build`） |
| `test` | `node --test tests/*.test.mjs` | 容量单元测试 + 真实 FFmpeg 集成测试 |
| `test:browser` | `node tests/browser.mjs` | Playwright 浏览器验收（需自行启动服务） |
| `format` | `prettier --write src server tests vite.config.ts index.html` | 按 `.prettierrc`（无分号、单引号、108 列）格式化 |

`type: "module"` 表示服务端同样使用 ESM；Node 版本要求由 `package.json.engines` 声明为 `>=22.12`，服务端使用了 `fs/promises.statfs`、顶层 `await` 与 `Array.prototype.findLast` 等能力。

### 1.4 FFmpeg / FFprobe 要求

- 推荐 FFmpeg 7 或 8，并配套 FFprobe；
- 需包含 `libx264`、`libvpx-vp9`、`libopus`、AAC 编码器；使用硬件编码时还需对应编码器（`h264_nvenc`/`h264_qsv`/`h264_amf`/`h264_videotoolbox`）；
- 放置顺序：`FFMPEG_PATH`/`FFPROBE_PATH` 绝对路径 → 项目 `tools/` → `PATH`；
- GPU 使用还要求本机驱动正常、设备可用。启动日志会打印 `ClipJoin <url> <devices>`，设备为空即纯 CPU 模式；
- 硬件编码能力**在启动时实际试跑**（2 帧合成视频），不是只看 `-encoders` 列表。

## 2. 环境变量

在启动进程前设置，项目**不会**自动加载 `.env`。

| 变量 | 默认值 | 作用与约束 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址；`--open` 模式下要求 localhost 或 IP |
| `PORT` | `3000` | 端口；未设 `DATA_DIR` 时运行目录为 `cache/.runtime-<port>` |
| `DATA_DIR` | 项目下 `cache/.runtime-<port>` | 单实例专用运行目录（任务临时文件与成品），可写，禁止作为静态目录 |
| `CACHE_DIR` | 项目下 `cache` | 全部生成文件的根目录：上传原件与缩略图按 `年-月-日` 分文件夹，运行目录默认也在其内 |
| `FILE_MB` | 自动 | 单文件上限（MiB），只能收紧动态额度 |
| `TOTAL_MB` | 自动 | 单会话上传总量上限（MiB） |
| `MAX_FILES` | `32` | 单会话素材数上限（另受全局 512 硬上限约束） |
| `MAX_JOBS` | `2` | 同时运行任务数；超出返回 429 |
| `STORAGE_MB` | `Infinity` | 所有会话素材与成品的软上限（MiB） |
| `TTL_HOURS` | `2` | 素材/成品闲置保留小时数 |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `tools/` 或 `PATH` | 二进制绝对路径，优先级最高 |
| `VITE_UPGRADE_PORT` | 未设置 | **构建期**变量；设置后前端在旧服务上删除成品时请求该端口的升级代理 |

所有数值型变量由 `limit()` 校验为安全正整数，`0`、负数、小数、非数字都会导致启动报错。演示环境中常见的设置方式：

```powershell
$env:MAX_JOBS='1'; $env:FILE_MB='8'; $env:STORAGE_MB='60'; npm start
```

## 3. 测试

### 3.1 单元与集成测试（`npm test`）

| 文件 | 覆盖内容 |
| --- | --- |
| [capacity.test.mjs](../../tests/capacity.test.mjs) | 预留上下限（1–20 GiB）、动态总量、单文件 80%、进行中上传/任务的未落盘字节、`STORAGE_MB` 等手动上限只收紧不放大 |
| [merge.test.mjs](../../tests/merge.test.mjs#L13-L50) | `filename()` 对 `CON`、`../video`、`a/b`、`a:b`、`a\b`、换行符的拒绝；非法分辨率与 `nvPreset` 校验；`cuda`/`copyAudio` 对旋转、WebM、CPU、`extradata_hash`、时长的敏感度 |
| [merge.test.mjs](../../tests/merge.test.mjs#L52-L310) | 真实 FFmpeg 端到端：启动服务 → 上传 4 个合成视频 → 会话隔离 → 缩略图缓存 → 预判阻止 → 直接拼接与抽帧顺序校验 → 下载 → 删除成品/素材 → 转码（音频直拷、GPU 断言）→ 黑边采样 → 四种输出 → 并发 429 → 取消清理 |
| [merge.test.mjs](../../tests/merge.test.mjs#L312-L339) | 编码器失效：把 `encoders.NVENC` 替换为不存在的编码器，验证失败日志与 CPU 回退成功 |

集成测试的运行方式：

- 用 `mkdtemp` 在项目根创建 `.test-merge-*` / `.test-fallback-*` 临时目录；
- `spawn` 一个独立服务进程，随机端口、`MAX_JOBS=1`、`FILE_MB=8`、`STORAGE_MB=60`；
- 由于 `capacity()` 中 `additional = floor(headroom/3)`，60 MB 软上限对应 `limits.total = 20 MB`，测试据此断言；
- 测试素材由 `ffmpeg -f lavfi` 现场生成（纯色、正弦音、竖屏 `testsrc2`），不依赖仓库内二进制素材；
- 测试结束删除临时目录并关闭子进程。

运行前提：`ffmpeg`/`ffprobe` 可用（`tools/` 或 PATH），磁盘可写。端到端用例超时设置为 120 s。

### 3.2 浏览器验收（`npm run test:browser`）

[browser.mjs](../../tests/browser.mjs) 用 `playwright-core` 驱动已安装的 Chrome（或 `BROWSER=msedge`），要求目标服务**已启动**：

```sh
npm run build
npm start
# 另开终端
npm run test:browser
# 或指定地址
$env:BASE_URL='http://127.0.0.1:3001'; npm run test:browser
```

覆盖点：

1. 空状态容量文案、截图 `empty.png`；
2. 递归选择文件夹，3 个文件乱序完成，`peak === 3` 验证并行上传；
3. 自然排序 `1.mp4, 2.mp4, 10.mp4`；
4. 拖拽第三个到首位、刷新后顺序保持、恢复默认排序；
5. 开始合并 → 等待结果 → 下载文件名匹配 `merged_\d+\.mp4`；
6. 切换 WebM 出现「为兼容输出格式将进行高质量转码」；
7. 390×844 视口无横向滚动，删除按钮在下载按钮左侧；
8. 删除成品的取消/确认、刷新后任务消失；
9. 清空列表、拖放 `DataTransfer` 上传、手柄 `ArrowUp` 排序；
10. 若设备含 NVENC，切到统一编码 + P4，日志中出现 `"-preset" "p4"`。

截图写入 `.test-browser/`（已被 `.gitignore` 忽略）。`npm test` 的集成用例会故意提交一个无效视频，服务端出现一次 422 探测错误日志属于预期。

### 3.3 构建校验

`npm run build` 先执行 `vue-tsc --noEmit`：`tsconfig.json` 只包含 `src/**/*.ts` 与 `src/**/*.vue`，开启 `strict`、`moduleResolution: "Bundler"`，因此模板类型、`defineModel`、`ref` 类型错误都会在构建期暴露；服务端 `.mjs` 不参与类型检查。

## 4. 部署

### 4.1 拓扑建议

```mermaid
flowchart LR
    U["用户浏览器"] -->|"HTTPS"| RP["反向代理"]
    RP -->|"同源路径 / 与 /api，保留 Host"| N["node server/index.mjs"]
    N --> D[("cache（CACHE_DIR / DATA_DIR）")]
    N --> F["ffmpeg / ffprobe"]
```

- 反向代理必须**同源转发**并保留原始 `Host`（含端口），否则同源校验会失败；
- 请求体上限不低于允许的单文件大小；关闭大文件请求缓冲；按网络速度配置读写超时；
- 工作目录放在容量充足的独立卷，为输入、临时输出、成品同时留空间；
- **一个 `DATA_DIR` 只允许一个 Node 进程**。不要直接启用多进程负载均衡，否则内存会话与任务会分裂；多实例前需先把会话/任务迁移到持久化存储，并增加任务队列与共享文件存储。

### 4.2 安全前提

本版本面向**本机或可信内网**：

- 无登录、无账号、无权限模型，Cookie 只做会话隔离；
- 无 TLS、无请求限流、无存储硬配额、无进程隔离；
- 公网部署前至少补充 TLS、鉴权、限流、存储配额，并用低权限用户运行、及时更新 FFmpeg；
- 任务日志可能包含内部路径，分享前应检查；
- 上传文件以 UUID 落盘，下载名与磁盘路径解耦；FFmpeg 通过参数数组调用，输入侧限制协议与格式白名单。

### 4.3 升级与多端口

- 升级时旧服务仍在运行：双击 `start.cmd` 会在 3000–3003 中优先复用兼容实例，否则占用第一个空闲端口；各端口的素材、任务、会话互相独立；
- 电脑重启后默认回到 3000；
- 旧实例不支持删除成品时，可用 `server/upgrade-delete.mjs`（手动传入两个旧 PID）在 3129 端口提供受限删除代理，详见 [05 容量、会话与生命周期](./05-capacity-and-lifecycle.md#6-滚动升级删除代理)。

## 5. 排错手册

| 现象 | 排查 | 处理 |
| --- | --- | --- |
| `Port 3000 is already in use.` | 占用端口的不是兼容 ClipJoin | 关闭占用进程，或设置 `PORT` / `DATA_DIR` |
| `Please install Node.js 22.12 or newer.` | Node 未安装或过旧 | 安装 22.12+ |
| 启动即报 `spawn ffmpeg ENOENT` | 二进制缺失 | 放入 `tools/`、加入 PATH，或设置 `FFMPEG_PATH` |
| 页面长期「正在连接服务」 | 后端未启动、端口不符、代理未生效 | 看服务窗口日志；开发模式确认 Vite 代理 3000 |
| 设备 chip 显示「CPU 回退可用」 | `detect()` 未发现可用编码器 | 检查驱动、FFmpeg 构建；启动日志有「XX 不可用」原因 |
| 上传 413 | 文件数、单文件或会话总量超限 | 看 `GET /api/config` 的 `file/total/remaining/slots` |
| 上传 507 | 磁盘剩余低于预留 | 清理工作卷或删除成品 |
| 上传 422 | 探测失败（非媒体、>24h、>8192 边、像素超限） | 用 `ffprobe` 手动确认文件 |
| 预判 `blocked` | 选择「仅无损直接合并」但素材不兼容 | 看 `reasons`，改用智能/统一编码 |
| 创建任务 409 | 需要转码但未传 `allowEncode` | 前端应自动带上；自建客户端需显式传 `true` |
| 任务失败 | 打开「查看日志」看完整命令与 stderr | 常见为 GPU 不可用、素材异常、空间不足 |
| 缩略图空白 | 接口返回 204 | 该视频抽帧失败，属降级行为 |
| 浏览器测试超时 | Chrome 未安装、服务未启动、`BASE_URL` 不符 | 设 `BROWSER=msedge` 或安装 Chrome |

日志位置：

- 任务级日志：前端「查看日志」，或 `GET /api/jobs/:id/log`（最近 65536 字符）；
- 服务级日志：进程 stdout/stderr（`npm start` 窗口、`start.cmd` 窗口）；
- 项目根下的 `*.log` 已被 `.gitignore` 忽略，属于本地运行产物，不是应用必需文件。

## 6. 已知限制

来自实现与 [README](../../README.md)：

1. 仅处理**首个非封面视频流**与**首条音轨**，忽略附加音轨、字幕、章节、附件；
2. 视频转码统一为 8 位 4:2:0，无法直拷的音频转 48 kHz 立体声；**没有 HDR 色调映射**，HDR/透明通道/专业色彩素材建议仅无损模式；
3. 自动分辨率按旋转后的像素面积选择最大画布；转码时奇数尺寸向上取偶；单边 ≤8192，总像素 ≤35389440，单片时长 ≤24 h；
4. 转码采用输入中最高平均帧率（1–240 fps），VFR 素材可能出现帧补齐或丢弃；
5. 直接拼接对时间基、轨道与编码配置做保守检查，冷门可封装编码可能被迫转码；AAC 编码延迟可能造成拼接点极短音频间隙；
6. 音频直拷要求严格（AAC 配置一致、零起点、时长差 <30 ms、恒定帧率），否则走音频滤镜；
7. WebM 转码固定 CPU VP9 + Opus，不使用 GPU；
8. 所有输入在**单个滤镜图**中处理，长列表或 4K 素材应降低并发；
9. 任务与素材只在内存中，**重启即丢失**；不支持断点续传、任务历史、多用户账号；
10. `capacity()` 与清理逻辑假设单进程独占 `DATA_DIR`。

## 7. 文档与仓库现状说明

- 本 Wiki 位于 `docs/wiki/`，与源码同仓维护；[README.md](../../README.md) 面向最终用户，[docs/ffmpeg.md](../ffmpeg.md) 提供可独立运行的 FFmpeg 命令示例。
- README 的项目结构树未列出 `server/upgrade-delete.mjs` 与 `tests/capacity.test.mjs`，两者均存在于当前代码中，本文已补充说明。
- `tools/`、`dist/`、`cache/`、`.data*`、`.test-*`、`*.log` 均被 `.gitignore` 忽略；源码包不含 FFmpeg 二进制与构建产物。
