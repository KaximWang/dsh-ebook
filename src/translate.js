/**
 * 长文本翻译引擎：段落级分块 + 结构化批量回显 + 术语表按需注入 + 上文窗口 + 译后检查 + 段级缓存。
 *
 * 主要借鉴 bilingual_book_maker 的几处做法：
 * - 不再整章一次裸翻：按段落/短块组批，输入 `{"paragraphs":[{"id":n,"text":"..."}]}`，
 *   模型按 id 回传 `{"paragraphs":[{"id":n,"translation":"..."}]}`；对齐只认 id 不认位置，
 *   数量不符、id 重复/缺失、非空原文配空译文都算 `BatchMismatch`。
 * - 对齐失败或输出被截断时**不重问同一批**（同样的输入只会得到同样的错），
 *   而是把组拆成两半重跑；拆到单段仍失败才改用纯文本提示兜底。
 * - 术语表只注入当前组真正命中的词条（`<glossary>` 块），没命中不花 token；
 *   固定术语（用户文件）与自动抽取的术语分开存，合并时固定的优先并报告冲突。
 * - 组与组之间用上一组的原文/译文尾部做窗口上下文（window 模式），控制长度、不累积整本历史。
 * - 译后做低成本检查：照抄原文、比例异常、目标语言缺失（仍是大段源语言文字）、复读。
 * - 段级缓存：键含目标语言、模型、提示词版本与术语表指纹；换模型/改术语表自动失效，
 *   重跑只补失败或未译的段。
 *
 * 这里只管「文本 → 译文」的通用逻辑，不碰书库目录结构；章节缓存与全书拼装由 pipeline 负责。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 提示词/输出契约版本：改提示词或 JSON 形状时 +1，让旧段级缓存自动失效。 */
export const TRANSLATION_PROMPT_VERSION = 1

/** 默认风格要求（与旧 translateText 一致）。 */
export const DEFAULT_STYLE = '译文通顺可读，保留术语原文（首次出现时加括号），不省略、不改写、不添加译注。'

/** 一组源文本的估算 token 上限（约 900）。 */
export const CHUNK_TOKEN_BUDGET = 900

/** 一组最多多少段。 */
export const MAX_SEGMENTS_PER_CHUNK = 24

/** 上下文窗口最多带多少字符（原文+译文）。 */
export const CONTEXT_CHARS = 800

/** 整段送模型的最大输出 token（含推理模型的思考 token）。 */
export const DEFAULT_MAX_TOKENS = 8192

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

/** 批量回显没对齐（数量、id、空译文、解析失败或译后检查未通过）。触发拆半重试。 */
export class BatchMismatch extends Error {
  /** @param {string} message 说明。 */
  constructor(message) {
    super(message)
    this.name = 'BatchMismatch'
  }
}

/** 模型返回了空文本。不算传输错误，不原地重试；交给拆半/单段路径处理。 */
export class EmptyReply extends Error {
  /** @param {string} [message] 说明。 */
  constructor(message = '模型返回空文本') {
    super(message)
    this.name = 'EmptyReply'
  }
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

/**
 * sha1 前 12 位十六进制。
 * @param {string} text 输入。
 * @returns {string}
 */
function shortHash(text) {
  return createHash('sha1').update(String(text)).digest('hex').slice(0, 12)
}

/**
 * 章节正文指纹：正文被重新抽取/编辑后，旧的段级缓存不能再按段号复用。
 * @param {string} text 章节正文（不含 `## 标题` 行）。
 * @returns {string}
 */
export function textFingerprint(text) {
  return shortHash(String(text ?? '').replace(/\r\n?/g, '\n'))
}

/**
 * 估算文本 token 数：CJK 按 1 字 1 token，其余按 3.2 字符 1 token。
 * 只用于分组预算，不要求精确。
 * @param {string} text 文本。
 * @returns {number}
 */
export function estimateTokens(text) {
  const s = String(text ?? '')
  if (!s) return 0
  let cjk = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    if ((cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x20000 && cp <= 0x2fa1f)) cjk++
  }
  return Math.ceil(cjk + (s.length - cjk) / 3.2)
}

/**
 * 是否含至少一个字母（纯数字、分隔符、场景星号这类不用送翻译）。
 * @param {string} text 文本。
 * @returns {boolean}
 */
export function hasLetters(text) {
  return /\p{L}/u.test(String(text ?? ''))
}

/**
 * 把章节正文拆成段落块。段落以空行分隔（段内单换行保留）。
 * @param {string} text 正文（不含 `## 标题` 行）。
 * @returns {Array<{id:number, text:string, translatable:boolean}>}
 */
export function parseBlocks(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n').trim()
  if (!source) return []
  return source
    .split(/\n{2,}/)
    .map(part => part.trim())
    .filter(Boolean)
    .map((part, index) => ({ id: index, text: part, translatable: hasLetters(part) }))
}

/**
 * 用译文替换可译块，不可译块原样保留；块之间以空行连接。
 * @param {Array<{id:number, text:string, translatable:boolean}>} blocks 块。
 * @param {Record<string, string>|Map<number, string>} translations 译文（按块 id）。
 * @returns {string}
 */
export function serializeBlocks(blocks, translations) {
  return blocks.map(block => {
    if (!block.translatable) return block.text
    const value = translations instanceof Map ? translations.get(block.id) : translations?.[block.id]
    return typeof value === 'string' && value.trim() ? value.trim() : block.text
  }).join('\n\n')
}

/**
 * 把待译段按相邻顺序打包成组。
 * @param {Array<{id:number, text:string}>} items 待译段（按正文顺序）。
 * @param {object} [options] 选项。
 * @param {number} [options.tokenBudget] 单组估算 token 上限。
 * @param {number} [options.maxSegments] 单组最多段数。
 * @returns {Array<{segments: Array<{id:number, text:string}>}>}
 */
export function buildChunks(items, options = {}) {
  const tokenBudget = options.tokenBudget ?? CHUNK_TOKEN_BUDGET
  const maxSegments = options.maxSegments ?? MAX_SEGMENTS_PER_CHUNK
  const chunks = []
  let current = []
  let tokens = 0
  const flush = () => {
    if (current.length > 0) chunks.push({ segments: current })
    current = []
    tokens = 0
  }
  for (const item of items ?? []) {
    const cost = estimateTokens(item.text)
    if (current.length > 0 && (current.length >= maxSegments || tokens + cost > tokenBudget)) flush()
    current.push({ id: item.id, text: item.text })
    tokens += cost
  }
  flush()
  return chunks
}

// ---------------------------------------------------------------------------
// 术语表（Glossary）
// ---------------------------------------------------------------------------

const CJK_CHAR_RE = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/u
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u

/**
 * 词条的首/尾字符是不是「拉丁式词字符」（需要词边界，避免 Ann 命中 Announcement）。
 * CJK 边无词边界，按子串匹配（和 bilingual_book_maker 的规则一致）。
 * @param {string} ch 单个字符。
 * @returns {boolean}
 */
function needsWordGuard(ch) {
  return Boolean(ch) && !CJK_CHAR_RE.test(ch) && WORD_CHAR_RE.test(ch)
}

/**
 * 为一个词条构造匹配正则。
 * @param {{term:string, caseSensitive:boolean}} entry 词条。
 * @returns {RegExp}
 */
export function termPattern(entry) {
  const term = String(entry.term)
  const first = [...term][0] ?? ''
  const last = [...term].at(-1) ?? ''
  const left = needsWordGuard(first) ? '(?<![\\p{L}\\p{N}_])' : ''
  const right = needsWordGuard(last) ? '(?![\\p{L}\\p{N}_])' : ''
  const flags = `${entry.caseSensitive ? '' : 'i'}u`
  return new RegExp(`${left}${escapeRegExp(term)}${right}`, flags)
}

/**
 * 正则转义。
 * @param {string} text 文本。
 * @returns {string}
 */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 术语表：有序、去重的词条集合。
 * 条目形如 `{term, translation, note?, caseSensitive?}`。
 */
export class Glossary {
  /**
   * @param {Array<object>} [entries] 词条。
   */
  constructor(entries = []) {
    /** @type {Map<string, {term:string, translation:string, note:string, caseSensitive:boolean}>} */
    const deduped = new Map()
    for (const raw of entries ?? []) {
      if (!raw || typeof raw !== 'object') continue
      const term = String(raw.term ?? '').trim()
      const translation = String(raw.translation ?? '').trim()
      if (!term || !translation) continue
      const key = term.toLowerCase()
      if (!deduped.has(key)) {
        deduped.set(key, {
          term,
          translation,
          note: String(raw.note ?? '').trim(),
          caseSensitive: raw.caseSensitive === true,
        })
      }
    }
    this.entries = [...deduped.values()]
    this._matchers = this.entries.map(entry => ({ entry, re: termPattern(entry) }))
  }

  /** @returns {number} 词条数。 */
  get size() {
    return this.entries.length
  }

  /**
   * 按词条原文查（忽略大小写）。
   * @param {string} term 词条。
   * @returns {object|null}
   */
  lookup(term) {
    const key = String(term ?? '').trim().toLowerCase()
    return this.entries.find(entry => entry.term.toLowerCase() === key) ?? null
  }

  /**
   * 当前文本命中的词条（按术语表顺序）。
   * @param {string} text 文本。
   * @returns {Array<object>}
   */
  matches(text) {
    if (!text) return []
    const source = String(text)
    const hits = []
    for (const matcher of this._matchers) {
      if (matcher.re.test(source)) hits.push(matcher.entry)
    }
    return hits
  }

  /**
   * 给模型的 `<glossary>` 块：只含当前文本真正命中的词条；没命中返回空串。
   * @param {string} text 当前要翻译的文本。
   * @returns {string}
   */
  promptBlock(text) {
    const hits = this.matches(text)
    if (hits.length === 0) return ''
    const lines = hits.map(entry => `${entry.term} → ${entry.translation}${entry.note ? ` (${entry.note})` : ''}`)
    return [
      '<glossary>',
      ...lines,
      '</glossary>',
      'Use these translations verbatim in your translation.',
    ].join('\n')
  }

  /**
   * 合并另一份术语表：本表（固定术语）优先，冲突只报告不改写。
   * @param {Glossary} other 另一份。
   * @returns {{glossary: Glossary, conflicts: Array<{term:string, kept:string, dropped:string}>}}
   */
  merge(other) {
    const merged = [...this.entries]
    const conflicts = []
    for (const entry of other?.entries ?? []) {
      const mine = this.lookup(entry.term)
      if (!mine) merged.push(entry)
      else if (mine.translation !== entry.translation) {
        conflicts.push({ term: entry.term, kept: mine.translation, dropped: entry.translation })
      }
    }
    return { glossary: new Glossary(merged), conflicts }
  }

  /**
   * 序列化为 `term → translation # note` 行。
   * @returns {string}
   */
  toLines() {
    return this.entries
      .map(entry => `${entry.term} → ${entry.translation}${entry.note ? ` # ${entry.note}` : ''}`)
      .join('\n')
  }

  /**
   * 可直接落盘为 JSON 的对象。
   * @returns {{entries: Array<object>}}
   */
  toJSON() {
    return {
      entries: this.entries.map(entry => ({
        term: entry.term,
        translation: entry.translation,
        ...(entry.note ? { note: entry.note } : {}),
        ...(entry.caseSensitive ? { caseSensitive: true } : {}),
      })),
    }
  }

  /** @returns {string} 术语表指纹（缓存键的一部分）。 */
  get hash() {
    return shortHash(JSON.stringify(this.entries.map(entry => [entry.term, entry.translation, entry.note, entry.caseSensitive])))
  }
}

/**
 * 解析 `term → translation # note` 文本（兼容 `->`、`#` 注释与空行）。
 * @param {string} text 文本。
 * @returns {{entries: Array<object>, errors: Array<{line:number, message:string}>}}
 */
export function parseGlossaryText(text) {
  const entries = []
  const errors = []
  const lines = String(text ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/^\uFEFF/, '').trim()
    if (!line || line.startsWith('#')) continue
    let body = line
    let note = ''
    const hashAt = line.indexOf('#')
    if (hashAt >= 0) {
      note = line.slice(hashAt + 1).trim()
      body = line.slice(0, hashAt)
    }
    const match = /^(.*?)\s*(?:→|->)\s*(.*)$/.exec(body.trim())
    if (!match || !match[1].trim() || !match[2].trim()) {
      errors.push({ line: i + 1, message: '应为「原文词 → 译名 # 备注」' })
      continue
    }
    entries.push({ term: match[1].trim(), translation: match[2].trim(), ...(note ? { note } : {}) })
  }
  return { entries, errors }
}

/**
 * 读一本书的术语表：用户固定文件（glossary.json / glossary.txt）+ 自动抽取的
 * glossary.auto.json；固定词条优先，冲突报告出来但不静默覆盖。
 * JSON 文件顶层可带 `target`（目标语言）：带了且与当前目标语言不同就忽略该文件，
 * 免得把中文译名喂给英文翻译。自动抽取文件总会带 target。
 * @param {string} dir 书目录。
 * @param {string} [target] 当前目标语言；省略则不按语言过滤。
 * @returns {{glossary: Glossary, pinnedCount: number, autoCount: number, conflicts: Array<object>, errors: Array<object>}}
 */
export function loadGlossaryFiles(dir, target = '') {
  const dataDir = join(dir, '.dsh-ebook')
  const pinned = []
  const auto = []
  const errors = []

  const readJsonEntries = (file, bucket) => {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const fileTarget = !Array.isArray(parsed) && typeof parsed?.target === 'string' ? parsed.target.trim() : ''
    if (target && fileTarget && fileTarget !== String(target).trim()) return
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.entries) ? parsed.entries : [])
    for (const row of list) {
      const term = String(row?.term ?? '').trim()
      const translation = String(row?.translation ?? '').trim()
      if (term && translation) bucket.push({ term, translation, note: row?.note, caseSensitive: row?.caseSensitive === true })
    }
  }

  for (const [name, bucket] of [['glossary.json', pinned], ['glossary.txt', pinned], ['glossary.auto.json', auto]]) {
    const file = join(dataDir, name)
    if (!existsSync(file)) continue
    try {
      if (name.endsWith('.json')) readJsonEntries(file, bucket)
      else {
        const parsed = parseGlossaryText(readFileSync(file, 'utf8'))
        pinned.push(...parsed.entries)
        errors.push(...parsed.errors.map(item => ({ file: name, ...item })))
      }
    } catch (error) {
      errors.push({ file: name, message: `读取失败：${error.message}` })
    }
  }

  const pinnedGlossary = new Glossary(pinned)
  const autoGlossary = new Glossary(auto)
  const { glossary, conflicts } = pinnedGlossary.merge(autoGlossary)
  return { glossary, pinnedCount: pinnedGlossary.size, autoCount: autoGlossary.size, conflicts, errors }
}

/**
 * 让模型从正文节选里抽取人名/地名/专名与固定译名（≈ BabelDOC 的自动术语提取）。
 * @param {object} ai AI 客户端（complete）。
 * @param {object} params 参数。
 * @param {string} params.title 书名。
 * @param {string} [params.creator] 作者。
 * @param {string} params.target 目标语言。
 * @param {string} params.sampleText 正文节选。
 * @param {AbortSignal} [params.signal] 取消信号。
 * @param {(line:string)=>void} [params.log] 日志。
 * @returns {Promise<Glossary>}
 */
export async function extractGlossary(ai, params) {
  const { title, creator = '', target, sampleText, signal, log = () => {} } = params
  const system = '你是图书翻译项目的术语编辑。只输出 JSON 对象，不要任何解释或 Markdown 代码块。'
  const prompt = [
    `书名：《${title}》${creator ? `，作者：${creator}` : ''}`,
    `目标语言：${target}`,
    '',
    '下面是正文节选。请找出贯穿全书、需要固定译法的人名、地名、组织名、专有名词和反复出现的关键术语，并给出目标语言译名。',
    '只收会重复出现的词条，最多 30 条。只输出：{"entries":[{"term":"原文词","translation":"目标语译名","note":"可选：身份/性别/说明"}]}。',
    'note 只在有助于统一人称代词（他/她）或区分同名角色时填写；没有把握的不要编。',
    '',
    '正文节选：',
    String(sampleText ?? '').slice(0, 8000),
  ].join('\n')
  const raw = await requestWithRetry(ai, {
    system,
    prompt,
    maxTokens: 4096,
    temperature: 0.2,
    role: 'translate',
    signal,
  }, { retries: 2, log, signal })
  const obj = extractJsonObject(raw)
  const rows = Array.isArray(obj?.entries) ? obj.entries : (Array.isArray(obj) ? obj : null)
  if (!rows) throw new Error('术语抽取回复不是约定的 JSON')
  const entries = []
  for (const row of rows.slice(0, 40)) {
    if (!row || typeof row !== 'object') continue
    const term = String(row.term ?? '').trim()
    const translation = String(row.translation ?? '').trim()
    if (!term || !translation || term === translation || term.length > 80) continue
    entries.push({
      term,
      translation,
      ...(row.note ? { note: String(row.note).trim().slice(0, 60) } : {}),
    })
  }
  return new Glossary(entries)
}

// ---------------------------------------------------------------------------
// JSON 解析与批量对齐
// ---------------------------------------------------------------------------

/**
 * 从模型回复中提取第一个 JSON 对象（容忍 ```json 围栏、前后说明文字）。
 * @param {string} raw 回复。
 * @returns {object|null}
 */
export function extractJsonObject(raw) {
  if (typeof raw !== 'string') return null
  let text = raw.trim()
  if (!text) return null
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)
  if (fenced) text = fenced[1].trim()
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch { /* 继续扫描正文里的对象 */ }
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    const end = matchingBrace(text, start)
    if (end < 0) continue
    try {
      const parsed = JSON.parse(text.slice(start, end + 1))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch { /* 试下一个 */ }
  }
  return null
}

/**
 * 找与 start 处 `{` 配对的 `}`（跳过字符串里的括号）。
 * @param {string} text 文本。
 * @param {number} start `{` 的位置。
 * @returns {number} 配对 `}` 的位置，找不到为 -1。
 */
function matchingBrace(text, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * 从解析出的对象里取段落数组（兼容 paragraphs / translations / items）。
 * @param {object|null} obj 对象。
 * @returns {Array<any>|null}
 */
function pickItems(obj) {
  if (!obj || typeof obj !== 'object') return null
  for (const key of ['paragraphs', 'translations', 'items']) {
    if (Array.isArray(obj[key])) return obj[key]
  }
  return null
}

/**
 * 回显的 id 归一化：整数或纯数字字符串；布尔值等一律无效（与 bilingual_book_maker 的 `_echoed_id` 同规则）。
 * @param {any} value 回显值。
 * @returns {number|null}
 */
function normalizeId(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) return Number(value.trim())
  return null
}

/**
 * 按 id（不是位置）对齐回显：id 集合必须恰好是 0..n-1，无重复、无缺失；
 * 非空原文对应空译文视为对齐丢失。
 * @param {Array<{text:string}>} segments 发送的段。
 * @param {Array<any>} items 回显条目 `{id, translation}`。
 * @returns {string[]} 与 segments 顺序一致的译文。
 */
export function alignItems(segments, items) {
  const n = segments.length
  if (!Array.isArray(items)) throw new BatchMismatch('回复里没有 paragraphs 数组')
  if (items.length !== n) throw new BatchMismatch(`段落数不一致：期望 ${n}，得到 ${items.length}`)
  const byId = new Map()
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new BatchMismatch('段落条目不是对象')
    const id = normalizeId(item.id)
    if (id === null) throw new BatchMismatch(`条目 id 不是整数：${JSON.stringify(item.id)}`)
    if (byId.has(id)) throw new BatchMismatch(`重复的 id ${id}`)
    const text = item.translation ?? item.text ?? item.translated ?? ''
    byId.set(id, typeof text === 'string' ? text.trim() : '')
  }
  const out = []
  for (let i = 0; i < n; i++) {
    if (!byId.has(i)) throw new BatchMismatch(`缺少 id ${i}`)
    const text = byId.get(i)
    if (!text && String(segments[i].text ?? '').trim()) {
      throw new BatchMismatch(`第 ${i} 段译文为空（原文非空），对齐丢失`)
    }
    out.push(text)
  }
  return out
}

// ---------------------------------------------------------------------------
// 译后检查
// ---------------------------------------------------------------------------

/** @param {string} text 文本。 @returns {number} 字母数。 */
function countLetters(text) {
  return (String(text ?? '').match(/\p{L}/gu) ?? []).length
}

/**
 * 统计各文字系统的字母数（只关心常见几种）。
 * @param {string} text 文本。
 * @returns {Record<string, number>}
 */
function scriptCounts(text) {
  const source = String(text ?? '')
  return {
    han: (source.match(/\p{Script=Han}/gu) ?? []).length,
    kana: (source.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? []).length,
    hangul: (source.match(/\p{Script=Hangul}/gu) ?? []).length,
    cyrillic: (source.match(/\p{Script=Cyrillic}/gu) ?? []).length,
    latin: (source.match(/\p{Script=Latin}/gu) ?? []).length,
    arabic: (source.match(/\p{Script=Arabic}/gu) ?? []).length,
  }
}

/**
 * 文本的主导文字系统。
 * @param {string} text 文本。
 * @returns {string|null}
 */
function dominantScript(text) {
  const counts = scriptCounts(text)
  let best = null
  let top = 0
  for (const [name, n] of Object.entries(counts)) {
    if (n > top) { top = n; best = name }
  }
  return top > 0 ? best : null
}

/**
 * 输出里「不属于目标文字系统、且在原文里找不到同形词」的字母数。
 * 用来识别模型的英文拒答（如 "Sorry, I haven't learned..."）或整段换成第三种语言。
 * @param {string} output 译文。
 * @param {string} source 原文。
 * @param {string[]} expected 目标文字系统列表。
 * @returns {number}
 */
function foreignTokenLetters(output, source, expected) {
  const src = String(source ?? '').toLowerCase()
  let foreign = 0
  for (const match of String(output ?? '').matchAll(/\p{L}{3,}/gu)) {
    const token = match[0]
    const scripts = scriptCounts(token)
    if (expected.some(name => (scripts[name] ?? 0) > 0)) continue
    if (!src.includes(token.toLowerCase())) foreign += token.length
  }
  return foreign
}

/** 常见英文虚词/副词：中文等非拉丁译文中出现这些词、且原文没有同形词，视为模型漏译。
 *  只收几乎不可能作为品牌/专名保留的词，避免像 Chanel、Lexus 这类正常音译外文名被误伤。 */
const COMMON_EN_WORDS = new Set((
  'people this that with from have has had been were was are will would should could cannot about after before because '
  + 'between through during without within against toward towards upon while where when which whose whom their there '
  + 'these those being having doing really actually probably usually often sometimes always never however therefore '
  + 'moreover furthermore instead otherwise meanwhile basically regularly supposedly apparently obviously simply totally '
  + 'completely exactly finally especially particularly generally normally typically originally suddenly immediately '
  + 'eventually needed glossy basics somehow spontaneous vintage circumstances former wife january'
).split(' '))

/**
 * 输出里混入的常见英文词数（原文里没有同形词的才算）。
 * @param {string} output 译文。
 * @param {string} source 原文。
 * @returns {number}
 */
function englishResidueCount(output, source) {
  const src = String(source ?? '').toLowerCase()
  // 括号里保留的原文/术语不算漏译：香奈儿（Chanel）、一月（January）这类是允许的
  const bare = String(output ?? '').replace(/（[^（）]*）|\([^()]*\)/g, ' ')
  const found = new Set()
  for (const match of bare.matchAll(/(?<![A-Za-z])[A-Za-z]{3,}(?![A-Za-z])/g)) {
    const word = match[0].toLowerCase()
    if (COMMON_EN_WORDS.has(word) && !src.includes(word)) found.add(word)
  }
  return found.size
}

/**
 * 目标语言大致该用哪种文字系统（用于判断「整段没翻」）。
 * @param {string} target 目标语言。
 * @returns {string[]|null}
 */
export function expectedScripts(target) {
  const t = String(target ?? '').toLowerCase()
  if (/中文|汉语|漢語|简体|繁体|繁體|chinese|mandarin|^zh/.test(t)) return ['han']
  if (/日文|日语|日本語|japanese|^ja/.test(t)) return ['han', 'kana']
  if (/韩文|韩语|朝鮮語|한국어|korean|^ko/.test(t)) return ['hangul']
  if (/英文|英语|english|^en/.test(t)) return ['latin']
  if (/俄文|俄语|русск|russian|^ru/.test(t)) return ['cyrillic']
  if (/阿拉伯|arabic|^ar/.test(t)) return ['arabic']
  if (/法文|法语|french|德文|德语|german|西班牙|spanish|葡萄牙|portuguese|意大利|italian|dutch|polish|turkish|vietnamese|indonesian/.test(t)) return ['latin']
  return null
}

/**
 * 一段译文的低成本检查；返回问题列表（空数组表示通过）。
 * 只用保守阈值，宁可漏报也不误伤（误报会触发拆半重试）。
 * @param {string} source 原文。
 * @param {string} translation 译文。
 * @param {string} target 目标语言。
 * @returns {string[]} 问题码：empty / same / too_short / too_long / untranslated / repeat
 */
export function checkTranslation(source, translation, target) {
  const src = String(source ?? '').trim()
  const out = String(translation ?? '').trim()
  if (!out) return src ? ['empty'] : []
  const problems = []
  const srcLetters = countLetters(src)
  const outLetters = countLetters(out)
  // 短到只有品牌名/单词的段落（<20 字母）允许照抄，否则「Chanel.」这类会被误判为没翻
  if (src && out === src && srcLetters >= 20) problems.push('same')
  if (srcLetters >= 25 && outLetters > 0) {
    const ratio = outLetters / srcLetters
    if (ratio < 0.15) problems.push('too_short')
    else if (ratio > 8) problems.push('too_long')
  }
  if (out.length >= 32 && /(.{8,})\1{3,}/su.test(out)) problems.push('repeat')
  const expected = expectedScripts(target)
  if (expected && srcLetters >= 20 && outLetters >= 10) {
    const srcDom = dominantScript(src)
    const outCounts = scriptCounts(out)
    const outDom = dominantScript(out)
    const expectedLetters = expected.reduce((sum, name) => sum + (outCounts[name] ?? 0), 0)
    const expectedShare = expectedLetters / outLetters
    if (srcDom && !expected.includes(srcDom) && expectedShare < 0.25) {
      // 输出还是源语言文字，或大段是原文里没有的第三种文字（典型是模型的英文拒答）
      if (outDom === srcDom || foreignTokenLetters(out, src, expected) / outLetters > 0.5) problems.push('untranslated')
    }
    // 非拉丁目标语言里混入原文没有的常见英文词（模型偶发漏译），如 people / glossy / regularly
    if (!expected.includes('latin') && srcDom && !expected.includes(srcDom) && englishResidueCount(out, src) > 0) {
      problems.push('latin_residue')
    }
  }
  return problems
}

// ---------------------------------------------------------------------------
// 提示词
// ---------------------------------------------------------------------------

/** 段落里出现这些结构时才提醒模型保留（普通纯段落不加，免得让它以为要加格式）。 */
const INLINE_MARKUP_RE = /<[^>]+>|\*\*[^*]+\*\*|__[^_]+__|\[[^\]]+\]\([^)]+\)|`[^`]+`|⟦[^⟧]+⟧/

/**
 * 系统提示词。
 * @param {string} target 目标语言。
 * @param {string} [style] 风格要求。
 * @returns {string}
 */
export function buildSystemPrompt(target, style = DEFAULT_STYLE) {
  return [
    `你是专业图书译者，目标语言是${target}。${style}`,
    '你按用户给出的 JSON 段落逐段翻译；只输出一个 JSON 对象，不要任何解释、前言、总结或 Markdown 代码块。',
  ].join('\n')
}

/**
 * 组批翻译的用户提示词：`<glossary>` 只含命中词条，`<context>` 是上文参考，最后才是 JSON 载荷与输出契约。
 * @param {object} params 参数。
 * @param {Array<{text:string}>} params.segments 本组待译段。
 * @param {string} params.target 目标语言。
 * @param {Glossary|null} [params.glossary] 术语表。
 * @param {string} [params.contextText] 上文窗口文本。
 * @returns {string}
 */
export function buildUserPrompt(params) {
  const { segments, target, glossary = null, contextText = '' } = params
  const payload = JSON.stringify({ paragraphs: segments.map((segment, i) => ({ id: i, text: segment.text })) })
  const hasStructure = segments.some(segment => /\n/.test(segment.text) || INLINE_MARKUP_RE.test(segment.text))
  const lines = []
  if (glossary) {
    const block = glossary.promptBlock(segments.map(segment => segment.text).join('\n'))
    if (block) lines.push(block, '')
  }
  if (contextText) {
    lines.push('<context>', contextText, '</context>', '上一组原文与译文只用于衔接参考，不要重复翻译。', '')
  }
  lines.push(`Translate the following ${segments.length} paragraphs into ${target}.`)
  if (hasStructure) lines.push('Keep the paragraph structure, line breaks and any inline markup exactly as given.')
  lines.push('Input:', payload, '')
  lines.push(
    `Return a JSON object with a "paragraphs" array containing EXACTLY ${segments.length} objects, one per input paragraph.`
    + ' Each object has exactly two fields: "id" (the same integer id as the input) and "translation" (the translated text).'
    + ' Do not merge, split, omit, or add paragraphs; do not output explanations.'
    + ` Every translation must be written in ${target}.`,
  )
  return lines.join('\n')
}

/**
 * 单段兜底（纯文本输出）的用户提示词。
 * @param {object} params 参数。
 * @param {string} params.text 原文。
 * @param {string} params.target 目标语言。
 * @param {Glossary|null} [params.glossary] 术语表。
 * @param {string} [params.contextText] 上文。
 * @param {string} [params.warning] 重试时的提醒。
 * @returns {string}
 */
function buildSinglePrompt(params) {
  const { text, target, glossary = null, contextText = '', warning = '' } = params
  const lines = []
  if (glossary) {
    const block = glossary.promptBlock(text)
    if (block) lines.push(block, '')
  }
  if (contextText) lines.push('<context>', contextText, '</context>', '上一组原文与译文只用于衔接参考，不要重复翻译。', '')
  if (warning) lines.push(warning, '')
  lines.push(`将下面这段正文翻译成${target}。只输出译文正文，不要 JSON、不要解释、不要复述原文；保留段落内的换行。`, '', text)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 模型调用与重试
// ---------------------------------------------------------------------------

/**
 * 等待，可被 AbortSignal 打断。
 * @param {number} ms 毫秒。
 * @param {AbortSignal} [signal] 取消信号。
 * @returns {Promise<void>}
 */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('已取消')); return }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('已取消'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * 该错误是否值得重试。
 *
 * DSH 的流失败会带 `code`（如 AUTH / UNKNOWN_MODEL / CONTEXT_WINDOW_EXCEEDED / RATE_LIMIT / TIMEOUT）
 * 或 `status`。认证、模型不存在、请求本身不合法这类重试也不会变好，直接抛给上层。
 * @param {any} error 错误。
 * @returns {boolean}
 */
export function isRetryableError(error) {
  const code = String(error?.code ?? '')
  if (code === 'RATE_LIMIT' || code === 'TIMEOUT' || code === 'SERVER_ERROR') return true
  if (/^(AUTH|INVALID_CREDENTIAL|MISSING_CREDENTIAL|UNKNOWN_MODEL|NO_ADAPTER|INVALID_REQUEST|INVALID_PREPARED_CALL|CONTEXT_WINDOW_EXCEEDED|ABORTED|CANCELLED|QUOTA|ACCOUNT_QUOTA|FORBIDDEN|PERMISSION_DENIED|INVALID_ARGUMENT|UNSUPPORTED_OPTION)$/.test(code)) {
    return false
  }
  const status = Number(error?.status ?? (/^HTTP_(\d+)$/.exec(code)?.[1] ?? 0))
  if (status >= 400 && status < 500 && ![408, 425, 429].includes(status)) return false
  return true
}

/**
 * 是否上下文窗口超限：不原地重试，而是拆半（或换备用模型）。
 * @param {any} error 错误。
 * @returns {boolean}
 */
export function isContextOverflow(error) {
  const code = String(error?.code ?? '')
  if (code === 'CONTEXT_WINDOW_EXCEEDED' || code === 'INVALID_MODEL_CONTEXT') return true
  return /context (?:length|window)|too many tokens|maximum context|prompt is too long/i.test(String(error?.message ?? ''))
}

/**
 * 传输类失败的退避时长（429/限流等更久；提供方给了 Retry-After 就听它的）。
 * @param {any} error 错误。
 * @param {number} attempt 第几次失败（1 起）。
 * @returns {number} 毫秒。
 */
function retryDelayMs(error, attempt) {
  const hinted = Number(error?.retryAfterMs)
  if (Number.isFinite(hinted) && hinted > 0) return Math.min(60000, Math.max(1000, Math.round(hinted)))
  const message = String(error?.message ?? error ?? '')
  const code = String(error?.code ?? '')
  const status = Number(error?.status ?? 0)
  if (code === 'RATE_LIMIT' || status === 429 || /429|rate.?limit|too many requests|temporarily/i.test(message)) {
    return Math.min(30000, 5000 * attempt)
  }
  return Math.min(15000, 1500 * 2 ** (attempt - 1))
}

/**
 * 带退避重试的模型调用：只重试传输类错误；空回复立即抛 `EmptyReply` 交给分组逻辑拆半。
 * @param {object} ai AI 客户端。
 * @param {object} request complete 请求。
 * @param {object} [options] 选项。
 * @param {number} [options.retries] 传输错误重试次数。
 * @param {(line:string)=>void} [options.log] 日志。
 * @param {AbortSignal} [options.signal] 取消信号。
 * @returns {Promise<string>}
 */
export async function requestWithRetry(ai, request, options = {}) {
  const { retries = 3, log = () => {}, signal } = options
  let attempt = 0
  for (;;) {
    if (signal?.aborted) throw signal.reason ?? new Error('已取消')
    try {
      const text = await ai.complete({ ...request, signal })
      if (typeof text !== 'string' || !text.trim()) throw new EmptyReply()
      return text
    } catch (error) {
      if (error instanceof EmptyReply) throw error
      if (signal?.aborted) throw signal.reason ?? error
      if (!isRetryableError(error)) throw error
      attempt++
      if (attempt > retries) throw error
      const delay = retryDelayMs(error, attempt)
      log(`翻译请求失败（${String(error?.message ?? error).slice(0, 100)}），${Math.round(delay / 1000)} 秒后重试（第 ${attempt}/${retries} 次）`)
      await sleep(delay, signal)
    }
  }
}

// ---------------------------------------------------------------------------
// 上文窗口
// ---------------------------------------------------------------------------

/**
 * 把上一组末尾的（原文, 译文）对拼成窗口上下文；超长时保留最靠近当前的部分。
 * @param {Array<{source:string, translation:string}>} pairs 上文对。
 * @param {number} [budgetChars] 字符上限。
 * @returns {string}
 */
export function buildContextText(pairs, budgetChars = CONTEXT_CHARS) {
  if (!Array.isArray(pairs) || pairs.length === 0) return ''
  const text = pairs
    .filter(pair => pair && pair.source && pair.translation)
    .map(pair => `原文：${pair.source}\n译文：${pair.translation}`)
    .join('\n\n')
  if (!text) return ''
  if (text.length <= budgetChars) return text
  return `……${text.slice(-(budgetChars - 2))}`
}

// ---------------------------------------------------------------------------
// 组翻译：整组 → 拆半 → 单段兜底
// ---------------------------------------------------------------------------

/**
 * 按 token 估算把一段均衡地拆成两半（尽量在句子边界，但不强求）。
 * @param {Array<{text:string}>} segments 段。
 * @returns {{left: Array<object>, right: Array<object>}}
 */
function splitBalanced(segments) {
  const total = segments.reduce((sum, segment) => sum + estimateTokens(segment.text), 0)
  let acc = 0
  let cut = 1
  for (let i = 0; i < segments.length - 1; i++) {
    acc += estimateTokens(segments[i].text)
    cut = i + 1
    if (acc >= total / 2) break
  }
  return { left: segments.slice(0, cut), right: segments.slice(cut) }
}

/**
 * 一次组批请求：构建提示词 → 解析 JSON → 按 id 对齐 → 译后检查。
 * @param {object} ai AI 客户端。
 * @param {Array<{text:string}>} segments 段。
 * @param {object} env 环境（target/style/glossary/contextText/log/signal/maxTokens/retries）。
 * @returns {Promise<string[]>}
 */
async function translateSegmentGroup(ai, segments, env) {
  const system = buildSystemPrompt(env.target, env.style)
  const prompt = buildUserPrompt({ segments, target: env.target, glossary: env.glossary, contextText: env.contextText })
  const raw = await requestWithRetry(ai, {
    system,
    prompt,
    maxTokens: env.maxTokens ?? DEFAULT_MAX_TOKENS,
    temperature: 0.2,
    role: 'translate',
  }, { retries: env.retries ?? 3, log: env.log, signal: env.signal })
  const items = pickItems(extractJsonObject(raw))
  if (!items) throw new BatchMismatch('回复不是约定的 JSON 对象')
  const translations = alignItems(segments, items)
  const problems = []
  translations.forEach((text, i) => {
    for (const code of checkTranslation(segments[i].text, text, env.target)) problems.push(`${i}:${code}`)
  })
  if (problems.length > 0) throw new BatchMismatch(`译后检查未通过（${problems.join(', ')}）`)
  return translations
}

/**
 * 去掉模型给单段译文套的围栏/首尾空白。
 * @param {string} raw 回复。
 * @returns {string}
 */
function unwrapSingle(raw) {
  let text = String(raw ?? '').trim()
  const fenced = /^```(?:\w+)?\s*([\s\S]*?)\s*```$/.exec(text)
  if (fenced) text = fenced[1].trim()
  return text
}

/**
 * 单段兜底：不走 JSON，主模型最多两次（第二次带上「上次未通过」的提醒）；
 * 仍不通过且有备用模型（`env.fallback`）时，再用备用模型试一次。
 * 始终返回结果对象（`{ok}`），不把译后失败抛给上层；传输错误与取消仍会抛出。
 * @param {object} ai AI 客户端。
 * @param {{text:string}} segment 段。
 * @param {object} env 环境。
 * @returns {Promise<{ok:true, text:string, fallback?:boolean}|{ok:false, error:string}>}
 */
async function translateSingleOutcome(ai, segment, env) {
  const system = buildSystemPrompt(env.target, env.style)
  const attempt = async (override, warning) => {
    const prompt = buildSinglePrompt({
      text: segment.text,
      target: env.target,
      glossary: env.glossary,
      contextText: env.contextText,
      warning,
    })
    const raw = await requestWithRetry(ai, {
      system,
      prompt,
      maxTokens: env.maxTokens ?? DEFAULT_MAX_TOKENS,
      temperature: 0.2,
      role: 'translate',
      ...(override ? { provider: override.provider, model: override.model } : {}),
    }, { retries: env.retries ?? 3, log: env.log, signal: env.signal })
    const text = unwrapSingle(raw)
    const problems = checkTranslation(segment.text, text, env.target)
    if (!text) throw new BatchMismatch('单段译文为空')
    if (problems.length > 0) throw new BatchMismatch(`单段译后检查未通过（${problems.join(', ')}）`)
    return text
  }
  let lastError = null
  for (let attemptNo = 1; attemptNo <= 2; attemptNo++) {
    if (env.signal?.aborted) throw env.signal.reason ?? new Error('已取消')
    try {
      const text = await attempt(null, attemptNo > 1 ? '上一次的输出未通过校验（可能照抄原文、漏译或格式不对），请完整翻译并只输出译文正文。' : '')
      return { ok: true, text }
    } catch (error) {
      const contextOverflow = isContextOverflow(error)
      if (!(error instanceof BatchMismatch) && !(error instanceof EmptyReply) && !contextOverflow) throw error
      lastError = error
      env.log(`单段翻译第 ${attemptNo} 次未通过（${error.message}）${attemptNo < 2 ? '，再试一次' : '，主模型放弃'}`)
      if (contextOverflow) break
    }
  }
  // 主模型彻底不通过（常见于内容策略拦截）：换备用模型（通常是会话默认模型）再试一次
  const fallback = env.fallback
  if (fallback?.provider && fallback?.model) {
    if (env.signal?.aborted) throw env.signal.reason ?? new Error('已取消')
    env.log(`主模型对单段始终不通过（${lastError?.message ?? ''}），改用备用模型 ${fallback.provider}/${fallback.model} 重试`)
    try {
      const text = await attempt(fallback, '上一次的输出未通过校验，请完整翻译并只输出译文正文。')
      return { ok: true, text, fallback: true }
    } catch (error) {
      if (!(error instanceof BatchMismatch) && !(error instanceof EmptyReply) && !isContextOverflow(error)) throw error
      lastError = error
      env.log(`备用模型单段也未通过（${error.message}）`)
    }
  }
  return { ok: false, error: lastError?.message ?? '单段翻译失败' }
}

/**
 * 翻译一组段并按段返回结果：整组成功即全部通过；`BatchMismatch` / 空回复时拆成两半分别翻
 * （后半带上半组译文做上文）；拆到单段仍不通过则只把该段标为失败，不连累同组其它段。
 * 只有传输层错误与取消会抛出。
 *
 * @param {object} ai AI 客户端。
 * @param {Array<{id?:number, text:string}>} segments 段。
 * @param {object} env 环境。
 * @returns {Promise<Array<{ok:true, text:string}|{ok:false, error:string}>>}
 */
export async function translateGroupOutcome(ai, segments, env) {
  try {
    const translations = await translateSegmentGroup(ai, segments, env)
    return translations.map(text => ({ ok: true, text }))
  } catch (error) {
    const retriable = error instanceof BatchMismatch || error instanceof EmptyReply || isContextOverflow(error)
    if (!retriable) throw error
    if (segments.length > 1) {
      const { left, right } = splitBalanced(segments)
      env.log(`一组 ${segments.length} 段未通过（${error.message}），拆成 ${left.length}+${right.length} 段重试`)
      const leftOutcomes = await translateGroupOutcome(ai, left, env)
      const leftPairs = left
        .map((segment, i) => ({ source: segment.text, translation: leftOutcomes[i].ok ? leftOutcomes[i].text : '' }))
        .filter(pair => pair.translation)
      const contextText = buildContextText(leftPairs, env.contextChars ?? CONTEXT_CHARS) || env.contextText
      const rightOutcomes = await translateGroupOutcome(ai, right, { ...env, contextText })
      return [...leftOutcomes, ...rightOutcomes]
    }
    return [await translateSingleOutcome(ai, segments[0], env)]
  }
}

/**
 * `translateGroupOutcome` 的严格版：任意一段失败就抛 `BatchMismatch`，否则返回与输入同序的译文。
 * @param {object} ai AI 客户端。
 * @param {Array<{id?:number, text:string}>} segments 段。
 * @param {object} env 环境。
 * @returns {Promise<string[]>}
 */
export async function translateGroup(ai, segments, env) {
  const outcomes = await translateGroupOutcome(ai, segments, env)
  const bad = outcomes.findIndex(outcome => !outcome.ok)
  if (bad >= 0) throw new BatchMismatch(`第 ${bad} 段最终未译：${outcomes[bad].error ?? ''}`)
  return outcomes.map(outcome => outcome.text)
}

// ---------------------------------------------------------------------------
// 段级缓存与章节翻译
// ---------------------------------------------------------------------------

/**
 * 缓存签名：目标语言、模型、术语表与提示词版本任一变化都会失效。
 * @param {object} params 参数。
 * @param {string} params.target 目标语言。
 * @param {string} params.provider 提供方。
 * @param {string} params.model 模型。
 * @param {string} params.glossaryHash 术语表指纹。
 * @param {number} [params.promptVersion] 提示词版本。
 * @param {string} [params.style] 风格要求。
 * @returns {string}
 */
export function translationSignature(params) {
  return shortHash(JSON.stringify({
    engine: 2,
    target: params.target,
    provider: params.provider,
    model: params.model,
    glossaryHash: params.glossaryHash,
    promptVersion: params.promptVersion ?? TRANSLATION_PROMPT_VERSION,
    style: params.style ?? DEFAULT_STYLE,
  }))
}

/**
 * 章节 md 文件名（与旧版译本缓存同一路径，方便阅读器与推送沿用）。
 * @param {number} index 章序号（1 起）。
 * @returns {string}
 */
export function chapterCacheName(index) {
  return `${String(index).padStart(4, '0')}.md`
}

/**
 * 段级缓存文件名。
 * @param {string} outDir 译本缓存目录（`.dsh-ebook/translated`）。
 * @param {number} index 章序号。
 * @returns {string}
 */
export function segmentCachePath(outDir, index) {
  return join(outDir, '.segments', `${String(index).padStart(4, '0')}.json`)
}

/**
 * 按目标语言分桶的译本缓存目录：`.dsh-ebook/translated/<目标语言>`。
 * 同一本书翻成两种语言时，各自的整章 md 与段级缓存互不覆盖。
 * @param {string} dataDir 书目录下的 `.dsh-ebook`。
 * @param {string} target 目标语言。
 * @returns {string}
 */
export function translationCacheDir(dataDir, target) {
  const slug = String(target ?? '').trim().replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'default'
  return join(dataDir, 'translated', slug)
}

/**
 * 读 JSON，失败返回 null。
 * @param {string} path 路径。
 * @returns {any}
 */
function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

/**
 * 原子写 JSON（先写同目录临时文件再 rename）。
 * @param {string} path 路径。
 * @param {any} value 值。
 */
export function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, path)
}

/**
 * 把章标题与正文装配成 `translated/NNNN.md` 的内容。
 * @param {string} title 章标题。
 * @param {Array<object>} blocks 段落块。
 * @param {Record<string, string>} store 段级译文缓存（键是块 id 的字符串）。
 * @returns {string}
 */
function renderChapterMarkdown(title, blocks, store) {
  return `## ${title}\n\n${serializeBlocks(blocks, store)}\n`
}

/**
 * 翻译一章（直连模型）：段落分块、组间上下文、段级缓存、失败保留进度。
 *
 * 返回 `ok: false` 时不会写 `translated/NNNN.md`（避免半章被当成完整译本），
 * 但成功段的缓存会落盘，重跑只补失败段。
 *
 * @param {object} ai AI 客户端。
 * @param {object} params 参数。
 * @param {number} params.index 章序号（1 起）。
 * @param {string} params.title 章标题。
 * @param {string} params.text 正文（不含 `## 标题` 行）。
 * @param {string} params.outDir 译本缓存目录（`.dsh-ebook/translated`）。
 * @param {string} params.signature 缓存签名。
 * @param {string} params.target 目标语言。
 * @param {string} [params.style] 风格要求。
 * @param {Glossary|null} [params.glossary] 术语表。
 * @param {string} [params.provider] 模型提供方（记入缓存）。
 * @param {string} [params.model] 模型名（记入缓存）。
 * @param {{provider:string, model:string}|null} [params.fallback] 备用模型：单段在主模型上始终不通过时再试一次。
 * @param {boolean} [params.force] 忽略旧缓存重译。
 * @param {number} [params.contextChars] 上下文窗口字符数。
 * @param {AbortSignal} [params.signal] 取消信号。
 * @param {(line:string)=>void} [params.log] 日志。
 * @returns {Promise<{index:number, ok:boolean, cached:boolean, total:number, translated:number, fromCache:number, failed:number[]}>}
 */
export async function translateChapterDirect(ai, params) {
  const {
    index, title, text, outDir, signature, target,
    style = DEFAULT_STYLE, glossary = null, provider = '', model = '',
    force = false, signal, log = () => {},
  } = params
  const contextChars = params.contextChars ?? CONTEXT_CHARS
  const maxTokens = params.maxTokens ?? DEFAULT_MAX_TOKENS
  const retries = params.retries ?? 3

  const cachePath = segmentCachePath(outDir, index)
  const mdPath = join(outDir, chapterCacheName(index))
  const sourceHash = textFingerprint(text)
  const oldCache = force ? null : readJson(cachePath)
  /** @type {Record<string, string>} */
  let store = {}
  // 旧缓存需同时匹配签名；带了 sourceHash 的还要匹配正文（老缓存没有该字段则兼容接受）
  if (oldCache && oldCache.signature === signature && oldCache.blocks && typeof oldCache.blocks === 'object'
    && (!oldCache.sourceHash || oldCache.sourceHash === sourceHash)) {
    store = { ...oldCache.blocks }
  }

  const blocks = parseBlocks(text)
  const items = blocks.filter(block => block.translatable).map(block => ({ id: block.id, text: block.text }))
  const total = items.length
  // 读回的旧缓存也按当前译后检查复核：过不了的当作未译（检查规则收紧后旧缓存不会带病复用）
  if (!force) {
    for (const item of items) {
      const cached = store[item.id]
      if (typeof cached !== 'string' || !cached.trim()) continue
      if (checkTranslation(item.text, cached, target).length > 0) delete store[item.id]
    }
  }
  const saveCache = () => {
    writeJsonAtomic(cachePath, {
      signature,
      sourceHash,
      target,
      provider,
      model,
      promptVersion: TRANSLATION_PROMPT_VERSION,
      blocks: store,
      updatedAt: new Date().toISOString(),
    })
  }

  // 没有可译段（空白/纯符号章节）：直接落 md，不发请求
  if (total === 0) {
    writeFileSync(mdPath, renderChapterMarkdown(title, blocks, store), 'utf8')
    saveCache()
    return { index, ok: true, cached: false, total: 0, translated: 0, fromCache: 0, failed: [] }
  }

  const usable = id => typeof store[id] === 'string' && store[id].trim().length > 0
  const already = items.filter(item => usable(item.id)).length
  if (already === total && !force) {
    // 全部命中段级缓存：补写章节 md（可能上次写了一半）后直接返回
    writeFileSync(mdPath, renderChapterMarkdown(title, blocks, store), 'utf8')
    return { index, ok: true, cached: true, total, translated: 0, fromCache: already, failed: [] }
  }

  const chunks = buildChunks(items)
  /** @type {number[]} */
  const failed = []
  let translatedNow = 0
  /** @type {Array<{source:string, translation:string}>} */
  let prevPairs = []
  const envBase = {
    target, style, glossary, log, signal, maxTokens, retries, contextChars, fallback: params.fallback ?? null,
  }

  for (const chunk of chunks) {
    if (signal?.aborted) throw signal.reason ?? new Error('已取消')
    const segments = chunk.segments
    const pending = segments.filter(segment => !usable(segment.id))
    if (pending.length === 0) {
      prevPairs = segments.slice(-4).map(segment => ({ source: segment.text, translation: store[segment.id] }))
      continue
    }
    // 组内前面若有缓存的段，也一起作为本次上文
    const cachedPairs = segments
      .filter(segment => usable(segment.id) && !pending.includes(segment))
      .map(segment => ({ source: segment.text, translation: store[segment.id] }))
    const contextText = buildContextText([...prevPairs, ...cachedPairs].slice(-4), contextChars)
    try {
      const outcomes = await translateGroupOutcome(ai, pending, { ...envBase, contextText })
      let chunkFailed = 0
      let firstError = ''
      outcomes.forEach((outcome, i) => {
        const segment = pending[i]
        if (outcome.ok) {
          store[segment.id] = outcome.text
          translatedNow++
        } else {
          failed.push(segment.id)
          chunkFailed++
          if (!firstError) firstError = outcome.error ?? ''
        }
      })
      if (chunkFailed > 0) log(`第 ${index} 章：${chunkFailed} 段未译（${firstError}）`)
      saveCache()
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error
      // 传输层错误（重试耗尽）：保存已完成的进度再抛给上层，本章记失败
      saveCache()
      throw error
    }
    const pairs = segments
      .filter(segment => usable(segment.id))
      .map(segment => ({ source: segment.text, translation: store[segment.id] }))
    if (pairs.length > 0) prevPairs = pairs.slice(-4)
  }

  saveCache()
  if (failed.length === 0) {
    writeFileSync(mdPath, renderChapterMarkdown(title, blocks, store), 'utf8')
    return { index, ok: true, cached: false, total, translated: translatedNow, fromCache: already, failed: [] }
  }
  return { index, ok: false, cached: false, total, translated: translatedNow, fromCache: already, failed }
}
