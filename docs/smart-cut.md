# P1 技术设计：智能去片头片尾

> 目标：导入多集视频后自动识别重复片头/片尾，给出带置信度的建议区间；用户确认后写入现有 `ranges`，复用剪辑窗口与导出链路。全程只建议、不自动删除。

## 1. 范围与原则

| 项 | P1 范围 |
| --- | --- |
| 检测对象 | 同一批素材的公共片头、公共片尾 |
| 不包含 | 上集回顾、下集预告、重复剧情（留 P3） |
| 输出 | 建议区间 + 置信度 + 预计节省秒数/体积 |
| 应用方式 | 转成 `Ranges`，打开 `TimelineEditor` 让用户确认/微调 |
| 误删保护 | 默认不勾选低置信度；不提供"无确认删除" |

## 2. 用户流程

```
素材列表（≥3 个）→ 点击「智能去片头片尾」
  → 分析进度（可取消）
  → 结果面板：
      第01集 [片头 90s][──── 正片 ────][片尾 120s]  ✓
      第02集 [片头 90s][──── 正片 ────][片尾 120s]  ✓
      第03集 [片头 88s][──── 正片 ────][片尾 118s]  ⚠ 低置信
      汇总：发现 2 类重复，共 6,300 秒，预计减少约 1.8 GB
      [查看对比] [保留全部] [应用建议]
  → 应用建议 → 自动写入 ranges → 打开 TimelineEditor 确认
  → 走现有「开始合并」
```

选项：

```
☑ 自动识别重复片头        ☑ 自动识别重复片尾
☑ 保留第一集片头          ☑ 保留最后一集片尾
☐ 去除上集回顾（P3 禁用）  ☐ 去除下集预告（P3 禁用）
最小识别长度  [5s]    相似度阈值（高级）[0.75]
分析范围      [1 分钟] [2 分钟] [3 分钟（默认）] [自定义 __ 秒]
```

## 3. 检测算法（音频主导 + 视频校验）

```
阶段 A  音频包络（全部素材，便宜）
   ffmpeg -vn -ac 1 -ar 8000 -f s16le
   → 100ms RMS 包络（10Hz），归一化

阶段 B  边缘视频哈希（只看首尾各 3 分钟）
   ffmpeg -vf fps=2,scale=9:8,format=gray -f rawvideo
   → 每帧 72 字节 → dHash 64bit

阶段 C  共识对齐
   参考集 = 时长最长的一集
   片头：对每集前 180s 做 ±20s 滞后互相关，得到逐秒相似度
   片尾：反转序列后同样处理
   一致集 K = max(3, ceil(0.6 × N))

阶段 D  边界细化
   取"≥K 集同时高相似"的最长前缀 L
   每集再用自身包络找实际下降点（处理加长回顾）
   用 dHash 帧差把边界吸附到最近场景切换（±1s）

阶段 E  置信度
   confidence = 0.5×音频一致率 + 0.3×视频相似度 + 0.2×长度一致性
   ≥0.80 高（默认勾选）｜0.60–0.80 中（默认不勾，标黄）｜<0.60 不展示
```

关键阈值（可配置）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| 音频采样 | 10 Hz | 100ms RMS |
| 音频相似阈值 | 0.82 | 归一化包络 1−RMSE |
| 滞后搜索 | ±20s | 容忍轻微偏移 |
| 视频采样 | 2 fps | 仅首尾 180s |
| dHash 高相似 | ≤8/64 | 汉明距离 |
| 最小片头/片尾 | 5s | 低于此不提示 |
| 共识比例 | 50% 且 ≥2 集 | 低于则"样本不足" |
| 画面门限 | 0.78 | 1−汉明/64，需与音频同时满足 |
| 边缘上限 | 35% 且 ≤120s | 超过视为误判并截断 |

> 为什么音频主导：同一片头/片尾的音频几乎完全一致，而视频可能改集数角标。音频包络成本约为视频哈希的 1/50，能先把 20 小时素材压到分钟级。

## 4. 特征缓存

```
cache/.analysis/<fileId>.json
{
  v: 1,
  duration, audioTrack,
  envelope: "<base64 Uint8Array>",   // 10Hz
  hashFps: 2,
  headHashes: "<base64>",            // 前 180s
  tailHashes: "<base64>",            // 后 180s
  stamp: "dev:ino:size:mtime"        // 本机导入文件校验用
}
```

- 上传文件 id 不可变，可直接按 id 缓存
- 本机导入文件先 `validateSource()`，`stamp` 变化即失效
- 清理：随素材删除；TTL 与其他缓存一致

## 5. 结果模型

```ts
type Suggestion = {
  clipId: string
  kind: 'intro' | 'outro'
  start: number          // 原片时间轴（秒）
  end: number
  confidence: number     // 0–1
  verified: boolean      // 视频哈希是否通过
  note?: string          // "比第一集长 12s" 等
}
type AnalyzeResult = {
  clips: { id: string; name: string; duration: number }[]
  suggestions: Suggestion[]
  summary: {
    introCount: number
    outroCount: number
    savedSeconds: number
    estimatedBytes: number   // 按源码率估算，仅供参考
  }
  warnings: string[]         // "样本不足" / "无音轨，仅视频校验"
}
```

应用时转换为现有结构（不新增导出通道）：

```ts
// 片头 [0, e] + 片尾 [s, D] → 保留 [e, s]
ranges[clipId] = [{ start: e, end: s }]
```

已有用户剪辑区间时采用**交集**策略：`[max(e, 原start), min(s, 原end)]`，只收窄不扩宽。

## 6. HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/analyze` | body: `{ ids, options }` → `202 { id }` |
| GET | `/api/analyze/:id` | `{ status, stage, percent, processed, total }` |
| GET | `/api/analyze/:id/result` | `AnalyzeResult` |
| POST | `/api/analyze/:id/cancel` | 中止并清理 |

- 沿用现有 `/api` 中间件：同源校验 + 签名 cookie + owner 隔离
- 分析任务放独立并发池（默认 1 个），不占用合并队列 `MAX_JOBS`
- 每个分析任务一个 `AbortController`，取消/素材删除时中止 ffmpeg

## 7. 前端设计

新增 `src/SmartCut.vue`：

- 入口：`ClipList` 顶部操作区，在「智能分组」旁加「智能去片头片尾」（`Scissors`/`Film` 图标）
- 列表：每集一行，时间条展示 `[片头][正片][片尾]`，右侧置信度徽标与复选框
- 「查看对比」：复用 `/api/files/:id/proxy?start=` 播放边界前后 10 秒
- 「应用建议」：写入 `ranges` + `sessionStorage`，打开 `TimelineEditor`
- 状态：分析中显示进度条与「取消」；页面刷新可恢复当前分析 id（sessionStorage）

样式沿用：`card`、`segments`、`chip`、`accent #5653e9`、lucide 图标。

## 8. 与现有模块的集成点（重要）

| 模块 | 改动 |
| --- | --- |
| `server/timeline.mjs` | 无需改（继续消费 ranges） |
| `server/index.mjs` | 注册分析路由；删除素材时中止相关分析 |
| `server/queue.mjs` | 不动；新增独立 `analyze` 并发控制 |
| `plan.mjs` / `jobs.mjs` | 不动（剪辑仍走现有转码路径） |
| `src/timeline.ts` | 增加"按建议区间合并"的纯函数 |
| `limits.count` | 必须拆分：30 集去头去尾后可能产生 32 个片段，正好撞上 `MAX_FILES=32`。新增 `MAX_SEGMENTS=128`，`segments()` 用它校验，素材数仍用 `MAX_FILES` |

## 9. 性能与资源

| 项 | 设计 |
| --- | --- |
| 音频特征 | 8 kHz 单声道，约实时速度的 50–100 倍 |
| 视频特征 | 只取首尾 180s、2 fps；音轨同样只解码首尾 |
| 并行 | 每集音轨/片头/片尾三路并发，任务内两集并行 |
| 30 集预估 | 单集约 4s（1080p），30 集约 1 分钟；二次分析命中缓存为秒级 |
| 进度 | 按"第 i/N 集 · 阶段"上报，可取消 |
| 缓存 | 二次分析直接命中特征缓存，秒级出结果 |

## 10. 测试与验收

新增 `tests/analyze.test.mjs`（复用现有合成视频能力）：

1. 生成 5 集：相同 30s 片头 + 相同 20s 片尾 + 不同正片 → 检测误差 ≤1s，置信度高
2. 冷开场：第 2 集正片前置 15s → 不得把正片判进片头
3. 单集片头不同 → 该集低置信度，不默认勾选
4. 无音轨素材 → 退化为纯视频校验并给出 warning
5. 应用建议后 `ranges` 通过 `compact()` 校验，导出成功

验收标准：高置信度素材的片头/片尾边界误差 ≤1s；不建议任何低于阈值的区间。

## 11. 风险与降级

| 风险 | 处理 |
| --- | --- |
| 样本不足（<2 集） | 提示"样本不足"，仅给逐集低置信建议或禁用 |
| 片头有集数角标差异 | 音频主导 + 视频阈值放宽 |
| 冷开场/剧情前置 | 滞后搜索 + 多集共识 + 边界吸附 |
| 无音轨 | 纯视频哈希，降低置信度并提示 |
| 误删 | 默认不勾低置信；应用后仍进剪辑窗口确认 |
| 体积估算偏差 | 标注"按源码率估算"，转码后实际不同 |

## 12. 实施拆分（按可验证节点）

1. 特征层：`server/features.mjs` + 缓存 + 单测
2. 共识层：`server/intro-outro.mjs` + 合成数据单测
3. 接口层：`/api/analyze` 任务与进度
4. UI 层：`SmartCut.vue` + ranges 应用
5. 联调：真实素材调阈值，补 `MAX_SEGMENTS`

## 13. 实现约定

- 所有新增后端模块使用 ESM，复用 `server/media.mjs` 的 `run` / `inputFlags` / `probe`
- 采样必须支持 `AbortSignal`，并限制单次 ffmpeg 超时
- 特征提取不落临时视频文件，全部走 pipe
- 新接口的错误使用现有 `check(condition, message, status)` 风格
- 前端类型统一加在 `src/api.ts`
- 不修改既有无损拼接与 NVENC 并行逻辑

## 14. 待定项（实现时确认）

- NVDEC 是否用于边缘帧提取：先做 CPU，若实测过慢再切换
- 分析并发默认 1，可通过 `ANALYZE_JOBS` 调整
- 低置信度建议是否展示：默认展示但标黄且不勾选
