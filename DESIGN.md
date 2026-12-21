# 世界书中枢（tavern-plugin-wbmonitor）设计文档

给接手调整本插件的 Agent / 维护者。读完后应能判断：要改的东西碰哪块、受什么约束、去哪里查 DSHT 的公开事实、哪里已经踩过坑。

- 当前版本：0.5.0
- 本仓库：`dsh-tavern-plugin-wbmonitor` 发布仓库
- 运行环境：DSH Tavern（Electron 桌面端，**没有浏览器刷新，改代码必须完整重启 DSH Tavern 进程**）

---

## 1. 文件与模块

| 文件 | 作用 |
|---|---|
| `index.mjs` | 后端：快照 RPC、绿灯补送 `turnSection`、召回日志、BM25 与触发词判定辅助 |
| `client.js` | 面板 UI（React `h(...)` 风格，非 JSX） |
| `matcher.mjs` | 触发词判定 `matchesEntry` / `evaluateEntry` + `bm25Document`，语义对齐 DSH Tavern 的 `worldbook-activation.js` |
| `package.json` | 插件清单，`version` 是发布版本 |
| `README.md` | 面向使用者的说明 |
| `DESIGN.md` | 本文件 |

面板入口在 `client.js` 的 `Panel`；`callHost('wbmon/xxx', ...)` 调后端 `ctx.tavern.handle(...)`。

---

## 2. 设计理念

1. **补的是 DSHT 没送到的绿灯，不抢食。**
   只补两类：开场白命中；DSHT 本轮正常扫描命中但因 5 条上限 / 8192 预算被淘汰的条目。

2. **不碰 DSHT 自己的闸门。**
   `MAX_ENTRIES = 5`、`tokenBudget = 8192`、静态绿灯的历史缓存去重原样保留；插件只补 DSHT 没送出的部分。

3. **只复刻规则，不做近似。**
   命中判定、BM25 语料、同分优先级、预算成本必须与 DSHT 同一把尺。实际实现中特别容易错的点：`priorityOrder` 同分按 `order` 降序；host BM25 语料只含静态绿灯；预算按完整 `【世界书 · 标题】+正文` 估算。

4. **整条原子，不切残片。**
   插件预算或段落容量放不下就整条跳过，继续看后面更小的条目；长条目本身允许按 7,800 字整段切片，但那是完整装载。

5. **观测与补送分离。**
   召回监视常驻可用；补送可以单独关闭（`enabled: false` → 不产生任何插件 section）。

6. **以实际请求为准。**
   面板数字、导出日志必须与 `model-requests` 里的实际请求对得上。判断是否生效只看会话记录里的注入 section 名单与请求正文，不用正文内容反推。

---

## 3. 架构总览

### 3.1 数据来源（只走公开接口，不读 Tavern 数据目录、不碰人物卡文件）

| 接口 | 拿到什么 |
|---|---|
| `ctx.tavern.getPlayMaterial({ gameId })` | `worldbookEntries`（精简投影：`title` / `keys` / `constant` / `enabled` / `channel` / `content`，没有 `scanDepth`）；`activatedWorldbookTitles` 等 |
| `ctx.tavern.readWorldbook({ card })` | 卡内嵌世界书，条目带 `extensions.scan_depth`（用来建 `depthByTitle`） |
| `ctx.tavern.readWorldbookRecall({ gameId, turn })` | `log.outputs`（DSHT 实际注入的条目）、`log.entries`、`log.diagnostics`、`availableTurns` |
| `ctx.tavern.readModelRequests({ gameId, turn })` | 请求原文（可能剥掉 `message.source` 字段）→ 面板解析当前注入段、历史缓存块、插件补送段 |
| `ctx.tavern.getHistory({ gameId, from, to })` | `[{ turn, input, text, rawText }]`，**每次最多 50 轮** |
| `ctx.tavern.onTurnSettled(handler)` | 本轮完成时回填日志正文 `{ gameId, turn, text, ... }` |
| `ctx.tavern.readPluginData()` / `savePluginData({ data })` | 插件数据（全插件一个 JSON，上限 256 MiB） |

**字段坑**：`getPlayMaterial().worldbookEntries` 的 `keys` 是对外精简键；`channel` 来自世界书投影，已被规范化为 `prefix` / `tail`，但**非常驻条目的 channel 不参与注入位置选择**，分类固定按 `auto` 处理。插件不能用 `channel === 'auto'` 过滤绿灯。

### 3.2 三条写入路径

```
turnSection × 20（wbpersist1..20）
   └─ 每轮请求前：getShards(context) → 计算一次 → 返回 sections[i]
        ├─ computePersist：去缓存 + 复算 DSHT 本轮会送谁 → 得到补送候选
        ├─ 写 lastSent / lastPacked
        ├─ 写本轮日志（input / keywords / plugin 注入清单 / 预算与丢弃项）
        └─ 压缩检测：删历史里已不存在的楼层日志

onTurnSettled
   └─ 本轮正文回填进日志（text / textAt）

wbmon/snapshot（面板）
   └─ 读 recall / model-requests / plugin-data / play material → 拼出面板数据
wbmon/turns         → 可选轮次
wbmon/log/export    → 生成 Markdown 给前端 Blob 下载
```

### 3.3 缓存（改动前先看 §7 的坑）

```js
let persistCache = { key: '', promise: null, ranked: null }   // computePersist 的结果对象
let packedCache  = { key: '', value: null }                    // 装箱结果
const keyOf = (gameId, turn) => String(gameId) + '|' + String(Number(turn) || 0)
```

- 缓存键统一走 `keyOf`（turn 缺失时不能一边算 0 一边算空串）
- **去重集合不经过缓存**：`computePersist` 返回 `{ items, hostPickSet, logBase }`，`getShards` 直接读
- `packedCache` 单独存，避免 20 个 turnSection 段各自重算装箱

---

## 4. 机制详解

### 4.1 设置与持久化

```js
PERSIST_DEFAULTS = { enabled: true, scanDepth: 2, budget: 35000 }
BUDGET_MAX = 60000
```

- `scanDepth`：0–20，默认 **2**（与 DSH Tavern 世界书缺省一致）。0 = 不扫
- `budget`：0–60000，**0 是硬闸门**（一条都不补），不是「不限」
- `sanitizePersist` 做范围截断与旧字段迁移（旧 `scanRounds ×2 → scanDepth`）

### 4.2 扫描窗口与命中判定

```
scanWindow = [开场白, '', 助手正文, '', 助手正文, '', …, 本轮输入]
              空串 = 历史上的玩家输入占位（getHistory 主要给助手正文）
```

- `defaultDepth = cfg.scanDepth`（插件设置值）
- 每条命中深度：条目自己的 `extensions.scan_depth` 优先（来自 `readWorldbook` 建的 `depthByTitle`），没有才用 `defaultDepth`
- 切片：`scanWindow.filter(v => v !== '').slice(-depth).join('\n')`
  **必须先过滤空串再 slice**，否则空占位占用深度名额
- 历史拉取轮数：`needTurns = maxDepth - 1`（过滤空占位后每轮只贡献 1 段助手正文；要填满深度必须向前取足够多轮）
- 判定：`evaluateEntry(entry, scanTextOf(entry))` → `{ matched, primary, secondary }`；`primary` 即命中关键词，供日志聚合

### 4.3 得分（BM25）

插件补送候选排序：

```
scoreText = scanWindow.filter(v => v !== '').slice(-defaultDepth).join('\n')
corpus    = buildBm25Index(eligible.map(e => e.bm25))
scores    = bm25Scores(new Set(tokenizeBigram(scoreText)), corpus)
排序：score 降序；同分按条目 order 升序（面板展示/补送顺序）
```

DSHT 本轮预测排序（`hostPickSet`）另外严格按 DSHT 规则：

- 语料只含绿灯条目（不是整个 pool，也不含常驻/临时）
- 查询文本用 `hostWindow` 过滤空串后的 `HOST_DEFAULT_DEPTH = 2` 段
- 同分按 DSHT `priorityOrder`：`order` **降序**
- 预算成本按完整格式化文本 `【世界书 · 标题】\n正文` 的 estimate token + 2

通用 BM25 参数：`K1 = 1.5`、`B = 0.75`、`TF_SCALE = 4096`，分词 `/[a-z0-9_]+|[\u3400-\u9fff]+/g`，中文同时计单字与双字滑窗，与 DSHT `lib/domain/bm25.js` 同算法。`bm25Document` = 标题 + 主/次触发词 + 正文。

### 4.4 去重：绿灯缓存探测 + 排除 DSHT 本轮会送的条目

#### A. 探测仍在上下文里的绿灯缓存

`lingeringWorldbookTitles(ctx, gameId, currentTurn)`：

1. 找当前轮之前最近的前景请求（`readModelRequests`，最多向前探 12 个 turn，跳过空轮）。
2. 遍历该请求的 `messages`：
   - 若消息带 `source.form === 'turn-worldbook-entries'` 或 `worldbook-snapshot`，解析`【世界书 · 标题】`；
   - **实际请求日志可能剥掉 `source` 字段**，此时对 `role === 'user'` 且正文含 `<lorebook_activated>` 的消息解析`【世界书 · 标题】`。
3. 另外用 `material.activatedWorldbookTitles` 和 `readWorldbookRecall({ turn: round })` / `round - 1` 的 `log.outputs` 标题兜底。
4. 全部按 `keyTitle`（NFKC + 去空白）归一化。

这些标题即“当前还在上下文里的绿灯缓存”，补送候选必须排除。

#### B. 复算 DSHT 本轮会送谁（hostPickSet）

```
HOST_PICK = 5
HOST_BUDGET = 8192
HOST_DEFAULT_DEPTH = 2
```

1. **hostWindow**：`[...hostHistory, inputText]`，不含开场白；历史用 `''` 占位玩家输入，`hostHistory` 中用前缀 120 字比对剔除 turn 1 开场白历史行（历史正文常带 `<mvu-status/>` 等附加，逐字相等比不出）。
2. `hostDepthOf`：条目 `scan_depth` 优先，缺省 2。
3. 绿灯条目池：`pool` 中 `constant !== true && enabled !== false`，排除 `ref` 以 `plugin:` 开头、MVU 专用、其他插件临时条目（`设定·` 开头）以及空正文。**不按 `channel` 过滤**（见 §3.1 的字段坑）。
4. `hostHit`：上述绿灯条目中，不在 `lingering`、且 `matchesEntry(entry, hostTextOf(hostDepthOf(entry)))` 的条目。
5. `hostScores` 只在 `hostHit.length > 1` 时算；语料为上述绿灯条目；查询文本为 `hostTextOf(HOST_DEFAULT_DEPTH)`。
6. 排序 `score` 降序，同分按 `order` 降序；取前 5，累计成本 = `estimateTokens('【世界书 · ' + safeTitle + '】\n' + body) + 2`，不超过 8192 → `hostPickSet`。
7. `hostOverflow` = `hostHit` 排序中未进 `hostPickSet` 的条目（即命中但被名额/预算淘汰）。

#### C. 补送候选

只由两类合并：

- **开场白命中**：`opening` 存在且条目扫描深度 `depthOf(entry) >= scanNonEmpty.length`（开场白位于 `scanWindow` 最前），且 `evaluateEntry(entry, opening)` 命中；排除在 `lingering` / `hostPickSet` 里的条目。
- **DSHT 命中的超限漏选**：`hostOverflow` 中仍未进 `hostPickSet`、不在 `lingering` 的条目。

不再做旧版的“卡内世界书里本局池没有的条目兜底”，也不再做“冷却期全量补送”。

### 4.5 装箱 `packSections(list, budget)`

```
SECTIONS = 20
CHUNK    = 7800 字/段（留 200 字给标题与段间换行）
```

- 切片：`content.length <= CHUNK` 单段；否则切 `ceil(len / CHUNK)` 片，标题加 `（i/n）`
- 整条 `tok = Σ estimateTokens(title + '\n' + content) + 2`
- 按 ranked 顺序逐条判断：
  - `usedTok + entry.tok > budget` → `dropped.push({ title, reason: 'budget', need })`，`continue`
  - `tryPlace(parts)` 放不下（20 段容量）→ `dropped.push({ ..., reason: 'capacity', need })`，`continue`
  - 否则落位，`sent.add(title)`
- 返回 `{ sections, sent, dropped, usedTok, budget, capacity }`

### 4.6 turnSection 输出与缓存确认

```js
for (let i = 0; i < SECTIONS; i++) ctx.tavern.turnSection({
  name: 'wbpersist' + (i + 1),
  text: async (context = {}) => {
    if (!context.gameId) return ''
    const cfg = await readPersist()
    if (!cfg.enabled) return ''
    const packed = await getShards(context)
    return (packed?.sections || [])[i] || ''
  },
})
```

- 空字符串不会产生 section
- context = `{ gameId, turn, input }`
- 输出的每段格式：`[标题] 正文`（多个片段以空行分隔）
- **不会写入绿灯缓存**：DSH Tavern 在 `turn-orchestration.js` 的 `persistWorldbookEntries` 只取 `frame.source.worldBook.automaticEntries`（DSHT 自己自动注入的静态绿灯）+ `input.worldbookReadEntries` + 已有历史项（`turn-orchestration.js:1126-1131`），随后写入 `assistantMessage.worldbookEntries`（`:1142`）。`turnSection` 的插件段落属于本轮上下文附加段，不在这个集合里，也不会被写进 `worldbookEntries`。

### 4.7 召回日志 `wbLog`

**存储**：`plugin-data` 的 `wbLog[gameId].turns[turn]`

```js
{
  turn,
  input,        // cleanPlayerInput 后的玩家输入
  keywords: [{ key, entries: [title…] }],
  plugin: {
    count, tokens, items: [{ title, tok, score }],
    usedTok, budget, capacity, dropped: [{ title, reason, need }]
  },
  dsht: { count, tokens, items: [{ title, tok, score }] },   // 延迟补写
  text, textAt,
  at,
}
```

写入点：

| 时机 | 写什么 |
|---|---|
| `getShards`（turnSection 期间） | input / keywords / plugin 注入清单、预算、丢弃项；并删 `turn >= 当前 turn` 的旧记录 |
| 同上，当 `turn >= 2` | 用 `readWorldbookRecall({ turn: turn - 1 })` 的 `log.outputs` 补上一轮的 `dsht`（本轮召回日志要到请求发出才落盘） |
| 同上 | 压缩检测：`getHistory({ from: max(1, turn - 49), to: turn })` → 取 `minAlive`，删早于 `minAlive` 的日志 |
| `onTurnSettled` | 回填 `text`（`dropAbove: false`） |

清理：`commitTurnLog(gameId, turn, patch, { dropAbove = true })` 写某轮时默认删除 `turns` 中所有 `Number(k) >= turn` 的键；`LOG_LIMIT = 8 MiB` 超限从最旧楼层删起。

导出 `wbmon/log/export`：`getHistory` 每批 ≤50 轮补正文 → `buildLogMarkdown` → 前端 Blob 下载 Markdown；显示楼层 = `turn - 1`。

### 4.8 面板快照（`wbmon/snapshot`）

返回字段包括：`turn`、`turns`、`theory`（条目对照）、`contextCounts`、`injected`、`tools`、`diag`、`injectedTok`、`constantWorldbookTok`、`cardEmbeddedCount` / `standaloneCount` / `tempCount`、`cardBookError` 等。

#### 当前轮与历史块的分离

- `messages` 为所选 turn 的前景请求消息（无 source 元数据也能用 role 判断）。
- 当前轮官方世界书快照：取最后一条 `role === 'user'` 消息里`<lorebook_activated>` 到`</lorebook_activated>` 的内容 → `officialTitles = titlesIn(currentBlock)`。
- 历史绿灯缓存块：取该最后 user 消息之前的每条 `role === 'user'` 消息，凡含 `<lorebook_activated>` 就解析标题 → `historyCacheTitleSet`。
- 插件补送动态段落：从`wbLog[gameId].turns[turn].plugin.items`取该轮补送标题集合（没有则回退到同 turn 的 `lastSent.items`）；只在最后一条 user 文本里用 `splitInjectedSections` 认 `[标题] 正文` 段。

#### 在上下文三状态

每行条目输出 `contextKind` / `inCache` / `servedByPlugin` 等：

- `constant`（蓝灯常驻）：`constant === true && enabled !== false`
- `cache`（绿灯缓存）：标题出现在 `historyCacheTitleSet`，或是当前轮 DSHT 官方送入的静态绿灯（`officialTitles` / `inOutput` 且不是动态求值条目）
- `plugin`（非缓存绿灯（补送））：`servedByPlugin` 为真（来自该轮插件补送段）
- `noncache`（非缓存绿灯）：当前轮官方送入但属于动态求值条目（无法缓存）；判定综合：
  - `isForeignTitle`（`设定·` 开头的临时条目）
  - 召回日志 `log.entries` 中 `reason` 以 `dynamic` 开头的标题
  - `isDynamicGreenEntry(entry)`：内容含 EJS（`<%` / `%>`）、残留模板宏（`{{` / `}}`）、`@@` 预处理 / `[GENERATE:]` / `[RENDER:]` / `[InitialVariables]` / `[Preprocessing]` / `@INJECT`、`[initvar]` / `[initialvariables]` / `[mvu_update]` / `[mvu_code]` 标签、`<script>` 或 js/ts/ejs 代码块，或 `gateControlled === true`
- `none`（不在上下文）：以上都不成立

`contextCounts = { constant, cache, noncache, plugin, none }` 用于顶部统计。

其它快照规则：

- 过滤集合 `FILTERS` 中 `'all'` 不存入 active 集合，只由子项 `every` 推导；默认勾选除 `constant` 与 `all` 外的全部
- 所有量值以 token 计（`estimateTokens`：ASCII 4 字 = 1，其它 0.6/字）
- 面板标签：`蓝灯常驻` / `绿灯缓存` / `非缓存绿灯` / `非缓存绿灯（补送）` / `不在上下文`；不再显示冷却状态
- `injected` 包含 `officialTitles`（当前轮官方标题）、`dynamicTitles`（插件补送标题）、`sections`（当前轮官方块拆分 + 插件补送段拆分）、`dupes`（插件补送与官方重复检测）、`dropped` / `capacity` / `sentCount` / `usedTok` / `budget`（取自该轮 `wbLog.plugin`，旧记录回退同 turn 的 `lastPacked`）
- 术语统一用 **DSH Tavern** 或 **DSHT**，文档与界面不写含义模糊的本地代称

---

## 5. 关键常量

| 名称 | 值 | 说明 |
|---|---|---|
| `SECTIONS` | 20 | turnSection 段数 |
| `CHUNK` | 7800 字 | 每段正文上限 |
| `PERSIST_DEFAULTS` | `{ enabled: true, scanDepth: 2, budget: 35000 }` | 插件默认设置 |
| `BUDGET_MAX` | 60000 | 插件补送预算上限 |
| `HOST_PICK` | 5 | DSHT 每轮绿灯直注上限 |
| `HOST_BUDGET` | 8192 | DSHT 世界书 token 预算 |
| `HOST_DEFAULT_DEPTH` | 2 | DSHT 扫描缺省深度 |
| `LOG_LIMIT` | 8 MiB | wbLog 上限 |
| `BM25_K1 / BM25_B` | 1.5 / 0.75 | BM25 参数 |
| `estimateTokens` | ASCII 1/4，其它 0.6/字 | token 估算 |

（行号随改动漂移，以搜索常量为准）

---

## 6. DSH Tavern 侧事实（改前必查源码/当前 wiki）

| 事实 | 位置 |
|---|---|
| 世界书扫描跳过开场白 greeting | `domain/worldbook-activation.js`（`worldbookScanMessages` 里 `filter(message => !message.greeting)`） |
| 非常驻条目 channel 固定按 `tail` / 分类按 `auto` | `domain/worldbook-activation.js`、`domain/worldbook-entry-classification.js` |
| `MAX_ENTRIES = 5` | `domain/worldbook-auto-injection.js` |
| `priorityOrder` 同分按 `order` 降序 | `plugin-api.js` 与DSH Tavern 世界书排序实现中的 `priorityOrder` |
| 自动注入只持久化 `automaticEntries` + `worldbookReadEntries` | `domain/turn-orchestration.js:1126-1142` |
| `automaticEntries` 只来自自动召回 `autoOutputs` | `domain/foreground-worldbook.js:308-317` |
| `getPlayMaterial.worldbookEntries` 是精简投影（无 scanDepth；channel 规范化为 prefix/tail） | `host/plugin-api-bridge.js` 的 `readPlayMaterial`；`domain/worldbook-resource.js` 的 `entryProjection` |
| `turnContext` 的 context | `plugin-api.js` 的 `turnContext`（`{ gameId, turn, input }`） |
| `getHistory` 单次 ≤50 轮 | `domain/plugin-turns.js`（`MAX_HISTORY_TURNS = 50`） |
| `plugin-data` 上限 256 MiB | `domain/plugin-data-store.js` |

> 世界书门控、召回策略、候选复用等 DSHT 新接口只能改“选谁/怎么注入”，不能解除 DSHT 自己的 5 条上限与 8192 预算，也不能替代 `turnSection` 补送（量级差一个数量级）。改动前先核对当前上游 wiki。

---

## 7. 踩过的坑（改前必读）

1. **`persistCache` 是整体替换写入的**。任何挂在它上面的自定义字段会被冲掉 → 去重集合与装箱结果必须独立变量或由返回值直接携带。
2. **`getHistory` 的 turn 1 是开场白**。模拟 DSHT 扫描窗口必须剔除它；历史正文常带附加内容，要用前缀 120 字比对。
3. **去重深度基准是 `HOST_DEFAULT_DEPTH = 2`**，不是插件设置值。
4. **切片顺序**：`filter(v => v !== '')` 在 `slice(-depth)` **之前**。
5. **界面「深度」= 注入位置（`extensions.depth`）**；**「扫描消息数」= `extensions.scan_depth`**，两个字段极易混淆。
6. **面板 `'all'` 不是集合成员**，只由子项推导；默认不勾选 `constant`。
7. **`packed` 独立缓存**，否则 20 个 turnSection 段各重算装箱。
8. **`getHistory` 每次最多 50 轮**，导出补正文要分批。
9. **`savePluginData` 是整包写入**，要保留其它字段必须展开旧数据。
10. **`getPlayMaterial().worldbookEntries.channel` 不是 `auto`**：DSHT 世界书投影会把旧 `auto`/空值变成 `prefix`/`tail`；非常驻条目忽略 channel，插件绝不能据此过滤绿灯（曾导致实机补送全空）。
11. **实际 `model-requests` 日志会剥掉 `message.source`**：残留缓存检测不能只认 `source.form === 'turn-worldbook-entries' / 'worldbook-snapshot'`，source 缺失时要按 `role === 'user'` 且正文含 `<lorebook_activated>` 解析。
12. **DSHT 优先级同分按 `order` 降序**，不是升序；host BM25 语料只含绿灯条目、预算成本按完整`【世界书 · 标题】+正文`计算。照抄旧升序/全池/简化成本会导致 `hostPickSet` 与实际相反，出现重复和漏补。
13. **`openingText` 不能回退原始 `first_mes`**：某些卡 `first_mes` 含 initvar 状态 JSON，会把所有角色名误判成开场白命中。优先用 `getHistory` turn 1 的实际开场白文本。
14. **旧版“冷却期全量补送”与“卡内缺失条目兜底”已移除**：现在只补开场白命中 + DSHT 命中的超限漏选，且插件补送不缓存。

---

## 8. 发布流程

1. 改 `index.mjs` / `client.js` 后必须**完整重启 DSH Tavern**才生效（Electron 没有浏览器刷新；client 也没有可靠的热更新，统一按完整重启处理）。
2. 发布前确认：
   - 升 `package.json` 的 `version`（功能级升次版本，修复升修订），与代码进同一个 commit
   - 复制 `index.mjs` / `client.js` / `matcher.mjs` / `package.json` 到发布仓库
   - 同步更新 `README.md`（功能、设置项、上下文分类、已知限制、代价段落）与 `DESIGN.md`
3. Git：
   - `git add -A` → `commit`（标题带 `feat/fix(版本号)`）→ `push origin main`
   - `git tag -a v<版本> -m "<版本>"` → `git push origin v<版本>`
   - 在 GitHub Releases 新建对应版本，正文可直接粘贴更新摘要
   - commit message 用无 BOM 的 UTF-8 文件传给 `git commit -F`
4. 含中文的批量改动建议用 Node 脚本写文件；修改 CRLF 文件时注意保持行尾。

---

## 9. 许可与说明

MIT，见 `LICENSE`。本插件只通过公开插件接口工作，不修改 DSH Tavern 安装目录或人物卡文件。
