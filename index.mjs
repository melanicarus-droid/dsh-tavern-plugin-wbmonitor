// 世界书监控插件 · 宿主侧
// 数据全部来自公开接口：getPlayMaterial / readWorldbookRecall / readModelRequests / getHistory /
// readWorldbook / listCards / getGameCardId。不读 Tavern 数据目录，不碰人物卡文件。
import { matchesEntry, evaluateEntry, primaryKeysOf, secondaryKeysOf, bm25Document } from './matcher.mjs'
export const name = 'tavern-plugin-wbmonitor'
export const inject = ['tavern']

const norm = v => String(v ?? '').normalize('NFKC').trim().toLowerCase()
// 标题比对用的键：去空白 + NFKC，供补送与面板共用
const keyTitle = v => String(v || '').normalize('NFKC').replace(/\s+/g, '')

// 卡内嵌世界书：走公开接口取卡 id 再读世界书，不直接读 resources/cards 下的文件。
// 本局绑定的卡取不到时，用卡名在卡片库里反查 id。
async function loadCardBook(ctx, gameId, cardName) {
  let id = await ctx.tavern.getGameCardId({ gameId }).catch(() => null)
  if (!id) {
    const cards = await ctx.tavern.listCards().catch(() => null)
    const hit = (Array.isArray(cards) ? cards : []).find(c => keyTitle(c?.name) === keyTitle(cardName))
    id = hit?.id || null
  }
  if (!id) return { entries: [], source: '' }
  const book = await ctx.tavern.readWorldbook({ card: id }).catch(() => null)
  return { entries: Array.isArray(book?.entries) ? book.entries : [], source: String(book?.name || id) }
}
// 与宿主 estimateWorldBookTokens 同算法：ASCII 4 字算 1 token，其它 0.6 token/字
function estimateTokens(value) {
  const text = String(value || '')
  let ascii = 0, other = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 128) ascii++
    else { other++; if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) { const next = text.charCodeAt(i + 1); if (next >= 0xDC00 && next <= 0xDFFF) i++ } }
  }
  return Math.ceil(ascii / 4 + other * 0.6)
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
  // 同一个 toolCallId 会出现在多个 step 的请求里（每个 step 都带前面的历史），按 id 去重
  const seenCall = new Set()
  const rows = []
  for (const item of Array.isArray(requests) ? requests : []) {
    // 只统计正文请求：候选生成、后台结算阶段的工具调用是宿主流程的一部分，不算模型主动检索
    if (!/foreground|reply|story/i.test(String(item?.scope || '') + ' ' + String(item?.task || ''))) continue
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
        if (call.id && seenCall.has(String(call.id))) continue
        if (call.id) seenCall.add(String(call.id))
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
      tok: row.result ? estimateTokens(row.result) : 0,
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
  const allowed = pluginTitles instanceof Set ? pluginTitles : null
  // 先收插件段：它们的位置决定后文 official 标记的取舍
  for (const m of text.matchAll(/(?:^|\n)\[([^\]\n]{1,80})\][ \u3000]/g)) {
    const title = String(m[1] || '').trim()
    // 只认本轮插件真的补送过的标题，避免正文里的方括号被误判成插件条目
    // NFKC 会把全角（）转成半角()，去后缀的正则必须两种括号都认，否则永远匹配不上
    const base = title.normalize('NFKC').replace(/\s+/g, '').replace(/[（(]\d+\/[0-9]+[）)]$/, '')
    if (allowed && !allowed.has(title.normalize('NFKC').replace(/\s+/g, '')) && !allowed.has(base)) continue
    marks.push({ index: m.index + (m[0].startsWith('\n') ? 1 : 0), source: 'plugin', kind: 'entry', title })
  }
  marks.sort((a, b) => a.index - b.index)
  // 插件段的正文里可能整段都是【】小标题（资料条目常见写法）。
  // 落在插件段区间内的【】必须当正文，否则会把一段正文切成一堆几十字的碎片。
  const pluginStart = marks.filter(m => m.source === 'plugin').map(m => m.index)
  const inPlugin = index => {
    for (let i = 0; i < pluginStart.length; i++) {
      if (index > pluginStart[i] && (i + 1 >= pluginStart.length || index < pluginStart[i + 1])) return true
      if (index === pluginStart[i]) return true
    }
    return false
  }
  for (const m of text.matchAll(/(?:^|\n)【([^】\n]{1,80})】/g)) {
    const index = m.index + (m[0].startsWith('\n') ? 1 : 0)
    if (inPlugin(index)) continue
    const raw = String(m[1] || '').trim()
    const isBook = /^世界书[ ·]*/.test(raw)
    marks.push({
      index,
      source: 'official',
      kind: isBook ? 'entry' : 'block',
      title: isBook ? raw.replace(/^世界书[ ·]*/, '').trim() : raw,
    })
  }
  marks.sort((a, b) => a.index - b.index)
  const dedup = marks.filter((m, i) => i === 0 || m.index !== marks[i - 1].index)
  const constant = constantTitles instanceof Set ? constantTitles : new Set()
  return dedup.map((m, i) => {
    let end = i + 1 < dedup.length ? dedup[i + 1].index : text.length
    // 插件段落没有结尾标记，靠「空行 + 下一个标签」收口；否则最后一段会把后面的提示词全算进来
    if (m.source === 'plugin') {
      const tail = text.slice(m.index, end)
      const cut = tail.search(/\n\n</)
      if (cut > 0) end = m.index + cut
    }
    const body = text.slice(m.index, end).trim()
    // 分片标题（如「林墨仪cos库（1/5）」）归并回原条目名，后续比对与显示都用原名
    const shardTitle = String(m.title || '').replace(/[（(]\d+\/[0-9]+[）)]$/, '')
    const key = shardTitle.normalize('NFKC').replace(/\s+/g, '')
    return {
      source: m.source,
      kind: m.kind,
      // 常驻（蓝灯）与宿主结构块都不算「绿灯条目」，面板统计时排除
      constant: m.kind !== 'entry' || constant.has(key),
      title: shardTitle,
      chars: body.length,
      tok: estimateTokens(body),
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

// 把一轮的日志渲染成 Markdown。楼层号 = DSHT turn - 1（turn 1 是开场白，即 0 楼）
function buildLogMarkdown({ gameId, cardName, turns, textByTurn }) {
  const keySet = new Set(Object.keys(turns || {}).map(Number).filter(v => v >= 1))
  // 开场白（turn 1）不经过 turnSection，永远没有日志条目，所以从历史正文里补出来
  if (textByTurn && textByTurn.get && textByTurn.get(1)) keySet.add(1)
  const keys = [...keySet].sort((a, b) => a - b)
  const out = []
  out.push('# 世界书召回日志')
  out.push('')
  out.push('- 卡：' + (cardName || '（未知）'))
  out.push('- 对局：' + (gameId || ''))
  out.push('- 导出时间：' + new Date().toISOString())
  out.push('')
  const fmt = v => Number(v || 0).toLocaleString('en-US')
  for (const k of keys) {
    const e = turns[String(k)] || {}
    const body = String(e.text || (textByTurn && textByTurn.get ? textByTurn.get(k) : '') || '')
    if (k === 1) {
      out.push('## 0 楼（开场白）')
      out.push('')
      out.push(body || '（无正文）')
      out.push('')
      continue
    }
    out.push('## ' + (k - 1) + ' 楼')
    out.push('')
    out.push('### 输入')
    out.push('')
    out.push(String(e.input || '（无记录）'))
    out.push('')
    out.push('### 召回日志')
    out.push('')
    const kws = Array.isArray(e.keywords) ? e.keywords : []
    out.push('**命中关键词**（' + kws.length + ' 个）')
    out.push('')
    if (!kws.length) out.push('- （无）')
    for (const kw of kws) out.push('- `' + kw.key + '` → ' + (kw.entries || []).join('、'))
    out.push('')
    out.push('**实际注入段**')
    out.push('')
    const dsht = e.dsht || null
    if (dsht) {
      out.push('DSHT：' + Number(dsht.count || 0) + ' 条 / ' + fmt(dsht.tokens) + ' token')
      out.push('')
      const items = Array.isArray(dsht.items) ? dsht.items : []
      items.forEach((it, i) => {
        out.push((i + 1) + '. ' + (it.title || '') + ' · ' + fmt(it.tok) + ' token · 得分 ' + (it.score === null || it.score === undefined ? '—' : it.score))
      })
      if (!items.length) out.push('（无）')
    } else {
      out.push('DSHT：（该轮没有记录到注入清单）')
    }
    out.push('')
    const plugin = e.plugin || { count: 0, tokens: 0, items: [] }
    out.push('插件：' + Number(plugin.count || 0) + ' 条 / ' + fmt(plugin.tokens) + ' token')
    out.push('')
    const pitems = Array.isArray(plugin.items) ? plugin.items : []
    pitems.forEach((it, i) => {
      out.push((i + 1) + '. ' + (it.title || '') + ' · ' + fmt(it.tok) + ' token · 得分 ' + (it.score === null || it.score === undefined ? '—' : it.score))
    })
    if (!pitems.length) out.push('（无）')
    out.push('')
    const dset = new Set(((dsht && dsht.items) || []).map(x => String(x.title || '')).filter(Boolean))
    const dup = pitems.filter(it => dset.has(String(it.title || '')))
    out.push('**重复注入**：' + (dup.length ? dup.map(x => x.title).join('、') : '无'))
    out.push('')
    out.push('### 正文')
    out.push('')
    out.push(body || '（无正文）')
    out.push('')
  }
  return out.join(String.fromCharCode(10))
}

export function apply(ctx) {
  // ── 补充命中（原 wbpersist，已并入本插件） ──────────────────────────
  // 缓存键统一入口：turn 缺失时不能一边当 0 一边当空串，否则同一轮算出的结果会因为键不一致被丢弃
  const keyOf = (gameId, turn) => String(gameId || '') + '|' + String(Number(turn) || 0)

  // ── 召回日志：每轮一条，存 plugin-data 的 wbLog[gameId].turns[turn] ──
  // 结构：{ turn, input, keywords:[{key,entries}], dsht:{count,tokens,items}, plugin:{...}, dupes:[] , text }
  // 覆盖规则：写 turn N 时删掉 ≥ N 的旧记录（回退/重生成不留残档）
  const LOG_LIMIT = 8 * 1024 * 1024
  const turnLogOf = (data, gameId) => {
    const wbLog = data && typeof data.wbLog === 'object' && data.wbLog ? data.wbLog : {}
    const chat = wbLog[gameId] && typeof wbLog[gameId] === 'object' ? wbLog[gameId] : {}
    if (!chat.turns || typeof chat.turns !== 'object') chat.turns = {}
    wbLog[gameId] = chat
    return { wbLog, chat, turns: chat.turns }
  }
  const commitTurnLog = async (gameId, turn, patch, opts = {}) => {
    const dropAbove = opts.dropAbove !== false
    if (!gameId || !Number.isFinite(turn) || turn < 1) return
    try {
      const data = (await ctx.tavern.readPluginData().catch(() => null)) || {}
      const { wbLog, chat, turns } = turnLogOf(data, gameId)
      if (dropAbove) {
        for (const k of Object.keys(turns)) if (Number(k) >= turn) delete turns[k]
      }
      const prev = turns[String(turn)] && typeof turns[String(turn)] === 'object' ? turns[String(turn)] : {}
      turns[String(turn)] = { ...prev, ...patch, turn }
      // 容量上限：超了从最旧楼层开始删，直到放得下
      let size = JSON.stringify(wbLog).length
      while (size > LOG_LIMIT) {
        const keys = Object.keys(turns).map(Number).sort((a, b) => a - b)
        if (keys.length <= 1) break
        delete turns[String(keys[0])]
        size = JSON.stringify(wbLog).length
      }
      await ctx.tavern.savePluginData({ data: { ...data, wbLog } }).catch(() => null)
    } catch { /* 日志写失败不影响补送 */ }
  }
  const PERSIST_DEFAULTS = { enabled: true, scanDepth: 2, budget: 35000 }
  const BUDGET_MAX = 60000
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
    // 单轮补送预算：token 计，0 表示一条都不补，硬上限 60000
    if (Number.isFinite(Number(p.budget))) out.budget = Math.max(0, Math.min(BUDGET_MAX, Math.trunc(Number(p.budget))))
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
        if (!gameId) return { items: [], hostPickSet: null }
        const cfg = await readPersist()
        if (!cfg.enabled) return { items: [], hostPickSet: null }

        const material = await ctx.tavern.getPlayMaterial({ gameId }).catch(() => null)
        const pool = Array.isArray(material?.worldbookEntries) ? material.worldbookEntries : []
        if (!pool.length) return { items: [], hostPickSet: null }

        const inputText = cleanPlayerInput(String(input || ''))
        const round = Number.isFinite(turn) ? Number(turn) : 0
        // 深度按消息条数，开场白与每轮正文一视同仁地参与窗口滚动：
        // 0 楼是开场白，之后每轮占「玩家输入 + 助手正文」两条，本轮输入永远在窗口末尾。
        // getHistory 只拿得到助手正文，所以玩家那条用空串占位——它占额度、不贡献关键词。
        //
        // 命中判定与宿主一致：每条用自己的 scanDepth（缺省落到这里的设置值，作用等同世界书的
        // 默认深度）。所以窗口按「全卡最大深度」一次拼好，再按每条需要的深度切片。
        // 深度映射：material.worldbookEntries 是精简投影，不含 scanDepth；
        // 每条自己的深度只在卡世界书里，用 readWorldbook 读一次建表。
        const cardName = String((await ctx.tavern.getCard({ gameId }).catch(() => null))?.name || '')
        const cardBook = await loadCardBook(ctx, gameId, cardName).catch(() => ({ entries: [], source: '' }))
        const depthByTitle = new Map()
        for (const item of (cardBook.entries || [])) {
          const raw = Number(item?.scanDepth ?? item?.extensions?.scan_depth)
          if (!Number.isFinite(raw)) continue
          const kt = keyTitle(String(item?.title ?? item?.comment ?? ''))
          if (kt) depthByTitle.set(kt, Math.max(0, Math.min(20, Math.trunc(raw))))
        }
        const defaultDepth = Math.max(0, Math.min(20, Number(cfg.scanDepth) || 0))
        // 与宿主一致：条目自己有 scanDepth 就用它，没有才落到世界书默认（这里的设置值）
        const depthOf = entry => {
          const kt = keyTitle(String(entry?.title ?? entry?.comment ?? entry?.name ?? ''))
          if (kt && depthByTitle.has(kt)) return depthByTitle.get(kt)
          const raw = Number(entry?.scanDepth ?? entry?.extensions?.scan_depth)
          if (Number.isFinite(raw) && raw >= 0) return Math.min(20, Math.trunc(raw))
          return defaultDepth
        }
        const maxDepth = pool.reduce((acc, entry) => Math.max(acc, depthOf(entry)), defaultDepth)
        const scanCache = new Map()
        const scanFor = entry => {
          if (maxDepth <= 0) return ''
          const d = depthOf(entry)
          // depth = 0 表示这一条不扫任何文本（连本轮输入都不扫），补送因此不会为它触发
          if (!d) return ''
          let text = scanCache.get(d)
          if (text === undefined) {
            // 先滤掉玩家输入占位再截取：深度 = 最多扫最近 N 段有内容的文本，
            // 否则占位会白占名额（深度 3 只扫到 2 段）。
            text = scanWindow.filter(v => v !== '').slice(-d).join('\n')
            scanCache.set(d, text)
          }
          return text
        }
        let scanWindow = []
        // 宿主口径的窗口：worldbookScanMessages() 会把 greeting 整条滤掉，所以这份既不含开场白，
        // 也不含 getHistory 里那一条「回合 1 = 开场白」的历史行（否则等于绕回来又把它算进去）
        let hostWindow = []
        if (maxDepth > 0) {
          const window = []
          const history = []
          const hostHistory = []
          const opening = await openingText(ctx, gameId)
          if (opening) window.push(opening)
          if (maxDepth > 1 && round > 1) {
            const to = round - 1
            const needTurns = Math.max(0, Math.ceil((maxDepth - 1) / 2))
            const from = Math.max(1, round - needTurns)
            if (needTurns > 0 && to >= from) {
              const rows = await ctx.tavern.getHistory({ gameId, from, to }).catch(() => null)
              // 开场白用前缀比对：历史里那条正文常带 mvu-status、变量回灌等附加内容，
              // 和卡片 first_mes 不会逐字相等，只比全文会漏判，等于又把 greeting 算进宿主窗口
              const openingHead = opening ? opening.trim().slice(0, 120) : ''
              for (const row of (Array.isArray(rows) ? rows : [])) {
                const body = historyText([row])
                const flat = body.trim()
                history.push('')
                history.push(body)
                if (openingHead && flat.startsWith(openingHead)) continue   // 开场白不算宿主的历史正文
                hostHistory.push('')
                hostHistory.push(body)
              }
            }
          }
          window.push(...history)
          window.push(inputText)
          scanWindow = window
          hostWindow = [...hostHistory, inputText]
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
          const ev1 = evaluateEntry(entry, scanFor(entry))
          if (!ev1.matched) continue
          eligible.push({ title, content, order: Number(entry?.order ?? entry?.insertionOrder ?? entry?.insertion_order ?? 100), bm25: bm25Document(entry, title, content), raw: entry, matchedKeys: ev1.primary || [] })
        }

        // 卡内世界书里、本局池没有的条目（开局快照未同步）官方永远不会召回，这里按同一套规则补上
        try {
          {
            const list = cardBook.entries || []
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
              const ev2 = evaluateEntry(entry, scanFor(entry))
              if (!ev2.matched) continue
              eligible.push({ title, content, order: Number(entry?.insertion_order ?? entry?.order ?? 100), bm25: bm25Document(entry, title, content), raw: entry, matchedKeys: ev2.primary || [] })
            }
          }
        } catch { /* 读不到卡世界书时按原逻辑走 */ }

          // 宿主本轮会送哪几条：在回调里拿不到（activatedWorldbookTitles 与召回日志都还没落盘），
          // 只能按宿主真实口径复算一遍。四个关键点都必须和 worldbook-auto-injection.js 对齐：
          //   ① 命中用「不含开场白的窗口 + 各条自己的深度」重算——插件自己的命中集含开场白带来的词，
          //      范围比宿主宽得多，直接拿它当候选会让宿主已送的条目被误判成「没送」
          //   ② 语料是「全部池条目」，不是命中条目——IDF 依赖语料条数
          //   ③ 查询文本同样排除开场白
          //   ④ 取前 5 条、累计 token 不超 8192
          // 任何一条不对，都会出现「插件以为宿主不送 → 又补一遍」的重复注入。
          const hostPickSet = (() => {
            // 复算宿主必须用宿主的深度基准：世界书级 scan_depth，缺省 2。
            // 不能复用插件的设置值——那是插件自己的补送范围，与宿主无关。
            const HOST_DEFAULT_DEPTH = 2
            const hostDepthOf = entry => {
              const kt = keyTitle(String(entry?.title ?? entry?.comment ?? entry?.name ?? ''))
              if (kt && depthByTitle.has(kt)) return depthByTitle.get(kt)
              const raw = Number(entry?.scanDepth ?? entry?.extensions?.scan_depth)
              if (Number.isFinite(raw) && raw >= 0) return Math.min(20, Math.trunc(raw))
              return HOST_DEFAULT_DEPTH
            }
            const hostTextOf = depth => hostWindow.filter(v => v !== '').slice(-depth).join('\n')
            const textCache = new Map()
            const hostHit = []
            for (const entry of pool) {
              if (entry?.constant === true) continue
              if (entry?.enabled === false) continue
              const title = String(entry?.title ?? entry?.comment ?? '')
              if (!title || isMvuTitle(title) || isForeignTitle(title)) continue
              if (!String(entry?.content ?? '').trim()) continue
              const d = hostDepthOf(entry)
              if (!d) continue
              let text = textCache.get(d)
              if (text === undefined) { text = hostTextOf(d); textCache.set(d, text) }
              if (!text) continue
              if (!matchesEntry(entry, text)) continue
              hostHit.push({ entry, depth: d })
            }
            if (!hostHit.length || !pool.length) return new Set()
            // 语料取全池，候选限定为上面这套宿主口径的命中集
            const docs = pool.map(item => bm25Document(item, String(item?.title ?? item?.comment ?? ''), String(item?.content ?? '')))
            const hostCorpus = buildBm25Index(docs)
            const indexOf = new Map(pool.map((item, i) => [item, i]))
            // 宿主只在命中超过 1 条时才算分；单条命中 query 为空，分数恒为 0 但仍会送出它
            const hostScores = hostHit.length > 1
              ? bm25Scores(new Set(tokenizeBigram(hostTextOf(Math.max(1, ...hostHit.map(h => h.depth))))), hostCorpus)
              : null
            const order = hostHit
              .map(({ entry }) => ({ entry, score: hostScores ? (hostScores[indexOf.get(entry)] || 0) : 0 }))
              .sort((a, b) => b.score - a.score)
            const picked = new Set()
            let used = 0
            for (const { entry } of order) {
              if (picked.size >= HOST_PICK) break
              const title = String(entry?.title ?? entry?.comment ?? '')
              const cost = estimateTokens(title) + estimateTokens(String(entry?.content ?? '')) + 2
              if (used + cost > HOST_BUDGET) continue
              picked.add(keyTitle(title))
              used += cost
            }
            return picked
          })()

          if (!eligible.length) return { items: [], hostPickSet }
          // 关键词 → 命中条目：把每条命中的触发词反向聚合
          const logKeywords = (() => {
            const map = new Map()
            for (const e of eligible) for (const k of (e.matchedKeys || [])) {
              let arr = map.get(k); if (!arr) { arr = []; map.set(k, arr) }
              if (!arr.includes(e.title)) arr.push(e.title)
            }
            return [...map.entries()].map(([key, entries]) => ({ key, entries }))
          })()
          if (eligible.length === 1) {
            const e0 = eligible[0]
            return { items: eligible, hostPickSet, logBase: { input: inputText, keywords: logKeywords, ranked: [{ title: e0.title, score: 0, tok: estimateTokens(e0.content) }] } }
          }

          const corpus = buildBm25Index(eligible.map(e => e.bm25))
          // 命中按各条自己的深度，得分统一用设置的默认深度：分数是排序用的，
          // 必须同一把尺，否则深度大的条目会因为查询词多而系统性占优。
          const scoreText = scanWindow.filter(v => v !== '').slice(-defaultDepth).join('\n')
          const scores = scoreText ? bm25Scores(new Set(tokenizeBigram(scoreText)), corpus) : new Float64Array(eligible.length)
          const ranked = eligible
            .map((e, i) => ({ e, score: scores[i] || 0 }))
            // 同分按条目 order 升序：卡若用 order 表达优先级（如「序幕·时间锁」order=2），补送要尊重它
            .sort((a, b) => (b.score - a.score) || ((a.e.order || 100) - (b.e.order || 100)))
          const logBase = {
            input: inputText,
            keywords: logKeywords,
            ranked: ranked.map(x => ({ title: x.e.title, score: Math.round(x.score * 10) / 10, tok: estimateTokens(x.e.content) })),
          }
          // 记下本轮补送清单与自算得分，供面板显示（宿主日志里没有这些条目的分数）
          await ctx.tavern.savePluginData({
            data: {
              ...cfg,
              lastSent: {
                turn: round,
                at: Date.now(),
                items: ranked.map(x => ({ title: x.e.title, score: Math.round(x.score * 10) / 10 })),
                // 诊断：宿主复算结果（会被排除出补送的条目）与窗口内容，用于核对去重为何生效/失效
                hostPick: Array.from(hostPickSet || []),
                hostWindowLen: hostWindow.filter(v => v !== '').length,
                hostSample: hostWindow.filter(v => v !== '').map(v => v.slice(0, 60)),
                openingHead: (await openingText(ctx, gameId)).trim().slice(0, 60),
                inputText: String(inputText || '').slice(0, 120),
                depthDefault: defaultDepth,
                depthMax: maxDepth,
              },
            },
          }).catch(() => null)
          return { items: ranked.map(x => x.e), hostPickSet, logBase }
    }

    // 四个来源共享一次计算：命中少时只有第一片返回条目，其余返回空、不会产生多余 section
    let persistCache = { key: '', promise: null, ranked: null }
    // 装箱结果单独存：persistCache 在 getPersist 里是整体替换写入的，放一起会被冲掉，
    // 导致 20 个 turnSection 段各自重算一遍装箱
    let packedCache = { key: '', value: null }
    const getPersist = context => {
      const key = keyOf(context?.gameId, context?.turn)
      if (persistCache.ranked && persistCache.key === key) return Promise.resolve(persistCache.ranked)
      if (persistCache.promise && persistCache.key === key) return persistCache.promise
      const promise = computePersist(context).then(list => {
        persistCache = { key, promise: null, ranked: list }
        return list
      })
      persistCache = { key, promise, ranked: null }
      return promise
    }

    // 宿主的两个上限（plugin-api.js：MAX_WORLDBOOK_ENTRY=4000、MAX_SECTION_TEXT=8000）：
    //   ① 单条 content 超过 4000 字会被 slice 掉；
    //   ② 一个来源里所有条目拼成的整段超过 8000 字会被 slice 掉，连条目边界都断在半句。
    // 补送走 turnSection 而不是 worldbookSource：后者把内容当「世界书条目」校验，
    // 单条 content 会被 slice(0, 4000) 砍断；turnSection 是「本轮上下文段落」，
    // 只有整段 8000 字上限，没有单条上限。长条目因此只需按段切，不必切成碎块。
    // 段数不设成"刚好够用"：注册的空段落返回空字符串，不产生 section、不进 prompt、不占 token。
    // 所以按最坏情况定（一轮命中 30 条、合计 8 万字级别），20 段 = 156,000 字容量。
    const SECTIONS = 20
    const CHUNK = 7800        // 每段正文字数，留 200 字给标题与段间换行
    const packSections = (list, budget) => {
      // 不按条数设上限：命中的条目全部进入装箱，由预算与段落容量决定实际能送多少
      const picked = Array.isArray(list) ? list : []
      // 先把每条切成片并算出整条总 token：预算按「整条」判断，避免长条目被切成残缺的几片
      const entries = []
      for (const entry of picked) {
        const content = String(entry?.content ?? '').trim()
        const title = String(entry?.title ?? '')
        if (!content) continue
        const parts = []
        if (content.length <= CHUNK) parts.push({ title, content })
        else {
          const count = Math.ceil(content.length / CHUNK)
          for (let i = 0; i < count; i++) parts.push({ title: title + '（' + (i + 1) + '/' + count + '）', content: content.slice(i * CHUNK, (i + 1) * CHUNK) })
        }
        const tok = parts.reduce((a, p) => a + estimateTokens(p.title + '\n' + p.content) + 2, 0)
        entries.push({ src: title, parts, tok })
      }
      const sections = Array.from({ length: SECTIONS }, () => [])
      let index = 0, used = 0, usedTok = 0
      const sent = new Set(), dropped = []
      // 试排：不改状态地模拟这一条全部片能否装进剩余段落，装不下就整条放弃
      const tryPlace = parts => {
        let probeIndex = index, probeUsed = used
        for (const part of parts) {
          const cost = part.content.length + part.title.length + 8
          if (probeUsed + cost > CHUNK && sections[probeIndex].length) { probeIndex++; probeUsed = 0 }
          if (probeIndex >= SECTIONS) return null
          probeUsed += cost
        }
        return { probeIndex, probeUsed }
      }
      for (const entry of entries) {
        // 预算闸门：整条放不下就跳过，继续看后面更小的条目，不中断
        // 预算是硬闸门：0 就是 0，不是不限。任何条目都放不进去时全部跳过。
        if (usedTok + entry.tok > budget) {
          dropped.push({ title: entry.src, reason: 'budget', need: entry.tok })
          continue
        }
        // 段落容量闸门：同样按整条判断
        const spot = tryPlace(entry.parts)
        if (!spot) {
          dropped.push({ title: entry.src, reason: 'capacity', need: entry.tok })
          continue
        }
        index = spot.probeIndex
        used = spot.probeUsed
        // 正式压入：试排已确认这一条全部片装得下，这里按同样的推进方式落位
        for (const part of entry.parts) {
          const cost = part.content.length + part.title.length + 8
          if (used + cost > CHUNK && sections[index].length) { index++; used = 0 }
          sections[index].push(part)
          used += cost
        }
        usedTok += entry.tok
        sent.add(entry.src)
      }
      return {
        sections: sections.map(items => items.map(b => (b.title ? '[' + b.title + '] ' : '') + b.content).join('\n\n')),
        sent: Array.from(sent),
        dropped,
        usedTok,
        budget,
        capacity: SECTIONS * CHUNK,
      }
    }
    // 宿主本轮会送哪几条，插件在回调里拿不到（activatedWorldbookTitles 与召回日志都还没产生），
    // 所以按宿主规则自己复算：BM25 降序 → 取前 HOST_PICK 条 → 累计 token 不超预算。
    // 补送只补这个集合之外的条目，避免把宿主已经送出的条目再补一遍。
    const HOST_PICK = 5
    const HOST_BUDGET = 8192
    const hostWillPick = list => {
      const picked = new Set()
      let used = 0
      for (const item of list) {
        if (picked.size >= HOST_PICK) break
        const cost = estimateTokens(item.content) + estimateTokens(item.title)
        if (used + cost > HOST_BUDGET) continue
        picked.add(keyTitle(item.title))
        used += cost
      }
      return picked
    }
    const getShards = context => {
      // 缓存键统一由 keyOf 生成：turn 缺失时不能一边当 0 一边当空串，否则同一轮算出的
      // 去重集合会因为键不一致而被丢弃，退回旧近似算法，重复注入就回来了。
      const key = keyOf(context?.gameId, context?.turn)
      if (packedCache.value && packedCache.key === key) return Promise.resolve(packedCache.value)
      if (packedCache.pending && packedCache.key === key) return packedCache.pending
      const promise = (async () => {
        const cfg = await readPersist()
        // computePersist 把去重集合和条目一起返回，不经过任何中间缓存——缓存会被整体替换冲掉
        const result = await getPersist(context)
        const list = Array.isArray(result?.items) ? result.items : []
        const hostSet = result?.hostPickSet instanceof Set ? result.hostPickSet : hostWillPick(list)
        const rest = list.filter(item => !hostSet.has(keyTitle(item.title)))
        const packed = packSections(rest, Math.max(0, Number(cfg.budget) || 0))
        // 记下本轮实际送出与因容量丢弃的条目，供面板显示
        await ctx.tavern.savePluginData({
          data: { ...(await readPersist()), lastPacked: { sent: packed.sent, dropped: packed.dropped, usedTok: packed.usedTok, budget: packed.budget, capacity: packed.capacity } },
        }).catch(() => null)
        // 写本轮召回日志：输入 + 关键词命中 + 插件实际注入清单（DSHT 那份稍后补）
        try {
          const logBase = result?.logBase
          const curTurn = Number(context?.turn) || 0
          if (logBase && curTurn >= 1) {
            const sentSet = new Set(packed.sent)
            const pluginItems = (logBase.ranked || []).filter(it => sentSet.has(it.title))
            await commitTurnLog(context.gameId, curTurn, {
              input: String(logBase.input || ''),
              keywords: logBase.keywords || [],
              plugin: { count: pluginItems.length, tokens: pluginItems.reduce((a, it) => a + (Number(it.tok) || 0), 0), items: pluginItems },
              at: Date.now(),
            })
            // 补上一轮的 DSHT 注入清单（本轮召回日志要到请求发出时才落盘，只能事后补）
            if (curTurn >= 2) {
              const recall = await ctx.tavern.readWorldbookRecall({ gameId: context.gameId, turn: curTurn - 1 }).catch(() => null)
              const outs = Array.isArray(recall?.log?.outputs) ? recall.log.outputs : []
              const data2 = await ctx.tavern.readPluginData().catch(() => null)
              const prevLog = data2?.wbLog?.[context.gameId]?.turns?.[String(curTurn - 1)]
              if (prevLog && !prevLog.dsht) {
                const items = outs.map(o => ({ title: String(o?.title || o?.ref || ''), tok: estimateTokens(o?.text || ''), score: Number.isFinite(Number(o?.score)) ? Number(o.score) : null }))
                await commitTurnLog(context.gameId, curTurn - 1, { dsht: { count: items.length, tokens: items.reduce((a, it) => a + (Number(it.tok) || 0), 0), items } }, { dropAbove: false })
              }
            }
            // 压缩检测：历史里已不存在的楼层，日志一并删掉（只保留历史还在的）
            try {
              const from = Math.max(1, curTurn - 49)
              const rows = await ctx.tavern.getHistory({ gameId: context.gameId, from, to: curTurn }).catch(() => null)
              if (Array.isArray(rows) && rows.length) {
                const alive = rows.map(r => Number(r.turn)).filter(Number.isFinite)
                const minAlive = alive.length ? Math.min(...alive) : NaN
                if (Number.isFinite(minAlive) && minAlive > 1) {
                  const data3 = await ctx.tavern.readPluginData().catch(() => null)
                  const turns3 = data3?.wbLog?.[context.gameId]?.turns
                  if (turns3) {
                    let pruned = false
                    for (const k of Object.keys(turns3)) if (Number(k) < minAlive) { delete turns3[k]; pruned = true }
                    if (pruned) await ctx.tavern.savePluginData({ data: { ...data3, wbLog: data3.wbLog } }).catch(() => null)
                  }
                }
              }
            } catch { /* 压缩检测失败不影响补送 */ }
          }
        } catch { /* 日志写失败不影响补送 */ }
        packedCache = { key, value: packed, pending: null }
        return packed
      })()
      packedCache = { key, value: null, pending: promise }
      return promise
    }

    for (let i = 0; i < SECTIONS; i++) {
      ctx.tavern.turnSection({
        name: 'wbpersist' + (i + 1),
        text: async (context = {}) => {
          if (!context.gameId) return ''
          const cfg = await readPersist()
          if (!cfg.enabled) return ''
          const packed = await getShards(context)
          return (packed?.sections || [])[i] || ''
        },
      })
    }

    // 一轮正文写完时把正文补进该轮日志（日志本身在请求阶段就已写入）
    if (typeof ctx.tavern.onTurnSettled === 'function') {
      ctx.tavern.onTurnSettled(async info => {
        try {
          const gameId = String(info?.gameId || '')
          const turn = Number(info?.turn)
          if (!gameId || !Number.isFinite(turn) || turn < 1) return
          await commitTurnLog(gameId, turn, { text: String(info?.text || ''), textAt: Date.now() }, { dropAbove: false })
        } catch { /* 日志补正文失败不影响游玩 */ }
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

    const pool = Array.isArray(material?.worldbookEntries) ? material.worldbookEntries : []
    // 插件补送走 turnSection，内容不在 <lorebook_activated> 里，必须单独从请求全文认。
    // 这几项要早于条目判定，才能让「在上下文内」把插件补送的条目算成已送达。
    const persistForSplit = await ctx.tavern.readPluginData().catch(() => null)
    const sentTitles = new Set(((persistForSplit?.lastSent?.items) || []).map(it => String(it?.title || '').normalize('NFKC').replace(/\s+/g, '')).filter(Boolean))
    const constantTitles = new Set(pool.filter(e => e?.constant === true).map(e => keyTitle(e?.title ?? e?.comment ?? e?.name)).filter(Boolean))
    const foregroundText = messages.map(textOf).join(String.fromCharCode(10))
    const pluginSections = sentTitles.size
      ? splitInjectedSections(foregroundText, sentTitles, constantTitles).filter(s => s.source === 'plugin')
      : []
    for (const s of pluginSections) {
      const t = String(s.title || '').trim()
      if (t && !injectedTitles.includes(t)) injectedTitles.push(t)
    }
    const pluginHay = pluginSections.map(s => String(s.text || '')).join('')
    const tools = collectTools(list)
    const turnTools = tools.filter(t => (Number.isFinite(turn) ? t.turn === turn : true))
    const toolHay = turnTools.map(t => t.resultText).join('\n')
    const injectedTitleSet = new Set(injectedTitles.map(v => keyTitle(v)))
    const injectedCounts = new Map()
    for (const v of injectedTitles) {
      const k = keyTitle(v)
      if (k) injectedCounts.set(k, (injectedCounts.get(k) || 0) + 1)
    }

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
      // 只在注入段与插件补送段里找，避免命中预设【设定集】里同名人物的描述
      const bodyHit = bodySnippet.length >= 8 && (injectedBlock + pluginHay).replace(/\s+/g, '').includes(bodySnippet)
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
        // 卡内正文长度：分片补送时按整条原文算，不按单片算
        chars: String(entry?.content || '').length,
        // 卡内正文的 token 估算，与宿主 estimateWorldBookTokens 同算法
        tok: estimateTokens(entry?.content || ''),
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
      const loaded = await loadCardBook(ctx, gameId, cardName)
      cardBookEntries = loaded.entries
      cardBookFile = loaded.source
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
    const injectedSections = [
      ...splitInjectedSections(injectedBlock, null, constantTitles),
      ...pluginSections,
    ]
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
        if (hit) out.push({ title: p.title, officialChars: hit.chars, pluginChars: p.chars, officialTok: hit.tok || 0, pluginTok: p.tok || 0, exact: hit.chars === p.chars })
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
      // 常驻段与注入段的 token 估算，口径同宿主 estimateWorldBookTokens
      constantWorldbookTok: estimateTokens(material?.constantWorldbookText || ''),
      injectedTok: estimateTokens(injectedBlock),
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
      outputs: outputs.map(o => ({ ref: o?.ref, title: o?.title, chars: String(o?.text || '').length, tok: estimateTokens(o?.text || '') })),
      diagnostics: diagnostics.map(d => ({ ref: d?.ref, title: d?.title, reason: d?.reason })),
      injected: {
        titles: injectedTitles,
        chars: injectedBlock.length,
        head: injectedBlock.slice(0, 600),
        sections: injectedSections,
        dupes: injectedDupes,
        // 本轮因预算或段落容量没送出去的命中条目（整条放弃，不会残缺）
        dropped: Array.isArray(persistForSplit?.lastPacked?.dropped) ? persistForSplit.lastPacked.dropped : [],
        capacity: Number(persistForSplit?.lastPacked?.capacity) || 0,
        sentCount: Array.isArray(persistForSplit?.lastPacked?.sent) ? persistForSplit.lastPacked.sent.length : 0,
        usedTok: Number(persistForSplit?.lastPacked?.usedTok) || 0,
        budget: Number(persistForSplit?.lastPacked?.budget) || 0,
      },
      tools,
    }
  })

  ctx.tavern.handle('wbmon/turns', async ({ gameId } = {}) => {
    const recall = await ctx.tavern.readWorldbookRecall({ gameId }).catch(() => null)
    return { turns: recall?.availableTurns ?? [], message: recall?.message ?? '' }
  })

  // 导出召回日志：返回 Markdown 文本，前端用 Blob 下载
  ctx.tavern.handle('wbmon/log/export', async ({ gameId } = {}) => {
    if (!gameId) throw new Error('缺少 gameId')
    const data = await ctx.tavern.readPluginData().catch(() => null)
    const chat = data && data.wbLog && data.wbLog[gameId] ? data.wbLog[gameId] : null
    const turns = chat && chat.turns ? chat.turns : {}
    const keys = Object.keys(turns).map(Number).filter(v => v >= 1)
    if (!keys.length) return { ok: false, message: '还没有日志（先跑一轮）' }
    const card = await ctx.tavern.getCard({ gameId }).catch(() => null)
    const cardName = String(card?.name || '')
    // 正文补齐：日志里没存到的（比如开场白）从历史里取；getHistory 每次最多 50 轮，分批取
    const textByTurn = new Map()
    const maxTurn = Math.max(...keys)
    for (let at = 1; at <= maxTurn; at += 50) {
      const end = Math.min(maxTurn, at + 49)
      const rows = await ctx.tavern.getHistory({ gameId, from: at, to: end }).catch(() => null)
      if (Array.isArray(rows)) for (const r of rows) textByTurn.set(Number(r.turn), String(r.text || ''))
    }
    const markdown = buildLogMarkdown({ gameId, cardName, turns, textByTurn })
    const safeCard = cardName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 40) || 'card'
    const filename = safeCard + '-世界书召回日志-' + gameId + '.md'
    return { ok: true, markdown, filename }
  })
}
