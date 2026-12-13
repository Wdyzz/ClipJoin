# FFmpeg 与 FFprobe 命令

下面是可独立运行的简化命令。假设工具已加入 PATH，工作目录包含示例素材。当前 Windows 工作区也可将命令名换为 `.\tools\ffmpeg.exe` 和 `.\tools\ffprobe.exe`。输出使用新文件名。应用实际命令可从任务的“查看日志”读取。

## 1. 探测

```sh
ffprobe -v error -show_streams -show_format -show_data_hash sha256 -of json 1.mp4
```

[server/media.mjs](../server/media.mjs) 取视频尺寸、旋转、像素宽高比、帧率、时长和音轨等信息。[server/plan.mjs](../server/plan.mjs) 会比较编码、profile、level、像素格式、时间基、帧率、颜色属性、音频布局及 extradata_hash。目标容器也需要支持当前编码。最终决定可在 `POST /api/plan` 查看。

## 2. 直接拼接

在素材目录准备纯文本 UTF-8 无 BOM 的 list.txt。行序即输出顺序。

```text
file '1.mp4'
file '2.mp4'
file '10.mp4'
```

```sh
ffmpeg -hide_banner -f concat -safe 1 -i list.txt -map 0:V:0 -map "0:a:0?" -c copy -movflags +faststart joined.mp4
```

不调用编码器，无需 GPU。应用内部使用任务目录相对路径，因包含上级目录而使用 `-safe 0`，清单只有服务端生成的 UUID 文件名，禁止将用户提供的路径或文本直接写入清单。时间戳修正警告会写入日志。

## 3. 统一分辨率并高质量转码

以下双输入示例假设两段都有音轨、方形像素，且音轨与画面等长。将画面等比缩入 1920×1080，中心补黑边，统一为 30 fps，再拼接并一次编码。

```sh
ffmpeg -i 1.mp4 -i 2.mp4 -filter_complex "[0:v:0]setpts=PTS-STARTPTS,fps=30,scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,setsar=1,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:black,format=yuv420p[v0];[1:v:0]setpts=PTS-STARTPTS,fps=30,scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,setsar=1,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:black,format=yuv420p[v1];[0:a:0]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[a0];[1:a:0]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[a1];[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]" -map "[v]" -map "[a]" -c:v libx264 -preset slow -crf 16 -c:a aac -b:a 256k -movflags +faststart normalized.mp4
```

实际代码在 [server/jobs.mjs](../server/jobs.mjs)。先根据旋转和像素宽高比计算显示比例 r。缩放宽高为 `min(W,H*r)` 和 `min(H,W/r)`，四舍五入到偶数后放到 W×H 的画布。没有音轨时，用 `anullsrc=r=48000:cl=stereo` 和 `atrim=duration=片段秒数` 补静音。如果全程无音轨，直接使用视频拼接。WebM 转码使用 `-c:v libvpx-vp9 -crf 15 -b:v 0 -row-mt 1 -cpu-used 2 -c:a libopus -b:a 256k`。

## 4. GPU 编码与缩放

先检查构建，再用合成帧试跑，确认驱动能创建编码会话。

```sh
ffmpeg -hide_banner -encoders
ffmpeg -hide_banner -filters
ffmpeg -v error -f lavfi -i color=s=640x360:r=25 -frames:v 2 -c:v h264_nvenc -preset p6 -rc vbr -cq 16 -b:v 0 -f null -
```

以下示例适用于 16:9、方形像素、8 位 SDR 的视频。使用 NVDEC 硬解、CUDA 缩放和 NVENC 编码，视频帧保留在显存中。带黑边的情况优先使用 pad_cuda。

```sh
ffmpeg -hwaccel cuda -hwaccel_output_format cuda -i 1.mp4 -vf "scale_cuda=1280:720:format=nv12:interp_algo=lanczos:passthrough=0" -c:v h264_nvenc -preset p6 -rc vbr -cq 16 -b:v 0 -c:a aac -b:a 256k gpu.mp4
```

| 设备 | 高质量编码参数 | 尝试的缩放滤镜 |
| --- | --- | --- |
| NVIDIA | `h264_nvenc -preset p6 -rc vbr -cq 16 -b:v 0` | scale_cuda |
| Intel | `h264_qsv -preset slow -global_quality 16` | scale_qsv |
| AMD | `h264_amf -quality quality -rc cqp -qp_i 15 -qp_p 17 -qp_b 19` | vpp_amf |
| Apple | `h264_videotoolbox -allow_sw 0 -q:v 85` | scale_vt |

编码器和缩放滤镜分别试跑。使用 NVENC 时，最多 6 个无旋转、8 位 4:2:0 的 H.264、HEVC、AV1 或 VP9 输入会尝试共用同一个 CUDA 设备。硬解或直拷失败后回到软件解码与标准音频处理。硬件缩放失败先用 CPU 做等比缩放，保留 GPU 编码。硬件编码失败再改用 libx264 从头转码。不同设备的质量数字不可直接比较。硬件编码仅覆盖需要转码的 H.264 输出。

如果各段 AAC 编码配置、时间基和轨道排列相同，音视频零起点、时长差小于 30 毫秒且帧率一致，应用会尝试在视频转码的同时直拷音频。单独提供 concat 清单，以每段视频时长定位音频拼接点，输出使用 `-c:a copy`。缺音轨、音频不匹配或 WebM 转码仍使用标准音频滤镜。

应用给 FFmpeg 传入 `-progress pipe:1 -nostats`。stdout 用于进度，stderr 用于诊断。任务完成后重新探测成品，检查分辨率、音轨存在性和时长，再移到结果目录。

参阅 [FFmpeg 拼接格式](https://ffmpeg.org/ffmpeg-formats.html#concat-1)、[滤镜文档](https://ffmpeg.org/ffmpeg-filters.html)、[FFprobe 参数](https://ffmpeg.org/ffprobe.html) 和 [FFmpeg 进度输出](https://ffmpeg.org/ffmpeg.html)。
