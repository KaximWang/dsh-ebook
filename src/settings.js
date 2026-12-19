/**
 * 插件自有设置：下载目录与取书平台账号。
 *
 * 独立于插件 Config 存放——目录切换和账号增删是运行时行为，
 * 走 Config 会触发插件重载，那太重了。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  SecretBox,
  eachSecret,
  protectSecrets,
  unprotectSecrets,
  restrictPermissions,
} from './secrets.js'

/**
 * 空的模型指定（留空表示跟随会话默认）。
 * @returns {{provider:string, model:string}}
 */
function emptyModel() {
  return { provider: '', model: '' }
}

/**
 * 规范化一个模型指定。
 * @param {any} value 原始值。
 * @returns {{provider:string, model:string}}
 */
function normalizeModel(value) {
  return {
    provider: typeof value?.provider === 'string' ? value.provider : '',
    model: typeof value?.model === 'string' ? value.model : '',
  }
}

/** 需要账号的取书平台。
 * 只列「必须登录」的：LibGen、Internet Archive 这些无需账号的源不进这个列表，
 * 它们照样参与搜索，只是不占「账号管理」的位置。可达性在设置页的书源检测里看。
 */
export const PLATFORMS = [
  {
    id: 'zlibrary',
    label: 'Z-Library',
    needsDomain: false,
    needsAccount: true,
    note: '走 eAPI 接口，填邮箱密码直接登录，不需要浏览器验证。域名可留空用默认 z-lib.by。',
  },
]

/**
 * 规范化微信读书账号数组：补 id、补默认名、丢掉非对象项。
 * @param {unknown} value 原始数组。
 * @returns {Array<object>}
 */
function normalizeWereadAccounts(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter(item => item && typeof item === 'object')
    .map((item, index) => ({
      id: typeof item.id === 'string' && item.id ? item.id : randomUUID(),
      label: typeof item.label === 'string' && item.label.trim()
        ? item.label.trim()
        : `微信读书 ${index + 1}`,
      vid: String(item.vid ?? ''),
      refreshToken: String(item.refreshToken ?? ''),
      deviceId: String(item.deviceId ?? ''),
      source: typeof item.source === 'string' ? item.source : 'manual',
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
    }))
}

/**
 * 规范化 Readest 账号数组：补 id、补默认名、丢掉非对象项。
 * @param {unknown} value 原始数组。
 * @returns {Array<object>}
 */
function normalizeReadestAccounts(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter(item => item && typeof item === 'object')
    .map((item, index) => ({
      id: typeof item.id === 'string' && item.id ? item.id : randomUUID(),
      label: typeof item.label === 'string' && item.label.trim()
        ? item.label.trim()
        : `Readest ${index + 1}`,
      email: String(item.email ?? ''),
      userId: String(item.userId ?? ''),
      accessToken: String(item.accessToken ?? ''),
      refreshToken: String(item.refreshToken ?? ''),
      expiresAt: Number.isFinite(Number(item.expiresAt)) ? Number(item.expiresAt) : 0,
      source: typeof item.source === 'string' ? item.source : 'qr',
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
    }))
}

/**
 * 设置存储。
 */
export class Settings {
  /**
   * @param {string} root 插件配置目录。
   * @param {object} [options] 选项。
   * @param {SecretBox} [options.secretBox] 自定义加解密器（测试用）。
   * @param {object} [options.secrets] 传给 SecretBox 的选项。
   */
  constructor(root, options = {}) {
    this.root = root
    this.file = join(root, 'settings.json')
    this.secretBox = options.secretBox ?? new SecretBox({ dir: root, ...(options.secrets ?? {}) })
    /** 解密失败的密文：用户没重填前原样保留，避免保存时丢凭据 */
    this.unreadableSecrets = []
    /** 凭据解密失败的提示，给设置页展示 */
    this.secretsError = ''
    this.data = {
      libraryDir: '',
      accounts: [],
      models: { ocr: emptyModel(), translate: emptyModel(), read: emptyModel() },
      // 翻译是否交给子代理执行（独立会话，主对话看不到正文）
      translateViaSubagent: false,
      // 是否在侧栏显示书库图标（关闭后需要重启 DSH 才消失）
      showSidebarIcon: true,
      // 是否默认向所有对话提供电子书工具（关闭时按对话用 /ebook 开启，省 schema token）
      toolsDefaultEnabled: false,
      // 微信读书推送凭据（墨水屏端接口需要）；支持多账号
      wereadAccounts: [],
      wereadActiveId: '',
      // Readest 推送凭据（官方 Send to Readest 收件箱）；支持多账号
      readestAccounts: [],
      readestActiveId: '',
      // 本地 OCR（Xiaomi-OCR-0）：是否启用，以及识别模式
      localOcr: { enabled: false, mode: 'text' },
      // 阅读器（OPDS）：留空表示跟随插件 Config，设置页改过就以这里为准
      opds: { host: '', port: 0, autoStart: null },
    }
    mkdirSync(root, { recursive: true })
    this.load()
  }

  /**
   * 从磁盘读取。
   */
  load() {
    if (!existsSync(this.file)) return
    let parsed
    try {
      parsed = JSON.parse(readFileSync(this.file, 'utf8'))
    } catch {
      return /* 损坏就用默认值 */
    }

    // 老文件里的明文凭据：记下来，解析完立刻重写成密文
    let hadPlaintext = false
    eachSecret(parsed, (target, field) => {
      const value = target[field]
      if (typeof value === 'string' && value && !SecretBox.isEncrypted(value)) hadPlaintext = true
    })

    // 密文解回内存；解不开的记下原密文，等用户重填前原样写回
    this.unreadableSecrets = []
    this.secretsError = ''
    unprotectSecrets(parsed, this.secretBox, failure => {
      this.unreadableSecrets.push(failure)
      const code = failure.error?.code
      this.secretsError = code === 'ERR_KEY_UNAVAILABLE' || code === 'ERR_KEY_MISSING'
        ? '凭据无法解密：密钥不可用（换过用户或机器），请重新填写或重新登录'
        : '部分凭据无法解密（密钥不匹配或密文被改过），请重新填写'
    })

    this.data = {
      libraryDir: typeof parsed.libraryDir === 'string' ? parsed.libraryDir : '',
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      models: {
        ocr: normalizeModel(parsed.models?.ocr),
        translate: normalizeModel(parsed.models?.translate),
        read: normalizeModel(parsed.models?.read),
      },
      translateViaSubagent: parsed.translateViaSubagent === true,
      showSidebarIcon: parsed.showSidebarIcon !== false,
      toolsDefaultEnabled: parsed.toolsDefaultEnabled === true,
      wereadAccounts: normalizeWereadAccounts(parsed.wereadAccounts),
      wereadActiveId: typeof parsed.wereadActiveId === 'string' ? parsed.wereadActiveId : '',
      readestAccounts: normalizeReadestAccounts(parsed.readestAccounts),
      readestActiveId: typeof parsed.readestActiveId === 'string' ? parsed.readestActiveId : '',
      localOcr: {
        enabled: parsed.localOcr?.enabled === true,
        mode: parsed.localOcr?.mode === 'document' ? 'document' : 'text',
      },
      opds: {
        host: typeof parsed.opds?.host === 'string' ? parsed.opds.host : '',
        port: Number.isFinite(Number(parsed.opds?.port)) ? Number(parsed.opds.port) : 0,
        autoStart: typeof parsed.opds?.autoStart === 'boolean' ? parsed.opds.autoStart : null,
      },
    }
    // 老版本只有单份 weread 凭据：迁移成一个账号，避免升级后要重新扫码
    this.migrateLegacyWeread(parsed.weread)
    // 明文凭据（或旧结构迁移后）立刻加密落盘
    if (hadPlaintext) this.save()
  }

  /**
   * 把旧的单账号凭据迁移成多账号列表（幂等）。
   * @param {object|undefined} legacy 旧结构 { vid, refreshToken, deviceId }。
   */
  migrateLegacyWeread(legacy) {
    if (!legacy || typeof legacy !== 'object') return
    const hasLegacy = legacy.refreshToken || legacy.deviceId || legacy.vid
    if (!hasLegacy || this.wereadAccounts.length > 0) return
    this.data.wereadAccounts = [{
      id: randomUUID(),
      label: '微信读书 1',
      vid: String(legacy.vid ?? ''),
      refreshToken: String(legacy.refreshToken ?? ''),
      deviceId: String(legacy.deviceId ?? ''),
      source: 'legacy',
      updatedAt: new Date().toISOString(),
    }]
    this.data.wereadActiveId = this.data.wereadAccounts[0].id
    this.save()
  }

  /**
   * 原子写盘：敏感字段先加密再写，权限收紧。
   * 加密失败会直接抛错，绝不把明文写下去。
   */
  save() {
    const copy = JSON.parse(JSON.stringify(this.data))
    // 解不开的旧密文：用户还没重填时原样写回，避免保存别的设置就把凭据丢了
    if (this.unreadableSecrets.length > 0) {
      eachSecret(copy, (target, field, context) => {
        if (target[field]) return
        const previous = this.unreadableSecrets.find(item => item.context === context)
        if (previous) target[field] = previous.token
      })
    }
    protectSecrets(copy, this.secretBox)
    const text = `${JSON.stringify(copy, null, 2)}\n`
    const temporary = `${this.file}.${process.pid}.tmp`
    writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 })
    restrictPermissions(temporary)
    renameSync(temporary, this.file)
    restrictPermissions(this.file)
  }

  /** @returns {{protection:string, keyProtected:boolean, error:string}} 凭据加密状态（给设置页提示用）。 */
  get secretsInfo() {
    return { ...this.secretBox.describe(), error: this.secretsError || '' }
  }

  /** @returns {string} 当前下载目录。 */
  get libraryDir() {
    return this.data.libraryDir
  }

  /**
   * 设置下载目录。
   * @param {string} dir 绝对路径。
   */
  setLibraryDir(dir) {
    this.data.libraryDir = String(dir)
    this.save()
  }

  /** @returns {Array<object>} 原始账号记录（含敏感字段）。 */
  rawAccounts() {
    return this.data.accounts
  }

  /**
   * 对外展示的账号（抹掉 cookie 与密码）。
   * @returns {Array<object>}
   */
  listAccounts() {
    return this.data.accounts.map(account => ({
      id: account.id,
      platform: account.platform,
      email: account.email,
      domain: account.domain,
      hasCookie: Boolean(account.cookie),
      cookieUpdatedAt: account.cookieUpdatedAt ?? null,
      status: account.status ?? 'unknown',
      note: account.note ?? '',
      updatedAt: account.updatedAt ?? null,
    }))
  }

  /**
   * 新增账号。
   * @param {object} input 账号信息。
   * @returns {object} 脱敏后的账号。
   */
  addAccount(input) {
    const platform = String(input.platform ?? 'zlibrary')
    if (!PLATFORMS.some(item => item.id === platform)) throw new Error(`不支持的平台：${platform}`)
    const email = String(input.email ?? '').trim()
    if (!email) throw new Error('请填写账号邮箱')
    if (this.data.accounts.some(a => a.platform === platform && a.email === email)) {
      throw new Error('这个账号已经在列表里了')
    }
    const account = {
      id: randomUUID(),
      platform,
      email,
      domain: String(input.domain ?? '').trim(),
      password: input.password ? String(input.password) : '',
      cookie: String(input.cookie ?? ''),
      cookieUpdatedAt: input.cookie ? new Date().toISOString() : null,
      status: input.cookie ? 'cookie-only' : 'unverified',
      note: '',
      updatedAt: new Date().toISOString(),
    }
    this.data.accounts.push(account)
    this.save()
    return this.listAccounts().find(item => item.id === account.id)
  }

  /**
   * 更新账号字段。
   * @param {string} id 账号 id。
   * @param {object} patch 变更。
   * @returns {object|null}
   */
  updateAccount(id, patch) {
    const account = this.data.accounts.find(item => item.id === id)
    if (!account) return null
    for (const key of ['domain', 'password', 'cookie', 'status', 'note']) {
      if (patch[key] !== undefined) account[key] = String(patch[key])
    }
    if (patch.cookie !== undefined) {
      account.cookieUpdatedAt = patch.cookie ? new Date().toISOString() : null
    }
    account.updatedAt = new Date().toISOString()
    this.save()
    return this.listAccounts().find(item => item.id === id)
  }

  /**
   * 删除账号。
   * @param {string} id 账号 id。
   * @returns {boolean}
   */
  removeAccount(id) {
    const before = this.data.accounts.length
    this.data.accounts = this.data.accounts.filter(item => item.id !== id)
    if (this.data.accounts.length === before) return false
    this.save()
    return true
  }

  /**
   * 取原始账号（供取书流程使用）。
   * @param {string} platform 平台 id。
   * @returns {object|undefined}
   */
  accountFor(platform) {
    return this.data.accounts.find(item => item.platform === platform && item.cookie)
  }

  /**
   * 读某个用途的模型指定。
   * @param {'ocr'|'translate'|'read'} role 用途。
   * @returns {{provider:string, model:string}}
   */
  modelFor(role) {
    return { ...(this.data.models?.[role] ?? emptyModel()) }
  }

  /** @returns {{ocr:object, translate:object, read:object}} 各用途的模型指定。 */
  allModels() {
    return {
      ocr: this.modelFor('ocr'),
      translate: this.modelFor('translate'),
      read: this.modelFor('read'),
    }
  }

  /**
   * 保存某个用途的模型指定。留空即「跟随会话默认」。
   * @param {'ocr'|'translate'|'read'} role 用途。
   * @param {object} value 指定。
   * @returns {{provider:string, model:string}}
   */
  setModel(role, value) {
    if (!this.data.models) this.data.models = { ocr: emptyModel(), translate: emptyModel(), read: emptyModel() }
    this.data.models[role] = normalizeModel(value)
    this.save()
    return this.modelFor(role)
  }

  /** @returns {{enabled:boolean, mode:'text'|'document'}} 本地 OCR（Xiaomi-OCR-0）设置。 */
  get localOcr() {
    return {
      enabled: this.data.localOcr?.enabled === true,
      mode: this.data.localOcr?.mode === 'document' ? 'document' : 'text',
    }
  }

  /**
   * 更新本地 OCR 设置。
   * @param {object} patch 变更（enabled / mode）。
   * @returns {{enabled:boolean, mode:'text'|'document'}}
   */
  setLocalOcr(patch) {
    const current = this.localOcr
    this.data.localOcr = {
      enabled: patch?.enabled === undefined ? current.enabled : patch.enabled === true,
      mode: patch?.mode === 'document' ? 'document' : patch?.mode === 'text' ? 'text' : current.mode,
    }
    this.save()
    return this.localOcr
  }

  /** @returns {{host:string, port:number, autoStart:boolean|null}} 阅读器（OPDS）设置；空值表示跟随 Config。 */
  get opds() {
    const raw = this.data.opds ?? {}
    return {
      host: typeof raw.host === 'string' ? raw.host : '',
      port: Number.isFinite(Number(raw.port)) ? Number(raw.port) : 0,
      autoStart: typeof raw.autoStart === 'boolean' ? raw.autoStart : null,
    }
  }

  /**
   * 更新阅读器（OPDS）设置。
   * @param {object} patch 变更（host / port / autoStart）。
   * @returns {{host:string, port:number, autoStart:boolean|null}}
   */
  setOpds(patch) {
    const current = this.opds
    const next = {
      host: patch?.host === undefined ? current.host : String(patch.host).trim(),
      port: patch?.port === undefined ? current.port : Number(patch.port),
      autoStart: patch?.autoStart === undefined ? current.autoStart : patch.autoStart === true,
    }
    if (!Number.isFinite(next.port) || next.port < 0 || next.port > 65535) {
      throw new Error('端口必须是 0–65535 之间的数字')
    }
    this.data.opds = next
    this.save()
    return this.opds
  }

  /** @returns {boolean} 翻译是否走子代理。 */
  get translateViaSubagent() {
    return this.data.translateViaSubagent === true
  }

  /**
   * 设置翻译是否走子代理。
   * @param {boolean} value 开关。
   * @returns {boolean}
   */
  setTranslateViaSubagent(value) {
    this.data.translateViaSubagent = value === true
    this.save()
    return this.data.translateViaSubagent
  }

  /** @returns {boolean} 是否在侧栏显示书库图标。 */
  get showSidebarIcon() {
    return this.data.showSidebarIcon !== false
  }

  /**
   * 设置是否显示侧栏图标。
   * @param {boolean} value 开关。
   * @returns {boolean}
   */
  setShowSidebarIcon(value) {
    this.data.showSidebarIcon = value !== false
    this.save()
    return this.data.showSidebarIcon
  }

  /** @returns {boolean} 是否默认向所有对话提供电子书工具。 */
  get toolsDefaultEnabled() {
    return this.data.toolsDefaultEnabled === true
  }

  /**
   * 设置默认是否调用电子书工具。
   * @param {boolean} value 开关。
   * @returns {boolean}
   */
  setToolsDefaultEnabled(value) {
    this.data.toolsDefaultEnabled = value === true
    this.save()
    return this.data.toolsDefaultEnabled
  }

  /** @returns {Array<{id:string, label:string, vid:string, refreshToken:string, deviceId:string, source:string, updatedAt:string}>} 全部微信读书账号（原始凭据）。 */
  get wereadAccounts() {
    return Array.isArray(this.data.wereadAccounts) ? this.data.wereadAccounts : []
  }

  /** @returns {string} 当前用于推送的账号 id。 */
  get wereadActiveId() {
    const id = String(this.data.wereadActiveId ?? '')
    if (id && this.wereadAccounts.some(account => account.id === id)) return id
    return this.wereadAccounts[0]?.id ?? ''
  }

  /**
   * 取某个账号的原始凭据。
   * @param {string} [id] 账号 id，省略取当前账号。
   * @returns {{vid:string, refreshToken:string, deviceId:string}}
   */
  wereadAccount(id) {
    const target = id ? this.wereadAccounts.find(account => account.id === id) : null
    const account = target ?? this.wereadAccounts.find(item => item.id === this.wereadActiveId)
    if (!account) return { vid: '', refreshToken: '', deviceId: '' }
    return { vid: account.vid, refreshToken: account.refreshToken, deviceId: account.deviceId }
  }

  /** @returns {{vid:string, refreshToken:string, deviceId:string}} 当前账号凭据（推送 / 补简介用）。 */
  get weread() {
    return this.wereadAccount()
  }

  /** @returns {boolean} 当前账号凭据是否够用。 */
  get wereadReady() {
    const w = this.weread
    return Boolean(w.refreshToken && w.deviceId)
  }

  /**
   * 对外展示的账号列表：抹掉 refreshToken，deviceId 只留尾部。
   * @returns {Array<object>}
   */
  listWereadAccounts() {
    const activeId = this.wereadActiveId
    return this.wereadAccounts.map(account => ({
      id: account.id,
      label: account.label,
      vid: account.vid,
      deviceIdTail: account.deviceId ? account.deviceId.slice(-6) : '',
      hasToken: Boolean(account.refreshToken),
      ready: Boolean(account.refreshToken && account.deviceId),
      source: account.source ?? 'manual',
      updatedAt: account.updatedAt ?? '',
      active: account.id === activeId,
    }))
  }

  /**
   * 新增一个微信读书账号。
   * @param {object} input 账号信息（label / vid / refreshToken / deviceId / source）。
   * @returns {object} 原始账号记录。
   */
  addWereadAccount(input) {
    const list = this.wereadAccounts
    const index = list.length + 1
    const account = {
      id: randomUUID(),
      label: String(input?.label ?? '').trim() || `微信读书 ${index}`,
      vid: String(input?.vid ?? '').trim(),
      refreshToken: String(input?.refreshToken ?? '').trim(),
      deviceId: String(input?.deviceId ?? '').trim(),
      source: String(input?.source ?? 'manual'),
      updatedAt: new Date().toISOString(),
    }
    this.data.wereadAccounts = [...list, account]
    // 第一个账号自动设为当前
    if (!this.data.wereadActiveId) this.data.wereadActiveId = account.id
    this.save()
    return account
  }

  /**
   * 更新账号；只改传进来的字段。
   * @param {string} id 账号 id。
   * @param {object} patch 变更（label / vid / refreshToken / deviceId）。
   * @returns {object|null}
   */
  updateWereadAccount(id, patch) {
    const list = this.wereadAccounts.map(account => {
      if (account.id !== id) return account
      const next = { ...account }
      if (patch?.label !== undefined) next.label = String(patch.label).trim() || account.label
      if (patch?.vid !== undefined) next.vid = String(patch.vid).trim()
      if (patch?.refreshToken !== undefined) next.refreshToken = String(patch.refreshToken).trim()
      if (patch?.deviceId !== undefined) next.deviceId = String(patch.deviceId).trim()
      if (patch?.source !== undefined) next.source = String(patch.source)
      next.updatedAt = new Date().toISOString()
      return next
    })
    const found = list.find(account => account.id === id)
    if (!found) return null
    this.data.wereadAccounts = list
    this.save()
    return found
  }

  /**
   * 删除账号；删的正好是当前账号时自动切到第一个。
   * @param {string} id 账号 id。
   * @returns {boolean} 是否删掉了。
   */
  removeWereadAccount(id) {
    const list = this.wereadAccounts
    const next = list.filter(account => account.id !== id)
    if (next.length === list.length) return false
    this.data.wereadAccounts = next
    if (this.data.wereadActiveId === id) this.data.wereadActiveId = next[0]?.id ?? ''
    this.save()
    return true
  }

  /**
   * 切换当前推送账号。
   * @param {string} id 账号 id。
   * @returns {boolean} 是否切换成功。
   */
  setWereadActive(id) {
    if (!this.wereadAccounts.some(account => account.id === id)) return false
    this.data.wereadActiveId = id
    this.save()
    return true
  }

  /**
   * 兼容旧接口：写入当前账号；没有账号就建一个。
   * @param {object} value 凭据。
   * @returns {{vid:string, refreshToken:string, deviceId:string}}
   */
  setWeread(value) {
    const activeId = this.wereadActiveId
    if (!activeId) {
      this.addWereadAccount({ ...value, source: 'manual' })
    } else {
      this.updateWereadAccount(activeId, value)
    }
    return this.weread
  }

  /**
   * 兼容旧接口：清空当前账号的凭据（保留账号），没有账号时什么也不做。
   * @returns {{vid:string, refreshToken:string, deviceId:string}}
   */
  clearWeread() {
    const activeId = this.wereadActiveId
    if (activeId) this.updateWereadAccount(activeId, { vid: '', refreshToken: '', deviceId: '' })
    return this.weread
  }

  /** @returns {Array<{id:string, label:string, email:string, userId:string, accessToken:string, refreshToken:string, expiresAt:number, source:string, updatedAt:string}>} 全部 Readest 账号（原始凭据）。 */
  get readestAccounts() {
    return Array.isArray(this.data.readestAccounts) ? this.data.readestAccounts : []
  }

  /** @returns {string} 当前用于推送的 Readest 账号 id。 */
  get readestActiveId() {
    const id = String(this.data.readestActiveId ?? '')
    if (id && this.readestAccounts.some(account => account.id === id)) return id
    return this.readestAccounts[0]?.id ?? ''
  }

  /**
   * 取某个 Readest 账号的原始凭据。
   * @param {string} [id] 账号 id，省略取当前账号。
   * @returns {{id:string, label:string, email:string, userId:string, accessToken:string, refreshToken:string, expiresAt:number}}
   */
  readestAccount(id) {
    const target = id ? this.readestAccounts.find(account => account.id === id) : null
    const account = target ?? this.readestAccounts.find(item => item.id === this.readestActiveId)
    if (!account) {
      return { id: '', label: '', email: '', userId: '', accessToken: '', refreshToken: '', expiresAt: 0 }
    }
    return {
      id: account.id,
      label: account.label,
      email: account.email,
      userId: account.userId,
      accessToken: account.accessToken,
      refreshToken: account.refreshToken,
      expiresAt: account.expiresAt,
    }
  }

  /** @returns {object} 当前 Readest 账号凭据（推送 / 验证用）。 */
  get readest() {
    return this.readestAccount()
  }

  /** @returns {boolean} 当前 Readest 账号凭据是否够用。 */
  get readestReady() {
    const account = this.readest
    return Boolean(account.refreshToken || account.accessToken)
  }

  /**
   * 对外展示的 Readest 账号列表：抹掉 accessToken / refreshToken。
   * @returns {Array<object>}
   */
  listReadestAccounts() {
    const activeId = this.readestActiveId
    return this.readestAccounts.map(account => ({
      id: account.id,
      label: account.label,
      email: account.email,
      hasToken: Boolean(account.accessToken || account.refreshToken),
      ready: Boolean(account.refreshToken || account.accessToken),
      source: account.source ?? 'qr',
      updatedAt: account.updatedAt ?? '',
      active: account.id === activeId,
    }))
  }

  /**
   * 新增一个 Readest 账号。
   * @param {object} input 账号信息（label / email / userId / accessToken / refreshToken / expiresAt / source）。
   * @returns {object} 原始账号记录。
   */
  addReadestAccount(input) {
    const list = this.readestAccounts
    const index = list.length + 1
    const account = {
      id: randomUUID(),
      label: String(input?.label ?? '').trim() || String(input?.email ?? '').trim() || `Readest ${index}`,
      email: String(input?.email ?? '').trim(),
      userId: String(input?.userId ?? '').trim(),
      accessToken: String(input?.accessToken ?? '').trim(),
      refreshToken: String(input?.refreshToken ?? '').trim(),
      expiresAt: Number.isFinite(Number(input?.expiresAt)) ? Number(input.expiresAt) : 0,
      source: String(input?.source ?? 'qr'),
      updatedAt: new Date().toISOString(),
    }
    this.data.readestAccounts = [...list, account]
    // 第一个账号自动设为当前
    if (!this.data.readestActiveId) this.data.readestActiveId = account.id
    this.save()
    return account
  }

  /**
   * 更新 Readest 账号；只改传进来的字段。
   * @param {string} id 账号 id。
   * @param {object} patch 变更（label / email / userId / accessToken / refreshToken / expiresAt / source）。
   * @returns {object|null}
   */
  updateReadestAccount(id, patch) {
    const list = this.readestAccounts.map(account => {
      if (account.id !== id) return account
      const next = { ...account }
      if (patch?.label !== undefined) next.label = String(patch.label).trim() || account.label
      if (patch?.email !== undefined) next.email = String(patch.email).trim()
      if (patch?.userId !== undefined) next.userId = String(patch.userId).trim()
      if (patch?.accessToken !== undefined) next.accessToken = String(patch.accessToken).trim()
      if (patch?.refreshToken !== undefined) next.refreshToken = String(patch.refreshToken).trim()
      if (patch?.expiresAt !== undefined) next.expiresAt = Number.isFinite(Number(patch.expiresAt)) ? Number(patch.expiresAt) : 0
      if (patch?.source !== undefined) next.source = String(patch.source)
      next.updatedAt = new Date().toISOString()
      return next
    })
    const found = list.find(account => account.id === id)
    if (!found) return null
    this.data.readestAccounts = list
    this.save()
    return found
  }

  /**
   * 删除 Readest 账号；删的正好是当前账号时自动切到第一个。
   * @param {string} id 账号 id。
   * @returns {boolean} 是否删掉了。
   */
  removeReadestAccount(id) {
    const list = this.readestAccounts
    const next = list.filter(account => account.id !== id)
    if (next.length === list.length) return false
    this.data.readestAccounts = next
    if (this.data.readestActiveId === id) this.data.readestActiveId = next[0]?.id ?? ''
    this.save()
    return true
  }

  /**
   * 切换当前 Readest 推送账号。
   * @param {string} id 账号 id。
   * @returns {boolean} 是否切换成功。
   */
  setReadestActive(id) {
    if (!this.readestAccounts.some(account => account.id === id)) return false
    this.data.readestActiveId = id
    this.save()
    return true
  }
}
