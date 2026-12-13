// 世界书监控插件 · 浏览器侧（侧栏面板）
// 只展示宿主侧 wbmon/snapshot 的结果，不往上下文写任何东西。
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
      ['prev', '正文命中'],
      ['out', '已注入'],
      ['cooling', '冷却中'],
      ['constant', '常驻'],
      ['idle', '本轮无命中'],
    ]

    function Settings({ callHost }) {
      const [help, setHelp] = useState(null)
      const [cfg, setCfg] = useState(null)
      const [msg, setMsg] = useState('')
      // 输入框用字符串暂存，失焦才转数字；直接绑数字会让删空被 Number('') 顶成 0
      const [depthText, setDepthText] = useState('')
      const [maxText, setMaxText] = useState('')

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
        setDepthText(String(cfg.scanDepth == null ? 4 : cfg.scanDepth))
        setMaxText(String(cfg.maxEntries == null ? 5 : cfg.maxEntries))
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
        '作用：为绿灯（非常驻）条目在十轮冷却期内做补送。',
        '机制：官方召回送出一次后即进入十轮冷却；补充命中在冷却期内继续按关键词命中把条目正文送入本轮。代价是补送内容拼在当轮尾部，按全价计费、不享前缀缓存，并相应增加本轮输入长度。',
        '去重：官方本轮已经送出的条目不重复补；同一标题在注入段里重复出现时也不会再补第二次。',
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
          h('span', { style: { fontWeight: 600, fontSize: 15 } }, '⚙ 补充命中'),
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
        h('div', { style: { ...dim, fontSize: 12, marginTop: 4 } }, '默认开启：绿灯档案命中后，即使处于官方十轮冷却，也继续每轮送到正文。不对其他插件生成的临时条目生效。'),
        h('div', {
          style: { marginTop: 8, padding: '10px 12px', borderRadius: 8, background: 'rgba(127,127,127,.10)', border: '1px solid rgba(127,127,127,.22)' },
        },
          numField('检索深度（消息条数）', '0=关闭；1=仅当轮输入；2=当轮输入+上轮正文', depthText, setDepthText, 'scanDepth', 4),
          numField('单轮补充最大条目', '范围 0~80。宿主对单个来源限 20 条，插件分四片注册扩容：命中少时只有前几片出条目，不会多送。命中的条目先剔除官方本轮已发送的，再按 BM25 得分降序（同分按条目 order 升序），取设置的最大条目数量补送', maxText, setMaxText, 'maxEntries', 5)),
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
      // 默认全勾：一打开就列出全部条目
      const [active, setActive] = useState(() => new Set(FILTERS.map(f => f[0])))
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

      // 表格排序：MVU → 蓝灯(常驻) → 绿灯(非常驻) → 临时 → 禁用；同组保持原顺序
      const typeRank = row => (row.isMvu ? 0
        : row.enabled === false ? 4
        : row.constant ? 1
        : row.isTemp ? 3 : 2)
      const rows = useMemo(() => {
        const list = Array.isArray(data?.theory) ? data.theory : []
        const kept = list.filter(row => {
          if (active.has('all')) return true
          if (active.has('input') && row.fromInput.length) return true
          if (active.has('prev') && row.fromPrev.length) return true
          if (active.has('out') && row.inOutput) return true
          if (active.has('cooling') && row.coolingDown) return true
          if (active.has('constant') && row.constant) return true
          if (active.has('idle') && !row.hits && !row.constant) return true
          return false
        })
        return kept.slice().sort((a, b) => typeRank(a) - typeRank(b))
      }, [data, active])

      const tools = Array.isArray(data?.tools) ? data.tools : []
      const diag = data?.diag || null
      return h('div', { style: root },
        h(Settings, { callHost }),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('strong', { style: { fontSize: 13.5, fontWeight: 600 } }, '世界书监控'),
          dot('monitor', [
            '用途：只读观测面板，不修改任何数据。',
            '内容：本局可参与召回的条目（卡内条目、绑定世界书、插件注册条目）、本轮召回结果、以及实际拼进请求末尾的世界书正文。',
            '轮次：以宿主楼层号计。切换开场白会占用楼层编号，所以后面会标出本局有哪些空轮——用宿主轮号减去空轮数，就是实际游玩轮数。',
            '判定：常驻与冷却中取宿主判定结果；插件送达按注入段正文比对。',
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
          h('span', null, '条目 ', h('b', null, String((data.theory || []).length))),
          h('span', { style: { margin: '0 8px', ...dim } }, '·'),
          h('span', null, '常驻段(候选准备) ', h('b', null, String(data.constantWorldbookChars ?? 0)), ' 字'),
          h('span', { style: { margin: '0 8px', ...dim } }, '·'),
          h('span', null, '注入段 ', h('b', null, String(data.injected?.chars ?? 0)), ' 字'))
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
              '正文命中：关键词出现在上一轮正文或本局实际使用的开场白里。',
              '已注入：最终被送进注入段。',
              '冷却中：处于十轮冷却；常驻：蓝灯条目；本轮无命中：没匹配到关键词；工具检索：模型通过工具读过。'
            ]),
            FILTERS.map(([key, label]) => h('label', { key, style: { cursor: 'pointer', whiteSpace: 'nowrap', fontSize: 12.5 } },
              h('input', {
              type: 'checkbox', checked: active.has(key), style: { marginRight: 4, verticalAlign: 'middle' },
              onChange: () => {
                // 「显示全部」与其余项联动：勾它=全选；在全部状态下取消任一项=全部取消
                if (key === 'all') {
                  setActive(active.has('all') ? new Set() : new Set(FILTERS.map(f => f[0])))
                  return
                }
                // 子项全部勾满 → 自动点亮「显示全部」；取消任一子项 → 「显示全部」熄灭
                const next = new Set(active)
                next.delete('all')
                next.has(key) ? next.delete(key) : next.add(key)
                const allKeys = FILTERS.map(f => f[0]).filter(k => k !== 'all')
                if (allKeys.every(k => next.has(k))) next.add('all')
                setActive(next)
              },
            }), label))
            ),
            help && help.id === 'filter' ? h(InlineHelp, { content: help.lines, onClose: () => setHelp(null) }) : null,
          ) : null,

        data ? [
            (() => {
              const all = data.injected?.sections || []
              const off = all.filter(s => s.source === 'official')
              const plg = all.filter(s => s.source === 'plugin')
              const sum = list => list.reduce((a, s) => a + (s.chars || 0), 0)
              return sectionTitle('实际注入段（DSHT ' + off.length + ' 条 ' + sum(off) + ' 字 · 插件 ' + plg.length + ' 条 ' + sum(plg) + ' 字）')
            })(),
            h('div', { style: { fontSize: 12.5, marginBottom: 4 } }, '补充命中插件是否重复注入 DSHT 已注入条目：'),
            (data.injected?.dupes || []).length
              ? h('div', {
                  style: { display: 'grid', gap: 4, marginBottom: 10, padding: '8px 10px', borderRadius: 6, background: 'rgba(255,107,107,.10)', border: '1px solid rgba(255,107,107,.45)' },
                },
                  h('div', { style: { fontWeight: 600, color: '#ff6b6b', fontSize: 12.5 } }, '已检测到插件重复注入：'),
                  data.injected.dupes.map((d, i) => h('div', { key: i, style: { fontSize: 12.5 } },
                    d.title,
                    h('span', { style: { ...dim, marginLeft: 8 } }, '官方 ' + d.officialChars + ' 字 / 插件 ' + d.pluginChars + ' 字'))))
              : h('div', { style: { color: '#3fb950', fontSize: 12.5, marginBottom: 10 } }, '未发现重复注入'),
            (() => {
              const secs = data.injected?.sections || []
              const official = secs.filter(s => s.source === 'official')
              const plugin = secs.filter(s => s.source === 'plugin')
              const pane = list => list.length
                ? h('div', { style: { display: 'grid', gap: 6, marginBottom: 8 } }, list.map((s, i) => h('div', {
                    key: i,
                    style: { padding: '8px 10px', borderRadius: 6, background: 'rgba(127,127,127,.10)', border: '1px solid rgba(127,127,127,.22)' },
                  },
                  h('div', { style: { fontWeight: 600, fontSize: 12.5, marginBottom: 4 } },
                    s.title, h('span', { style: { ...dim, fontWeight: 400, marginLeft: 6 } }, s.chars + ' 字')),
                  h('div', { style: { whiteSpace: 'pre-wrap', ...mono, maxHeight: 180, overflow: 'auto', ...dim } }, s.text))))
                : h('div', { style: dim }, '（无）')
            })(),

          sectionTitle('条目对照（' + rows.length + ' 条：卡内嵌世界书 ' + (data.cardEmbeddedCount ?? 0) + ' · 独立世界书 ' + (data.standaloneCount ?? 0) + ' · 临时条目 ' + (data.tempCount ?? 0) + '）'),
          h('table', { style: { width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' } },
            h('colgroup', null,
              h('col', { style: { width: '38%' } }),
              h('col', { style: { width: '15%' } }),
              h('col', { style: { width: '16%' } }),
              h('col', { style: { width: '12%' } }),
              h('col', { style: { width: '10%' } }),
              h('col', { style: { width: '14%' } })),
            h('thead', null, h('tr', null,
              h('th', { style: th }, '标题'),
              h('th', { style: th }, '类型/通道 ', dot('type', [
                '蓝灯（常驻）：正文每轮写入系统提示前缀，不参与关键词匹配。',
                '绿灯（非常驻）：不进固定前缀。宿主每轮按 BM25 排名取前 5 条注入，送过的进十轮冷却，其余只降级成标题提醒——命中不等于送达。',
                '浅绿灯（临时）：其他插件（如 Narrative Anchor System）为本局注册的会话条目，走宿主的插件来源通道，冷却与召回由该插件自行管理，本插件不进行补送，也不占卡内条目名额。',
                '紫灯（MVU 专用）：标题含 [mvu_update] 的条目，只在后台结算阶段读取，不进入正文。',
                '红灯（禁用）：条目已关闭，不进入任何环节。',
                '通道后缀：tail / prefix 表示条目被显式指定了注入位置。',
              ])),
              h('th', { style: th }, '命中来源 ', dot('source', [
                '考察范围：该条目的关键词出现在本轮哪些文本里。',
                '输入：玩家本轮发言。',
                '正文：上一轮模型回复，以及本局实际使用的开场白（开场白即正文 0 楼）。',
                '仅标出命中位置，不代表已送出——是否送出看「在上下文内」一列。',
              ])),
              h('th', { style: th }, '本轮命中 ', dot('hit', [
                '命中：关键词在本轮文本中出现。',
                '冷却中：该条目刚被送出过，仍在十轮冷却期内，官方本轮不发送。',
                '两个标记可同时出现；「无」表示本轮既未命中也不在冷却。',
              ])),
              h('th', { style: th }, '得分 ', dot('score', [
                '宿主对命中条目算出的 BM25 分值，仅关键词命中时存在。',
                '多个条目同时命中时按分值降序取前 5 条送入；场景信息等常驻条目没有分值。',
                '空值表示该条目本轮未被评分（未命中，或由其他通道注入）。',
              ])),
              h('th', { style: th }, '在上下文内 ', dot('ctx', [
                '该列描述条目正文本轮是否出现在请求中，可同时出现多个标记。',
                '常驻：每轮固定写入系统提示前缀。',
                '主动发出：DSH 召回将其送入本轮注入段。',
                '插件送达：本条在冷却期内由补充命中补送。',
                '被检索：模型通过工具读取过该条目。',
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
              h('td', { style: td },
                row.isMvu
                  ? tag('MVU专用', '#a371f7')
                  : row.isTemp
                    ? tag('绿灯（临时）', '#7ee787')
                    : row.constant
                      ? tag('常驻', '#4c9aff')
                      : row.enabled === false
                        ? tag('禁用', '#ff6b6b')
                        : tag('非常驻', '#3fb950'),
                row.channel && row.channel !== 'auto' ? tag(row.channel, '#a371f7') : null),
              h('td', { style: td },
                row.fromInput.length ? tag('输入', '#3fb950') : null,
                row.fromPrev.length ? tag('正文', '#2ea043') : null,
                row.hits ? null : h('span', { style: { ...dim, opacity: .6 } }, '—')),
              h('td', { style: td, whiteSpace: 'nowrap' },
                row.hits ? tag('命中', '#3fb950') : null,
                (row.reason === 'coolDown' || row.reason === 'cooldown') ? tag('冷却中', '#d29922') : null,
                !row.hits && !(row.reason === 'coolDown' || row.reason === 'cooldown')
                  ? h('span', { style: dim }, '无') : null),
              h('td', { style: { ...td, ...mono, whiteSpace: 'nowrap' } },
                (row.score === null || row.score === undefined)
                  ? h('span', { style: dim }, '—') : Number(row.score).toFixed(1)),
              h('td', { style: td },
                row.constant ? tag('常驻', '#4c9aff') : null,
                !row.constant && row.inOutput ? tag('主动发出', '#3fb950') : null,
                !row.constant && row.servedByPlugin ? tag('插件送达', '#d29922') : null,
                row.servedByTool ? tag('被检索', '#a371f7') : null,
                row.injectedTimes > 1 ? tag('×' + row.injectedTimes, '#ff6b6b') : null,
                !row.constant && !row.inOutput && !row.servedByPlugin && !row.servedByTool
                  ? h('span', { style: dim }, '无') : null),
            )))),

          sectionTitle('召回候选与注入'),
          h('div', { style: { fontSize: 12.5 } },
            (data.candidates || []).map(c => h('div', { key: 'c' + c.ref },
              h('span', { style: dim }, '候选 '), c.title || c.ref,
              c.reason ? h('span', { style: { ...dim, ...mono } }, '  [' + c.reason + ']') : null)),
            (data.outputs || []).map(o => h('div', { key: 'o' + o.ref },
              h('span', { style: dim }, '注入 '), o.title || o.ref,
              h('span', { style: { ...dim, ...mono } }, '  ' + o.chars + ' 字'))),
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
                  h('td', { style: td }, t.bytes + ' 字'),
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
