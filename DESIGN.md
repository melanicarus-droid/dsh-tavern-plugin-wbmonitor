# 世界书中枢（tavern-plugin-wbmonitor）设计文档

给接手调整本插件的 Agent。读完后你应该能判断：要改的东西碰哪块、受什么约束、去哪查 DSHT 的事实、哪里已经踩过坑。

- 当前版本：0.4.0
- 开发目录：`C:\Users\gongf\.dsh\profile-data\tavern\data\plugins\tavern-plugin-wbmonitor\`
- 发布仓库：`C:\Users\gongf\dsh-tavern-plugin-wbmonitor\`
- 运行环境：DSH Tavern 3.7（Electron 桌面端，**没有浏览器刷新，改代码必须重启 DSH**）

---

## 1. 文件与模块

| 文件 | 作用 |
|---|---|
| `index.mjs` | 后端：召回监视（snapshot RPC）、补充命中（turnSection 注入）、召回日志（导出）、BM25 与触发词判定在内部也有一份 |
| `client.js` | 面板 UI（React `h(...)` 风格，非 JSX） |
| `matcher.mjs` | 触发词判定 `matchesEntry` / `evaluateEntry` + `bm25Document`，语义对齐 DSHT 的 `worldbook-activation.js` |
| `package.json` | 插件清单，`version` 是发布版本 |
| `README.md` | 面向使用者 |
| `DESIGN.md` | 本文件 |

面板入口在 `client.js` 的 `Panel` 组件；`callHost('wbmon/xxx', ...)` 调后端 `ctx.tavern.handle(...)`。

---

## 2. 设计理念（先读，决定你能改什么）

1. **补的是漏掉的，不抢食。**
   监视 DSHT 世界书召回；对「关键词命中、但没被 DSHT 送进上下文」的绿灯（非常驻）条目，补进本轮上下文。

2. **不碰 DSHT 自己的闸门。**
   DSHT 的 `MAX_ENTRIES = 5`、`tokenBudget = 8192`、`COOLDOWN_ROUNDS = 10` 原样保留。插件只补它没送的。

3. **只复刻规则，不做近似。**
   命中判定、得分、去重必须与 DSHT 同一把尺。任何「看起来差不多」的近似都会在边界翻车（见 §7）。

4. **整条原子，不切残片。**
   预算或段落容量放不下就整条跳过，继续看后面更小的条目；绝不把一条切成不完整的几片（长条目本身允许按 7800 字整段切片，但那是完整装载）。

5. **观测与补送分离。**
   召回监视常驻可用；补送可以单独关掉（`enabled: false` → 不产生任何 section）。

6. **一切以可验证为准。**
   面板数字、导出日志必须与 `model-requests` 里的实际请求对得上——这是判断「改对了没有」的唯一标准。禁止用「正文内容」反推是否生效。

---

## 3. 架构总览

### 3.1 数据来源（全部走公开接口，不读 Tavern 数据目录、不碰人物卡文件）

| 接口 | 拿到什么 |
|---|---|
| `ctx.tavern.getPlayMaterial({ gameId })` | `worldbookEntries`（**精简投影**，没有 scanDepth）、卡、场景等 |
| `ctx.tavern.readWorldbook({ card })` | 卡内嵌世界书，条目带 `extensions.scan_depth`（用来建 `depthByTitle`） |
| `ctx.tavern.readWorldbookRecall({ gameId, turn })` | `log.outputs`（DSHT 实际注入的条目）、`availableTurns`、`log.entries` |
| `ctx.tavern.readModelRequests({ gameId, turn })` | 请求原文 → 面板解析注入段 / 工具检索 |
| `ctx.tavern.getHistory({ gameId, from, to })` | `[{ turn, text }]`，**每次最多 50 轮**（`MAX_HISTORY_TURNS`） |
| `ctx.tavern.onTurnSettled(handler)` | 本轮完成时的 `{ gameId, turn, text, textVersion, ... }` |
| `ctx.tavern.readPluginData()` / `savePluginData({ data })` | 插件数据（全插件一个 JSON，上限 256 MiB） |

### 3.2 三条写入路径

```
turnSection × 20（wbpersist1..20）
   └─ 每轮请求前：getShards(context) → 计算一次 → 返回 sections[i]
        ├─ 写本轮日志（input / keywords / plugin 注入清单）
        ├─ 补上一轮的 DSHT 注入清单
        └─ 压缩检测：删历史里已不存在的楼层日志

onTurnSettled
   └─ 本轮正文回填进日志（text / textAt）

wbmon/snapshot（面板）
   └─ 读 recall / model-requests / plugin-data → 拼出面板数据
wbmon/turns         → 可选轮次
wbmon/log/export    → 生成 Markdown 给前端 Blob 下载
```

### 3.3 缓存（重要，改这块前先看 §7 的坑 1）

```js
let persistCache = { key: '', promise: null, ranked: null }   // computePersist 的结果对象
let packedCache  = { key: '', value: null }                    // 装箱结果
const keyOf = (gameId, turn) => String(gameId) + '|' + String(Number(turn) || 0)
```

- 缓存键统一走 `keyOf`（turn 缺失时不能一边算 0 一边算空串）
- **去重集合不经过缓存**：`computePersist` 返回 `{ items, hostPickSet, logBase }`，`getShards` 直接读
- `packedCache` 单独存，否则 20 个 turnSection 段会各自重算一遍装箱

---

## 4. 机制详解

### 4.1 设置与持久化

```js
PERSIST_DEFAULTS = { enabled: true, scanDepth: 2, budget: 35000 }
BUDGET_MAX = 60000
```

- `scanDepth`：0–20，默认 **2**（与 DSHT 世界书默认一致）。0 = 不扫
- `budget`：0–60000，**0 是硬闸门**（一条都不补），不是「不限」
- `sanitizePersist` 做范围截断与旧字段迁移（`scanRounds ×2 → scanDepth`）

### 4.2 命中判定（逐条 scanDepth）

```
scanWindow = [开场白, '', 助手正文, '', 助手正文, '', …, 本轮输入]
              空串 = 历史上的玩家输入占位（getHistory 只给助手正文）
```

- `defaultDepth = cfg.scanDepth`（设置值）
- 每条命中深度：**条目自己的 `extensions.scan_depth` 优先**（来自卡内嵌世界书 `readWorldbook` 建的 `depthByTitle` 映射），没有才用 `defaultDepth`
- 切片：`scanWindow.filter(v => v !== '').slice(-depth).join('\n')`
  **必须先 filter 空串再 slice**，否则空占位白占深度名额
- 判定：`evaluateEntry(entry, scanFor(entry))` → `{ matched, primary, secondary }`；`primary` 就是「该条目被哪几个词命中」，供日志聚合

### 4.3 得分（BM25，统一一把尺）

```
scoreText = scanWindow.filter(v => v !== '').slice(-defaultDepth).join('\n')   ← 统一用设置深度
corpus    = buildBm25Index(eligible.map(e => e.bm25))
scores    = bm25Scores(new Set(tokenizeBigram(scoreText)), corpus)
排序：score 降序；同分按条目 order 升序
```

- 得分**只用于排序与面板显示**，不参与「送不送」的判断（命中即候选）
- `BM25_K1 = 1.5`、`BM25_B = 0.75`、`BM25_TF_SCALE = 4096`，`BM25_RE = /[a-z0-9_]+|[\u3400-\u9fff]+/g`，与 DSHT `lib/domain/bm25.js` 同算法
- `bm25Document(entry, title, content)` = 标题 + 主/次触发词 + 正文

### 4.4 去重：复算「DSHT 本轮会送谁」

```
HOST_PICK = 5
HOST_BUDGET = 8192
HOST_DEFAULT_DEPTH = 2        ← DSHT 的缺省，不是插件的设置值
```

在 `computePersist` 里内联一段 IIFE：

1. **hostWindow**：`[...hostHistory, inputText]`，**不含开场白**
   - `getHistory` 返回的 turn 1 就是 greeting，**必须剔除**
   - 剔除用**前缀比对**：`openingHead = opening.trim().slice(0, 120)`，`body.trim().startsWith(openingHead)` → 跳过
     （历史正文常带 `<mvu-status/>` 等附加，逐字相等比不出来）
2. **hostDepthOf**：条目 `scan_depth` 优先（来自卡内嵌书），缺省 `HOST_DEFAULT_DEPTH = 2`
3. **hostHit** = pool 里 `constant !== true` 且 `matchesEntry(entry, hostTextOf(hostDepthOf(entry)))`
4. **hostScores** 只在 `hostHit.length > 1` 时算（单条命中时 query 为空、得 0 分）
5. 按分取前 5，累计 `estimateTokens(title) + estimateTokens(content) + 2` 不超过 8192 → `hostPickSet`（`keyTitle` 归一化）
6. `getShards` 里 `rest = list.filter(item => !hostSet.has(keyTitle(item.title)))`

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

### 4.6 turnSection 输出

```js
for (let i = 0; i < 20; i++) ctx.tavern.turnSection({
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
- context = `{ gameId, turn, input }`（`plugin-api.js:2199-2220`）

### 4.7 召回日志 `wbLog`

**存储**：`plugin-data` 的 `wbLog[gameId].turns[turn]`

```js
{
  turn,
  input,        // cleanPlayerInput 后的玩家输入
  keywords: [{ key, entries: [title…] }],   // 关键词 → 被它命中的条目
  plugin: { count, tokens, items: [{ title, tok, score }] },
  dsht:   { count, tokens, items: [{ title, tok, score }] },   // 延迟补写
  text,         // 本轮正文（onTurnSettled 写入）
  at, textAt,
}
```

**写入点**：

| 时机 | 写什么 |
|---|---|
| `getShards`（turnSection 期间） | input / keywords / plugin 注入清单，**并删 `turn >= 当前 turn` 的旧记录** |
| 同上，当 `turn >= 2` | 用 `readWorldbookRecall({ turn: turn - 1 })` 的 `log.outputs` 补上一轮的 `dsht`（本轮召回日志要到请求发出才落盘） |
| 同上 | 压缩检测：`getHistory({ from: max(1, turn - 49), to: turn })` → 取 `minAlive`，删 `< minAlive` 的楼层日志 |
| `onTurnSettled` | 回填 `text`（`dropAbove: false`，不触发覆盖） |

**清理规则**：`commitTurnLog(gameId, turn, patch, { dropAbove = true })`

- `dropAbove: true` → 删 `turns` 里所有 `Number(k) >= turn` 的键（回退/重新生成不留残档）
- `LOG_LIMIT = 8 * 1024 * 1024`：JSON 超限 → 从最旧楼层开始删，直到放得下

**导出** `wbmon/log/export`：

- `getHistory` 分批（每次 ≤50 轮）补齐正文（开场白等）
- `buildLogMarkdown({ gameId, cardName, turns, textByTurn })`
- 楼层号：`显示楼层 = turn - 1`（turn 1 = 开场白 = 0 楼）
- 开场白（turn 1）永远不在 `turns` 里（不经过 turnSection），靠 `textByTurn.get(1)` 补进 `keySet`
- 前端：`exportLog()` → `Blob` → `a.download` 下载 `.md`

### 4.8 面板（snapshot）

`wbmon/snapshot` 返回：`entries（条目对照）`、`injected（实际注入段）`、`tools（工具检索）`、`turn`、`turns`、`diag` 等。

- 筛选器 `FILTERS`：`'all'` **不入集合**（只是「全选」按钮的开关态）；默认勾选除 `'constant'` 与 `'all'` 外的全部
- 所有量值以 token 计（`estimateTokens`：ASCII 4 字 = 1，其它 0.6/字）
- 术语统一用 **DSHT**（不写「宿主」）

---

## 5. 关键常量

| 名称 | 值 | 位置 |
|---|---|---|
| `SECTIONS` | 20 | index.mjs:732 |
| `CHUNK` | 7800 字 | :733 |
| `PERSIST_DEFAULTS` | `{ enabled: true, scanDepth: 2, budget: 35000 }` | :413 |
| `BUDGET_MAX` | 60000 | :414 |
| `HOST_PICK` | 5 | :803 |
| `HOST_BUDGET` | 8192 | :804 |
| `HOST_DEFAULT_DEPTH` | 2 | :606 |
| `LOG_LIMIT` | 8 MiB | :383 |
| `BM25_K1 / BM25_B` | 1.5 / 0.75 | :134 |
| `estimateTokens` | ASCII 1/4，其它 0.6/字 | :26 |

（行号随改动漂移，以搜索常量为准）

---

## 6. DSHT 侧事实（改前必查源码）

| 事实 | 位置 |
|---|---|
| 世界书扫描跳过开场白 | `domain/worldbook-activation.js:190-192`（`filter(m => !m.greeting)`） |
| 逐条 scanDepth | `worldbook-activation.js:284-288` |
| `MAX_ENTRIES = 5`、`COOLDOWN_ROUNDS = 10` | `domain/worldbook-auto-injection.js` |
| 世界书级 `scanDepth: book.scan_depth ?? 2` | `worldbook-resource.js:139` |
| 界面「深度」= 注入位置（`extensions.depth`） | `worldbook-resource.js:79` |
| 界面「扫描消息数」= 关键词扫描（`extensions.scan_depth`） | `worldbook-resource.js:83` |
| `turnContext` 的 context | `plugin-api.js:2199-2220`（`{ gameId, turn, input }`） |
| `onTurnSettled` 载荷 | `plugin-api.js:2260-2270` + `snapshotOf` 415-423 |
| `getHistory` 返回 `[{ turn, text }]`，单次 ≤50 轮 | `domain/plugin-turns.js:132-172`，`MAX_HISTORY_TURNS = 50` |
| plugin-data 上限 256 MiB | `domain/plugin-data-store.js:6` |

### 6.1 v3.7 新接口（**目前未使用**，供参考）

**世界书门控钩子** `ctx.tavern.registerWorldbookGate(fn)`（`plugin-api.js:2209`）：

```js
ctx.tavern.registerWorldbookGate(async ({ gameId, chat, card, stage, statData, entries }) => {
  // stage: 'foreground' | 'settlement'
  return { '条目 uid / sourceUid / ref / 标题': true,
           '另一条': { enabled: false, content: '…', constant: true, primaryKeys: ['x'] } }
})
```

- 覆盖字段：`enabled` / `content` / `constant` / `primaryKeys`（`domain/worldbook-gate.js:52-91`）
- `[mvu_code]` 条目不可覆盖（`:61`）；`[mvu_update]` 只在 `settlement` 生效（`:192`）
- 覆盖后条目带 `gateControlled: true`，游戏内世界书查看器显示门控实时状态
- 调用点：`domain/play-world-book.js:228-240`（`applyGates`）、`:250`（结算规则）

**世界书召回策略** `ctx.tavern.worldbookStrategy({ name, label, description, enabled, select })`（`presets/.../references/plugin-api.md:163-183`）：

```js
select({ gameId, purpose, userText, history, scanText, entries }) {
  // entries: ref / sourceUid / title / content / primaryKeys / secondaryKeys /
  //          order / position / depth / role / coolingDown
  return ['ref1', 'ref2']   // 按想要的顺序
}
```

- **只有一个策略启用时**才调用它；多个同时启用 / 抛错 / 超时（5s）→ 退回内置策略
- 选择后交给 Tavern 执行：注入、去重、5 条上限、8192 token 预算、10 回合冷却

**候选复用** `ctx.tavern.generateCandidates({ gameId, guidance, count, transient, signal })`（`plugin-api.js:1835-1859`）

- `count` 夹到 1–6，`guidance` ≤ 20000 字

**gameModeHandoff**（`plugin-api.js:797-825`）/ **流式行内媒体锚点**（plugin-api.js 里未找到导出函数名）

> 注意：门控与策略都**不能解除** DSHT 自己的 5 条 / 8192 / 冷却，**不能替代**当前的 turnSection 补送（20 段 ≈ 93,600 token）。

---

## 7. 踩过的坑（改前必读）

1. **`persistCache` 是整体替换写入的**（`persistCache = { key, promise, ranked }`）。任何挂在它上面的自定义字段会被冲掉 → 去重集合与装箱结果都必须独立变量或由返回值直接携带。历史教训：`hostPickedCache` 放 `persistCache` 上，去重从来没生效过。
2. **`getHistory` 的 turn 1 就是开场白**。模拟 DSHT 的扫描窗口必须剔除它；且历史正文常带 `<mvu-status/>` 等附加，**逐字比对会漏**，要用前缀 120 字比对。
3. **去重的深度基准是 `HOST_DEFAULT_DEPTH = 2`**，不是插件的设置值。用设置值（4）时 cos库 被判定「不会送」，又被补了一遍 → 重复注入。
4. **切片顺序**：`filter(v => v !== '')` 在 `slice(-depth)` **之前**，否则空占位白占深度名额（深度 3 只扫到 2 段）。
5. **界面「深度」= 注入位置（`extensions.depth`）**；**「扫描消息数」= `extensions.scan_depth`**。两个字段极易混淆。
6. **面板 `'all'` 既是过滤条件又是集合元素** → 默认勾选含 `all` 时筛选失效。现在 `'all'` 不入集合，由子项 `every` 推导。
7. **`packed` 曾被整体替换冲掉** → 20 个 turnSection 段重算装箱。现在 `packedCache` 独立。
8. **`getHistory` 每次最多 50 轮** → 导出补正文要分批 `for (let at = 1; at <= maxTurn; at += 50)`。
9. **`savePluginData` 是整包写入**（`{ ...data, wbLog }` 才能保留 lastSent/lastPacked）；与别人并发写会互相覆盖。
10. **`[mvu_code]` 条目不可门控**（v3.7）；`[mvu_update]` 只在 settlement 生效。

---

## 8. 参考方向（木可尚未定，动手前先问）

| 方向 | 做法 | 代价/限制 |
|---|---|---|
| A. 门控做条件条目 | `registerWorldbookGate` 读 `statData`（MVU 变量）/ `chat` 历史 → `enabled` / `content` / `constant` / `primaryKeys` | 受 DSHT 5 条 / 8192 / 冷却；`[mvu_code]` 不可控 |
| B. 策略接管排序 | `worldbookStrategy.select` 返回排好序的 `ref` 列表 | 只改「选谁+顺序」，上限/预算/冷却仍是 DSHT 的；只有**唯一**启用的策略才生效 |
| C. 候选复用 | `generateCandidates` 让 DSHT 的候选管线替插件生成「下一步行动」 | 与世界书无直接关系 |
| D. 门控 + 策略叠加 | 门控按变量开关条目，策略从剩下的条目里挑 | 同上两条限制叠加 |

**不要做的事**：用门控/策略去替代 turnSection 补送（量级差一个数量级）。

---

## 9. 改动须知（流程与约束）

1. **改 `index.mjs` / `client.js` 后必须重启 DSH** 才生效（Electron 无刷新）；client 热更新只在特定情况下可用，稳妥起见一律重启。
2. **发布流程**（木可确认「改完了」才发布）：
   - ① 升 `package.json` 的 `version`（功能级升次版本，修复升修订），与代码进同一个 commit
   - ② 复制 `index.mjs` / `client.js` / `matcher.mjs` / `package.json` 到发布仓库
   - ③ 同步更新 `README.md`（设置项、已知限制、代价段落）
   - ④ `git add -A` → `commit`（标题带 `feat/fix(版本号)`）→ `push origin main`
   - ⑤ `git tag -a v<版本> -m "<版本>"` → `git push origin v<版本>`
   - ⑥ 直接贴 Release 新建网址 `https://github.com/melanicarus-droid/dsh-tavern-plugin-wbmonitor/releases/new?tag=v<版本>` + 可粘贴的正文
   - commit message 用 `[IO.File]::WriteAllText($path, $msg, [Text.UTF8Encoding]::new($false))` 写临时文件再 `git commit -F`，**避免 BOM 混进标题**
3. **PowerShell 传中文会写坏** → 含中文的改动一律用 Node 脚本（`Set-Content -Encoding UTF8` 写 .mjs 再 `& $exe $s`）或 `edit` 工具。
4. **文件是 CRLF**。用 Node 做多行字符串匹配时要带 `\r\n`。
5. **验证方式**：看 `model-requests` 的注入段名单 + `plugin-data` 的 `lastSent/lastPacked/wbLog`；**不要**用正文内容反推。
6. **不要**改 `tavern-settings.json` 的 `promptOverrides`（广播/破限层是木可私有的）。
7. **术语**：用户界面与文档统一写 **DSHT**，不写「宿主」。
8. **发布仓库保持公开**。

---

## 10. 已知限制

- 补送走 `turnSection`（20 段 × 7,800 字 ≈ 93,600 token）；不走 `worldbookSource`（后者单条 4000 字 / 整段 8000 字会被 `slice` 截断）。
- 面板读卡内世界书走 `readWorldbook`（不读文件）；卡改动后面板立即可见，但本局实际召回仍受开局快照约束。
- 只做「关键词命中」的补送，不做语义检索。
- 补送命中窗口包含**开场白**（比 DSHT 宽——DSHT 会跳过开场白）。因此新开局阶段命中数会明显多于 DSHT 自身（实测一轮 27 条 / 26,106 token 全部来自开场白的 6,609 字）。这是刻意保留的，**若要收窄，改动点在 `scanWindow` 的构造**（§4.2）。
- `matcher.mjs` 是独立实现，DSHT 改判定规则时需同步检查（对齐过 164 组用例）。
- DSHT 侧只对卡内嵌世界书读得到 `scan_depth`；独立世界书的 scanDepth 读不到，以设置值为准。
