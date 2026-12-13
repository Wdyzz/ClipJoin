# 04 媒体处理与合并引擎

本文覆盖四个模块：

| 模块 | 职责 | 是否纯函数 |
| --- | --- | --- |
| [media.mjs](../../server/media.mjs) | 定位二进制、受控子进程、FFprobe 探测、编码器/缩放器参数表、设备试跑 | 否（I/O） |
| [plan.mjs](../../server/plan.mjs) | 容器兼容表、参数一致性判定、输出分辨率、编码器与加速方式决策、文件名净化 | 是 |
| [jobs.mjs](../../server/jobs.mjs) | concat 清单、滤镜图、编码尝试与回退、进度、成品校验与清理 | 否（I/O） |
| [thumbnails.mjs](../../server/thumbnails.mjs) | 缩略图按需生成、并发 2、可取消、结果复用 | 否（I/O） |

```mermaid
flowchart LR
    PROBE["probe()<br/>媒体事实"] --> PLAN["plan()<br/>方案"]
    DETECT["detect()<br/>设备能力"] --> PLAN
    PLAN -->|"copy=true"| COPY["concat demuxer<br/>-c copy"]
    PLAN -->|"copy=false"| TR["transcode()<br/>滤镜图 + 编码器"]
    TR --> RUN["run()<br/>spawn ffmpeg"]
    COPY --> RUN
    RUN --> VERIFY["probe(成品)<br/>校验宽高/音轨/时长"]
```

## 1. `media.mjs`：系统适配层

### 1.1 二进制定位

```js
export const root = fileURLToPath(new URL('../', import.meta.url))

function binary(name) {
  const local = path.join(root, 'tools', name + (process.platform === 'win32' ? '.exe' : ''))
  return process.env[name.toUpperCase() + '_PATH'] || (existsSync(local) ? local : name)
}
export const ffmpeg = binary('ffmpeg')
export const ffprobe = binary('ffprobe')
```

优先级：`FFMPEG_PATH`/`FFPROBE_PATH` 环境变量 → 项目内 `tools/ffmpeg.exe`（Windows 带 `.exe`）→ `PATH` 查找。`root` 是项目根目录（`server/` 的上一级），供 `DATA_DIR` 与 `dist/` 定位使用。

### 1.2 输入白名单

```js
export const inputFlags = [
  '-protocol_whitelist', 'file',
  '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpeg,mpegts,asf,ogg',
]
```

只允许本地文件协议与常见容器，阻断 `http/tcp/concat` 等协议与用户提供的播放列表，降低恶意媒体导致的 SSRF/文件读取风险。

### 1.3 `run(bin, args, opts)`

| 参数 | 说明 |
| --- | --- |
| `cwd` | 子进程工作目录（任务目录），使清单内相对路径生效 |
| `signal` | `AbortSignal`；进入时 `throwIfAborted()`，运行中 `abort` → `SIGKILL` |
| `log` | 回调，收到完整命令行（每项 `JSON.stringify`）与 stderr 片段 |
| `progress` | 回调，从 stdout 解析 `out_time_us=<n>` 并换算为秒 |
| `timeout` | 默认 30 s；超时 `SIGKILL` 并标记「处理超时」 |

行为要点：

- `stdio: ['ignore','pipe','pipe']`，stdout 用于进度、stderr 用于诊断；
- stdout 按行切分，只匹配 `^out_time_us=\d+$`；缓冲区超过 4 MB 视为「媒体信息过大」并终止；
- stderr 只保留最后 3000 字符，追加到任务日志（日志总长另由 `jobs.mjs` 限制 65536）；
- 退出码非 0、超时或主动停止都会 `reject`；被中止时以 `signal.reason` 拒绝，调用方据此区分「取消」与「失败」；
- 子进程 `windowsHide: true`，不弹窗。

### 1.4 `probe(file, opts)`

```js
ffprobe -v error <inputFlags> -show_streams -show_format \
        -show_data_hash sha256 -of json <file>
```

解析结果：

| 输出 | 规则 |
| --- | --- |
| `v` | 第一条 `codec_type==='video'` 且 `!disposition.attached_pic` 的流（忽略封面图） |
| `a` | 第一条音频流（可能为 `undefined`） |
| `duration` | 优先视频流 `duration`，否则容器 `format.duration` |
| 合法性 | 必须有宽高、编码名；`0 < duration <= 86400`；单边 ≤8192；像素 ≤35389440；否则抛错（上传返回 422） |
| `rotation` | `side_data_list[].rotation` 或 `tags.rotate`，默认 0 |
| 显示宽高 | 旋转 ±90° 时交换宽高 |
| `aspect` | `(显示宽/显示高) * SAR`（旋转 90° 时取 SAR 的倒数） |
| `layout` | 所有流的 `codec_type:codec_name` 串联，用于判断轨道结构是否一致 |
| `info` | `{width,height,duration,size,codec,audio,fps}`，`fps = avg_frame_rate || r_frame_rate || 30` |

`-show_data_hash sha256` 让 FFprobe 输出每条流的 `extradata_hash`，这是 `plan()` 判断编码配置是否完全一致的关键依据。

### 1.5 编码器与缩放器参数表

```js
export const encoders = {
  NVENC: ['h264_nvenc', '-preset', 'p6', '-rc', 'vbr', '-cq', '16', '-b:v', '0'],
  QSV:   ['h264_qsv', '-preset', 'slow', '-global_quality', '16'],
  AMF:   ['h264_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', '15', '-qp_p', '17', '-qp_b', '19'],
  VideoToolbox: ['h264_videotoolbox', '-allow_sw', '0', '-q:v', '85'],
  CPU:   ['libx264', '-preset', 'slow', '-crf', '16'],
  VP9:   ['libvpx-vp9', '-crf', '15', '-b:v', '0', '-row-mt', '1', '-cpu-used', '2'],
}
```

| 引擎 | 缩放滤镜（CPU 解码 + GPU 缩放路径） |
| --- | --- |
| NVENC | `format=nv12,hwupload_cuda,scale_cuda=W:H:interp_algo=lanczos,hwdownload,format=nv12` |
| QSV | `format=nv12,hwupload=extra_hw_frames=32,scale_qsv=w=W:h=H,hwdownload,format=nv12` |
| AMF | `format=nv12,hwupload,vpp_amf=w=W:h=H,hwdownload,format=nv12` |
| VideoToolbox | `format=nv12,hwupload,scale_vt=w=W:h=H,hwdownload,format=nv12` |

`deviceArgs(engine)` 为 QSV/AMF/VideoToolbox 生成 `-init_hw_device <type>=dev -filter_hw_device dev`；NVENC 在硬解路径使用固定的 `cuda=gpu:0`。

`scaleFilter(engine, w, h)`：有引擎时取上表第二条并替换 `W/H`，否则用 `scale=w:h:flags=lanczos`。

### 1.6 `detect()`：设备试跑

```mermaid
flowchart TB
    A["ffmpeg -encoders / -filters<br/>ffprobe -version"] --> B{"探测可用?"}
    B -->|否| X["启动失败（抛出）"]
    B -->|是| C["遍历 scalers 中的引擎"]
    C --> D{"编码器名出现在 -encoders?"}
    D -->|否| C
    D -->|是| E["lavfi color 640x360 + 2 帧<br/>试跑编码，12 s 超时"]
    E -->|失败| F["记录日志，跳过该引擎"]
    E -->|成功| G{"缩放滤镜存在且试跑成功?"}
    G -->|是| H["scale=true"]
    G -->|否| I["scale=false"]
    H --> J{"NVENC 且含 scale_cuda?"}
    I --> J
    J -->|是| K["cuda=true；含 pad_cuda 则 cudaPad=true"]
    J -->|否| L["cuda=false"]
    K --> M["devices.push({engine,scale,cuda,cudaPad})"]
    L --> M
```

试跑命令形如：

```sh
ffmpeg -v error -f lavfi -i color=s=640x360:r=25 -frames:v 2 \
  -c:v h264_nvenc -preset p6 -rc vbr -cq 16 -b:v 0 -f null -
```

只有真正能创建编码会话的设备才会出现在 `/api/config.devices` 中；驱动缺失、FFmpeg 未编译该编码器、显卡不支持都会在启动日志里留下「XX 不可用」。`cuda` 额外要求缩放可用，因为 NVENC 的硬解路径依赖 `scale_cuda` 把帧留在显存。

## 2. `plan.mjs`：方案决策

### 2.1 通用校验与文件名

```js
export function check(ok, msg, status = 400) {
  if (!ok) throw Object.assign(new Error(msg), { status })
}
```

`filename(raw, format)`（[L39](../../server/plan.mjs#L39)）：

- 原始值必须是长度 <140 的字符串；
- 去掉尾部 `.mp4/.mkv/.mov/.webm`（大小写不敏感），空值回退 `merged_<毫秒时间戳>`；
- UTF-8 字节长度 ≤190；
- 禁止 `\ / : * ? " < > |` 与控制字符；
- 禁止以 `.` 开头、以 `.` 或空格结尾；
- 禁止 Windows 保留名（`con/prn/aux/nul/com\d/lpt\d`，后接 `.` 或结束）；
- 最终追加 `.<format>`。

这个函数只负责「下载显示名」，磁盘路径始终是 UUID，二者解耦。

### 2.2 容器兼容表

| 容器 | 视频编码 | 音频编码 |
| --- | --- | --- |
| MP4 | h264, hevc, av1, mpeg4, vp9 | aac, mp3, ac3, eac3, alac, opus, flac |
| MOV | h264, hevc, mpeg4, prores, mjpeg, dnxhd | aac, alac, mp3, ac3, pcm_s16le, pcm_s24le, pcm_s32le |
| MKV | h264, hevc, av1, vp8, vp9, mpeg4, mpeg2video, prores, mjpeg, theora, ffv1 | aac, opus, vorbis, flac, mp3, mp2, ac3, eac3, alac, dts, pcm_s16le/s24le/s32le |
| WebM | vp8, vp9, av1 | opus, vorbis |

表是**保守白名单**：不在表内不代表容器绝对不支持，而是「未验证」，会转入高质量转码。表同时也是「能否直接拼接」的目标容器条件。

### 2.3 决策流水线

```mermaid
flowchart TB
    A["校验 format / mode / engine / hardware / nvPreset"] --> B["reasons = []"]
    B --> C{"mode=encode?"}
    C -->|是| D["+ 已选择统一编码"]
    C --> E{"resolution≠auto?"}
    D --> E
    E -->|是| F["+ 已指定输出分辨率"]
    E --> G{"各段分辨率不同?"}
    F --> G
    G -->|是| H["+ 分辨率不一致"]
    G --> I{"视频参数/旋转不同?"}
    H --> I
    I -->|是| J["+ 视频编码或帧参数不同"]
    I --> K["音频一致性比较<br/>（含 stereo AAC 特例）"]
    J --> K
    K --> L{"音频或轨道结构不同?"}
    L -->|是| M["+ 音频或轨道结构不同"]
    L --> N{"目标容器不支持某编码?"}
    M --> N
    N -->|是| O["+ 容器不兼容"]
    N --> P["copy = reasons 为空"]
    O --> P
    P --> Q["blocked = !copy && mode=='copy'"]
    Q --> R["计算 width/height"]
    R --> S["选设备与 codec"]
    S --> T["计算 cuda / copyAudio / gpuScale / warning"]
```

**视频一致性**比较字段（逐项与第一个文件对比，任意不同即不兼容）：

```text
codec_name profile level width height pix_fmt time_base r_frame_rate avg_frame_rate
sample_aspect_ratio color_space color_transfer color_range color_primaries
field_order extradata_hash
```

另加 `rotation` 必须全部相同。

**音频一致性**：比较 `codec_name profile sample_fmt time_base sample_rate channels extradata_hash`，以及 `channel_layout`。`channel_layout` 有一个特例：若首条音轨是 AAC、`channels===2`、所有文件 `extradata_hash` 相同，且各文件要么没有 `channel_layout` 要么就是 `stereo`，则允许省略该字段——某些 MP4 不写立体声标记但解码配置完全一致。**轨道结构**（`layout`）也必须完全一致，即所有流的类型与编码顺序相同。

### 2.4 分辨率

```js
const specified = resolution !== 'auto'
let { width, height } = specified ? resolution || {} : largest.info
if (!specified && !copy) { width += width % 2; height += height % 2 }
```

- `auto`：取**像素面积最大**的输入（面积相同取列表中靠前者），因此输出画布不会小于最大的那段；
- 指定分辨率：使用给定的 `{width,height}`，不足处补黑边；
- 自动且需要转码时，奇数边向上取到偶数（`+= n % 2`）；
- 统一校验：整数、2–8192、转码时必须偶数、总像素 ≤35389440（约 8K 上限）。

### 2.5 编码器与加速方式

```js
const device = devices.find((d) => engine === 'auto' || d.engine === engine)
const codec = copy ? 'copy' : format === 'webm' ? 'VP9' : device?.engine || 'CPU'
const useGPU = !copy && codec === device?.engine
```

| 条件 | `codec` | `acceleration` |
| --- | --- | --- |
| 无损拼接 | `copy` | `直接拼接 · 无需 GPU` |
| WebM 转码 | `VP9`（CPU libvpx-vp9） | `CPU 回退 · VP9` 或 `CPU 编码` |
| 选中设备且可用 | 设备引擎名 | `<引擎> GPU 加速` |
| `engine='CPU'` | `CPU` | `CPU 编码` |
| 无可用设备 / 未指定 | `CPU` | `CPU 回退` |

`engine` 必须是 `auto`、`CPU` 或 `devices` 中出现的引擎名，否则 400「不可用的加速器」。

`hardware` 必须是 `auto`、`gpu`、`cpu`，否则 400「未知处理方式」；`nvPreset` 必须是 `p6`、`p4`、`p2`。

### 2.6 三条「捷径」的启用条件

**`cuda`（NVDEC 硬解 + CUDA 缩放）** —— 全部满足才启用：

- `codec === 'NVENC'` 且设备 `cuda` 为真；
- `hardware !== 'cpu'`；`hardware === 'auto'` 时还要求所有输入不需要补帧/统一帧率；
- 输入 ≤6 段（限制解码器 surface 数量）；
- 每段视频编码属于 `h264/hevc/av1/vp9`；
- `pix_fmt === 'yuv420p'`、无旋转；
- `field_order` 缺失或为 `unknown/progressive`；
- 设备支持 `pad_cuda`，或该段显示比例与目标画布一致（不需要补边）。

**`copyAudio`（视频转码时音频直拷）** —— 全部满足才启用：

- 非 copy、非 blocked、非 WebM；
- 音频一致性通过，首条音轨为 AAC 且存在 `extradata_hash`；
- 每段音频流索引相同、`layout` 相同；
- 音视频 `start_time` 均为 0；
- 音频时长与视频时长差 <0.03 s；
- 帧率与目标完全一致（`<1e-5`）且为恒定帧率（`r_frame_rate === avg_frame_rate`）。

**`gpuScale`（GPU 做缩放）**：

- `hardware !== 'cpu'`；`hardware === 'auto'` 时不需要补帧/统一帧率；
- `useGPU && device.scale`，且至少一个输入的尺寸与目标不同。

帧率不一致或输入为 VFR 时，`fps` 滤镜只能在内存中运行。自动模式因此不再强制 CUDA 帧，而是走「CPU 多线程解码 → CPU 缩放/补边 → NVENC 编码」，避免每帧「显存下载 → 上传显存」的往返；`hardware='gpu'` 可强制原来的 NVDEC 路径，`hardware='cpu'` 则显式选择 CPU 解码/缩放。不满足 `cuda` 但满足 `gpuScale` 时，走「CPU 解码 → 上传显存 → GPU 缩放 → GPU 编码」。

### 2.7 返回字段

| 字段 | 说明 |
| --- | --- |
| `format` | 目标容器 |
| `copy` / `blocked` / `reasons` | 是否可直接拼接、是否被策略阻止、阻止/转码原因（中文，直接显示给用户） |
| `width` / `height` | 输出画布 |
| `hasAudio` | 任一段有音轨即真；转码时全程无音轨则只用视频 concat |
| `fps` | 输入中的最高平均帧率 |
| `duration` | 各段时长之和，用于进度分母 |
| `codec` | `copy` / `NVENC` / `QSV` / `AMF` / `VideoToolbox` / `CPU` / `VP9` |
| `nvPreset` | 仅 NVENC 时回显 `p6`/`p4`/`p2` |
| `cuda` / `copyAudio` / `gpuScale` | 三条捷径标记 |
| `decode` | `gpu`（NVDEC）或 `cpu`（CPU 解码），copy 时为空 |
| `encoder` | copy 时为源视频编码名，否则为编码器可执行名（如 `h264_nvenc`） |
| `acceleration` | 展示用文案，执行失败时 `jobs.mjs` 会在其后追加「· 软件解码」等 |
| `warning` | HDR（`smpte2084`/`arib-std-b67`）或非 8 位 4:2:0 时的提示 |

`plan()` 无副作用，`/api/plan` 与 `/api/jobs` 各自独立调用一次，保证「预览所见 = 执行所用」（除非两次调用之间素材被删除，此时 `selection()` 会先失败）。

## 3. `jobs.mjs`：执行引擎

### 3.1 任务准备

```js
const cwd = path.join(dir, 'task-' + state.id)
const output = 'output.' + p.format
```

- 创建 `task-<id>/`，`list.txt` 与临时输出都在这里，便于整体清理；
- 当 `copy || copyAudio` 时写清单：每行 `file '<相对任务目录的路径>'`，`copyAudio` 时再追加 `duration <秒>`。上传原件位于 `CACHE_DIR/年-月-日/`，`path.relative(cwd, f.path)` 会按两者的实际相对位置生成 `../cache/...` 或 `../../cache/...`；分隔符统一为 `/`，配合 `-safe 0` 使用；清单里只有服务端生成的路径；
- 日志通过 `log(s)` 追加并 `slice(-65536)`。

### 3.2 无损直接拼接

```sh
ffmpeg -hide_banner -nostdin -y -loglevel warning \
  -progress pipe:1 -nostats \
  -f concat -safe 0 -protocol_whitelist file -i list.txt \
  -map 0:<videoIndex> [-map 0:<audioIndex>] -c copy \
  -map_chapters -1 -movflags +faststart output.mp4
```

- 不加载编码器、不需要 GPU，速度接近磁盘复制；
- 不传 `-xerror`：AAC 编码延迟或异常时间戳可能产生警告，但拼接点仍可通过 muxer 修正；
- 仅处理首个视频流与首条音轨，章节固定丢弃；
- 不再添加 `faststart`：MP4/MOV 的索引留在文件尾部，省去一次整文件二次拷贝，下载与本地播放不受影响。

### 3.3 统一编码的滤镜图

`transcode(files, plan, codec, gpuScale, cuda, copyAudio)` 为每段生成一条视频链与可选音频链，最后 `concat`。

**视频链**（第 `i` 段）：

```text
[i:<v>] setpts=PTS-STARTPTS
        [,fps=<目标>]                          // 输入为 VFR 或帧率不同
        [,scale_cuda=sw:sh:format=nv12:interp_algo=lanczos:passthrough=0]   // cuda
        [,scale/scale_<hw>=sw:sh:flags=lanczos]                             // 尺寸不同
        ,setsar=1
        [,pad=W:H:(ow-iw)/2:(oh-ih)/2:black]    // 未填满画布
        [,format=yuv420p]                       // 非 cuda
        ,settb=AVTB  [v<i>]
```

其中等比缩放尺寸：

```js
const even = (n) => Math.max(2, Math.round(n / 2) * 2)
const sw = Math.min(W, even(H * aspect))
const sh = Math.min(H, even(W / aspect))
```

`aspect` 已包含旋转与 SAR 修正，因此竖屏素材会得到正确比例；尺寸不同则等比缩入并居中补黑边，不做裁切。

**音频链**（当 `hasAudio && !copyAudio`）：

```text
[i:<a>] aresample=48000:async=1:first_pts=0        // 无音轨时用 anullsrc=r=48000:cl=stereo
        ,aformat=sample_fmts=fltp:channel_layouts=stereo
        ,apad,atrim=duration=<该段时长>
        ,asetpts=PTS-STARTPTS  [a<i>]
```

无音轨的段用 `anullsrc` 补静音并裁到该段时长，保证 concat 的音视频时间轴一致；有音轨则统一 48 kHz、立体声、`fltp`，`apad` 防止音频略短于视频导致 concat 提前结束。

**拼接**：

```text
[v0][a0][v1][a1]...concat=n=<N>:v=1:a=<0|1>[v][a]
```

**完整参数顺序**：

```text
[ -init_hw_device cuda=gpu:0 -filter_hw_device gpu | deviceArgs(codec) ]
<每段输入参数：[-hwaccel cuda -hwaccel_device gpu -hwaccel_output_format cuda]
              <inputFlags> -threads <1|6|2> -i <path>>
[-f concat -safe 0 -protocol_whitelist file -i list.txt]      // copyAudio 时作为额外输入
-filter_complex_threads 4 -filter_complex "<上述图>"
-map [v] -c:v <encoder 参数，NVENC 的 p6 替换为 plan.nvPreset>
-fps_mode vfr
[-map <N>:<audioIndex> -c:a copy]                              // copyAudio
[-map [a] -c:a aac|libopus -b:a 256k]                          // 音频滤镜
```

线程策略：`cuda` 时每输入 1 线程（避免与 GPU 抢占），输入 ≤3 段时 6 线程，否则 2 线程；`-filter_complex_threads 4` 限制滤镜图并行度。

### 3.4 回退链

```mermaid
flowchart TB
    A["copy / copyAudio ?"] -->|是| B["encode(codec, gpuScale, cuda, copyAudio)"]
    A -->|否| C["gpuScale ?"]
    B -->|成功| OK["校验成品"]
    B -->|失败且未取消| D["日志：硬件解码或音频直拷未成功<br/>acceleration += ' · 软件解码'"]
    D --> C
    C -->|是| E["encode(codec, true)<br/>CPU 解码 + GPU 缩放"]
    C -->|否| F["encode(codec, false)<br/>CPU 缩放"]
    E -->|成功| OK
    E -->|失败且未取消| G["日志：GPU 缩放失败<br/>acceleration += ' · CPU 缩放'"]
    G --> F
    F -->|成功| OK
    F -->|失败且未取消| H{"codec ∈ copy/CPU/VP9 ?"}
    H -->|是| ERR["抛出，任务失败"]
    H -->|否| I["日志：GPU 编码失败，CPU 回退<br/>encode('CPU', false)"]
    I --> OK
```

规则：

- 每次尝试都从头执行，进度归零，`stage` 更新为「无损直接拼接」/「高质量转码 · NVDEC 硬解 / GPU 缩放 / CPU 解码 + NVENC 编码 / CPU 编码」；
- 取消（`signal.aborted`）时不进入下一档，直接以 `cancelled` 结束；
- 只有 GPU 编码失败才回退到 `libx264`，且 `acceleration` 固定显示「CPU 回退 · libx264」；
- 每次重试的失败原因写入日志，便于定位是驱动、设备还是素材问题。

### 3.5 进度、速度与 ETA

```js
const progress = (seconds) => {
  const now = performance.now()
  if (lastTime && now - lastTime > 200 && seconds > lastSeconds) {
    const rate = ((seconds - lastSeconds) * 1000) / (now - lastTime)
    state.speed = state.speed ? state.speed * 0.75 + rate * 0.25 : rate   // EMA 平滑
    state.eta = Math.max(0, Math.ceil((p.duration - seconds) / state.speed))
  }
  lastTime = now; lastSeconds = seconds
  state.percent = Math.max(state.percent, Math.min(99, Math.floor((seconds / p.duration) * 100)))
}
```

- `seconds` 来自 `out_time_us / 1e6`，是**已编码的媒体时长**；`percent` 以各段总时长为分母；
- 采样间隔 >200 ms 才更新，速度用 0.75/0.25 指数平滑，避免抖动；
- `percent` 单调不减且上限 99，只有成品校验通过才置 100；
- 任何回退都会重置 `percent=0`、`speed=0`、`eta=null`。

### 3.6 成品校验与落盘

```js
const info = (await probe(output, opts)).info
if (info.width !== p.width || info.height !== p.height ||
    !!info.audio !== p.hasAudio ||
    Math.abs(info.duration - p.duration) > Math.max(0.5, files.length * 0.1, p.duration * 0.01))
  throw new Error('输出分辨率、音轨或时长与预期不符')

await rename(path.join(cwd, output), job.path)   // 同卷原子移动
state.result = { ...info, format: p.format, name: job.name }
state.percent = 100; state.status = 'done'; state.stage = '合并完成'
```

- 时长容差取 `max(0.5 s, 段数×0.1 s, 总时长×1%)`，覆盖拼接点的时间戳舍入；
- `rename` 在同一卷内是原子的，避免下载到半成品；
- 结果信息来自对**成品**的重新探测，而不是对输入参数的复述。

### 3.7 失败与清理

```js
catch (err) {
  await rm(job.path, { force: true })
  log(err.message + '\n')
  state.status = signal.aborted && !job.storageError ? 'cancelled' : 'failed'
  if (job.storageError) state.error = '存储空间不足，请清理后重试'
  else if (!signal.aborted)
    state.error = p.copy ? '直接拼接失败，请查看日志或选择高质量转码重试'
                         : '请检查素材或更换编码方式后重试'
} finally {
  await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
  state.ended = Date.now()
}
```

- `storageError` 由存储监控置位，优先于「取消」语义，提示用户清理空间；
- 失败也保留 `log`，前端「查看日志」可读；
- `task-*` 目录必定删除；成品路径上的残留文件也会删除。

## 4. `thumbnails.mjs`：缩略图

```js
let available = 2
const waiting = []
```

- **独立于上传并发**：缩略图不占用 4 个上传名额，避免首屏缩略图拖慢上传；
- **每个文件只渲染一次**：`getThumbnail()` 缓存 `file.thumbnailTask`，两个标签页同时请求也共享同一个 Promise；
- **可取消**：`forget()` 调用 `file.thumbnailController.abort()`；等待中的请求会从队列移除并返回 `false`，不阻塞文件删除。

渲染命令：

```sh
ffmpeg -v error -nostdin <inputFlags> -threads 2 -i <path> \
  -map 0:<videoIndex> -frames:v 1 -filter_threads 1 \
  -vf scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:-1:-1 \
  -update 1 <path>.jpg
```

- 固定 160×90，等比缩入后居中，不裁切；
- 10 s 超时；失败时把 `f.info.thumbnail = false`，前端回退到胶片图标；
- 成功/失败都在 `finally` 释放名额：优先唤醒队列头部，否则 `available++`。

## 5. 常见失败模式对照

| 现象 | 可能原因 | 定位点 |
| --- | --- | --- |
| 上传返回 422 | 文件不是有效媒体、时长/尺寸超限、编码探测失败 | `probe()` 抛错，日志「探测失败」 |
| 预判 `blocked=true` | `mode=copy` 且存在任何不兼容原因 | `reasons` 数组，UI 直接展示 |
| 创建任务 409 | 未传 `allowEncode` 但方案需要转码 | `preview.copy === false` |
| 任务失败且日志有 `scale_cuda` | 驱动/CUDA 不可用、显存不足 | 「GPU 缩放失败」后应有 CPU 缩放重试 |
| 任务失败且日志有 `unavailable_encoder` | FFmpeg 未编译该编码器 | 回退到 `libx264` |
| 「输出分辨率、音轨或时长与预期不符」 | 滤镜或 concat 异常、输入流结构被误判 | 需检查具体输入与 `plan` |
| 存储不足中止 | `free <= reserve` 或超出 `STORAGE_MB` | 存储监控每 2 s 检查 |
| 缩略图 204 | 生成失败或文件已删除 | `info.thumbnail=false` |
