# 03 服务端入口与 HTTP API

本文覆盖 [server/index.mjs](../../server/index.mjs)：启动参数、会话与安全中间件、全部路由、内存数据模型与后台任务。媒体算法细节见 [04 媒体处理与合并引擎](./04-media-pipeline.md)。

## 1. 启动流程

```mermaid
flowchart TB
    A["解析环境变量<br/>limit() 校验正整数"] --> B{"win32 且 --open ?"}
    B -->|是| C["launcherPort()<br/>探测 3000–3003"]
    B -->|否| D["PORT 或 3000"]
    C --> D
    D --> E["cookieName = clipjoin_v2_&lt;port&gt;"]
    E --> F{"autoOpen 且已有兼容服务?"}
    F -->|是| G["打开浏览器后退出"]
    F -->|否| H["计算 caps / limits / TTL"]
    H --> I["创建 DATA_DIR 与 CACHE_DIR"]
    I --> J["detect() 探测编码设备"]
    J --> K["生成 HMAC 密钥，挂载中间件与路由"]
    K --> L["clean() 首次清理"]
    L --> M["listen(port, host)"]
    M --> N{"监听失败?"}
    N -->|EADDRINUSE 且已有兼容服务| G
    N -->|其他| O["打印错误，exitCode=1"]
```

### 1.1 启动参数

| 代码 | 行为 |
| --- | --- |
| `limit(name, fallback)` | 读取环境变量，要求安全正整数，否则启动即抛错 |
| `host` | `HOST` 或 `127.0.0.1`；`::`/`0.0.0.0` 时本机 URL 改用 `127.0.0.1` |
| `autoOpen` | 仅 Windows 且带 `--open`（`start.cmd` 使用） |
| `launcherPort()` | 仅当 `autoOpen && host==='127.0.0.1' && 未设置 PORT/DATA_DIR` 时生效 |
| `port` | `PORT` 或 `launcherPort()` 结果 |
| `cookieName` | `clipjoin_v2_<port>`，端口隔离会话 |
| `dir` | `DATA_DIR` → `cache/.runtime-<port>`；任务临时文件与成品 |
| `cacheRoot` | `CACHE_DIR` → 项目根 `cache/`；上传原件与缩略图按 年-月-日 存放，运行目录默认也在其内 |
| `caps` | `FILE_MB`/`TOTAL_MB`/`STORAGE_MB` 换算为字节；未设置时为 `Infinity` |
| `limits` | `parallelUploads=4`、`count=MAX_FILES(32)`、`jobs=MAX_JOBS(2)`、`hours=TTL_HOURS(2)` |
| `ttl` | `hours * 3600000` 毫秒 |
| `devices` | `detect()` 结果；任何一项探测失败都可能返回空数组 |

`launcherPort()` 依次请求 3000–3003 的 `/api/config`（1.5 s 超时），把同时满足「`storage === 'cache-v1'`、`devices` 是数组、`limits.parallelUploads` 有限、`deleteResult` 为真」的实例视为**兼容的新版本**并复用；否则记录第一个 `ECONNREFUSED` 的空闲端口；都没有则回落 3000。`storage` 是磁盘布局版本标记：旧版进程没有该字段，升级后不会被复用，从而避免继续在项目根写 `.data-*`。

`isClipJoinReady()` 请求本机根路径，要求 `response.ok` 且 HTML 含 `<title>ClipJoin`。`index.html` 的标题是 `ClipJoin · 视频合并`，因此匹配成立；这同时避免把其他占用端口的服务误判为 ClipJoin。

### 1.2 启动期失败

- `listen` 回调收到 `EADDRINUSE` 且 `autoOpen` 为真、本机已有兼容服务 → 直接打开浏览器，不报错（覆盖「硬件探测期间用户又双击了一次」）。
- 其他监听错误打印后置 `process.exitCode = 1`。
- `server.requestTimeout = 3600000`，为慢速大文件上传留出 1 小时。

## 2. 中间件与安全

```js
app.disable('x-powered-by')
app.use('/api', (req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  check(!req.headers.origin || new URL(req.headers.origin).host === req.headers.host, '仅支持同源请求', 403)
  if (req.method !== 'GET') check(req.headers['x-clipjoin'] === '1', '请求头无效', 403)
  let [, id, sig] = req.headers.cookie?.match(cookiePattern) || []
  if (!id || sig !== sign(id)) {
    id = randomUUID()
    res.cookie(cookieName, id + '.' + sign(id), { httpOnly: true, sameSite: 'strict', path: '/api' })
  }
  req.owner = id
  next()
})
app.use(express.json({ limit: '16kb' }))
```

| 机制 | 目的 | 细节 |
| --- | --- | --- |
| 同源校验 | 阻断跨站读取与写入 | `Origin` 缺失时放行（同源导航、curl）；存在时必须 `host` 完全一致 |
| `X-ClipJoin: 1` | 阻断 HTML 表单等「简单请求」跨站提交 | 仅对非 GET 生效；前端 `api()` 与 `upload()` 都会带上 |
| 会话 Cookie | 隔离素材、任务、下载权限 | 值格式 `uuid.hmac`；HMAC 密钥进程启动时 `randomBytes(32)` 生成，重启即失效 |
| 响应头 | 防缓存与 MIME 嗅探 | `/api` 下统一 `no-store`、`nosniff` |
| JSON 上限 | 防大请求体 | `16kb`；上传走 `application/octet-stream`，不受影响 |

`req.owner` 之后的全部查询都经过 `owned(map, id, req)`（[L131](../../server/index.mjs#L131)）：记录不存在或 `owner` 不匹配时统一返回 `404`（文案「文件或任务已过期，请重新上传」），同时刷新 `touched` 时间戳。这样不泄露「ID 存在但属于别人」的信息。

## 3. 内存数据模型

### 3.1 素材记录 `FileRecord`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | UUID | 同时是磁盘文件名 |
| `owner` | UUID | 会话标识 |
| `size` | number | 上传时声明的字节数（来自 `Content-Length`） |
| `path` / `thumb` | string | `cache/<YYYY-MM-DD>/<port>-<id>.media`、同名 `.jpg` |
| `refs` | number | 被运行中任务引用的次数；>0 时禁止删除 |
| `writer` | WriteStream? | 上传期间的写流，用于容量统计与强制中止 |
| `v` / `a` | object? | FFprobe 的第一条非封面视频流 / 第一条音频流（原始 JSON 片段） |
| `rotation` / `aspect` / `layout` | number / number / string | 旋转角、显示比例、全部流的 `type:codec` 串联 |
| `info` | object? | 前端可见的 `{id,name,format,width,height,duration,size,codec,audio,fps,thumbnail}` |
| `touched` | number | 最近访问时间，TTL 清理依据 |
| `thumbnailTask` / `thumbnailController` | Promise / AbortController? | 缩略图复用与取消 |

### 3.2 任务记录 `JobRecord`

| 字段 | 说明 |
| --- | --- |
| `state` | 对外的任务状态，见下表 |
| `budget` | 输出空间预算（`outputBudget`） |
| `name` | 净化后的下载文件名（含扩展名） |
| `path` | `<dir>/<id>.<format>` 最终成品路径 |
| `owner` / `log` | 归属会话；日志只保留最近 65536 字符 |
| `controller` | `AbortController`，取消与存储中止共用 |
| `touched` / `downloads` / `deleting` | TTL、下载中计数、删除互斥 |
| `written` | 运行中输出文件当前大小（存储监控写入） |
| `storageError` | 因空间不足中止时置真，用于区分 `failed` 与 `cancelled` |

`state` 字段：`id plan acceleration status stage percent started`，运行中追加 `speed eta`，结束追加 `result error ended`。`GET` 任务与 `GET` 会话返回时动态补 `elapsed = (ended || now - started) / 1000`。

## 4. 路由总览

| 方法与路径 | 成功码 | 作用 | 关键校验 |
| --- | --- | --- | --- |
| `GET /api/config` | 200 | 实时限额、设备、预设、版本能力 | 无 |
| `GET /api/session` | 200 | 本会话素材 + 最近任务 | 无 |
| `POST /api/files?name=` | 201 | 单文件流式上传并探测 | 类型/文件名/扩展名/长度/额度 |
| `GET /api/files/:id` | 200 | 读取缓存的媒体信息 | 归属 |
| `GET /api/files/:id/thumb` | 200/204 | 按需生成并返回 JPEG | 归属、已完成上传 |
| `DELETE /api/files/:id` | 204 | 删除素材与缩略图 | 归属、未被引用 |
| `POST /api/plan` | 200 | 计算合并预判 | 2–N 个唯一 ID、全部已探测 |
| `POST /api/jobs` | 202 | 复核并异步执行 | blocked、allowEncode、并发、空间 |
| `GET /api/jobs/:id` | 200 | 任务状态 | 归属 |
| `GET /api/jobs/:id/log` | 200 | 命令与诊断日志 | 归属 |
| `POST /api/jobs/:id/cancel` | 200 | 中止运行中任务 | 归属 |
| `GET /api/jobs/:id/download` | 200 | 下载成品 | 归属、`done`、未删除中 |
| `DELETE /api/jobs/:id` | 204 | 删除成品与任务记录 | 归属、`done`、无下载中 |
| 其他 `/api/*` | 404 | `{error:'未知接口'}` | — |

### 4.1 `GET /api/config`

```json
{
  "limits": {
    "parallelUploads": 4, "count": 32, "jobs": 2, "hours": 2,
    "file": 25769803776, "total": 32212254720, "remaining": 32212254720,
    "free": 107374182400, "reserve": 10737418240, "used": 0, "slots": 32
  },
  "devices": [{ "engine": "NVENC", "scale": true, "cuda": true, "cudaPad": true }],
  "nvPresets": ["p6", "p4", "p2"],
  "storage": "cache-v1",
  "outputDir": "D:\\Game\\ClipJoin\\cache\\.runtime-3000",
  "deleteResult": true
}
```

`file/total/remaining/free/reserve/used/slots` 由 [capacity.mjs](../../server/capacity.mjs#L17) 按当前磁盘与内存记录实时计算（单位字节）。`devices` 可能为空数组（纯 CPU）。`storage: "cache-v1"` 是磁盘布局版本，`outputDir` 是合并成品的实际存放目录（前端底部提示用），`deleteResult: true` 是前端识别新版本的标记之一。

### 4.2 `GET /api/session`

返回 `{ clips: info[], job?: state }`。`clips` 只包含已完成探测（`info` 存在）的本会话素材；`job` 是本会话**最后一个**任务（`findLast`），并附带 `elapsed`。注意返回的是 `state` 的浅拷贝，不会暴露 `controller`、`path` 等内部字段。

### 4.3 `POST /api/files?name=...`

请求要求：

- `Content-Type: application/octet-stream`（`req.is()` 校验）；
- `name` ≤255 字符，不含 `\ / < > : * ? " |` 与控制字符，扩展名属于 15 种白名单；
- `Content-Length` 为正整数；
- 额度校验（顺序执行，全部通过才创建记录）：
  1. `space.count < limits.count && files.size < 512` → 否则 413（512 是全局硬上限）；
  2. `uploads < limits.parallelUploads` → 否则 429；
  3. `size <= caps.file && used + size <= caps.total` → 否则 413；
  4. `size <= space.remaining` → 否则 507（提示「还可上传 X MB」）；
  5. `size <= space.file` → 否则 413。

**额度检查与记录插入在同一事件循环轮次内完成**，之后才开始消费请求体。这样并发上传的客户端能立刻在 `GET /api/config` 看到已声明的字节被占用（集成测试 [merge.test.mjs](../../tests/merge.test.mjs#L114-L135) 正是验证这一点）。

写入与探测：

```js
const folder = uploadFolder()                       // <CACHE_DIR>/<YYYY-MM-DD>
await mkdir(folder, { recursive: true })
f.writer = createWriteStream(f.path, { flags: 'wx', highWaterMark: 2 * MiB })
await pipeline(req, f.writer)
check((await stat(f.path)).size === size, '上传不完整')   // 400
const media = await probe(f.path)                          // 失败 → 422
Object.assign(f, media, { touched: Date.now() })
Object.assign(f.info, { id, name, thumbnail: true, format })
```

- `flags:'wx'` 保证不会覆盖已有文件；`pipeline` 提供背压；
- 大小不一致视为客户端中断，删除半成品并返回 400；
- 探测失败、写入异常返回 422「上传或探测失败」，并 `forget()` 清理；
- 成功返回 `201` 与 `info`（`width/height` 已按旋转归一，`format` 为扩展名大写）。

### 4.4 素材读取与缩略图

- `GET /api/files/:id` 直接返回 `info`；未完成上传时 `info` 为 `undefined`，会返回空响应体（前端正常流程不会在此阶段调用）。
- `GET /api/files/:id/thumb`：先校验 `file.info` 存在（否则 409「文件仍在上传」），再 `await getThumbnail(file)`。生成失败或文件已被移除时返回 `204`；成功则 `res.sendFile`。首次生成后同一视频复用同一 JPEG。
- `DELETE /api/files/:id`：`f.info && !f.refs` 才允许（运行中任务持有引用时 409「文件正在使用」），`forget()` 会先中止未完成的缩略图任务，再删除 `.media` 与 `.jpg`。

### 4.5 `POST /api/plan`

请求体：

```json
{
  "ids": ["<uuid>", "<uuid>"],
  "format": "mp4",
  "mode": "auto",
  "resolution": "auto",
  "engine": "auto",
  "hardware": "auto",
  "nvPreset": "p6"
}
```

`selection(req)`（[L137](../../server/index.mjs#L137)）依次校验：

1. `ids` 是数组、长度 2–`limits.count`、无重复；
2. 每个 ID 都属于当前会话；
3. 每个素材都已完成探测（`info` 存在）；
4. 素材总大小不超过 `caps.total`。

通过后调用 `plan(clips, req.body, devices)` 并原样返回结果。`resolution` 也可为 `{width,height}`；`mode ∈ auto|copy|encode`；`engine ∈ auto|CPU|<设备名>`；`hardware ∈ auto|gpu|cpu`；`nvPreset ∈ p6|p4|p2`。

### 4.6 `POST /api/jobs`

在 `selection()` 基础上追加检查：

| 检查 | 失败码 |
| --- | --- |
| `!preview.blocked` | 409「无法无损直接合并，请选择自动或高质量转码」 |
| `preview.copy || allowEncode === true` | 409「为兼容输出格式将进行高质量转码，请先确认」 |
| 未结束任务数 < `limits.jobs` 且 `jobs.size < 512` | 429「任务已满」 |
| `outputBudget(输入总大小, copy) <= headroom` | 507（提示预计需要与实际可用） |

通过后：

```js
const state = { id, plan: preview, acceleration: preview.acceleration,
                status: 'running', stage: '准备合并', percent: 0, started: Date.now() }
const job = { state, budget, name: filename(req.body.name ?? '', preview.format),
              path: path.join(dir, id + '.' + preview.format),
              owner: req.owner, log: '', controller: new AbortController() }
clips.forEach((f) => f.refs++)
jobs.set(id, job)
res.status(202).json(state)                 // 先响应，后执行
execute(job, clips, dir).finally(() => {
  job.touched = Date.now()
  for (const f of clips) { f.refs--; f.touched = job.touched }
})
```

先 `202` 再执行，使前端能立刻开始轮询；`refs` 在任务结束（含失败、取消）的 `finally` 中一定归零。

### 4.7 任务查询、取消、日志、下载、删除

- `GET /api/jobs/:id`：返回 `state` + `elapsed`。
- `GET /api/jobs/:id/log`：返回 `{log}`，内容为 JSON 引号包裹的完整 FFmpeg 命令行（由 `run()` 打印）与 stderr 尾部累积，最多 65536 字符。
- `POST /api/jobs/:id/cancel`：仅当 `status === 'running'` 时把阶段改为「正在取消」并 `controller.abort()`；无论是否运行中都返回当前 `state`，前端继续轮询到终态。
- `GET /api/jobs/:id/download`：要求 `done` 且非 `deleting`；`downloads++`，响应 `close` 时 `downloads--`，用 `res.download(path, name, {dotfiles:'allow'})` 以用户文件名下载。
- `DELETE /api/jobs/:id`：要求 `done`、无进行中下载、非删除中；`rm` 成品后从 `jobs` 删除记录；失败返回 500。**不会删除上传素材**，也不会删除已下载到本机的文件。

### 4.8 静态托管、404 与错误处理

```js
app.use('/api', (req, res) => res.status(404).json({ error: '未知接口' }))
app.use(express.static(path.join(root, 'dist')))
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err)
  if (!err.status) console.error(err)
  res.status(err.status || 500).json({ error: err.status && !err.path ? err.message : '服务器处理失败' })
})
```

- 非 `/api` 的 GET 由 `dist/` 静态托管；SPA 只有一个页面，无 history 路由回退需求。
- 业务校验统一通过 `check(ok, msg, status)` 抛出带 `status` 的 `Error`；错误处理中间件只对**业务错误**暴露原文，未预期错误统一为「服务器处理失败」，避免泄露路径与内部信息。

## 5. 状态码约定

| 码 | 含义 | 典型场景 |
| --- | --- | --- |
| 200 | 成功 | 查询、预判、取消、日志 |
| 201 | 已创建素材 | 上传并探测成功 |
| 202 | 已接受任务 | 创建合并任务 |
| 204 | 无内容 | 删除成功、缩略图不可用 |
| 400 | 参数无效 | 非二进制上传、文件名非法、缺 Content-Length、上传不完整、方案参数非法 |
| 403 | 拒绝 | 跨源、缺 `X-ClipJoin` |
| 404 | 不存在/无权 | 素材或任务过期、属于其他会话、未知接口 |
| 409 | 状态冲突 | 方案被阻止、未授权转码、文件使用中、仍在探测、结果未就绪、下载/删除互斥 |
| 413 | 超限 | 文件数、单文件、会话总量、手动上限 |
| 422 | 无法处理 | 探测失败或写入失败 |
| 429 | 繁忙 | 并行上传满、运行任务满 |
| 500 | 内部错误 | 删除成品失败等 |
| 507 | 空间不足 | 剩余额度或输出预算不足 |

## 6. 后台任务

### 6.1 运行中存储监控（每 2 秒）

```js
setInterval(async () => { ... }, 2000).unref()
```

- 无运行中任务且无上传时直接返回；用 `checking` 防止重入。
- 统计 `bytes = 所有素材 size + 已完成成品 result.size + 运行中任务当前 output 大小`。
- 若 `bytes > caps.storage` 或 `free <= reserve`：
  - 对仍在写的上传流 `destroy(new Error('磁盘剩余空间不足，已停止上传'))`；
  - 对运行中任务置 `storageError = true` 并 `abort`，最终状态为 `failed`，错误「存储空间不足，请清理后重试」。
- `.unref()` 保证定时器不阻止进程退出。

### 6.2 TTL 清理（启动时 + 每 60 秒）

`clean()`（[L392](../../server/index.mjs#L392)）做三件事：

1. 删除 `info` 存在、`refs === 0`、`touched < now - ttl` 的素材（连同缩略图）；
2. 删除已结束、无下载、非删除中、`touched` 过期的任务记录与成品；
3. 扫描运行目录 `DATA_DIR`（默认 `cache/.runtime-<port>`），只匹配内部生成名（`task-<uuid>` 或 `<uuid>.media|jpg|mp4|mov|mkv|webm`），删除 `mtime` 早于截止时间且不在内存表中的孤儿文件；`task-*` 目录递归删除；
4. 扫描 `CACHE_DIR` 下的 `YYYY-MM-DD` 目录（`.runtime-*` 不匹配日期格式，会被跳过），只删除「当前端口前缀 + UUID」且不在内存表中的过期素材与缩略图，其他端口写入的文件不受影响。

只扫描生成名与日期目录，避免误删用户自己的文件；反过来说，`DATA_DIR` 也不应被当作静态目录或共享目录使用。

## 7. 请求示例

```bash
# 1. 建立会话（保存 set-cookie）
curl -i http://127.0.0.1:3000/api/config

# 2. 上传（必须有 Content-Length，不能用 chunked）
curl -X POST "http://127.0.0.1:3000/api/files?name=1.mp4" \
  -H "Content-Type: application/octet-stream" \
  -H "X-ClipJoin: 1" \
  -H "Cookie: clipjoin_v2_3000=<uuid>.<hmac>" \
  --data-binary @1.mp4

# 3. 预判
curl -X POST http://127.0.0.1:3000/api/plan \
  -H "Content-Type: application/json" -H "X-ClipJoin: 1" \
  -H "Cookie: clipjoin_v2_3000=<uuid>.<hmac>" \
  -d '{"ids":["<id1>","<id2>"],"format":"mp4","mode":"auto"}'

# 4. 创建任务
curl -X POST http://127.0.0.1:3000/api/jobs \
  -H "Content-Type: application/json" -H "X-ClipJoin: 1" \
  -H "Cookie: clipjoin_v2_3000=<uuid>.<hmac>" \
  -d '{"ids":["<id1>","<id2>"],"format":"mp4","mode":"auto","allowEncode":false}'

# 5. 轮询 / 下载
curl -H "Cookie: ..." http://127.0.0.1:3000/api/jobs/<jobId>
curl -OJ -H "Cookie: ..." http://127.0.0.1:3000/api/jobs/<jobId>/download
```
