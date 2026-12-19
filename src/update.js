/**
 * 检查与安装更新：问 GitHub Releases 有没有比当前版本更新的版本；
 * 用户在设置里点「更新」时，把发布包 tgz 交给 DSH 插件管理器安装并重载。
 *
 * 检查结果缓存在内存里（默认 6 小时），失败不打扰用户；安装状态写到数据目录的
 * update-state.json，方便自更新重载后确认结果。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { getText } from './http.js'

/** 仓库地址（Releases 页面对用户最有用）。 */
export const REPO = 'KaximWang/dsh-ebook'

/** GitHub 最新 release 接口。 */
const LATEST_API = `https://api.github.com/repos/${REPO}/releases/latest`

/** 缓存有效期。 */
const DEFAULT_TTL = 6 * 60 * 60 * 1000

/**
 * 读插件自己的版本号。
 * @returns {string}
 */
export function currentVersion() {
  try {
    return String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '')
  } catch {
    return ''
  }
}

/**
 * 把 `v0.6.0` / `0.6.0-beta.1` 解析成数字数组。
 * @param {string} value 版本字符串。
 * @returns {number[]}
 */
export function parseVersion(value) {
  const text = String(value ?? '').trim().replace(/^v/i, '')
  const core = text.split(/[-+]/)[0]
  const parts = core.split('.').map(part => Number.parseInt(part, 10))
  return parts.every(Number.isFinite) && parts.length > 0 ? parts : []
}

/**
 * 比较两个版本：a 比 b 新返回 1，旧返回 -1，相同返回 0。
 * @param {string} a 版本 A。
 * @param {string} b 版本 B。
 * @returns {number}
 */
export function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (left.length === 0 || right.length === 0) return 0
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++) {
    const x = left[i] ?? 0
    const y = right[i] ?? 0
    if (x > y) return 1
    if (x < y) return -1
  }
  return 0
}

/**
 * 取 GitHub 上最新的 release。
 * @param {object} [options] 选项。
 * @param {AbortSignal} [options.signal] 取消信号。
 * @returns {Promise<{version:string, tag:string, url:string, notes:string, publishedAt:string, name:string, tgzUrl:string}>}
 */
export async function fetchLatestRelease(options = {}) {
  const { signal } = options
  const text = await getText(LATEST_API, {
    signal,
    timeout: 15_000,
    retries: 1,
    maxRedirects: 3,
    headers: { Accept: 'application/vnd.github+json' },
  })
  const data = JSON.parse(text)
  const tag = String(data?.tag_name ?? '')
  const version = tag.replace(/^v/i, '')
  if (!version) throw new Error('GitHub 没有返回有效的版本号')
  const assets = Array.isArray(data?.assets) ? data.assets : []
  const asset = assets.find(item => item?.name === `dsh-ebook-${version}.tgz`)
    ?? assets.find(item => /\.tgz$/i.test(String(item?.name ?? '')))
  const tgzUrl = String(asset?.browser_download_url
    ?? `https://github.com/${REPO}/releases/download/${tag}/dsh-ebook-${version}.tgz`)
  return {
    version,
    tag,
    url: String(data?.html_url ?? `https://github.com/${REPO}/releases`),
    notes: String(data?.body ?? '').slice(0, 4000),
    publishedAt: String(data?.published_at ?? ''),
    name: String(data?.name ?? tag),
    tgzUrl,
  }
}

/**
 * 版本检查器：带缓存，失败保留上一次的结果。
 */
export class ReleaseChecker {
  /**
   * @param {object} [options] 选项。
   * @param {string} [options.version] 当前版本，默认读 package.json。
   * @param {number} [options.ttl] 缓存时长（毫秒）。
   * @param {(line:string)=>void} [options.log] 日志。
   * @param {() => Promise<object>} [options.fetchLatest] 取最新版本的实现（测试可替换）。
   */
  constructor(options = {}) {
    this.version = options.version ?? currentVersion()
    this.ttl = options.ttl ?? DEFAULT_TTL
    this.log = options.log ?? (() => {})
    this.fetchLatest = options.fetchLatest ?? (() => fetchLatestRelease())
    this.cache = null
    this.checking = null
  }

  /**
   * 缓存是否还有效。
   * @returns {boolean}
   */
  get fresh() {
    return Boolean(this.cache && Date.now() - this.cache.checkedAt < this.ttl)
  }

  /**
   * 当前状态（不触发网络）。只回版本检查结果，不回发布页 / 更新包地址。
   * @returns {object}
   */
  status() {
    return {
      current: this.version,
      ...(this.cache
        ? {
          latest: this.cache.latest,
          checkedAt: this.cache.checkedAt,
          error: this.cache.error,
        }
        : {}),
      checking: Boolean(this.checking),
      hasUpdate: this.cache ? this.cache.hasUpdate : false,
    }
  }

  /**
   * 安装新版本需要的内部信息（不下发给前端）：版本号 + 发布包地址。
   * @returns {{current:string, latest:string, hasUpdate:boolean, tgzUrl:string}|null}
   */
  latestPlan() {
    if (!this.cache) return null
    return {
      current: this.version,
      latest: this.cache.latest,
      hasUpdate: this.cache.hasUpdate === true,
      tgzUrl: typeof this.cache.tgzUrl === 'string' ? this.cache.tgzUrl : '',
    }
  }

  /**
   * 检查更新；同一时间只会有一个请求在跑。
   * @param {object} [options] 选项。
   * @param {boolean} [options.force] 忽略缓存。
   * @param {AbortSignal} [options.signal] 取消信号。
   * @returns {Promise<object>} 状态快照。
   */
  async check(options = {}) {
    const { force = false, signal } = options
    if (!force && this.fresh) return this.status()
    if (this.checking) return this.checking

    this.checking = (async () => {
      try {
        const latest = await this.fetchLatest({ signal })
        this.cache = {
          latest: latest.version,
          tag: latest.tag,
          url: latest.url,
          notes: latest.notes,
          name: latest.name,
          publishedAt: latest.publishedAt,
          tgzUrl: latest.tgzUrl,
          checkedAt: Date.now(),
          hasUpdate: compareVersions(latest.version, this.version) > 0,
          error: '',
        }
        if (this.cache.hasUpdate) this.log(`发现新版本 ${latest.version}（当前 ${this.version}）`)
      } catch (error) {
        // 检查失败不清掉上次结果，只记录错误
        this.cache = {
          ...(this.cache ?? {}),
          checkedAt: this.cache?.checkedAt ?? 0,
          hasUpdate: this.cache?.hasUpdate ?? false,
          error: error.message,
        }
      } finally {
        this.checking = null
      }
      return this.status()
    })()

    return this.checking
  }
}

/**
 * 把插件管理器的更新结果翻译成给用户看的一句话。
 * @param {object} result ChangeResult。
 * @param {string} [targetVersion] 目标版本。
 * @returns {string}
 */
export function describeUpdateResult(result, targetVersion = '') {
  if (!result || typeof result !== 'object') return '更新没有返回结果'
  const code = String(result.error?.code ?? '')
  const kind = String(result.packageResult?.kind ?? '')
  const byCode = {
    'incompatible-version': '新版本与当前 DSH 版本不兼容',
    'unsupported-platform': '新版本不支持当前平台',
    'unexpected-package': `安装到的包或版本不是预期的新版本${targetVersion ? ` v${targetVersion}` : ''}`,
    'not-bundle': '下载到的包没有声明为 DSH 插件包',
    'invalid-spec': '更新地址无效',
    'already-installed': '这个安装来源已经安装过，插件管理器拒绝了覆盖',
    'ambiguous-install': '更新时改动了多个依赖，已回滚',
    'management-required': '插件管理器不允许改动这个包',
  }
  if (byCode[code]) return byCode[code]
  const byKind = {
    'pnpm-missing': '没有找到 pnpm，更新没有执行',
    network: '下载新版本时网络不通',
    timeout: '下载或安装超时',
    'not-found': 'GitHub Release 里没有找到对应的安装包',
    'no-matching-version': '没有匹配的新版本',
    'build-blocked': '新版本的依赖脚本需要批准，更新已回滚',
    permission: '没有权限写入插件目录',
    'disk-full': '磁盘空间不足',
    integrity: '安装包完整性校验失败',
  }
  if (byKind[kind]) return byKind[kind]
  const raw = String(result.error?.diagnostic || result.packageResult?.output || '').trim()
  const line = raw.split(/\r?\n/).map(item => item.trim()).filter(Boolean).pop() ?? ''
  const suffix = line ? `：${line.slice(0, 180)}` : ''
  const reason = code || kind
  return `更新失败${reason ? `（${reason}）` : ''}${suffix}`
}

/**
 * 更新安装器：通过 DSH 插件管理器安装 GitHub Release 的 tgz。
 *
 * 自更新会在安装完成后重载插件，原来的 HTTP 请求可能断掉；状态写进 stateFile，
 * 新加载的插件实例可以通过 GET /update 读到最近一次结果。
 */
export class UpdateManager {
  /**
   * @param {object} options 选项。
   * @param {ReleaseChecker} options.checker 版本检查器。
   * @param {() => (object|null)} [options.getPluginManager] 取 DSH 插件管理器服务。
   * @param {string} [options.stateFile] 最近一次更新状态文件路径。
   * @param {(line:string)=>void} [options.log] 日志。
   */
  constructor(options = {}) {
    this.checker = options.checker
    this.getPluginManager = options.getPluginManager ?? (() => null)
    this.stateFile = options.stateFile ?? ''
    this.log = options.log ?? (() => {})
    this.applying = false
  }

  /**
   * 读最近一次更新状态（没有或损坏时返回 null）。
   * @returns {object|null}
   */
  readLast() {
    if (!this.stateFile || !existsSync(this.stateFile)) return null
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : null
    } catch {
      return null
    }
  }

  /**
   * 写更新状态；写失败只记日志，不影响安装本身。
   * @param {object} state 状态。
   */
  writeState(state) {
    if (!this.stateFile) return
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true })
      writeFileSync(this.stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    } catch (error) {
      this.log(`写入更新状态失败：${error.message}`)
    }
  }

  /**
   * 检查并安装新版本。无论成功、失败还是没开始，都以对象返回，由 API 统一回给前端。
   * @returns {Promise<{ok:boolean, status:number, message:string, application?:string, version?:string, lastUpdate?:object|null}>}
   */
  async apply() {
    if (this.applying) {
      return { ok: false, status: 409, message: '更新正在进行中，请稍候' }
    }
    // 必须在第一个 await 之前占位：/update/apply 的并发请求会在检查更新等待期间一起进来
    this.applying = true
    try {
      return await this.runApply()
    } finally {
      this.applying = false
    }
  }

  /**
   * 实际的检查与安装流程；只由 apply() 调用（已串行化）。
   * @returns {Promise<{ok:boolean, status:number, message:string, application?:string, version?:string, lastUpdate?:object|null}>}
   */
  async runApply() {
    const last = this.readLast()
    if (last?.status === 'running' && Date.now() - Number(last.startedAt ?? 0) < 15 * 60_000) {
      return { ok: false, status: 409, message: '更新正在进行中，请稍候' }
    }
    const manager = this.getPluginManager?.()
    if (!manager || typeof manager.installBundle !== 'function') {
      return { ok: false, status: 503, message: '当前环境没有插件管理器，请在插件管理页手动安装新版本' }
    }
    if (!this.checker) {
      return { ok: false, status: 503, message: '当前环境没有更新检查能力' }
    }

    const checked = await this.checker.check({ force: true })
    if (checked?.error) {
      return { ok: false, status: 502, message: `检查更新失败：${checked.error}` }
    }
    if (!checked?.hasUpdate) {
      return { ok: false, status: 400, message: '当前已是最新版本' }
    }
    const plan = this.checker.latestPlan?.()
    const target = String(plan?.latest || checked.latest || '')
    const tgzUrl = String(plan?.tgzUrl || '')
    if (!target || !/^https:\/\/github\.com\/KaximWang\/dsh-ebook\/releases\/download\//i.test(tgzUrl)) {
      return { ok: false, status: 502, message: '发布里没有找到可用的安装包' }
    }

    return (async () => {
      const previous = String(plan?.current || checked.current || this.checker.version || '')
      const startedAt = Date.now()
      this.writeState({ status: 'running', current: previous, version: target, startedAt })
      this.log(`开始更新 dsh-ebook：${previous} → ${target}`)
      let result
      try {
        result = await manager.installBundle(tgzUrl, {
          enabled: true,
          expected: { name: 'dsh-ebook', version: target },
        })
      } catch (error) {
        const message = `更新失败：${error.message}`
        const state = { status: 'failed', current: previous, version: target, startedAt, finishedAt: Date.now(), message }
        this.writeState(state)
        this.log(message)
        return { ok: false, status: 200, message, lastUpdate: state }
      }
      const application = String(result?.application ?? 'failed')
      const installedVersion = String(result?.version ?? '')
      const versionOk = !installedVersion || installedVersion === target
      const ok = (application === 'applied' || application === 'restart-required') && versionOk
      const message = ok
        ? (application === 'restart-required'
          ? `已安装 v${target}，重启 DSH 后生效`
          : `已更新到 v${target}，插件正在重载`)
        : describeUpdateResult(result, target)
      const state = {
        status: ok ? 'done' : 'failed',
        current: previous,
        version: target,
        installedVersion,
        application,
        startedAt,
        finishedAt: Date.now(),
        message,
      }
      this.writeState(state)
      this.log(message)
      return {
        ok,
        status: 200,
        message,
        application,
        version: installedVersion || target,
        lastUpdate: state,
      }
    })()
  }
}
