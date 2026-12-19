/**
 * Readest 推送：走官方 Send to Readest 收件箱。
 *
 * 流程和官方浏览器扩展一致：
 *   1. POST /api/send/inbox/file（Bearer access_token + 原始文件字节）
 *   2. 文件进入当前账号的 send_inbox；Readest 客户端上线后自动认领、导入并同步
 *
 * 登录用官方设备码（和 Readest / KOReader 的「扫码登录」同一条链路）：
 *   POST /api/auth/device/code → 二维码内容为 verification_uri_complete
 *   用户在已登录 Readest 的设备上批准 → POST /api/auth/device/token 拿到会话
 *
 * 登录会话由 Supabase 签发，access_token 过期前用 refresh_token 换新；
 * refresh_token 会轮换，插件必须把新值写回 settings。
 */
import { httpFetch } from '../http.js'

/** Readest 网页端 / API 根地址（可用环境变量覆盖，便于自托管 / 测试）。 */
export const READEST_API_BASE = (process.env.DSH_EBOOK_READEST_API_BASE || 'https://web.readest.com').replace(/\/$/, '')

/** Readest Cloud 的 Supabase 地址（官方网页端内置的公开配置）。 */
export const READEST_SUPABASE_URL = process.env.DSH_EBOOK_READEST_SUPABASE_URL || 'https://vbsyxfusjjqdxkjqlysc.supabase.co'

/** 官方客户端在刷新登录态时优先走的代理，失败再回退直连 Supabase。 */
export const READEST_AUTH_PROXY_URL = process.env.DSH_EBOOK_READEST_AUTH_PROXY_URL === undefined
  ? 'https://auth-cf.readest.com'
  : process.env.DSH_EBOOK_READEST_AUTH_PROXY_URL

/** 官方网页端公开的 Supabase anon key（本来就会下发到浏览器）。 */
export const READEST_ANON_KEY = process.env.DSH_EBOOK_READEST_ANON_KEY
  || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZic3l4ZnVzampxZHhranFseXNjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3MzQxMjM2NzEsImV4cCI6MjA0OTY5OTY3MX0.3U5Uqaou_1SgrVe1eo9rApc0uKjqhpQdUXhvwUHmUfg'

/** 收件箱单文件上限（与 Readest 服务端 SEND_INBOX_FILE_MAX_BYTES 一致）。 */
export const READEST_INBOX_FILE_MAX_BYTES = 40 * 1024 * 1024

/** 登录失效时的统一提示。 */
export const READEST_LOGIN_ERROR = 'Readest 登录已失效，请重新扫码登录'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 同一账号并发刷新时共用一次请求，避免轮换后的 refresh_token 被旧值覆盖。 */
const refreshFlights = new Map()

/** 刚用旧 refresh_token 换到的会话，短时间内供持有旧凭据的并发调用复用。 */
const recentRefreshes = new Map()

/**
 * 构造「登录已失效」错误。
 * @param {string} [message] 提示。
 * @returns {Error}
 */
function authExpired(message = READEST_LOGIN_ERROR) {
  const error = new Error(message)
  error.code = 'READEST_AUTH'
  return error
}

/**
 * 读 JSON 响应；非 JSON 时保留原文片段，方便定位代理页 / 网关错误。
 * @param {Response} response 响应。
 * @returns {Promise<any>}
 */
async function readJson(response) {
  const text = await response.text().catch(() => '')
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text.slice(0, 300) }
  }
}

/**
 * 规范化登录会话（设备码轮询 / 刷新 token 都返回类似结构）。
 * @param {object} data 原始响应。
 * @param {object} [fallback] 兜底字段。
 * @returns {{accessToken:string, refreshToken:string, expiresAt:number, user:{id:string, email:string}}}
 */
function normalizeSession(data, fallback = {}) {
  const accessToken = String(data?.access_token ?? data?.accessToken ?? '')
  if (!accessToken) throw new Error('Readest 没有返回 access_token')
  const refreshToken = String(data?.refresh_token ?? data?.refreshToken ?? fallback.refreshToken ?? '')
  const expiresAt = Number(data?.expires_at) > 0
    ? Number(data.expires_at) * 1000
    : Date.now() + (Number(data?.expires_in) || 3600) * 1000
  return {
    accessToken,
    refreshToken,
    expiresAt,
    user: {
      id: String(data?.user?.id ?? fallback.userId ?? ''),
      email: String(data?.user?.email ?? fallback.email ?? ''),
    },
  }
}

/**
 * 把文件名裁到 Readest 收件箱允许的长度，保留扩展名。
 * 服务端会按 X-Readest-Title 还原 File 名，扩展名决定原生格式识别 / 文本转 EPUB。
 * @param {string} filename 文件名。
 * @param {number} [max] 最大字符数。
 * @returns {string}
 */
function fitFilename(filename, max = 500) {
  const value = String(filename || 'book.epub')
  if (value.length <= max) return value
  const dot = value.lastIndexOf('.')
  const ext = dot > 0 ? value.slice(dot) : ''
  const base = ext ? value.slice(0, dot) : value
  return base.slice(0, Math.max(1, max - ext.length)) + ext
}

/**
 * 申请设备登录码。
 * @param {object} [options] 选项。
 * @param {string} [options.apiBase] API 根地址。
 * @param {AbortSignal} [options.signal] 取消信号。
 * @returns {Promise<{deviceCode:string, userCode:string, verificationUri:string, verificationUriComplete:string, expiresIn:number, interval:number}>}
 */
export async function requestDeviceCode(options = {}) {
  const apiBase = String(options.apiBase ?? READEST_API_BASE).replace(/\/$/, '')
  const response = await httpFetch(`${apiBase}/api/auth/device/code`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': UA,
    },
    body: '{}',
    signal: options.signal,
  })
  const data = await readJson(response)
  if (!response.ok || typeof data.device_code !== 'string' || typeof data.user_code !== 'string') {
    throw new Error(`获取 Readest 登录码失败：${data.error || response.status}`)
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: String(data.verification_uri ?? `${apiBase}/link`),
    verificationUriComplete: String(data.verification_uri_complete ?? `${apiBase}/link?code=${encodeURIComponent(data.user_code)}`),
    expiresIn: Number(data.expires_in) || 600,
    interval: Number(data.interval) || 5,
  }
}

/**
 * 查询一次设备码是否已获批准。
 * @param {string} deviceCode 设备码。
 * @param {object} [options] 选项。
 * @param {string} [options.apiBase] API 根地址。
 * @param {AbortSignal} [options.signal] 取消信号。
 * @returns {Promise<{status:'pending'}|{status:'expired'}|{status:'approved', session:object}>}
 */
export async function pollDeviceSession(deviceCode, options = {}) {
  const apiBase = String(options.apiBase ?? READEST_API_BASE).replace(/\/$/, '')
  const response = await httpFetch(`${apiBase}/api/auth/device/token`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': UA,
    },
    body: JSON.stringify({ device_code: deviceCode, grant: 'session' }),
    signal: options.signal,
  })
  const data = await readJson(response)
  if (response.ok && (data.access_token || data.accessToken)) {
    return { status: 'approved', session: normalizeSession(data) }
  }
  if (data.error === 'authorization_pending') return { status: 'pending' }
  if (data.error === 'expired_token') return { status: 'expired' }
  throw new Error(`Readest 设备登录接口失败：${data.error || data.msg || response.status}`)
}

/**
 * 向一个地址发刷新请求。
 * @param {string} url 刷新地址。
 * @param {string} refreshToken 刷新令牌。
 * @param {object} options 选项。
 * @returns {Promise<object>}
 */
async function refreshOnce(url, refreshToken, options) {
  const { anonKey, signal } = options
  const response = await httpFetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      apikey: anonKey,
      Authorization: `Bearer ${anonKey}`,
      'User-Agent': UA,
    },
    body: JSON.stringify({ refresh_token: refreshToken }),
    signal,
  })
  const data = await readJson(response)
  if (response.ok && data.access_token) {
    return normalizeSession(data, { refreshToken })
  }
  if ([400, 401, 403].includes(response.status)) throw authExpired()
  const detail = data.msg || data.error_description || data.error || data.raw || String(response.status)
  throw new Error(`Readest 刷新登录失败：${detail}`)
}

/**
 * 用 refreshToken 换取新的登录会话。
 * 先走官方代理，网络层失败再回退直连 Supabase；HTTP 4xx 直接视为登录失效。
 * @param {string} refreshToken 刷新令牌。
 * @param {object} [options] 选项。
 * @param {string} [options.supabaseUrl] Supabase 地址。
 * @param {string|null} [options.authProxyUrl] 认证代理地址；null 表示直连。
 * @param {string} [options.anonKey] 公开 anon key。
 * @param {AbortSignal} [options.signal] 取消信号。
 * @returns {Promise<object>}
 */
export async function refreshReadestSession(refreshToken, options = {}) {
  const token = String(refreshToken ?? '')
  if (!token) throw authExpired()
  const supabaseUrl = String(options.supabaseUrl ?? READEST_SUPABASE_URL).replace(/\/$/, '')
  const proxyUrl = options.authProxyUrl === null
    ? ''
    : String(options.authProxyUrl ?? READEST_AUTH_PROXY_URL).replace(/\/$/, '')
  const anonKey = String(options.anonKey ?? READEST_ANON_KEY)
  const path = '/auth/v1/token?grant_type=refresh_token'
  const urls = []
  if (proxyUrl) urls.push(`${proxyUrl}${path}`)
  if (supabaseUrl && `${supabaseUrl}${path}` !== urls[0]) urls.push(`${supabaseUrl}${path}`)

  let lastError
  for (const url of urls) {
    try {
      return await refreshOnce(url, token, { anonKey, signal: options.signal })
    } catch (error) {
      if (error?.code === 'READEST_AUTH') throw error
      lastError = error
      if (options.signal?.aborted) throw options.signal.reason ?? error
    }
  }
  throw lastError ?? authExpired()
}

/**
 * 确保拿到可用的 accessToken；必要时刷新并回调持久化。
 * @param {object} credentials 账号凭据。
 * @param {object} [options] 选项（force / onRefreshed / signal / transport 参数）。
 * @returns {Promise<{accessToken:string, refreshToken:string, expiresAt:number, refreshed:boolean, session?:object}>}
 */
export async function ensureReadestAccessToken(credentials, options = {}) {
  const now = Date.now()
  const accessToken = String(credentials?.accessToken ?? '')
  const refreshToken = String(credentials?.refreshToken ?? '')
  const expiresAt = Number(credentials?.expiresAt ?? 0)
  if (!options.force && accessToken && expiresAt > now + 60_000) {
    return { accessToken, refreshToken, expiresAt, refreshed: false }
  }
  if (!refreshToken) throw authExpired()

  const key = String(credentials?.id || refreshToken)
  const cached = recentRefreshes.get(key)
  if (!options.force && cached && cached.oldRefreshToken === refreshToken && cached.session.expiresAt > now + 60_000) {
    const { session } = cached
    return { ...session, refreshed: true, session }
  }

  let flight = refreshFlights.get(key)
  if (!flight) {
    flight = refreshReadestSession(refreshToken, options)
      .then(session => {
        const next = { ...session, refreshToken: session.refreshToken || refreshToken }
        recentRefreshes.set(key, { oldRefreshToken: refreshToken, session: next })
        if (recentRefreshes.size > 20) {
          const oldest = recentRefreshes.keys().next().value
          if (oldest !== undefined) recentRefreshes.delete(oldest)
        }
        if (typeof options.onRefreshed === 'function') options.onRefreshed(next)
        return next
      })
      .finally(() => { refreshFlights.delete(key) })
    refreshFlights.set(key, flight)
  }

  try {
    const session = await flight
    return { ...session, refreshed: true, session }
  } catch (error) {
    recentRefreshes.delete(key)
    throw error
  }
}

/**
 * 上传一个文件到 Readest 收件箱。
 * @param {object} params 参数。
 * @returns {Promise<{inboxId:string}>}
 */
async function uploadInboxFile(params) {
  const { bytes, filename, accessToken, apiBase, signal } = params
  const isEpub = /\.epub$/i.test(filename)
  const response = await httpFetch(`${apiBase}/api/send/inbox/file`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
      // 服务端只接受 epub+zip 与 octet-stream；其余格式用 octet-stream，靠标题里的扩展名识别。
      'Content-Type': isEpub ? 'application/epub+zip' : 'application/octet-stream',
      'X-Readest-Title': `UTF-8''${encodeURIComponent(filename)}`,
      'User-Agent': UA,
    },
    body: bytes,
    signal,
  })
  const data = await readJson(response)
  if (response.status === 401 || response.status === 403) throw authExpired()
  if (!response.ok) {
    if (response.status === 413) throw new Error('文件超过 Readest 收件箱 40 MB 上限，先在书库里换一个较小的版本')
    if (response.status === 415) throw new Error('Readest 收件箱不支持这种文件类型')
    if (response.status === 429) throw new Error('Readest 收件箱已满（最多 50 条待处理），先在 Readest 里处理完再推')
    throw new Error(`Readest 收件箱返回 HTTP ${response.status}：${data.error || data.raw || '上传失败'}`)
  }
  if (typeof data.id !== 'string' || !data.id) throw new Error('Readest 收件箱没有返回条目 id')
  return { inboxId: data.id }
}

/**
 * 把一本书推进 Readest 收件箱。
 * @param {object} params 参数。
 * @param {Buffer|Uint8Array} params.bytes 文件字节。
 * @param {string} params.filename 文件名（带扩展名，同时作为 Readest 里的标题/文件名）。
 * @param {object} params.credentials 账号凭据 { id, accessToken, refreshToken, expiresAt }。
 * @param {AbortSignal} [params.signal] 取消信号。
 * @param {(session:object)=>void} [params.onRefreshed] 刷新后的会话回调（写回 settings）。
 * @param {string} [params.apiBase] API 根地址（测试 / 自托管用）。
 * @param {string} [params.supabaseUrl] Supabase 地址（测试用）。
 * @param {string|null} [params.authProxyUrl] 认证代理；null 表示直连（测试用）。
 * @param {string} [params.anonKey] 公开 anon key（测试用）。
 * @returns {Promise<{inboxId:string}>}
 */
export async function pushToReadest(params) {
  const { bytes, filename, credentials, signal, onRefreshed } = params
  if (!credentials?.refreshToken && !credentials?.accessToken) {
    throw new Error('还没有登录 Readest：先在设置或书库详情里扫码登录')
  }
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  if (data.length === 0) throw new Error('文件是空的')
  if (data.length > READEST_INBOX_FILE_MAX_BYTES) {
    throw new Error('文件超过 Readest 收件箱 40 MB 上限，先在书库里换一个较小的版本')
  }
  const uploadName = fitFilename(String(filename || 'book.epub'))
  const transport = {
    apiBase: String(params.apiBase ?? READEST_API_BASE).replace(/\/$/, ''),
    supabaseUrl: params.supabaseUrl ?? READEST_SUPABASE_URL,
    authProxyUrl: params.authProxyUrl === undefined ? READEST_AUTH_PROXY_URL : params.authProxyUrl,
    anonKey: params.anonKey ?? READEST_ANON_KEY,
  }
  const baseOptions = { ...transport, signal, onRefreshed }

  let current = {
    id: credentials.id,
    accessToken: credentials.accessToken,
    refreshToken: credentials.refreshToken,
    expiresAt: credentials.expiresAt,
  }
  let auth = await ensureReadestAccessToken(current, baseOptions)
  current = { ...current, accessToken: auth.accessToken, refreshToken: auth.refreshToken, expiresAt: auth.expiresAt }
  try {
    return await uploadInboxFile({ bytes: data, filename: uploadName, accessToken: auth.accessToken, ...transport, signal })
  } catch (error) {
    if (error?.code !== 'READEST_AUTH' || !current.refreshToken) throw error
    auth = await ensureReadestAccessToken(current, { ...baseOptions, force: true })
    return uploadInboxFile({ bytes: data, filename: uploadName, accessToken: auth.accessToken, ...transport, signal })
  }
}

/**
 * 读取当前账号最近的收件箱条目（最多 20 条），用于验证登录或查看导入进度。
 * @param {object} credentials 账号凭据。
 * @param {object} [options] 选项（同 pushToReadest 的传输参数，另加 onRefreshed）。
 * @returns {Promise<Array<object>>}
 */
export async function fetchReadestInbox(credentials, options = {}) {
  if (!credentials?.refreshToken && !credentials?.accessToken) throw authExpired()
  const transport = {
    apiBase: String(options.apiBase ?? READEST_API_BASE).replace(/\/$/, ''),
    supabaseUrl: options.supabaseUrl ?? READEST_SUPABASE_URL,
    authProxyUrl: options.authProxyUrl === undefined ? READEST_AUTH_PROXY_URL : options.authProxyUrl,
    anonKey: options.anonKey ?? READEST_ANON_KEY,
  }
  const baseOptions = { ...transport, signal: options.signal, onRefreshed: options.onRefreshed }
  const load = async accessToken => {
    const response = await httpFetch(`${transport.apiBase}/api/send/inbox`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': UA,
      },
      signal: options.signal,
    })
    const data = await readJson(response)
    if (response.status === 401 || response.status === 403) throw authExpired()
    if (!response.ok) throw new Error(`读取 Readest 收件箱失败：${data.error || data.raw || response.status}`)
    return Array.isArray(data.items) ? data.items : []
  }
  let auth = await ensureReadestAccessToken(credentials, baseOptions)
  try {
    return await load(auth.accessToken)
  } catch (error) {
    if (error?.code !== 'READEST_AUTH' || !auth.refreshToken) throw error
    auth = await ensureReadestAccessToken(
      { ...credentials, accessToken: auth.accessToken, refreshToken: auth.refreshToken, expiresAt: auth.expiresAt },
      { ...baseOptions, force: true },
    )
    return load(auth.accessToken)
  }
}
