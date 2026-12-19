/**
 * 凭据加密：settings.json 里的 password / cookie / refreshToken 落盘前做
 * AES-256-GCM 加密，密钥单独存放并尽量交给系统保护。
 *
 * 设计：
 * - 密文格式 `enc:v1:<iv>:<tag>:<ciphertext>`（base64url），AAD 绑定字段上下文，
 *   密文之间不能互换（把微信读书的 token 挪到 Z-Library 的 cookie 上会解不开）。
 * - 密钥 32 字节，存在同目录 `secrets.key`：
 *   - Windows：用 DPAPI（CurrentUser）包一层，复制到别的用户 / 机器解不开；
 *   - 其他系统：密钥文件 chmod 600；
 *   - 可用环境变量 DSH_EBOOK_SECRET_KEY（32 字节 base64）覆盖，便于测试或接外部密钥。
 * - 密钥文件与 settings.json 落盘后收紧权限（Windows 用 icacls 只留当前用户与 SYSTEM，
 *   POSIX 用 0600）。
 */
import { execFileSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 密文前缀。 */
export const SECRET_PREFIX = 'enc:v1:'

const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const DEFAULT_ENV = 'DSH_EBOOK_SECRET_KEY'

/** 已经收紧过权限的文件，避免每次保存都跑一遍 icacls。 */
const hardened = new Set()

/** 凭据加解密错误（带 code，方便区分「密钥不可用」与「密文不对」）。 */
export class SecretError extends Error {
  /**
   * @param {string} code 错误码。
   * @param {string} message 说明。
   */
  constructor(code, message) {
    super(message)
    this.name = 'SecretError'
    this.code = code
  }
}

function isWindows() {
  return process.platform === 'win32'
}

/**
 * 调一次 PowerShell 做 DPAPI Protect / Unprotect。
 * @param {'Protect'|'Unprotect'} command 操作。
 * @param {string} base64 输入（base64）。
 * @returns {Buffer} 输出。
 */
function dpapi(command, base64) {
  if (!isWindows()) throw new SecretError('ERR_DPAPI_UNAVAILABLE', 'DPAPI 只在 Windows 上可用')
  const script = `Add-Type -AssemblyName System.Security; `
    + `$b=[Convert]::FromBase64String('${base64}'); `
    + `$r=[System.Security.Cryptography.ProtectedData]::${command}($b,$null,`
    + `[System.Security.Cryptography.DataProtectionScope]::CurrentUser); `
    + `[Convert]::ToBase64String($r)`
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  })
  const text = String(output).trim()
  if (!text) throw new SecretError('ERR_DPAPI', `DPAPI ${command} 没有返回数据`)
  return Buffer.from(text, 'base64')
}

/**
 * 收紧单个文件的权限（Windows：只留当前用户与 SYSTEM；其他：0600）。
 * 失败不抛错——加密仍然有效，只是权限加固没做到。
 * @param {string} filePath 文件路径。
 * @returns {boolean} 是否成功收紧。
 */
export function restrictPermissions(filePath) {
  if (!filePath || hardened.has(filePath)) return hardened.has(filePath)
  try {
    if (!isWindows()) {
      chmodSync(filePath, 0o600)
      hardened.add(filePath)
      return true
    }
    const user = process.env.USERNAME
    const domain = process.env.USERDOMAIN
    const principal = user ? (domain ? `${domain}\\${user}` : user) : ''
    if (!principal) return false
    // 先授权再断继承：中途失败也不会把自己锁在外面
    execFileSync('icacls', [
      filePath,
      '/grant:r', `${principal}:F`,
      '/grant:r', '*S-1-5-18:F',
      '/inheritance:r',
      '/Q',
    ], { stdio: 'ignore', windowsHide: true, timeout: 8000 })
    hardened.add(filePath)
    return true
  } catch {
    return false
  }
}

/**
 * 凭据加解密器。
 */
export class SecretBox {
  /**
   * @param {object} [options] 选项。
   * @param {string} [options.dir] 数据目录（密钥文件默认放这里）。
   * @param {string} [options.keyFile] 指定密钥文件路径。
   * @param {string} [options.envKey] 环境变量名（默认 DSH_EBOOK_SECRET_KEY）。
   * @param {'auto'|'raw'} [options.wrap] 密钥保护方式；raw 跳过 DPAPI（测试用）。
   * @param {(line:string)=>void} [options.log] 日志。
   */
  constructor(options = {}) {
    this.dir = options.dir ?? ''
    this.keyFile = options.keyFile ?? (this.dir ? join(this.dir, 'secrets.key') : '')
    this.envKey = options.envKey ?? DEFAULT_ENV
    this.wrap = options.wrap ?? 'auto'
    this.log = options.log ?? (() => {})
    /** @type {Buffer|null} */
    this.key = null
    /** '' | 'env' | 'dpapi' | 'file' */
    this.protection = ''
  }

  /**
   * 判断一个值是不是密文。
   * @param {unknown} value 待判断值。
   * @returns {boolean}
   */
  static isEncrypted(value) {
    return typeof value === 'string' && value.startsWith(SECRET_PREFIX)
  }

  /**
   * 不落盘也能看的密钥保护状态（给设置页展示用）。
   * @returns {{protection:string, keyProtected:boolean}}
   */
  describe() {
    if (process.env[this.envKey]) return { protection: 'env', keyProtected: true }
    if (this.protection) {
      const protection = this.protection === 'file' ? 'file' : this.protection
      return { protection, keyProtected: protection === 'dpapi' }
    }
    if (this.keyFile && existsSync(this.keyFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.keyFile, 'utf8'))
        const protection = parsed.wrap === 'dpapi' ? 'dpapi' : 'file'
        return { protection, keyProtected: protection === 'dpapi' }
      } catch {
        return { protection: 'unknown', keyProtected: false }
      }
    }
    return { protection: 'none', keyProtected: false }
  }

  /**
   * 取主密钥；create=false 时绝不新建（避免把旧密文「洗」成新密钥）。
   * @param {object} [options] 选项。
   * @param {boolean} [options.create] 没密钥时是否新建。
   * @returns {Buffer}
   */
  ensureKey(options = {}) {
    const create = options.create !== false
    if (this.key) return this.key

    const envValue = process.env[this.envKey]
    if (envValue) {
      const key = Buffer.from(String(envValue).trim(), 'base64')
      if (key.length !== KEY_BYTES) {
        throw new SecretError('ERR_ENV_KEY', `${this.envKey} 必须是 32 字节密钥的 base64`)
      }
      this.key = key
      this.protection = 'env'
      return key
    }

    if (!this.keyFile) throw new SecretError('ERR_NO_KEYFILE', '没有配置密钥文件路径')
    if (existsSync(this.keyFile)) {
      let parsed
      try {
        parsed = JSON.parse(readFileSync(this.keyFile, 'utf8'))
      } catch {
        throw new SecretError('ERR_KEYFILE', '密钥文件损坏')
      }
      const data = Buffer.from(String(parsed.data ?? ''), 'base64')
      if (parsed.wrap === 'dpapi') {
        let key
        try {
          key = dpapi('Unprotect', data.toString('base64'))
        } catch (error) {
          throw new SecretError('ERR_KEY_UNAVAILABLE', `无法解封本机密钥（换了用户或机器？）：${error.message}`)
        }
        if (key.length !== KEY_BYTES) throw new SecretError('ERR_KEYFILE', '密钥长度不对')
        this.key = key
        this.protection = 'dpapi'
        return key
      }
      if (data.length !== KEY_BYTES) throw new SecretError('ERR_KEYFILE', '密钥长度不对')
      this.key = data
      this.protection = 'file'
      return data
    }

    if (!create) throw new SecretError('ERR_KEY_MISSING', '找不到密钥文件，无法解密已保存的凭据')
    mkdirSync(this.dir, { recursive: true })
    const key = randomBytes(KEY_BYTES)
    let wrap = 'raw'
    let stored = key.toString('base64')
    if (isWindows() && this.wrap !== 'raw') {
      try {
        stored = dpapi('Protect', key.toString('base64')).toString('base64')
        wrap = 'dpapi'
      } catch (error) {
        this.log(`DPAPI 不可用，改用权限受限的密钥文件：${error.message}`)
      }
    }
    const content = `${JSON.stringify({ v: 1, wrap, data: stored }, null, 2)}\n`
    const temp = `${this.keyFile}.${process.pid}.tmp`
    writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 })
    restrictPermissions(temp)
    renameSync(temp, this.keyFile)
    restrictPermissions(this.keyFile)
    this.key = key
    this.protection = wrap === 'dpapi' ? 'dpapi' : 'file'
    return key
  }

  /**
   * 加密一段明文。
   * @param {string} plaintext 明文。
   * @param {string} [context] 绑定上下文（AAD）。
   * @returns {string} 密文；空串原样返回。
   */
  encrypt(plaintext, context = '') {
    const text = String(plaintext ?? '')
    if (!text) return ''
    const key = this.ensureKey({ create: true })
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES })
    if (context) cipher.setAAD(Buffer.from(context, 'utf8'))
    const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return `${SECRET_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`
  }

  /**
   * 解密一段密文；不是密文就原样返回。
   * @param {string} token 密文。
   * @param {string} [context] 绑定上下文（AAD）。
   * @returns {string}
   */
  decrypt(token, context = '') {
    if (!SecretBox.isEncrypted(token)) return String(token ?? '')
    const parts = String(token).slice(SECRET_PREFIX.length).split(':')
    if (parts.length !== 3) throw new SecretError('ERR_CIPHERTEXT', '密文格式不对')
    const [ivText, tagText, cipherText] = parts
    const iv = Buffer.from(ivText, 'base64url')
    const tag = Buffer.from(tagText, 'base64url')
    const data = Buffer.from(cipherText, 'base64url')
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      throw new SecretError('ERR_CIPHERTEXT', '密文长度不对')
    }
    const key = this.ensureKey({ create: false })
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES })
    if (context) decipher.setAAD(Buffer.from(context, 'utf8'))
    decipher.setAuthTag(tag)
    try {
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
    } catch {
      throw new SecretError('ERR_DECRYPT', '解密失败（密钥不匹配或密文被改过）')
    }
  }
}

/**
 * 遍历 settings 数据里所有敏感字段。
 * @param {object} data settings 数据对象。
 * @param {(target:object, field:string, context:string)=>void} visit 访问器。
 */
export function eachSecret(data, visit) {
  if (!data || typeof data !== 'object') return
  if (Array.isArray(data.accounts)) {
    for (const account of data.accounts) {
      if (!account || typeof account !== 'object') continue
      const id = account.id || `${account.platform ?? ''}:${account.email ?? ''}`
      for (const field of ['password', 'cookie']) {
        visit(account, field, `account:${id}:${field}`)
      }
    }
  }
  if (Array.isArray(data.wereadAccounts)) {
    for (const account of data.wereadAccounts) {
      if (!account || typeof account !== 'object') continue
      const id = account.id || account.vid || ''
      visit(account, 'refreshToken', `weread:${id}:refreshToken`)
    }
  }
  if (data.weread && typeof data.weread === 'object') {
    visit(data.weread, 'refreshToken', 'weread:legacy:refreshToken')
  }
  if (Array.isArray(data.readestAccounts)) {
    for (const account of data.readestAccounts) {
      if (!account || typeof account !== 'object') continue
      const id = account.id || account.email || ''
      visit(account, 'accessToken', `readest:${id}:accessToken`)
      visit(account, 'refreshToken', `readest:${id}:refreshToken`)
    }
  }
}

/**
 * 把数据里的敏感字段加密（原地修改，跳过已经是密文的）。
 * @param {object} data 数据。
 * @param {SecretBox} box 加解密器。
 * @returns {object}
 */
export function protectSecrets(data, box) {
  eachSecret(data, (target, field, context) => {
    const value = target[field]
    if (typeof value !== 'string' || !value || SecretBox.isEncrypted(value)) return
    target[field] = box.encrypt(value, context)
  })
  return data
}

/**
 * 把数据里的密文解回明文；解不开的置空并回调，调用方负责保留原密文。
 * @param {object} data 数据（原地修改）。
 * @param {SecretBox} box 加解密器。
 * @param {(failure:{context:string, field:string, token:string, error:Error})=>void} [onFailure] 失败回调。
 * @returns {object}
 */
export function unprotectSecrets(data, box, onFailure) {
  eachSecret(data, (target, field, context) => {
    const value = target[field]
    if (typeof value !== 'string' || !value || !SecretBox.isEncrypted(value)) return
    try {
      target[field] = box.decrypt(value, context)
    } catch (error) {
      target[field] = ''
      onFailure?.({ context, field, token: value, error })
    }
  })
  return data
}
