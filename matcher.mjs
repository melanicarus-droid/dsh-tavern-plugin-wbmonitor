// 触发词判定：与 DSH Tavern 宿主 lib/domain/worldbook-activation.js 的实现逐条对齐。
// 对齐基线：DSH Tavern 3.6.0（regexKey / literalMatch / keyMatch / keywordEvaluation）。
//
// 为什么要在插件里重写一份而不是 import 宿主模块：宿主没有把 activateWorldBook /
// matchesWorldBookKeywords 暴露给插件，直接 import 会耦合安装路径，换机器或版本升级即失效。
// 因此这里保持与宿主相同的语义，宿主若改进判定规则（例如新增 selectiveLogic 取值），
// 本文件需要同步检查。

const regexKeyCache = new Map()
const literalRegexCache = new Map()
const SINGLE_HAN_RE = /^\p{Script=Han}$/u
const WHITESPACE_RE = /\s/

const str = value => (value == null ? '' : String(value))

function cacheSetBounded(map, key, value, limit = 8192) {
  if (map.has(key)) map.delete(key)
  else if (map.size >= limit) map.delete(map.keys().next().value)
  map.set(key, value)
  return value
}

// `/正则/flags` 形式的触发词：去掉 g 与 y，否则 test() 会因为 lastIndex 产生状态。
function regexKey(value) {
  const raw = str(value)
  if (raw.charCodeAt(0) !== 47) return null
  if (regexKeyCache.has(raw)) {
    const hit = regexKeyCache.get(raw)
    regexKeyCache.delete(raw)
    regexKeyCache.set(raw, hit)
    return hit
  }
  const match = /^\/(.*)\/([dgimsuvy]*)$/.exec(raw)
  if (!match) return cacheSetBounded(regexKeyCache, raw, null)
  try {
    return cacheSetBounded(regexKeyCache, raw, new RegExp(match[1], match[2].replaceAll('g', '').replaceAll('y', '')))
  } catch (_error) {
    return cacheSetBounded(regexKeyCache, raw, null)
  }
}

// 单字中文别名必须独立成词；JS 的 \W 会把每个汉字都当成边界，所以另用 Unicode 字母边界。
function singleHanRegex(needle) {
  const key = 'han:' + needle
  const hit = literalRegexCache.get(key)
  if (hit !== undefined) {
    literalRegexCache.delete(key)
    literalRegexCache.set(key, hit)
    return hit
  }
  return cacheSetBounded(literalRegexCache, key, new RegExp('(?:^|[^\\p{L}\\p{N}\\p{M}_])' + needle + '(?=$|[^\\p{L}\\p{N}\\p{M}_])', 'u'))
}

function wholeWordRegex(needle) {
  const key = 'word:' + needle
  const hit = literalRegexCache.get(key)
  if (hit !== undefined) {
    literalRegexCache.delete(key)
    literalRegexCache.set(key, hit)
    return hit
  }
  let escaped
  try {
    escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return cacheSetBounded(literalRegexCache, key, new RegExp('(?:^|\\W)' + escaped + '(?:$|\\W)'))
  } catch (_error) {
    return cacheSetBounded(literalRegexCache, key, null)
  }
}

function literalMatch(text, key, entry, lowerText) {
  const sensitive = entry.caseSensitive === true
  const source = sensitive ? text : (lowerText !== undefined ? lowerText : text.toLocaleLowerCase())
  const needle = sensitive ? key : key.toLocaleLowerCase()
  if (needle === '') return false
  if (needle.length <= 2 && needle.charCodeAt(0) >= 0x2E80 && SINGLE_HAN_RE.test(needle)) {
    return source.includes(needle) && singleHanRegex(needle).test(source)
  }
  if (entry.matchWholeWords !== true || WHITESPACE_RE.test(needle)) return source.includes(needle)
  if (!source.includes(needle)) return false
  const regex = wholeWordRegex(needle)
  return regex ? regex.test(source) : true
}

function keyMatch(text, value, entry, lowerText) {
  const key = str(value).trim()
  if (key === '') return false
  const regex = regexKey(key)
  if (regex !== null) return regex.test(text)
  return literalMatch(text, key, entry, lowerText)
}

const stringList = values => {
  if (!Array.isArray(values) || !values.length) return []
  const out = []
  for (const value of values) {
    const key = str(value).trim()
    if (key) out.push(key)
  }
  return out
}

export function primaryKeysOf(entry) {
  return stringList(entry?.primaryKeys ?? entry?.keys ?? entry?.key)
}

export function secondaryKeysOf(entry) {
  return stringList(entry?.secondaryKeys)
}

/**
 * 判定一个条目是否被这段文本命中，语义与宿主 keywordEvaluation 相同。
 * 返回 { matched, primary, secondary }，primary/secondary 是命中的触发词原文。
 */
export function evaluateEntry(entry, text) {
  const body = str(text)
  const lowerBody = body.toLocaleLowerCase()
  const hits = keyList => {
    if (!keyList.length) return []
    const matched = []
    for (const key of keyList) if (keyMatch(body, key, entry, lowerBody)) matched.push(key)
    return matched
  }
  const primary = hits(primaryKeysOf(entry))
  const secondaryKeys = secondaryKeysOf(entry)
  const secondary = primary.length > 0 && entry?.selective === true && secondaryKeys.length ? hits(secondaryKeys) : []
  let secondaryPassed = true
  if (primary.length > 0 && entry?.selective === true && secondaryKeys.length) {
    switch (Number(entry?.selectiveLogic) || 0) {
      case 1: secondaryPassed = secondary.length !== secondaryKeys.length; break
      case 2: secondaryPassed = secondary.length === 0; break
      case 3: secondaryPassed = secondary.length === secondaryKeys.length; break
      default: secondaryPassed = secondary.length > 0
    }
  }
  return { matched: primary.length > 0 && secondaryPassed, primary, secondary }
}

export function matchesEntry(entry, text) {
  return evaluateEntry(entry, text).matched
}

// BM25 语料与宿主一致：标题 + 主触发词 + 次触发词 + 正文（worldbook-auto-injection.js 的 indexFor）。
export function bm25Document(entry, title, content) {
  return [
    str(title),
    ...primaryKeysOf(entry),
    ...secondaryKeysOf(entry),
    str(content),
  ].join('\n')
}
