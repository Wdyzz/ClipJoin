# 05 容量、会话与生命周期

ClipJoin 把「磁盘会不会被写满」当作一等约束：既限制单次上传，也限制会话总量与运行中输出增长。本文说明 [capacity.mjs](../../server/capacity.mjs) 的公式、三层校验、TTL 清理，以及仅用于本机升级的删除代理。

## 1. 容量模型

### 1.1 磁盘预留 `diskSpace(statfs)`

```js
free    = max(0, bavail * bsize)
reserve = min(20 GiB, max(1 GiB, ceil((blocks * bsize) * 0.05)))
```

- `free` 是当前进程可用的字节数（`bavail` 排除了 root 预留）；
- `reserve` 是为系统与其他程序留出的空间：**文件系统总容量的 5%**，下限 1 GiB、上限 20 GiB；
- 100 GiB 盘 → 预留 5 GiB；20 GiB 盘 → 预留 1 GiB；600 GiB 盘 → 预留 20 GiB（封顶）。

### 1.2 输出预算 `outputBudget(bytes, copy)`

```js
return Math.ceil(bytes * (copy ? 1.02 : 2))
```

- 直接拼接：成品约为输入总大小的 1.02 倍（容器开销）；
- 转码：按 2 倍估算（高质量编码 + 临时文件峰值）。

### 1.3 动态额度 `capacity(disk, files, jobs, owner, caps)`

统计口径：

| 变量 | 含义 | 计算 |
| --- | --- | --- |
| `used` | 当前会话已占用 | 该 `owner` 下所有素材的 `size` 之和（**包含正在上传**的声明大小） |
| `count` | 当前会话素材数 | 同上，计入未探测完成的记录 |
| `idle` | 所有会话中未被任务引用的素材 | `refs === 0` 的 `size` 之和 |
| `outstanding` | 已承诺但尚未落盘的字节 | 未完成上传的 `size - writer.bytesWritten` + 运行中任务的 `budget - written` |
| `committed` | 已承诺的磁盘占用 | 所有素材 `size` + 运行中任务 `max(budget, written)`，或已完成任务的 `result.size` |

```js
headroom   = max(0, min(free - reserve - outstanding,
                        (caps.storage ?? Infinity) - committed))
additional = max(0, floor((headroom - outputBudget(idle, false)) / 3))
total      = min(used + additional, caps.total ?? Infinity)
remaining  = max(0, total - used)
file       = min(floor(total * 0.8), remaining, caps.file ?? Infinity)
```

设计解释：

- **`/ 3`**：每新增 1 字节素材，需要 1 份自己的副本 + 2 份可能转码的成品空间，因此按 3 倍预留；
- **`outputBudget(idle, false)`**：已有素材也可能被重新合并，先按 2 倍从 headroom 中扣掉；
- **`total` 是会话总量**，不是磁盘总量；`used + additional` 随后受 `TOTAL_MB` 收紧；
- **`file = min(total * 0.8, remaining, FILE_MB)`**：单个文件最多占会话总额度的 80%，也不能超过当前剩余额度，避免一个文件把会话额度占满；
- **`caps` 只能收紧**：`FILE_MB`/`TOTAL_MB`/`STORAGE_MB` 未设置时为 `Infinity`，设置后取更小值。

`headroom` 额外用于任务创建前的输出预算校验（见 3.2）。

### 1.4 计算示例

工作盘总容量 200 GiB、可用 100 GiB、无任何素材：

```text
reserve   = min(20, max(1, 5% × 200)) = 10 GiB
headroom  = 100 − 10 − 0 = 90 GiB
idle      = 0
additional= floor((90 − 0) / 3) = 30 GiB
total     = min(0 + 30, ∞) = 30 GiB
file      = min(30 × 0.8, 30, ∞) = 24 GiB
```

已上传一个 8 GiB 素材（无任务引用）、可用 92 GiB：

```text
used = 8, idle = 8, headroom = 92 − 10 = 82
additional = floor((82 − 16) / 3) = 22
total = min(8 + 22, ∞) = 30
remaining = 22, file = min(24, 22) = 22
```

可用降到 9 GiB：`headroom = max(0, 9 − 10) = 0`，`total/remaining/file` 全部为 0，页面提示「可用空间不足」。

这些数值与 [capacity.test.mjs](../../tests/capacity.test.mjs) 的断言一一对应。

## 2. 会话与归属

| 项 | 实现 |
| --- | --- |
| Cookie 名 | `clipjoin_v2_<port>`，不同端口互不覆盖 |
| 值 | `<uuid>.<HMAC-SHA256>`，密钥每次启动随机生成 |
| 属性 | `httpOnly`、`sameSite:'strict'`、`path:'/api'` |
| 访问控制 | 所有 `files`/`jobs` 查询经 `owned()` 校验 `owner`，否则 404 |
| 会话不等于账号 | 没有任何登录、密码或权限模型；Cookie 只用于隔离素材与下载 |
| 恢复能力 | 前端通过 `GET /api/session` 恢复本会话素材与最近任务；服务重启后全部丢失 |

**端口隔离**是有意设计：升级期间旧进程继续持有自己的内存任务与素材，新进程使用不同端口与 `cache/.runtime-<port>` 运行目录，用户仍可回到旧窗口下载；上传缓存共用 `cache/年-月-日/`，文件名带端口前缀以避免互相清理。

## 3. 三层空间校验

```mermaid
flowchart TB
    subgraph L1["① 上传前 / 每次上传"]
        A["GET /api/config<br/>前端展示额度"] --> B["POST /api/files<br/>逐个复核"]
        B --> B1["数量/并发/单文件/会话总量"]
        B1 --> B2["剩余额度（507）"]
        B2 --> B3["插入记录并声明占用<br/>然后才接收请求体"]
    end
    subgraph L2["② 创建任务前"]
        C["outputBudget(输入总大小, copy)"] --> D{"≤ headroom ?"}
        D -->|否| C1["507：预计需要 X，可用 Y"]
        D -->|是| C2["创建任务，refs++"]
    end
    subgraph L3["③ 运行中（每 2 秒）"]
        E["统计素材 + 成品 + 运行中输出"] --> F{"超出 STORAGE_MB<br/>或 free ≤ reserve ?"}
        F -->|是| G["destroy 上传流<br/>abort 运行中任务（storageError）"]
        F -->|否| H["继续"]
    end
    L1 --> L2 --> L3
```

### 3.1 上传阶段

额度检查与 `files.set(id, f)` 在**同一事件循环轮次**内完成，因此并发客户端立刻能看到已声明字节被计入 `used`；随后 `pipeline(req, writer)` 才开始消费请求体。若请求中断，`catch` 中 `forget()` 删除记录与半成品，额度立即释放。

### 3.2 任务阶段

```js
const budget = outputBudget(clips.reduce((sum, f) => sum + f.size, 0), preview.copy)
const { headroom } = capacity(disk, files, jobs, req.owner, caps)
check(budget <= headroom, '合并预计需要 ' + mb(budget) + '，可用空间为 ' + mb(headroom) + '。请先释放空间', 507)
```

`headroom` 已经扣除了系统预留、未落盘字节与已有承诺，因此这是「最坏情况」下的准入检查。

### 3.3 运行阶段

存储监控每 2 秒统计：

```js
let bytes = 所有素材 size 之和
bytes += 已完成成品的 result.size 之和
for (运行中任务) bytes += 当前 output.* 的实际大小（job.written）
```

命中 `bytes > STORAGE_MB` 或 `free <= reserve` 时：

- 上传流 `destroy(new Error('磁盘剩余空间不足，已停止上传'))`；
- 运行中任务 `storageError = true` 并 `abort`，最终 `status='failed'`，`error='存储空间不足，请清理后重试'`。

即使 `STORAGE_MB` 未设置，`free <= reserve` 仍会触发，避免工作盘被写穿。生产环境仍建议给卷设置硬配额。

## 4. 生命周期与清理

```mermaid
stateDiagram-v2
    [*] --> Uploading
    Uploading --> Idle: 探测成功
    Idle --> InUse: 任务创建 refs++
    InUse --> Idle: 任务结束 refs--
    Idle --> [*]: DELETE /api/files/:id
    Idle --> [*]: 超过 TTL（touched 过期）

    [*] --> Running
    Running --> Done
    Running --> Failed
    Running --> Cancelled
    Done --> [*]: DELETE /api/jobs/:id
    Done --> [*]: 超过 TTL 且无下载
    Failed --> [*]: 超过 TTL
    Cancelled --> [*]: 超过 TTL
```

### 4.1 `touched` 更新时机

| 事件 | 更新的记录 |
| --- | --- |
| `owned()` 访问（查询文件、任务、日志、下载、取消、删除） | 对应记录 |
| `GET /api/session` | 返回的素材与最近任务 |
| 任务结束 | 任务与参与任务的全部素材 |
| 上传完成 | 该素材 |

因此「闲置」指的是**没有任何接口访问**，而不是「没有播放/下载」。

### 4.2 `clean()` 四类清理

| 对象 | 条件 |
| --- | --- |
| 素材 | `info` 存在、`refs === 0`、`touched < now - TTL` → 删除 `cache/年-月-日/` 下的 `.media` 与 `.jpg`，移除记录 |
| 任务 | `state.ended` 存在、`downloads === 0`、`!deleting`、`touched` 过期 → 删除成品与记录 |
| 运行目录孤儿 | 文件名匹配生成规则、`mtime` 过期、且 ID 不在 `files`/`jobs` 中 → 删除；`task-*` 目录递归删除 |
| 缓存孤儿 | `CACHE_DIR/YYYY-MM-DD/` 下「当前端口前缀 + UUID」且不在 `files` 中、`mtime` 过期 → 删除；不碰其他端口的文件 |

启动时执行一次 `await clean()`，之后每 60 秒执行；定时器 `unref()`。

上传缓存的文件名形如 `3002-<uuid>.media` / `3002-<uuid>.jpg`，日期目录只接受 `YYYY-MM-DD`；运行目录的孤儿扫描只接受：

```text
task-<36位uuid>
<36位uuid>.media | .jpg | .mp4 | .mov | .mkv | .webm
```

这保证不会误删用户手动放入 `DATA_DIR` 或 `CACHE_DIR` 的其他文件，也意味着这两个目录不应被复用为其他用途。多个端口同时运行时共用 `CACHE_DIR`，端口前缀让每个进程只清理自己写入的文件。

### 4.3 删除语义

| 操作 | 删除对象 | 保留 |
| --- | --- | --- |
| `DELETE /api/files/:id` | 上传素材 + 缩略图 | 成品、已下载文件 |
| `DELETE /api/jobs/:id` | 成品 + 任务记录 | 上传素材、已下载到本机的文件 |
| TTL 清理 | 同上，按过期时间 | 引用中的素材、下载中的成品 |

删除任务时若正在下载返回 409；删除素材时若被任务引用返回 409。删除成品失败（文件被占用）返回 500 并清除 `deleting` 标记，可重试。

## 5. 运行中取消

```mermaid
sequenceDiagram
    participant U as 前端
    participant S as index.mjs
    participant J as jobs.execute
    participant F as ffmpeg
    U->>S: POST /api/jobs/:id/cancel
    S->>S: state.stage = '正在取消'
    S->>J: controller.abort()
    J->>F: signal → SIGKILL
    F-->>J: close（非 0 / aborted）
    J->>J: signal.throwIfAborted() 抛出
    J->>J: 删除成品与 task 目录，status='cancelled'
    U->>S: GET /api/jobs/:id（继续轮询）
    S-->>U: status='cancelled'
```

取消也复用了存储中止的同一套机制，区别只在于 `storageError` 标记：有该标记时状态为 `failed` 且错误文案为空间不足，否则为 `cancelled`。

## 6. 滚动升级删除代理

[upgrade-delete.mjs](../../server/upgrade-delete.mjs) 是一个**可选的独立进程**，用于「旧服务仍在运行、但新前端想删除旧任务成品」的本机升级场景。它不在 `npm` scripts 中，需要手动传入两个旧服务 PID 启动。

```mermaid
flowchart LR
    P["新前端（127.0.0.1）"] -->|"DELETE http://127.0.0.1:3129/api/jobs/:id<br/>Cookie + X-ClipJoin"| D["upgrade-delete 代理"]
    D -->|"Host 必须为 127.0.0.1:3129<br/>Origin 必须已注册"| V["校验 UUID / 方法 / 头"]
    V -->|"GET /api/jobs/:id（转发 Cookie）"| O["旧服务 3000/3001"]
    O -->|"任务属主校验通过"| D
    D -->|"rm .data/<id>.<format>"| F[("旧实例工作目录")]
```

实现要点：

- 仅监听 `127.0.0.1:3129`；
- 启动时按参数顺序把 PID 映射到 3000、3001，并请求 `/api/config`，只登记「有 `limits.jobs` 且无 `deleteResult`」的旧实例，目录取 `.data` / `.data-3001`；
- 每 15 秒用 `process.kill(pid, 0)` 检查存活，全部退出则自身退出；
- 请求必须满足：`Origin` 已登记、`Host` 精确为 `127.0.0.1:3129`、ID 为 UUID、方法为 `DELETE`、带 `X-ClipJoin: 1`；
- 通过转发 Cookie 调用旧服务 `GET /api/jobs/:id` 完成**属主认证**，并校验 `status==='done'` 与格式白名单后才删除文件；
- 响应带 `Access-Control-Allow-Origin` + `Allow-Credentials`，使新前端可以跨端口调用。

它刻意不复用新服务的会话密钥，也不接受任意路径：删除目标由旧服务返回的任务格式拼接，文件名固定为 `<id>.<format>`。

## 7. 容量相关排错

| 提示 | 含义 | 处理 |
| --- | --- | --- |
| 「当前没有可用上传额度」 | `remaining === 0` | 清理磁盘、删除成品或移除素材 |
| 「超过当前单文件上限 X」 | 文件大于 `limits.file`（≤总量 80%） | 压缩源文件或改用更大工作盘 |
| 「本批视频共 X，还可上传 Y」 | 批次总大小超过 `remaining` | 分批上传 |
| 「文件数达到上限」 | 达到 `MAX_FILES` 或全局 512 | 移除素材或提高 `MAX_FILES` |
| 「合并预计需要 X，可用空间为 Y」 | 输出预算超过 `headroom` | 释放空间或降低输出分辨率/改用直接拼接 |
| 「存储空间不足，请清理后重试」 | 运行中触及预留或 `STORAGE_MB` | 清理 `DATA_DIR` 或扩容 |
| 「文件正在使用」 | 素材被运行中任务引用 | 等待任务结束或先取消 |
