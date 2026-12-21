// 世界书监控插件 · 浏览器侧（侧栏面板）
// 只展示 DSHT 侧 wbmon/snapshot 的结果，不往上下文写任何东西。
window.__ModuleLoader__.load({
  id: 'tavern-plugin-wbmonitor',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useState } = React

    const root = {
      padding: '10px 12px',
      font: '13px/1.7 system-ui, "Microsoft YaHei", "PingFang SC", sans-serif',
      height: '100%',
      overflow: 'auto',
      color: 'inherit',
    }
    const th = {
      textAlign: 'left', padding: '6px 8px', whiteSpace: 'nowrap',
      background: 'rgba(127,127,127,.16)', fontWeight: 600, fontSize: 12.5,
      borderBottom: '1px solid rgba(127,127,127,.35)',
    }
    const td = { padding: '5px 8px', borderBottom: '1px solid rgba(127,127,127,.18)', verticalAlign: 'top' }
    const dim = { opacity: .78 }
    const tagStyle = (color) => ({
      display: 'inline-block', padding: '0 6px', marginRight: 4, borderRadius: 4,
      border: '1px solid ' + color, color, fontSize: 11.5, fontWeight: 600,
    })
    const tag = (text, color) => h('span', { style: tagStyle(color) }, text)
    // 黄色问号：点击展开说明，展开后自身变成 × 用于收起
    const moduleHelpDot = (lines, help, id, setHelp) => {
      const open = !!help && help.id === id
      const list = Array.isArray(lines) ? lines : [lines]
      return h('span', {
        onClick: e => { e.stopPropagation(); setHelp(open ? null : { id, lines: list }) },
        style: {
          display: 'inline-block', width: 16, height: 16, lineHeight: '15px', textAlign: 'center',
          borderRadius: '50%', fontSize: 11.5, fontWeight: 700, cursor: 'pointer', verticalAlign: 'middle',
          border: '1px solid ' + (open ? 'rgba(210,153,34,.95)' : 'rgba(210,153,34,.65)'),
          background: open ? 'rgba(210,153,34,.95)' : 'rgba(210,153,34,.20)',
          color: open ? '#1b1b1b' : '#c98a12',
          opacity: open ? 1 : .95,
        },
      }, open ? '\u00d7' : '?')
    }

    // 点击问号后原地展开的说明块（不遮挡面板，右上可收起）
    const InlineHelp = ({ content, onClose }) => !content ? null : h('div', {
      style: {
        marginTop: 8, padding: '10px 12px', borderRadius: 8,
        background: 'rgba(226,143,120,.10)', border: '1px solid rgba(226,143,120,.45)',
      },
    },
      h('div', { style: { display: 'flex', alignItems: 'center', marginBottom: 6 } },
        h('strong', { style: { fontSize: 12.5 } }, '说明'),
        h('span', { style: { flex: 1 } }),
        h('button', {
          onClick: onClose,
          style: { cursor: 'pointer', border: 'none', background: 'transparent', color: 'inherit', fontSize: 11.5, opacity: .75 },
        }, '收起')),
      content.map((line, i) => h('div', { key: i, style: { marginTop: i ? 6 : 0, fontSize: 12.5, lineHeight: 1.75, whiteSpace: 'pre-wrap' } }, line)))
    const sectionTitle = text => h('div', {
      style: {
        margin: '14px 0 6px', fontWeight: 600, fontSize: 13.5,
        paddingLeft: 6, borderLeft: '3px solid rgba(64,150,255,.9)',
      },
    }, text)
    const mono = { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12.5 }

    const FILTERS = [
      ['all', '显示全部'],
      ['input', '输入命中'],
      ['prev', '正文/开场白命中'],
      ['constant', '蓝灯常驻'],
      ['cache', '绿灯缓存'],
      ['noncache', '非缓存绿灯'],
      ['none', '不在上下文'],
    ]

    function Settings({ callHost }) {
      const [help, setHelp] = useState(null)
      const [cfg, setCfg] = useState(null)
      const [msg, setMsg] = useState('')
      // 输入框用字符串暂存，失焦才转数字；直接绑数字会让删空被 Number('') 顶成 0
      const [depthText, setDepthText] = useState('')
      const [budgetText, setBudgetText] = useState('')

      const load = async () => {
        try {
          setCfg(await callHost('wbhub/settings', { action: 'get' }))
        } catch (e) {
          setMsg(String((e && e.message) || e))
        }
      }
      useEffect(() => { load() }, [])
      useEffect(() => {
        if (!cfg) return
        setDepthText(String(cfg.scanDepth == null ? 2 : cfg.scanDepth))
        setBudgetText(String(cfg.budget == null ? 35000 : cfg.budget))
      }, [cfg])

      const save = async patch => {
        setMsg('')
        try {
          setCfg(await callHost('wbhub/settings', { action: 'set', patch }))
          setMsg('已保存，下一轮生效')
        } catch (e) {
          setMsg(String((e && e.message) || e))
        }
      }

      const inputStyle = {
        width: 62, padding: '2px 5px', borderRadius: 4, fontSize: 12,
        border: '1px solid rgba(127,127,127,.45)', background: 'transparent', color: 'inherit',
      }
      if (!cfg) return h('div', { style: dim }, '读取设置…')

      const HELP = [
        '作用：补 DSHT 自己送不到的绿灯（非常驻）条目。',
        '来源一：开场白命中。DSHT 的 worldbookScanMessages 会过滤 greeting，开场白提到的人物/设定不会触发绿灯；本插件按 0 楼把它算回扫描窗口并补送。',
        '来源二：DSHT 本轮正常扫描命中，但超过每轮 5 条上限或 8192 token 预算而被丢掉的条目。',
        '去重：先从上一轮请求探明仍残留在上下文里的绿灯缓存，再排除 DSHT 本轮会自行送出的绿灯；已经在上下文里的不再补。',
        '上下文状态：蓝灯常驻；DSHT 送出的静态绿灯随历史保留为「绿灯缓存」；动态求值绿灯与插件补送都归「非缓存绿灯」，其中插件补送标为「非缓存绿灯（补送）」。',
        '缓存：动态求值绿灯无法缓存；插件通过 turnSection 补送只在当前轮生效，不写入历史绿灯缓存。',
        '位置：补送内容拼在本轮 user 尾部、runtime-preset-back 之前，按全价计费、不享前缀缓存。',
      ]

      const field = (title, desc, node) => h('div', { style: { marginTop: 12 } },
        h('div', { style: { fontWeight: 600, fontSize: 12.5 } }, title),
        h('div', { style: { marginTop: 4 } }, node),
        h('div', { style: { ...dim, fontSize: 11.5, marginTop: 4 } }, desc))

      const numField = (title, desc, text, setText, key, fallback) => field(title, desc,
        h('input', {
          type: 'number', min: 0, style: inputStyle, value: text,
          onChange: e => setText(e.target.value),
          onBlur: () => {
            const raw = String(text).trim()
            if (raw === '') { setText(String(fallback)); return }
            const n = Number(raw)
            if (Number.isFinite(n)) save({ [key]: n })
            else setText(String(fallback))
          },
        }))

      return h('div', { style: { marginBottom: 14 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { fontWeight: 600, fontSize: 15 } }, '⚙ 绿灯补送（开场白＋超限漏选）'),
          moduleHelpDot(HELP, help, 'persist', setHelp),
          h('button', {
            type: 'button', role: 'switch',
            onClick: () => save({ enabled: cfg.enabled === false }),
            style: {
              width: 42, height: 22, borderRadius: 11, border: 'none', cursor: 'pointer', padding: 0,
              position: 'relative', background: cfg.enabled === false ? 'rgba(127,127,127,.45)' : 'rgba(226,143,120,.95)',
            },
          }, h('span', {
            style: {
              position: 'absolute', top: 2, left: cfg.enabled === false ? 2 : 22,
              width: 18, height: 18, borderRadius: '50%', background: '#fff',
            },
          })),
          h('span', { style: { ...dim, fontSize: 12.5 } }, cfg.enabled === false ? '已关闭' : '已开启')),
        help && help.id === 'persist' ? h(InlineHelp, { content: help.lines, onClose: () => setHelp(null) }) : null,
        h('div', { style: { ...dim, fontSize: 12, marginTop: 4 } }, '只补 DSHT 未发送的绿灯条目：开场白命中项，以及 DSHT 本轮命中但因 5 条上限或预算被淘汰的项；已在绿灯缓存里的不重复送。插件补送属于非缓存绿灯（补送），只在当前轮生效、不缓存。'),
        h('div', {
          style: { marginTop: 8, padding: '10px 12px', borderRadius: 8, background: 'rgba(127,127,127,.10)', border: '1px solid rgba(127,127,127,.22)' },
        },
          numField('默认扫描深度（消息条数）', '条目自己设了「扫描消息数」时按条目走，这里只在条目没设时生效。开场白按 0 楼计入；0=不扫，1=仅本轮输入，2=本轮输入+开场白/上一条消息（与 DSHT 世界书默认一致）。', depthText, setDepthText, 'scanDepth', 2),
          numField('单轮补送预算（token）', '0~60000，0 表示一条都不补。补送候选只来自开场白命中与 DSHT 超限漏选；按 BM25 得分降序逐条判断，整条放不进预算就跳过，不会切成残缺的几片。DSHT 自己的世界书预算是 8192，本项是插件补送部分的额外预算。', budgetText, setBudgetText, 'budget', 35000)),
        msg ? h('div', { style: { color: '#3fb950', fontSize: 11.5, marginTop: 8 } }, msg) : null,
      )
    }

    function Panel({ gameId, callHost }) {
      const [help, setHelp] = useState(null)
      const dot = (id, lines) => moduleHelpDot(lines, help, id, setHelp)
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(false)
      const [turn, setTurn] = useState(undefined)
      // 默认勾选除「常驻」外的全部：常驻条目每轮固定进前缀，不参与关键词与补送，默认折起来。
      // 注意不含 'all'——'all' 只是「全选」按钮的开关态，不是过滤条件。
      const [active, setActive] = useState(() => new Set(FILTERS.map(f => f[0]).filter(k => k !== 'constant' && k !== 'all')))
      const [showDiag, setShowDiag] = useState(false)

      const load = async (nextTurn) => {
        if (!gameId) return
        setLoading(true)
        setError('')
        try {
          const res = await callHost('wbmon/snapshot', { gameId, turn: nextTurn ?? turn })
          setData(res)
          if (res?.turn) setTurn(res.turn)
          else if (nextTurn === undefined && res?.turns?.length) setTurn(res.turns[res.turns.length - 1])
        } catch (e) {
          setError(String(e?.message || e))
        } finally {
          setLoading(false)
        }
      }

      useEffect(() => { setData(null); setTurn(undefined); load(undefined) }, [gameId])

      const exportLog = async () => {
        if (!gameId) return
        try {
          const res = await callHost('wbmon/log/export', { gameId })
          if (!res?.ok) { setError(String(res?.message || '导出失败')); return }
          const blob = new Blob([res.markdown || ''], { type: 'text/markdown;charset=utf-8' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = res.filename || '世界书召回日志.md'
          document.body.appendChild(a)
          a.click()
          a.remove()
          setTimeout(() => URL.revokeObjectURL(url), 2000)
        } catch (e) {
          setError(String(e?.message || e))
        }
      }

      // 表格排序：MVU → 蓝灯(常驻) → 绿灯(非常驻) → 临时 → 禁用；同组保持原顺序
      const typeRank = row => (row.isMvu ? 0
        : row.enabled === false ? 4
        : row.constant ? 1
        : row.isTemp ? 3 : 2)
      const rows = useMemo(() => {
        const list = Array.isArray(data?.theory) ? data.theory : []
        const kept = list.filter(row => {
          // 'all' 不参与过滤：它只表示「子项是否全勾」，不能让未勾的「常驻」漏出来
          if (active.has('input') && row.fromInput.length) return true
          if (active.has('prev') && (row.fromPrev.length || (row.fromGreeting && row.fromGreeting.length))) return true
          if (active.has('constant') && row.contextKind === 'constant') return true
          if (active.has('cache') && row.contextKind === 'cache') return true
          if (active.has('noncache') && (row.contextKind === 'noncache' || row.contextKind === 'plugin')) return true
          if (active.has('none') && (!row.contextKind || row.contextKind === 'none')) return true
          return false
        })
        return kept.slice().sort((a, b) => typeRank(a) - typeRank(b))
      }, [data, active])

      const tools = Array.isArray(data?.tools) ? data.tools : []
      const diag = data?.diag || null
      const allRows = Array.isArray(data?.theory) ? data.theory : []
      const ctxCounts = data?.contextCounts || allRows.reduce((acc, row) => {
        const kind = row?.contextKind || 'none'
        acc[kind] = (acc[kind] || 0) + 1
        return acc
        }, { constant: 0, cache: 0, noncache: 0, plugin: 0, none: 0 })
      const pluginTok = (data?.injected?.sections || []).filter(s => s.source === 'plugin').reduce((a, s) => a + (Number(s.tok) || 0), 0)
      const nonCacheTotal = (Number(ctxCounts.noncache) || 0) + (Number(ctxCounts.plugin) || 0)
      return h('div', { style: root },
        h(Settings, { callHost }),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('strong', { style: { fontSize: 13.5, fontWeight: 600 } }, '世界书监控'),
          dot('monitor', [
            '用途：只读观测面板，不修改任何数据。',
            '内容：本局可参与召回的条目（卡内条目、绑定世界书、插件注册条目）、DSHT 本轮召回，以及实际进入上下文的绿灯正文。',
            '轮次：以 DSHT 楼层号计。切换开场白会占用楼层编号，所以后面会标出本局有哪些空轮——用 DSHT 轮号减去空轮数，就是实际游玩轮数。',
            '在上下文只分三类：蓝灯常驻、绿灯缓存、非缓存绿灯；插件补送标为「非缓存绿灯（补送）」。动态求值绿灯与插件补送都不缓存。',
          ]),
          h('button', {
            onClick: () => load(turn), disabled: loading,
            style: { fontSize: 12.5, padding: '3px 10px', cursor: 'pointer' },
          }, loading ? '读取中…' : '刷新'),
          Array.isArray(data?.turns) && data.turns.length
            ? h('select', {
                value: turn ?? '', onChange: e => { const v = Number(e.target.value); setTurn(v); load(v) },
                style: { fontSize: 12.5, padding: '3px 6px' },
              }, data.turns.slice().reverse().map(t => h('option', { key: t, value: t }, '第 ' + t + ' 轮')))
            : null,
          h('button', {
            onClick: () => setShowDiag(!showDiag),
            style: { fontSize: 12, padding: '3px 8px', cursor: 'pointer' },
          }, showDiag ? '隐藏诊断' : '诊断'),
    h('button', {
      onClick: exportLog,
      title: '导出本局的召回日志（每轮：输入 + 命中关键词 + 两种注入 + 正文）',
      style: { fontSize: 12, padding: '3px 8px', cursor: 'pointer' },
    }, '导出日志'),
        ),
        help && help.id === 'monitor' ? h(InlineHelp, { content: help.lines, onClose: () => setHelp(null) }) : null,

        error ? h('div', { style: { color: '#ff6b6b', marginTop: 8, fontSize: 13 } }, '错误：' + error) : null,
        !gameId ? h('div', { style: { ...dim, marginTop: 8 } }, '未打开对局') : null,

        data ? h('div', { style: { marginTop: 8, fontSize: 12.5 } },
          h('span', { style: { fontWeight: 600, color: '#4c9aff' } },
            '当前第 ' + (data.turn ?? '?') + ' 轮'
            ),
          data.emptyTurns && data.emptyTurns.length
            ? h('span', { style: { marginLeft: 6, color: '#d29922', fontSize: 11.5 } },
                '空轮 ' + data.emptyTurns.length + ' 个：' + data.emptyTurns.join(','))
            : null,
          h('span', { style: { margin: '0 8px', ...dim } }, '·'),
          h('span', null, '条目 ', h('b', null, String(allRows.length))),
          h('span', { style: { margin: '0 8px', ...dim } }, '·'),
          h('span', null, '蓝灯常驻 ', h('b', null, String(ctxCounts.constant || 0))),
          h('span', { style: { margin: '0 8px', ...dim } }, '·'),
          h('span', null, '绿灯缓存 ', h('b', null, String(ctxCounts.cache || 0))),
          h('span', { style: { margin: '0 8px', ...dim } }, '·'),
          h('span', null, '非缓存绿灯 ', h('b', null, String(nonCacheTotal)), '（补送 ', h('b', null, String(ctxCounts.plugin || 0)), '）'),
          h('span', { style: { margin: '0 8px', ...dim } }, '·'),
          h('span', null, 'DSHT注入段 ', h('b', null, Number(data.injectedTok ?? 0).toLocaleString('en-US')), ' token'),
          h('span', { style: { margin: '0 8px', ...dim } }, '·'),
          h('span', null, '补送 ', h('b', null, pluginTok.toLocaleString('en-US')), ' token'))
        : null,

        showDiag && diag ? h('div', {
          style: { marginTop: 8, padding: 8, borderRadius: 6, background: 'rgba(127,127,127,.12)', ...mono },
        }, [
          ...Object.entries(diag).map(([k, v]) => h('div', { key: k }, k + ': ' + String(v))),
          h('div', { key: 'rm' }, 'recallMessage: ' + (data?.recallMessage || '（空）')),
          data?.cardBookError ? h('div', { key: 'cbe', style: { color: '#ff6b6b', marginTop: 4 } }, '读卡世界书失败：' + data.cardBookError) : null,
          data?.cardBookFile ? h('div', { key: 'cbf', style: { ...dim, marginTop: 4 } }, '卡内嵌世界书：' + data.cardBookFile) : null,
          h('div', { key: 'pool', style: { whiteSpace: 'pre-wrap', marginTop: 4 } }, '全部条目（' + (data?.theory || []).length + '）：' + ((data?.theory || []).map(r => r.title).join(' / ') || '（空）')),
        ]) : null,

          data ? h('div', null,
            h('div', { style: { marginTop: 10, display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' } },
            h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, '筛选'),
            dot('filter', [
              '这些复选框是表格的过滤器：勾上后只显示满足该条件的条目，可多选，结果是并集。',
              '输入命中：关键词出现在玩家本轮发言里。',
              '正文/开场白命中：关键词出现在上一轮正文或本局实际使用的开场白里。',
              '蓝灯常驻：固定进入系统提示前缀。',
              '绿灯缓存：DSHT 送出并随历史保留的静态绿灯正文；下一轮仍在上下文里。',
              '非缓存绿灯：本轮在上下文但不随历史缓存的绿灯，动态求值绿灯与插件补送项都归这里；插件补送显示为「非缓存绿灯（补送）」。',
              '不在上下文：本轮请求中没有该条目正文。'
            ]),
            FILTERS.map(([key, label]) => {
              // 「显示全部」的勾选态由子项推导，不是自己存一个 'all'
              const subKeys = FILTERS.map(f => f[0]).filter(k => k !== 'all')
              const allOn = subKeys.every(k => active.has(k))
              return h('label', { key, style: { cursor: 'pointer', whiteSpace: 'nowrap', fontSize: 12.5 } },
              h('input', {
              type: 'checkbox', checked: key === 'all' ? allOn : active.has(key), style: { marginRight: 4, verticalAlign: 'middle' },
              onChange: () => {
                if (key === 'all') {
                  // 全勾 ↔ 全不选（'all' 自身永不进集合）
                  setActive(allOn ? new Set() : new Set(subKeys))
                  return
                }
                const next = new Set(active)
                next.has(key) ? next.delete(key) : next.add(key)
                setActive(next)
              },
            }), label)
            })
            ),
            help && help.id === 'filter' ? h(InlineHelp, { content: help.lines, onClose: () => setHelp(null) }) : null,
          ) : null,

        data ? [
            (() => {
              const all = data.injected?.sections || []
              const green = all.filter(s => s.constant !== true)
              const off = green.filter(s => s.source === 'official')
              const plg = green.filter(s => s.source === 'plugin')
              const sum = list => list.reduce((a, s) => a + (s.tok || 0), 0)
              return sectionTitle('本轮绿灯正文（DSHT 官方 ' + off.length + ' 条 ' + sum(off).toLocaleString('en-US') + ' token · 补送 ' + plg.length + ' 条 ' + sum(plg).toLocaleString('en-US') + ' token）')
            })(),
            h('div', { style: { fontSize: 12, marginBottom: 6, ...dim } }, '只统计绿灯（非常驻）条目。DSHT 官方送入的静态绿灯计入绿灯缓存，动态求值绿灯不缓存；插件补送标为「非缓存绿灯（补送）」，只在当前轮生效。蓝灯常驻条目与 DSHT 其它结构块不计入。'),
            (() => {
              const dupes = data.injected?.dupes || []
              return h('div', { style: { fontSize: 12, marginBottom: 10, ...dim } },
                '插件补送是否重复 DSHT 官方送入的条目：',
                dupes.length
                  ? h('span', { style: { color: '#ff6b6b' } },
                      '已检测到重复注入，' + dupes.map(d => d.title + '（官方 ' + Number(d.officialTok || 0).toLocaleString('en-US') + ' token / 插件 ' + Number(d.pluginTok || 0).toLocaleString('en-US') + ' token）').join('、'))
                  : h('span', { style: { color: '#3fb950' } }, '未发现重复注入'))
            })(),
            (() => {
              const dropped = data.injected?.dropped || []
              const capacity = Number(data.injected?.capacity) || 0
              const sentCount = Number(data.injected?.sentCount) || 0
              const usedTok = Number(data.injected?.usedTok) || 0
              const budget = Number(data.injected?.budget) || 0
              const budgetText = '预算 ' + usedTok.toLocaleString('en-US') + ' / ' + budget.toLocaleString('en-US') + ' token'
              const head = '插件补送：送出 ' + sentCount + ' 条，' + budgetText
              if (!dropped.length) {
                return h('div', { style: { fontSize: 12, marginBottom: 10, ...dim } }, head + '，未超限。')
              }
              // 两种丢弃原因分开写：整条放不进预算 vs 段落容量用尽
              const byBudget = dropped.filter(d => d && d.reason === 'budget')
              const byCapacity = dropped.filter(d => d && d.reason !== 'budget')
              const parts = []
              if (byBudget.length) parts.push('预算不足 ' + byBudget.length + ' 条（' + byBudget.map(d => d.title + ' 需 ' + d.need + ' tok').join('、') + '）')
              if (byCapacity.length) parts.push('段落容量用尽 ' + byCapacity.length + ' 条（' + byCapacity.map(d => d.title).join('、') + '）')
              return h('div', { style: { fontSize: 12, marginBottom: 10, ...dim } },
                head + '。',
                h('span', { style: { color: '#d29922' } }, '未补送：' + parts.join('；')))
            })(),
          sectionTitle('条目对照（' + rows.length + ' 条：卡内嵌世界书 ' + (data.cardEmbeddedCount ?? 0) + ' · 独立世界书 ' + (data.standaloneCount ?? 0) + ' · 临时条目 ' + (data.tempCount ?? 0) + '）'),
          h('table', { style: { width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' } },
            h('colgroup', null,
              h('col', { style: { width: '30%' } }),
              h('col', { style: { width: '9%' } }),
              h('col', { style: { width: '14%' } }),
              h('col', { style: { width: '11%' } }),
              h('col', { style: { width: '11%' } }),
              h('col', { style: { width: '8%' } }),
              h('col', { style: { width: '17%' } })),
            h('thead', null, h('tr', null,
              h('th', { style: th }, '标题'),
              h('th', { style: th }, 'token ', dot('chars', [
                '该条目正文的 token 估算，与 DSHT estimateWorldBookTokens 同算法（ASCII 4 字算 1，其它 0.6/字）。',
                '不是实际计费值，供应商口径会有 ±10% 偏差；用于横向比较条目轻重。',
                '分片补送的长条目按整条原文算；「本轮绿灯正文」里是各段实测值。',
              ])),
              h('th', { style: th }, '类型/通道 ', dot('type', [
                '蓝灯常驻：正文每轮写入系统提示前缀，不参与关键词匹配。',
                '绿灯·非常驻：不进固定前缀。DSHT 每轮扫描并最多取 5 条、8192 token；静态送出后进入绿灯缓存，动态求值项不缓存，超限漏选和开场白命中由插件补送。',
                '浅绿灯（临时）：其他插件（如 Narrative Anchor System）为本局注册的会话条目，召回由该插件自行管理，本插件不补送。',
                '紫灯（MVU 专用）：标题含 [mvu_update] 的条目，只在后台结算阶段读取，不进入正文。',
                '红灯（禁用）：条目已关闭，不进入任何环节。',
                '通道后缀：仅蓝灯常驻条目使用 prefix / tail；非常驻条目忽略该字段。',
              ])),
              h('th', { style: th }, '命中来源 ', dot('source', [
                '考察范围：该条目的关键词出现在本轮哪些文本里。',
                '输入：玩家本轮发言。',
                '正文：上一轮模型回复。',
                '开场白：本局实际使用的 0 楼；DSHT 默认不扫描，插件按扫描窗口单独纳入补送。',
                '命中只表示关键词出现，不代表已送出；在上下文状态看「在上下文内」一列。',
              ])),
              h('th', { style: th }, '本轮命中 ', dot('hit', [
                '命中：关键词在本轮输入、上一轮正文或开场白中出现。',
                '只表示关键词命中；条目是否还在上下文里见「在上下文内」。',
              ])),
              h('th', { style: th }, '得分 ', dot('score', [
                'DSHT 对命中条目算出的 BM25 分值。',
                '多个条目同时命中时按分值降序取前 5 条、预算内送入；插件补送项的分值来自插件自算。',
                '空值表示该条目本轮未被评分（未命中，或是常驻条目）。',
              ])),
              h('th', { style: th }, '在上下文内 ', dot('ctx', [
                '在上下文只分三类：',
                '蓝灯常驻：每轮固定写入系统提示前缀。',
                '绿灯缓存：DSHT 自己送出并随历史保留的静态绿灯正文；下一轮仍在上下文里。',
                '非缓存绿灯：本轮上下文里有、但不随历史缓存的绿灯（如动态求值绿灯）；插件补送显示为「非缓存绿灯（补送）」，只在当前轮存在。',
                '不在上下文：本轮请求中没有该条目正文。',
                '×N：同一标题在本轮注入段出现 N 次，属重复注入。',
              ])),
            )),
            help && ['type','source','hit','ctx','score'].includes(help.id)
              ? h('tbody', null, h('tr', null, h('td', { colSpan: 4, style: { padding: '0 0 6px' } },
                  h(InlineHelp, { content: help.lines, onClose: () => setHelp(null) }))))
              : null,
            h('tbody', null, rows.map(row => h('tr', {
              key: row.ref,
              style: row.constant ? { background: 'rgba(76,154,255,.07)' } : null,
            },
              h('td', { style: { ...td, fontWeight: 500 } },
                h('span', {
                  style: {
                    display: 'inline-block', width: 9, height: 9, borderRadius: '50%',
                    marginRight: 6, verticalAlign: 'middle',
                    background: row.isMvu ? '#a371f7'
                      : row.isTemp ? '#7ee787'
                      : row.constant ? '#4c9aff'
                      : (row.enabled === false ? '#ff6b6b' : '#3fb950'),
                  },
                }),
                row.title || row.ref),
              h('td', { style: { ...td, ...mono, whiteSpace: 'nowrap' } },
                (row.tok === null || row.tok === undefined || row.tok === 0)
                  ? h('span', { style: dim }, '—') : Number(row.tok).toLocaleString('en-US')),
              h('td', { style: td },
                row.isMvu
                  ? tag('MVU专用', '#a371f7')
                  : row.enabled === false
                    ? tag('禁用', '#ff6b6b')
                    : row.isTemp
                      ? tag('浅绿灯·临时', '#7ee787')
                      : row.constant
                        ? tag('蓝灯常驻', '#4c9aff')
                        : tag('绿灯·非常驻', '#3fb950'),
                row.constant && row.channel && row.channel !== 'auto' ? tag(row.channel, '#a371f7') : null),
              h('td', { style: td },
                row.fromInput.length ? tag('输入', '#3fb950') : null,
                row.fromPrev.length ? tag('正文', '#2ea043') : null,
              row.fromGreeting && row.fromGreeting.length ? tag('开场白', '#2ea043') : null,
                row.hits ? null : h('span', { style: { ...dim, opacity: .6 } }, '—')),
              h('td', { style: td, whiteSpace: 'nowrap' },
                row.hits ? tag('命中', '#3fb950') : h('span', { style: dim }, '无')),
              h('td', { style: { ...td, ...mono, whiteSpace: 'nowrap' } },
                (row.score === null || row.score === undefined)
                  ? h('span', { style: dim }, '—') : Number(row.score).toFixed(1)),
              h('td', { style: td },
                row.contextKind === 'constant' ? tag('蓝灯常驻', '#4c9aff')
                  : row.contextKind === 'cache' ? tag('绿灯缓存', '#3fb950')
                    : row.contextKind === 'plugin' ? tag('非缓存绿灯（补送）', '#d29922')
                      : row.contextKind === 'noncache' ? tag('非缓存绿灯', '#d29922')
                        : h('span', { style: dim }, '不在上下文'),
                row.injectedTimes > 1 ? tag('×' + row.injectedTimes, '#ff6b6b') : null),
            )))),

          sectionTitle('DSHT 本轮召回（官方送入：静态进绿灯缓存，动态不缓存）'),
          h('div', { style: { fontSize: 12.5 } },
            (data.candidates || []).map(c => h('div', { key: 'c' + c.ref },
              h('span', { style: dim }, '候选 '), c.title || c.ref,
              c.reason ? h('span', { style: { ...dim, ...mono } }, '  [' + c.reason + ']') : null)),
            (data.outputs || []).map(o => h('div', { key: 'o' + o.ref },
              h('span', { style: dim }, '官方送入 '), o.title || o.ref,
              h('span', { style: { ...dim, ...mono } }, '  ' + Number(o.tok || 0).toLocaleString('en-US') + ' token'))),
            !(data.candidates || []).length && !(data.outputs || []).length
              ? h('div', { style: dim }, '本轮无召回记录') : null,
          ),


          sectionTitle(`工具检索（${tools.length}）`),
          tools.length
            ? h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
                h('thead', null, h('tr', null,
                  ['轮', '工具', '参数', '结果', '命中'].map(t => h('th', { key: t, style: th }, t)))),
                h('tbody', null, tools.map((t, i) => h('tr', { key: i },
                  h('td', { style: td }, String(t.turn ?? '')),
                  h('td', { style: { ...td, ...mono } }, t.name),
                  h('td', { style: { ...td, ...mono, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, t.args),
                  h('td', { style: td }, Number(t.tok || 0).toLocaleString('en-US') + ' token'),
                  h('td', { style: td }, t.found ? tag('命中', '#3fb950') : tag('空', '#9aa4b2')),
                ))))
            : h('div', { style: dim }, '本轮无工具检索'),
        ] : null,
        
      )
    }

    return {
      name: 'tavern-plugin-wbmonitor',
      inject: ['tavernUi'],
      apply(ctx) {
        if (!(ctx.tavernUi.apiVersion >= 2)) return
        ctx.tavernUi.registerPanel({
          id: 'wbmon',
          title: '世界书中枢',
          keepMounted: false,
          render: ({ gameId }) => h(Panel, { gameId, callHost: ctx.tavernUi.callHost }),
        })
      },
    }
  },
})
