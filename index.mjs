// 世界书监控插件 · 宿主侧
// 数据全部来自官方接口：getPlayMaterial / readWorldbookRecall / readModelRequests / getHistory
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { matchesEntry, primaryKeysOf, secondaryKeysOf, bm25Document } from './matcher.mjs'
import { dirname, join, resolve } from 'node:path'
export const name = 'tavern-plugin-wbmonitor'
export const inject = ['tavern']

const norm = v => String(v ?? '').normalize('NFKC').trim().toLowerCase()
// 标题比对用的键：去空白 + NFKC，供补送与面板共用
const keyTitle = v => String(v || '').normalize('NFKC').replace(/\s+/g, '')

// ── 直接读文件：卡内嵌世界书与独立世界书都在数据根下，不必绕接口 ──────────
const DATA_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

function readJsonSafe(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

// 卡内嵌世界书：优先用会话的卡路径，退化到卡名；两者都试 cards/ 与 resources/cards/
function loadCardBookEntries(cardPath, cardName) {
  const list = []
  const push = x => { if (x && !list.includes(x)) list.push(x) }
  const p = String(cardPath || '').trim()
  if (p) {
    if (/^[A-Za-z]:[\\\\/]/.test(p) || p.startsWith('/')) push(p)
    else if (p.startsWith('cards/')) push(join(DATA_ROOT, 'resources', p))
    else push(join(DATA_ROOT, 'resources', 'cards', p))
    if (!p.endsWith('.json')) push(join(DATA_ROOT, 'resources', 'cards', p + '.json'))
  }
  const title = String(cardName || '').trim()
  if (title) push(join(DATA_ROOT, 'resources', 'cards', title + '.json'))
  for (const file of list) {
    const doc = readJsonSafe(file)
    if (!doc) continue
    const raw = doc.raw || doc
    const entries = raw?.data?.character_book?.entries || raw?.character_book?.entries || []
    if (entries.length) return { entries, file }
  }
  return { entries: [], file: '' }
}
function textOf(message) {
  const c = message?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.filter(b => b && b.type === 'text').map(b => String(b.text || '')).join('')
  return ''
}

function sliceBetween(text, open, close) {
  const a = text.indexOf(open)
  if (a < 0) return ''
  const b = text.indexOf(close, a + open.length)
  return b < 0 ? text.slice(a + open.length) : text.slice(a + open.length, b)
}

function titlesIn(block) {
  const out = []
  for (const seg of String(block || '').split(/\n{2,}/)) {
    const line = (seg.trim().split('\n')[0] || '').trim()
    const m = /^【(?:世界书 · )?([^】]{1,80})】/.exec(line)
    if (m) out.push(m[1].trim())
  }
  return out
}

// 玩家消息里夹着注入段、写作规则与思考协议，只留真正说出口的输入
function cleanPlayerInput(text) {
  let t = String(text || '')
  const inner = /<dreamer_input>([\s\S]*?)<\/dreamer_input>/.exec(t)
  if (inner) t = inner[1]
  t = t.replace(/<lorebook_activated>[\s\S]*?<\/lorebook_activated>/g, ' ')
  const idx = t.indexOf('台词（')
  if (idx >= 0) t = t.slice(idx)
  t = t.replace(/台词（[^）]*）\s*[:：]?/g, ' ')
  t = t.replace(/本轮我的输入包含以下成分[^。\n]*[。：:]?/g, ' ')
  return t.replace(/\s+/g, ' ').trim().slice(0, 2000)
}

function collectTools(requests) {
  const rows = []
  for (const item of Array.isArray(requests) ? requests : []) {
    const messages = item?.request?.messages
    if (!Array.isArray(messages)) continue
    // 记下每条调用的 callId，结果按 callId 配对；两种形态都要认：
    //  ① DSH 原生：调用是 assistant.content 里 type='tool-call' 的块，结果在 role='tool' 的 toolCallId 上
    //  ② OpenAI 兼容：调用在 message.tool_calls，结果按出现顺序配对
    const byCallId = new Map()
    for (const msg of messages) {
      const blocks = Array.isArray(msg?.content)
        ? msg.content.filter(block => block && (block.type === 'tool-call' || block.type === 'tool_use'))
        : []
      const legacy = Array.isArray(msg?.tool_calls) ? msg.tool_calls : (Array.isArray(msg?.toolCalls) ? msg.toolCalls : [])
      const calls = [
        ...blocks.map(block => ({ id: block.id || block.toolCallId || '', name: block.name || block.toolName || '', args: block.arguments ?? block.input ?? '' })),
        ...legacy.map(call => ({ id: call?.id || '', name: call?.function?.name || call?.name || '', args: call?.function?.arguments ?? call?.arguments ?? '' })),
      ]
      for (const call of calls) {
        if (!call.name) continue
        const row = { turn: item?.turn ?? null, name: String(call.name), args: call.args, result: null }
        if (call.id) byCallId.set(String(call.id), row)
        rows.push(row)
      }
    }
    for (const msg of messages) {
      if (msg?.role !== 'tool') continue
      const id = msg.toolCallId || msg.tool_call_id || msg?.source?.callId
      const row = id ? byCallId.get(String(id)) : null
      if (row && row.result === null) row.result = textOf(msg)
    }
  }
  return rows
    .filter(row => /lorebook|worldbook/i.test(row.name))
    .map(row => ({
      turn: row.turn,
      name: row.name,
      args: String(row.args || '').slice(0, 300),
      bytes: row.result ? row.result.length : 0,
      found: row.result ? !/没有匹配的世界书条目/.test(row.result) : false,
      snippet: row.result ? row.result.slice(0, 200) : '',
      resultText: row.result ? row.result.slice(0, 4000) : '',
    }))
}

const isMvuTitle = title =>
  /^\s*(?:\d+[a-z]?[_\s.-]*)?\[mvu_update\]/i.test(String(title || '')) || /^\s*\[initvar\]/i.test(String(title || ''))

// 其他插件注册进池的条目（NA 的会话临时世界书以「设定·」开头），其冷却由该插件自管，
// 本插件既不补、也不把它标记成「插件送达」。
const isForeignTitle = title => /^\s*设定·/.test(String(title || ''))

// —— BM25 复刻（与宿主 lib/domain/bm25.js 同算法：中文单字+双字滑窗，K1=1.5，B=0.75）——
const BM25_K1 = 1.5, BM25_B = 0.75, BM25_TF_SCALE = 4096
const BM25_RE = /[a-z0-9_]+|[\u3400-\u9fff]+/g

function tokenizeBigram(text) {
  const normalized = String(text ?? '').toLowerCase()
  const tokens = []
  BM25_RE.lastIndex = 0
  let match
  while ((match = BM25_RE.exec(normalized)) !== null) {
    const part = match[0]
    if (!part) continue
    if (part.charCodeAt(0) >= 0x3400) {
      const len = part.length
      for (let i = 0; i < len; i++) tokens.push(part[i])
      for (let i = 0; i < len - 1; i++) tokens.push(part.slice(i, i + 2))
    } else tokens.push(part)
  }
  return tokens
}

function buildBm25Index(documents) {
  const index = new Map()
  const docLengths = new Int32Array(documents.length)
  let totalTokens = 0
  for (let docIdx = 0; docIdx < documents.length; docIdx++) {
    const normalized = String(documents[docIdx] ?? '').toLowerCase()
    const tf = new Map()
    let docLen = 0
    BM25_RE.lastIndex = 0
    let match
    while ((match = BM25_RE.exec(normalized)) !== null) {
      const part = match[0]
      if (!part) continue
      if (part.charCodeAt(0) >= 0x3400) {
        const len = part.length
        for (let i = 0; i < len; i++) { const ch = part[i]; tf.set(ch, (tf.get(ch) || 0) + 1); docLen++ }
        for (let i = 0; i < len - 1; i++) { const bg = part.slice(i, i + 2); tf.set(bg, (tf.get(bg) || 0) + 1); docLen++ }
      } else { tf.set(part, (tf.get(part) || 0) + 1); docLen++ }
    }
    docLengths[docIdx] = docLen
    totalTokens += docLen
    for (const [token, count] of tf) {
      let postings = index.get(token)
      if (!postings) { postings = []; index.set(token, postings) }
      postings.push(docIdx * BM25_TF_SCALE + Math.min(count, BM25_TF_SCALE - 1))
    }
  }
  for (const [token, postings] of index) index.set(token, Int32Array.from(postings))
  return { count: documents.length, avgdl: documents.length ? totalTokens / documents.length : 0, index, docLengths }
}

function bm25Scores(queryTokens, corpus) {
  const scores = new Float64Array(corpus.count)
  for (const token of queryTokens) {
    const postings = corpus.index.get(token)
    if (!postings) continue
    const df = postings.length
    const idf = Math.log(1 + (corpus.count - df + 0.5) / (df + 0.5))
    for (let i = 0; i < postings.length; i++) {
      const packed = postings[i]
      const docIdx = Math.floor(packed / BM25_TF_SCALE)
      const tf = packed % BM25_TF_SCALE
      const norm = 1 - BM25_B + BM25_B * (corpus.docLengths[docIdx] / Math.max(1, corpus.avgdl))
      scores[docIdx] += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * norm))
    }
  }
  return scores
}

// 把注入段按条目切分。段起点有两种标记：
//  ① 宿主注入的世界书条目：【世界书 · 标题】
//  ② 宿主其它结构化块（如【场景信息（每轮必出）】、标题提醒）——也必须独立成段，
//     否则它们会被并入前一个条目，导致该条目字数虚高。
// 插件（worldbookSource）补送的是「[标题] 正文」。
function splitInjectedSections(block, pluginTitles, constantTitles) {
  const text = String(block || '')
  if (!text) return []
  const marks = []
  for (const m of text.matchAll(/(?:^|\n)【([^】\n]{1,80})】/g)) {
    const raw = String(m[1] || '').trim()
    const isBook = /^世界书[ ·]*/.test(raw)
    marks.push({
      index: m.index + (m[0].startsWith('\n') ? 1 : 0),
      source: 'official',
      kind: isBook ? 'entry' : 'block',
      title: isBook ? raw.replace(/^世界书[ ·]*/, '').trim() : raw,
    })
  }
  const allowed = pluginTitles instanceof Set ? pluginTitles : null
  for (const m of text.matchAll(/(?:^|\n)\[([^\]\n]{1,80})\][ \u3000]/g)) {
    const title = String(m[1] || '').trim()
    // 只认本轮插件真的补送过的标题，避免正文里的方括号被误判成插件条目
    if (allowed && !allowed.has(title.normalize('NFKC').replace(/\s+/g, ''))) continue
    marks.push({ index: m.index + (m[0].startsWith('\n') ? 1 : 0), source: 'plugin', kind: 'entry', title })
  }
  marks.sort((a, b) => a.index - b.index)
  const dedup = marks.filter((m, i) => i === 0 || m.index !== marks[i - 1].index)
  const constant = constantTitles instanceof Set ? constantTitles : new Set()
  return dedup.map((m, i) => {
    const end = i + 1 < dedup.length ? dedup[i + 1].index : text.length
    const body = text.slice(m.index, end).trim()
    const key = String(m.title || '').normalize('NFKC').replace(/\s+/g, '')
    return {
      source: m.source,
      kind: m.kind,
      // 常驻（蓝灯）与宿主结构块都不算「绿灯条目」，面板统计时排除
      constant: m.kind !== 'entry' || constant.has(key),
      title: m.title,
      chars: body.length,
      text: body.slice(0, 1200),
    }
  })
}

function historyText(rows) {
  if (!Array.isArray(rows)) return ''
  return rows
    .map(r => (typeof r === 'string' ? r : (r?.text ?? r?.body ?? r?.content ?? '')))
    .map(v => String(v || ''))
    .join('\n')
}
// 开场白正文（正文 0 楼）。补送判定必须把它算进去：玩家第一轮只说一句话时，
// 开场白里出现的人物、地名也要能触发补送。优先取第 1 轮请求里实际使用的 assistant 首条
// （能正确反映玩家选了哪个备选开场白），取不到时退回卡上的 first_mes。
const openingCache = new Map()
async function openingText(ctx, gameId) {
  if (openingCache.has(gameId)) return openingCache.get(gameId)
  let text = ''
  const reqs = await ctx.tavern.readModelRequests({ gameId, turn: 1 }).catch(() => null)
  const list = Array.isArray(reqs?.requests) ? reqs.requests : []
  const foreground = list.find(item => /foreground|reply|story/i.test(String(item?.scope || '') + ' ' + String(item?.task || ''))) || list[0]
  const messages = Array.isArray(foreground?.request?.messages) ? foreground.request.messages : []
  const first = messages[1]
  if (first && String(first.role || '') === 'assistant') text = textOf(first)
  if (!text) {
    const card = await ctx.tavern.getCard({ gameId }).catch(() => null)
    text = String(card?.first_mes ?? card?.data?.first_mes ?? '')
  }
  openingCache.set(gameId, text)
  return text
}

export function apply(ctx) {
  // ── 补充命中（原 wbpersist，已并入本插件） ──────────────────────────
  const PERSIST_DEFAULTS = { enabled: true, scanDepth: 4, maxEntries: 5 }
  const readPersist = async () => {
    const data = await ctx.tavern.readPluginData().catch(() => null)
    return { ...PERSIST_DEFAULTS, ...(data && typeof data === 'object' ? data : {}) }
  }
  const sanitizePersist = input => {
    const out = {}
    const p = input && typeof input === 'object' ? input : {}
    if (typeof p.enabled === 'boolean') out.enabled = p.enabled
    // 深度按「消息条数」计，与 DSH Tavern 的条目 scanDepth 同单位。旧配置存的是轮数（scanRounds），读入时 ×2 迁移。
    const depthValue = Number.isFinite(Number(p.scanDepth)) ? Number(p.scanDepth) : (Number.isFinite(Number(p.scanRounds)) ? Number(p.scanRounds) * 2 : null)
    if (depthValue !== null) out.scanDepth = Math.max(0, Math.min(20, Math.trunc(depthValue)))
    return out
  }

  ctx.tavern.handle('wbhub/settings', async ({ action, patch } = {}) => {
    const current = await readPersist()
    if (action !== 'set') return current
    const next = { ...current, ...sanitizePersist(patch) }
    await ctx.tavern.savePluginData({ data: next }).catch(() => null)
    return next
  })

  if (typeof ctx.tavern.worldbookSource === 'function') {
    const computePersist = async ({ gameId, turn, input } = {}) => {
        if (!gameId) return []
        const cfg = await readPersist()
        if (!cfg.enabled) return []

        const material = await ctx.tavern.getPlayMaterial({ gameId }).catch(() => null)
        const pool = Array.isArray(material?.worldbookEntries) ? material.worldbookEntries : []
        if (!pool.length) return []

        const inputText = cleanPlayerInput(String(input || ''))
        const round = Number.isFinite(turn) ? Number(turn) : 0
        // 深度按消息条数，开场白与每轮正文一视同仁地参与窗口滚动：
        // 0 楼是开场白，之后每轮占「玩家输入 + 助手正文」两条，本轮输入永远在窗口末尾。
        // getHistory 只拿得到助手正文，所以玩家那条用空串占位——它占额度、不贡献关键词。
        const depth = Math.max(0, Math.min(20, Number(cfg.scanDepth) || 0))
        let scan = ''
        if (depth > 0) {
          // depth = 0 表示一条也不扫（连本轮输入都不扫），补送因此不会触发
          const window = []
          const opening = await openingText(ctx, gameId)
          if (opening) window.push(opening)
          if (depth > 1 && round > 1) {
            const to = round - 1
            const needTurns = Math.max(0, Math.ceil((depth - 1) / 2))
            const from = Math.max(1, round - needTurns)
            if (needTurns > 0 && to >= from) {
              const rows = await ctx.tavern.getHistory({ gameId, from, to }).catch(() => null)
              for (const row of (Array.isArray(rows) ? rows : [])) {
                window.push('')
                window.push(historyText([row]))
              }
            }
          }
          window.push(inputText)
          scan = window.slice(-depth).filter(v => v !== '').join('\n')
        }

        // 去重：主用投影阶段产物 activatedWorldbookTitles（早于本次回调可用）；
        // 召回日志由 model-stream 在请求发出时才落盘，本轮读必为 null，只作兜底。
        const served = new Set()
        for (const t of (material?.activatedWorldbookTitles || [])) {
          const k = norm(t)
          if (k) served.add(k)
        }
        for (const probe of [round, round - 1]) {
          if (!Number.isFinite(probe) || probe < 1) continue
          const recall = await ctx.tavern.readWorldbookRecall({ gameId, turn: probe }).catch(() => null)
          for (const o of (recall?.log?.outputs || [])) {
            const k = norm(o?.title)
            if (k) served.add(k)
          }
        }
        const servedHit = title => {
          const t = norm(title)
          if (!t) return false
          for (const s of served) {
            if (s === t || s.includes(t) || t.includes(s)) return true
          }
          return false
        }

        if (!(cfg.maxEntries > 0)) return []

        // 先筛出「命中 且 官方本轮没送」的条目，再按 BM25 得分降序取前 N
        const eligible = []
        for (const entry of pool) {
          if (entry?.constant === true) continue
          if (entry?.enabled === false) continue
          // 插件自己注册进池的条目（如 NA 的会话临时世界书）由各插件自己管冷却，这里不补
          if (String(entry?.ref || '').startsWith('plugin:')) continue
          const channel = String(entry?.channel || '')
          if (channel && channel !== 'auto') continue
          const title = String(entry?.title ?? entry?.comment ?? entry?.name ?? '')
          if (!title || isMvuTitle(title)) continue
          if (isForeignTitle(title)) continue
          const content = String(entry?.content ?? '')
          if (!content.trim()) continue
          if (servedHit(title)) continue
          if (!matchesEntry(entry, scan)) continue
          eligible.push({ title, content, order: Number(entry?.order ?? entry?.insertionOrder ?? entry?.insertion_order ?? 100), bm25: bm25Document(entry, title, content) })
        }

        // 卡内世界书里、本局池没有的条目（开局快照未同步）官方永远不会召回，这里按同一套规则补上
        try {
          const cardPath = await ctx.tavern.getGameCardId({ gameId }).catch(() => null)
          const cardName = String((await ctx.tavern.getCard({ gameId }).catch(() => null))?.name || '')
          {
            const list = loadCardBookEntries(cardPath, cardName).entries
            const inPool = new Set(pool.map(e => keyTitle(String(e?.title ?? e?.comment ?? e?.name ?? ''))))
            for (const entry of list) {
              const title = String(entry?.title ?? entry?.comment ?? entry?.name ?? '')
              const kt = keyTitle(title)
              if (!kt || inPool.has(kt)) continue
              if (entry?.constant === true || entry?.enabled === false) continue
              if (isMvuTitle(title) || isForeignTitle(title)) continue
              const content = String(entry?.content ?? '')
              if (!content.trim()) continue
              if (servedHit(title)) continue
              if (!matchesEntry(entry, scan)) continue
              eligible.push({ title, content, order: Number(entry?.insertion_order ?? entry?.order ?? 100), bm25: bm25Document(entry, title, content) })
            }
          }
        } catch { /* 读不到卡世界书时按原逻辑走 */ }
        if (!eligible.length) return []
        if (eligible.length === 1) return eligible

          const corpus = buildBm25Index(eligible.map(e => e.bm25))
          const scores = bm25Scores(new Set(tokenizeBigram(scan)), corpus)
          const ranked = eligible
            .map((e, i) => ({ e, score: scores[i] || 0 }))
            // 同分按条目 order 升序：卡若用 order 表达优先级（如「序幕·时间锁」order=2），补送要尊重它
            .sort((a, b) => (b.score - a.score) || ((a.e.order || 100) - (b.e.order || 100)))
          // 记下本轮补送清单与自算得分，供面板显示（宿主日志里没有这些条目的分数）
          await ctx.tavern.savePluginData({
            data: {
              ...cfg,
              lastSent: {
                turn: round,
                at: Date.now(),
                items: ranked.map(x => ({ title: x.e.title, score: Math.round(x.score * 10) / 10 })),
              },
            },
          }).catch(() => null)
          return ranked.map(x => x.e)
    }

    // 四个来源共享一次计算：命中少时只有第一片返回条目，其余返回空、不会产生多余 section
    let persistCache = { key: '', promise: null, ranked: null }
    const getPersist = context => {
      const key = String(context?.gameId || '') + '|' + String(context?.turn || '')
      if (persistCache.ranked && persistCache.key === key) return Promise.resolve(persistCache.ranked)
      if (persistCache.promise && persistCache.key === key) return persistCache.promise
      const promise = computePersist(context).then(list => {
        persistCache = { key, promise: null, ranked: list }
        return list
      })
      persistCache = { key, promise, ranked: null }
      return promise
    }

    // 宿主对单个来源限 20 条，来源数量不限：分片注册，四片合计上限 80 条
    const SHARDS = 4
    for (let i = 0; i < SHARDS; i++) {
      ctx.tavern.worldbookSource({
        name: 'wbpersist' + (i + 1),
        entries: async (context = {}) => {
          if (!context.gameId) return []
          const cfg = await readPersist()
          if (!cfg.enabled) return []
          const list = await getPersist(context)
          const total = Math.min(Math.max(0, Number(cfg.maxEntries) || 0), SHARDS * 20)
          const start = i * 20
          if (start >= total || start >= list.length) return []
          return list.slice(start, Math.min(start + 20, total))
        },
      })
    }
  }
  ctx.tavern.handle('wbmon/snapshot', async (args = {}) => {
    const gameId = args.gameId
    let turn = args.turn
    if (!gameId) throw new Error('缺少 gameId')
    const material = await ctx.tavern.getPlayMaterial({ gameId }).catch(() => null)
    const recall = await ctx.tavern.readWorldbookRecall({ gameId, turn }).catch(() => null)

    // 未指定轮次时回落到最新一轮。recall 日志要等该轮生成完才落盘，而请求日志是生成时就写的，
    // 所以先看 recall 的最新轮，再向下探一格——正在生成的那一轮也就能被看到。
    if (!Number.isFinite(Number(turn)) || Number(turn) <= 0) {
      const at = Array.isArray(recall?.availableTurns) ? recall.availableTurns : []
      let latest = at.length ? Number(at[at.length - 1]) : 0
      const probe = await ctx.tavern.readModelRequests({ gameId, turn: latest + 1 }).catch(() => null)
      if (Array.isArray(probe?.requests) && probe.requests.length) latest += 1
      turn = latest || undefined
    }


    const requests = await ctx.tavern.readModelRequests({ gameId, turn }).catch(() => null)
    const list = Array.isArray(requests?.requests) ? requests.requests : []

    // 注入段只出现在前台正文请求里；后台候选请求没有这一段
    const isForeground = item => /foreground|reply|story/i.test(String(item?.scope || '') + ' ' + String(item?.task || ''))
    let fgItem = null
    let injectedBlock = ''
    for (const item of list) {
      const msgs = Array.isArray(item?.request?.messages) ? item.request.messages : []
      if (!msgs.length) continue
      const block = sliceBetween(msgs.map(textOf).join('\n'), '<lorebook_activated>', '</lorebook_activated>')
      if (block && (!injectedBlock || (isForeground(item) && !isForeground(fgItem)))) {
        injectedBlock = block
        fgItem = item
      }
      if (!fgItem && isForeground(item)) fgItem = item
    }
    const messages = Array.isArray(fgItem?.request?.messages) ? fgItem.request.messages : []
    const systemText = messages.filter(m => m?.role === 'system').map(textOf).join('\n').replace(/\s+/g, '')

    let playerInput = ''
    let lastUserText = ''
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'user') {
        lastUserText = textOf(messages[i])
        playerInput = cleanPlayerInput(lastUserText)
        break
      }
    }
    // 本轮实际发出的正文（去掉所有空白），用来判断某条目正文是否真的进了请求
    const lastUserFlat = lastUserText.replace(/\s+/g, '')
    const injectedTitles = titlesIn(injectedBlock)

    let prevBody = ''
    if (typeof turn === 'number' && turn > 1) {
      const history = await ctx.tavern.getHistory({ gameId, from: turn - 1, to: turn - 1 }).catch(() => null)
      const row = Array.isArray(history) ? history[0] : null
      prevBody = String(row?.text || row?.rawText || '')
    }
    const card = await ctx.tavern.getCard({ gameId }).catch(() => null)
    // 开场白就是正文 0 楼：取请求里实际使用的 assistant（messages[1]），不用卡里的 first_mes
    const openingBody = (() => {
      const first = Array.isArray(messages) ? messages[1] : null
      return first && String(first.role || '') === 'assistant' ? textOf(first) : ''
    })()
    const greeting = openingBody

    const log = recall?.log || null
    const candidates = Array.isArray(log?.entries) ? log.entries : []
    const outputs = Array.isArray(log?.outputs) ? log.outputs : []
    const diagnostics = Array.isArray(log?.diagnostics) ? log.diagnostics : []
    const diagByRef = new Map(diagnostics.map(d => [String(d?.ref || ''), d]))
    const candRefs = new Set(candidates.map(e => String(e?.ref || '')))
    const outRefs = new Set(outputs.map(o => String(o?.ref || '')))
    // 得分：宿主只在命中的条目上给出 BM25 分值（entries 与 outputs 都带），按 ref / 标题各建一份
    const scoreOf = v => (Number.isFinite(Number(v?.score)) ? Number(v.score) : null)
    const scoreByRef = new Map()
    const scoreByTitleMap = new Map()
    for (const item of [...candidates, ...outputs]) {
      const sc = scoreOf(item)
      if (sc === null) continue
      const r = String(item?.ref || '')
      const kt = keyTitle(item?.title)
      if (r) scoreByRef.set(r, sc)
      if (kt) scoreByTitleMap.set(kt, sc)
    }
    // 补充命中自算的分数：宿主日志里没有这些条目，从插件数据里取回来
    const persistData = await ctx.tavern.readPluginData().catch(() => null)
    const lastSent = persistData?.lastSent
    if (lastSent && Number(lastSent.turn) === Number(turn)) {
      for (const it of (lastSent.items || [])) {
        const kt = keyTitle(it?.title)
        if (kt && !scoreByTitleMap.has(kt)) scoreByTitleMap.set(kt, it.score)
      }
    }
    const candTitles = new Set(candidates.map(e => keyTitle(e?.title)).filter(Boolean))
    const outTitles = new Set(outputs.map(o => keyTitle(o?.title)).filter(Boolean))
    const diagTitles = new Map(diagnostics.map(d => [keyTitle(d?.title), d]).filter(([k]) => k))

    // 回看最近 10 轮，找出每个条目最后一次真正被注入的轮次，用于推算冷却
    const CD_ROUNDS = 10
    const lastOutputTurn = new Map()
    const lookback = (recall?.availableTurns || [])
      .filter(t => Number.isFinite(t) && Number.isFinite(turn) && t < turn)
      .slice(-(CD_ROUNDS + 1))
    for (const t of lookback) {
      const r = await ctx.tavern.readWorldbookRecall({ gameId, turn: t }).catch(() => null)
      for (const o of (r?.log?.outputs || [])) {
        const k = keyTitle(o?.title)
        if (k) lastOutputTurn.set(k, t)
      }
    }

    const tools = collectTools(list)
    const turnTools = tools.filter(t => (Number.isFinite(turn) ? t.turn === turn : true))
    const toolHay = turnTools.map(t => t.resultText).join('\n')
    const injectedTitleSet = new Set(injectedTitles.map(v => keyTitle(v)))
    const injectedCounts = new Map()
    for (const v of injectedTitles) {
      const k = keyTitle(v)
      if (k) injectedCounts.set(k, (injectedCounts.get(k) || 0) + 1)
    }

    const pool = Array.isArray(material?.worldbookEntries) ? material.worldbookEntries : []
    let theory = []
    for (let idx = 0; idx < pool.length; idx++) {
      const entry = pool[idx]
      const ref = String(entry?.ref ?? entry?.id ?? ('wb#' + idx))
      const title = String(entry?.title ?? entry?.comment ?? entry?.name ?? '')
      const keys = primaryKeysOf(entry).concat(secondaryKeysOf(entry))
      const fromInput = matchesEntry(entry, playerInput) ? keys : []
      const fromPrev = matchesEntry(entry, prevBody + '\n' + greeting) ? keys : []
      const fromGreeting = []
      const diag = diagByRef.get(ref) || diagTitles.get(keyTitle(title))
      const inCandidate = candRefs.has(ref) || candTitles.has(keyTitle(title))
      const inOutput = outRefs.has(ref) || outTitles.has(keyTitle(title))
      const hitTurn = lastOutputTurn.get(keyTitle(title)) ?? (inOutput && Number.isFinite(turn) ? turn : 0)
      const cdRemaining = hitTurn && Number.isFinite(turn) ? Math.max(0, CD_ROUNDS - (turn - hitTurn)) : 0
      const k = keyTitle(title)
      const titleInInjected = injectedTitles.some(v => {
        const t = keyTitle(v)
        return Boolean(t && k) && (t.includes(k) || k.includes(t))
      })
      const servedByAuto = inOutput || injectedTitleSet.has(k) || titleInInjected
      // 插件（worldbookSource）送来的条目：召回没派人、也不是常驻，但正文确实出现在本轮请求里
      const bodySnippet = String(entry?.content || '').replace(/\s+/g, '').slice(0, 24)
      // 只在注入段里找，避免命中预设【设定集】里同名人物的描述
      const bodyHit = bodySnippet.length >= 8 && injectedBlock.replace(/\s+/g, '').includes(bodySnippet)
      const servedByPlugin = bodyHit && !inOutput && entry?.constant !== true && !isForeignTitle(entry?.title)
      const injectedTimes = [...injectedCounts.entries()].reduce((acc, [t, n]) => {
        if (!t || !k) return acc
        return (t.includes(k) || k.includes(t)) ? Math.max(acc, n) : acc
      }, 0)
      // 常驻条目走稳定前缀：用正文片段到 system 段里实测，确认真的进了请求
      const prefixSnippet = String(entry?.content || '').replace(/\s+/g, '').slice(0, 24)
      const servedByPrefix = entry?.constant === true && prefixSnippet.length >= 8 && systemText.includes(prefixSnippet)
      const servedByTool = Boolean(title) && toolHay.includes(title)
      const served = [
        servedByAuto ? '主动' : '',
        servedByPrefix ? '常驻' : '',
        servedByTool ? '工具' : '',
      ].filter(Boolean).join('+') || '无'
      const isMvu = /^\s*(?:\d+[a-z]?[_\s.-]*)?\[mvu_update\]/i.test(title)
      theory.push({
        ref,
        title,
        isMvu,
        constant: entry?.constant === true,
        channel: String(entry?.channel || ''),
        enabled: entry?.enabled !== false,
        keys,
        fromInput,
        fromPrev,
        fromGreeting,
        inCandidate,
        inOutput,
        hitTurn,
        cdRemaining,
        served,
        servedByAuto,
        servedByPrefix,
        prefixSnippet,
        servedByTool,
        servedByPlugin,
        bodyHit,
        isTemp: isForeignTitle(entry?.title),
        score: scoreByRef.get(ref) ?? scoreByTitleMap.get(keyTitle(title)) ?? null,
        injectedTimes,
        reason: (diag?.reason ?? '') || (inOutput ? 'output' : (inCandidate ? 'candidate' : '')),
        coolingDown: entry?.coolingDown === true || entry?.cooling === true || diag?.reason === 'coolDown' || diag?.reason === 'cooldown',
        hits: [...fromInput, ...fromPrev, ...fromGreeting].length,
      })
    }
    // 常驻 → MVU 专用 → 启用中的绿灯 → 禁用
    theory.sort((a, b) =>
      (Number(b.constant) - Number(a.constant)) ||
      (Number(b.isMvu) - Number(a.isMvu)) ||
      (Number(b.enabled !== false) - Number(a.enabled !== false)) ||
      (b.hits - a.hits) ||
      a.title.localeCompare(b.title, 'zh'))

    const games = await ctx.tavern.listGames({ includeWorkbench: true }).catch(() => [])
    const meta = (Array.isArray(games) ? games : []).find(g => String(g?.gameId || '') === String(gameId)) || null

    // 宿主按 turn/start 计数，开场白切换也会产生 turn 但没有玩家输入；
    // 用"有前台请求的 turn"来标记真实游玩轮，便于识别轮次号偏移。
    const fgTurns = [...new Set(
      list.filter(it => isForeground(it)).map(it => Number(it?.turn)).filter(Number.isFinite)
    )].sort((a, b) => a - b)
    const validIndex = Number.isFinite(turn) ? fgTurns.indexOf(Number(turn)) + 1 : 0
    const emptyTurns = (recall?.availableTurns || []).filter(t => !fgTurns.includes(Number(t)))

    // 卡内世界书（当前文件）与本局池对照：池走开局快照，卡改动后这一段会缺条目
    let cardBookEntries = []
    let cardBookFile = ''
    let cardBookError = ''
    try {
      const cardPath = await ctx.tavern.getGameCardId({ gameId }).catch(() => null)
      const cardName = String((await ctx.tavern.getCard({ gameId }).catch(() => null))?.name || '')
      const loaded = loadCardBookEntries(cardPath, cardName)
      cardBookEntries = loaded.entries
      cardBookFile = loaded.file
      if (!cardBookEntries.length) cardBookError = '未找到卡内嵌世界书：cardPath=' + String(cardPath || '空') + '，cardName=' + cardName
    } catch (e) { cardBookEntries = []; cardBookError = String((e && e.message) || e) }

    // 以卡内条目为主体排序；池里多出来的（插件注册、动态场景）排在后面并标注来源
    const inCardTitle = new Set()
    const makeCardRow = entry => {
      const title = String(entry?.title ?? entry?.comment ?? entry?.name ?? '')
      const keys = primaryKeysOf(entry).concat(secondaryKeysOf(entry))
      // 卡内但不在本局世界书的条目也要照常算命中，否则命中来源永远是空
      const fromInput = matchesEntry(entry, playerInput) ? keys : []
      const fromPrev = matchesEntry(entry, prevBody + '\n' + greeting) ? keys : []
      return {
        ref: String(entry?.uid ?? entry?.ref ?? ('card:' + keyTitle(title))),
        title,
        isMvu: isMvuTitle(title),
        constant: entry?.constant === true,
        channel: String(entry?.channel || ''),
        enabled: entry?.enabled !== false,
        keys,
        fromInput, fromPrev, fromGreeting: [],
        inCandidate: false, inOutput: false,
        hitTurn: 0, cdRemaining: 0, served: false, servedByAuto: false, servedByPrefix: false,
        prefixSnippet: '', servedByTool: false, servedByPlugin: false, bodyHit: false,
        isTemp: false, score: null, injectedTimes: 0, reason: '', coolingDown: false,
        hits: fromInput.length + fromPrev.length,
        notInPool: true,
      }
    }
    const byTitle = new Map((Array.isArray(theory) ? theory : []).map(r => [keyTitle(r.title), r]))
    const seenTitle = new Set()
    const orderedTheory = []
    for (const entry of cardBookEntries) {
      const kt = keyTitle(String(entry?.title ?? entry?.comment ?? entry?.name ?? ''))
      if (!kt || seenTitle.has(kt)) continue
      seenTitle.add(kt)
      inCardTitle.add(kt)
      orderedTheory.push(byTitle.get(kt) || makeCardRow(entry))
    }
    for (const row of theory) {
      const kt = keyTitle(row.title)
      if (seenTitle.has(kt)) continue
      seenTitle.add(kt)
      orderedTheory.push({ ...row, isPoolOnly: true })
    }
    theory = orderedTheory
    const notInPoolCount = orderedTheory.filter(r => r.notInPool).length
    let cardEmbeddedCount = 0, standaloneCount = 0, tempCount = 0
    for (const row of orderedTheory) {
      const kt = keyTitle(row.title)
      if (inCardTitle.has(kt)) cardEmbeddedCount++
      else if (String(row.ref || '').startsWith('plugin:') || row.isTemp) tempCount++
      else standaloneCount++
    }
    const persistForSplit = await ctx.tavern.readPluginData().catch(() => null)
    const sentTitles = new Set(((persistForSplit?.lastSent?.items) || []).map(it => String(it?.title || '').normalize('NFKC').replace(/\s+/g, '')).filter(Boolean))
    // 常驻（蓝灯）标题集合：切分时据此把常驻段排除在绿灯统计之外
    const constantTitles = new Set(pool.filter(e => e?.constant === true).map(e => keyTitle(e?.title ?? e?.comment ?? e?.name)).filter(Boolean))
    const injectedSections = splitInjectedSections(injectedBlock, sentTitles, constantTitles)
    const injectedDupes = (() => {
      const official = injectedSections.filter(s => s.source === 'official' && s.constant !== true)
      const out = []
      const plugin = injectedSections.filter(s => s.source === 'plugin')
      for (const p of plugin) {
        const kp = keyTitle(p.title)
        if (!kp) continue
        const hit = official.find(o => {
          const ko = keyTitle(o.title)
          return ko && (ko === kp || ko.includes(kp) || kp.includes(ko))
        })
        if (hit) out.push({ title: p.title, officialChars: hit.chars, pluginChars: p.chars, exact: hit.chars === p.chars })
      }
      return out
    })()

    // 未指定轮次时回落到最新可用轮（面板刚打开、还没选定轮次的情况）
    const effectiveTurn = Number.isFinite(Number(turn)) && Number(turn) > 0 ? Number(turn) : null

    return {
      gameId,
      turn: effectiveTurn,
      validTurns: fgTurns,
      validIndex,
      emptyTurns,
      diag: {
        mode: meta?.mode ?? '',
        cardName: meta?.cardName ?? '',
        materialNull: !material,
        poolRaw: Array.isArray(material?.worldbookEntries) ? material.worldbookEntries.length : -1,
        recallMessage: recall?.message ?? '',
        requestCount: list.length,
        historyRows: prevBody ? 1 : 0,
        greetingChars: greeting.length,
        titlesRaw: Array.isArray(material?.activatedWorldbookTitles) ? material.activatedWorldbookTitles.length : -1,
        materialKeys: material ? Object.keys(material).join(',') : '',
        logKeys: log ? Object.keys(log).join(',') : '',
        poolKeys: pool.length ? Object.keys(pool[0] || {}).join(',') : '',
      },
      turns: recall?.availableTurns ?? [],
      recallMessage: recall?.message ?? '',
      counts: log?.counts ?? null,
      scanSources: log?.scanSources ?? null,
      constantWorldbookChars: String(material?.constantWorldbookText || '').length,
      activatedTitles: material?.activatedWorldbookTitles ?? [],
      poolSize: pool.length,
      cardBookSize: cardBookEntries.length,
      cardBookError,
      cardBookFile,
      notInPoolCount,
      cardEmbeddedCount,
      standaloneCount,
      tempCount,
      theory,
      // 池来源：有开局快照的对局，池是本局快照，不随卡内世界书改动更新
      poolTitles: pool.map(e => String(e?.title ?? e?.comment ?? e?.name ?? '')).filter(Boolean),
      outputs: outputs.map(o => ({ ref: o?.ref, title: o?.title, chars: String(o?.text || '').length })),
      diagnostics: diagnostics.map(d => ({ ref: d?.ref, title: d?.title, reason: d?.reason })),
      injected: {
        titles: injectedTitles,
        chars: injectedBlock.length,
        head: injectedBlock.slice(0, 600),
        sections: injectedSections,
        dupes: injectedDupes,
      },
      tools,
    }
  })

  ctx.tavern.handle('wbmon/turns', async ({ gameId } = {}) => {
    const recall = await ctx.tavern.readWorldbookRecall({ gameId }).catch(() => null)
    return { turns: recall?.availableTurns ?? [], message: recall?.message ?? '' }
  })
}
