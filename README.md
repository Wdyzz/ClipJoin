# ClipJoin 多视频合并

用 Vue 3、TypeScript、Vite 和 Element Plus 管理素材与输出设置。Node.js + Express 负责上传、任务和下载，调用本机 FFprobe 与 FFmpeg。浏览器不会把视频发往第三方。部署在远程服务器时，文件会上传到那台机器。

[界面截图](docs/home.png) · [完成页](docs/merged.png) · [手机布局](docs/mobile.png) · [FFmpeg 命令与处理细节](docs/ffmpeg.md)

## Windows 快速启动

安装 Node.js 22.12 或更高版本，将 `ffmpeg.exe` 和 `ffprobe.exe` 放入项目根目录下的 `tools` 文件夹，或将两者加入 PATH。双击 `start.cmd`，首次运行会安装依赖并构建前端，硬件检测完成后会在默认浏览器中打开 [http://127.0.0.1:3000](http://127.0.0.1:3000)。请保持服务窗口运行，按 Ctrl+C 可以停止服务。若服务已在运行，双击会直接打开网页，新窗口会自动关闭。

如果升级时旧服务仍在运行，默认 Windows 启动器会在 3000 至 3003 端口中查找支持并行上传的新版服务，找不到就优先使用第一个空闲端口。旧窗口仍保留原有任务和下载。各端口的素材、任务和会话互相独立。电脑重启后默认使用 3000。

也可以从项目根目录在 PowerShell 中运行以下命令。

```powershell
.\start.cmd
```

## 从源码安装

1. 安装 Node.js 22.12 或更高版本及 npm。推荐 FFmpeg 7 或 8，配套 FFprobe，包含 libx264、libvpx-vp9、libopus、AAC 和需要的硬件编码器。可从 [FFmpeg 下载页](https://ffmpeg.org/download.html) 选择适用平台。源码包不含外部二进制和 node_modules。
2. 将两个程序放在项目根目录下的 `tools/`，或加入 PATH。环境变量 `FFMPEG_PATH`、`FFPROBE_PATH` 可分别指定绝对路径，优先于上述两种方式。使用 GPU 时还需服务器本机已装驱动并开放对应设备。
3. 在项目根目录执行以下命令。PowerShell 若限制脚本策略，使用 `npm.cmd`。

```sh
npm ci
npm run build
npm start
```

开发时运行 `npm run dev`，打开 Vite 输出的地址，通常为 [http://127.0.0.1:5173](http://127.0.0.1:5173)。Vite 把 `/api` 转发到本机 3000 端口，改端口需同步修改 `vite.config.ts`。生产由 Express 直接提供 `dist/`。

## 操作

- 拖入多个文件，或点击“选择文件夹”递归读取子目录。支持 MP4、M4V、MOV、MKV、WebM、AVI、TS、M2TS、MTS、FLV、WMV、MPG、MPEG、3GP、OGV。扩展名用于筛选，实际媒体参数由 FFprobe 探测。
- 同一批最多同时上传 4 个视频。进度条按整批已传字节计算，速度是从本批开始算起的平均值。列表顺序与上传完成的先后无关。视频探测完成后即可参与合并，无需等待缩略图。单个文件仍通过一条连接流式写盘。
- 至少添加两个视频。默认按文件名数字自然排序。拖动行首手柄或聚焦手柄后按上下键可调整顺序。手动排序后追加到末尾。“恢复默认排序”会对整列重新排序。
- 默认 MP4、自动分辨率、智能合并、自动选择加速器。文件名为空时使用 `merged_毫秒时间戳`。可以选 MKV、MOV、WebM，或指定 1080p、2K（2560×1440）、4K（3840×2160）及自定义偶数宽高。
- 开始前查看预测方案。必须保留原始编码时，选“仅无损直接合并”。不兼容时会阻止执行。智能模式会说明转码原因。转码使用高质量参数，但仍有损耗。直接拼接失败不会自行转成有损任务。
- 运行中显示进度、阶段、实际加速方式和时间估计。失败可查看日志，调整设置后重试。取消会终止当前 FFmpeg 子进程。合并完成后点击“下载视频”。
- 需要 NVIDIA 转码时可选择“画质优先 P6”“速度优先 P4”或“极速 P2”。默认 P6，三种预设均采用 VBR、CQ 16，速度、画面细节和文件大小会随预设和视频内容变化。处理方式可选自动、GPU 优先、CPU 优先；需要补帧或统一帧率时，自动模式会把解码与缩放交给 CPU 多线程，再交给 NVENC 编码，避免显存与内存逐帧往返。兼容的音轨会直接保留。
- 同一浏览器会话可恢复上传列表和最近一次任务。同一标签页刷新时还会恢复排序。NVENC 预设沿用最近任务的选择，其他输出设置刷新后回到默认值。任务记录只存在服务进程中，重启后需重新上传。

## 项目结构和关键实现

```text
ClipJoin/
├── src/
│   ├── main.ts             Vue 入口和样式
│   ├── App.vue             输出表单、预判、防过期响应、任务轮询、重试和日志
│   ├── ClipList.vue        文件夹、多选、拖放、进度、缩略图、排序与移除
│   ├── Artwork.vue         上传插画
│   ├── api.ts              XHR 上传、Fetch 客户端、类型、时长和大小格式化
│   └── style.css           桌面与移动端布局
├── server/
│   ├── index.mjs           路由、会话、配额、下载和过期清理
│   ├── capacity.mjs        工作盘剩余空间、并发预留和动态限额
│   ├── thumbnails.mjs      按需生成缩略图、并发控制和取消
│   ├── media.mjs           子进程、探测、编码器和缩放器试跑
│   ├── plan.mjs            格式兼容表、流参数对比、画布和加速方案
│   └── jobs.mjs            拼接清单、滤镜图、回退、进度、结果校验和清理
├── tests/
│   ├── merge.test.mjs      真实 FFmpeg 与 HTTP 集成测试
│   └── browser.mjs         Playwright 浏览器验收
├── docs/                   操作截图和命令示例
├── tools/                  可选本地二进制
├── cache/                  自动创建的缓存根目录（按 年-月-日 存上传，.runtime-端口 存任务与成品）
├── dist/                   npm run build 产物
├── index.html
├── vite.config.ts
├── tsconfig.json
├── package.json
├── package-lock.json
├── .prettierrc
├── .gitignore
├── start.cmd
└── README.md
```

前后端都保留数组顺序。列表用 `Intl.Collator('zh-CN', { numeric: true })` 实现自然排序，用户拖动时更新数组。提交时只提取 ID。服务端按请求数组逐个查找，按同一顺序写入拼接清单或连接滤镜输入。单次任务开始后锁定当前列表。

## HTTP API

先访问 `GET /api/config`，保存服务端设置的 HttpOnly、SameSite=Strict 会话 Cookie。后续请求携带同一 Cookie。写操作添加 `X-ClipJoin: 1`。除上传外，POST 参数使用 JSON。只允许同源浏览器调用。

| 方法与路径 | 作用 |
| --- | --- |
| GET /api/config | 实时重算限额。limits 中 free、reserve、file、total、used、remaining 分别为工作盘可用空间、系统预留、下一单文件上限、会话总上限、会话已用和可追加字节数。slots 为剩余文件名额 |
| GET /api/session | 当前会话中的素材和最近任务 |
| POST /api/files?name=1.mp4 | 单个二进制请求体，application/octet-stream，需 Content-Length。流式写盘并探测，201 返回 id、name、format、size、width、height、duration、fps、codec、audio 等 |
| GET /api/files/:id | 读取上传时探测并缓存的媒体信息 |
| GET /api/files/:id/thumb | 首次请求时生成 JPEG 缩略图，最多同时生成两张，同一视频复用结果。无法生成时返回 204 |
| DELETE /api/files/:id | 删除未被任务占用的素材和缩略图，成功返回 204 |
| POST /api/plan | 预判拼接方式、分辨率、编码器、加速器、不兼容原因及警告 |
| POST /api/jobs | 复核方案并异步执行，202 返回任务 id 和初始状态 |
| GET /api/jobs/:id | 返回 status、stage、percent、elapsed、acceleration、plan、result 或 error |
| POST /api/jobs/:id/cancel | 中止正在执行的任务，之后继续轮询直到终态 |
| GET /api/jobs/:id/log | 命令及错误日志，保留最近 65536 个字符 |
| GET /api/jobs/:id/download | 仅所属会话可下载已完成的结果 |
| DELETE /api/jobs/:id | 仅所属会话可删除已完成的成品和任务记录，保留上传素材与本机下载。正在下载时返回 409，成功返回 204 |

预览和创建任务使用相同参数。示例 ID 需要替换成上传返回值。

```json
{
  "ids": ["第一个视频的ID", "第二个视频的ID"],
  "name": "旅行合辑",
  "format": "mp4",
  "mode": "auto",
  "resolution": "auto",
  "engine": "auto",
  "nvPreset": "p6",
  "allowEncode": false
}
```

- `mode` 可取 auto、copy、encode。容器使用小写。resolution 可传 `{"width":1920,"height":1080}`。engine 可取 auto、CPU 或 config 返回的设备名。
- 创建前检查 plan。若 blocked 为 true，先更改设置。若 copy 为 false，界面显示“为兼容输出格式将进行高质量转码”，用户点击开始时才提交 `allowEncode: true`。未授权转码返回 409。
- nvPreset 只接受 p6、p4、p2，仅对 NVENC 生效；hardware 只接受 auto、gpu、cpu。预判返回的 cuda、gpuScale、decode 分别代表 NVIDIA 硬件解码、GPU 缩放和实际解码位置，实际执行状态见 stage 及日志。
- 状态包括 running、done、failed、cancelled。前端约每 550 毫秒查询一次。根据 FFmpeg 的 out_time_us 和总时长计算进度，输出复核通过后才到 100%。speed 表示每秒处理的视频秒数，eta 根据近期处理速度估算剩余秒数。编码器回退时会从头执行，进度重新计算。
- 错误 JSON 含 error。常见状态码包括 400 参数无效、404 会话无权访问或已过期、409 当前状态冲突、413 容量超限、422 媒体无法探测、429 服务繁忙、507 存储不足。重试会创建新任务。

## 配置与部署

变量在启动进程之前设置。示例为 PowerShell 的 `$env:MAX_JOBS='1'`。项目不自动加载 .env 文件。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| HOST / PORT | 127.0.0.1 / 3000 | 默认仅本机 |
| DATA_DIR | 项目下 cache\.runtime-端口号 | 单实例专用运行目录（任务临时文件与成品），可写，禁止作为静态目录 |
| CACHE_DIR | 项目下 cache | 所有生成文件的根目录：上传原件与缩略图按 年-月-日 分文件夹，运行目录默认也在其内 |
| FILE_MB / TOTAL_MB | 自动计算 | 可选的单文件和单会话总上传上限，单位 MiB，只能收紧自动额度 |
| MAX_FILES | 32 | 单会话最多素材数 |
| MAX_JOBS | 2 | 同时运行的任务数，超出返回 429 |
| STORAGE_MB | 按磁盘计算 | 可选的所有会话素材及结果的软上限，单位 MiB |
| TTL_HOURS | 2 | 文件和结果的闲置保留小时数 |
| FFMPEG_PATH / FFPROBE_PATH | tools 或 PATH | 优先使用指定的程序绝对路径 |

### 动态上传额度

服务读取 CACHE_DIR 所在磁盘对当前进程可用的空间，系统预留为磁盘总容量的 5%，最少 1 GiB，最多 20 GiB。在没有其他任务和素材、也没有手动限制时，可上传总量为（可用空间 − 系统预留）÷ 3，最低为零。每上传 1 GiB，另留约 2 GiB 给可能需要转码的成品。单文件最多占总额度的 80%，也不能超过当前剩余额度。页面按 1024 进位显示文件大小。

计算会扣除正在上传或合并但尚未写盘的预计字节数。已写入的部分由磁盘剩余值反映。上传前检查整批，服务端逐个复核。页面可见时每 15 秒刷新，切回页面、上传或删除文件后也会刷新。启动合并前，直接拼接按输入总大小的 1.02 倍估算空间，转码按 2 倍估算。实际大小取决于素材与输出设置，运行中每 2 秒检查，触及预留空间时停止写入并清理半成品。低空间时可移除无用素材、删除不需要的成品或释放工作盘空间。

### 运行与维护

- 上传并发固定为 4，单次请求接收超时设为一小时。任务结束或取消时删除任务目录和半成品。原始上传保留以便重试，完成结果保留以便下载。每分钟清理闲置数据。服务重启后同样会扫描过期的内部命名文件。
- 本版本面向本机或可信内网。公网部署前增加 TLS、登录鉴权、请求限流、存储硬配额和进程隔离。使用低权限用户运行并及时更新 FFmpeg。会话 Cookie 只负责隔离素材，不提供账户登录。
- 反向代理使用同源路径并保留原始 Host（含端口），请求体上限应不低于允许的单文件大小。关闭大文件代理请求缓冲，按网络速度配置读写超时。将工作目录放在容量充足的独立卷，给输入、临时输出和下载结果留出空间。
- 一个 DATA_DIR 只供一个 Node 进程使用。不要直接启用多进程负载均衡。多实例前先把任务和会话迁移到持久化存储，增加任务队列和共享文件存储。
- 上传文件以随机 UUID 存放，位于 `cache/年-月-日/`，下载依据任务与会话定位，用户文件名不作为磁盘路径。服务端通过参数数组调用 FFmpeg，限制可读协议和输入容器，拒绝用户上传的播放列表。任务日志可能包含内部路径，分享前请检查。

## 测试与已知限制

```sh
npm test
npm run build
npm start
```

另开终端执行 `npm run test:browser`。需要安装 Chrome，或设置 `BROWSER=msedge`。可用 BASE_URL 指定服务地址。测试会生成小型合成视频，浏览器截图位于 .test-browser。预期会有一次故意提交无效视频的探测错误日志。

本机验收覆盖自然排序、递归选择、拖放、调整顺序后刷新、下载抽帧校验、四种输出、黑边采样、音轨缺失、GPU、模拟编码器失效、任务取消、配额和会话隔离。没有开展大文件压力测试，QSV、AMF、VideoToolbox 仍需对应硬件实测。

- 仅处理首个非封面视频流及首条音轨，忽略附加音轨、字幕、章节和附件。视频转码统一为 8 位 4:2:0，无法直拷的音频转为 48 kHz 立体声。HDR、透明通道、专业色彩和多声道素材建议使用仅无损模式。没有专门的 HDR 色调映射。
- 自动分辨率以考虑旋转后的宽高面积为准，面积相同取列表靠前的画布。转码时奇数尺寸向上取偶数。单边上限 8192，总像素上限 35389440，单片时长上限 24 小时。转码采用输入中最高的平均帧率，范围 1 至 240。可变帧率素材可能出现帧的补齐或丢弃。
- 直接拼接对时间基、音视频轨道和编码配置作保守检查。某些可封装的冷门编码可能转入高质量方案。AAC 编码延迟、异常时间戳可能让拼接点出现极短音频间隙。无损指所选音视频流不重编码，容器字节和时间戳可改变。
- WebM 转码采用 CPU VP9 + Opus。GPU 是否能编码与缩放分别检测，驱动、设备和 FFmpeg 构建都会影响结果。当前采用单个滤镜图处理所有输入，长列表或 4K 素材应降低并发。后续可增加分批处理、断点续传、任务历史、更多音轨及色彩管理。

## 参考

参考 [LosslessCut 的合并排错说明](https://github.com/mifi/lossless-cut/blob/master/docs/troubleshooting.md) 和 [FFmpeg concat 文档](https://ffmpeg.org/ffmpeg-formats.html#concat-1) 设计兼容判断。工程按本项目架构独立实现，未复制其他应用源码。
