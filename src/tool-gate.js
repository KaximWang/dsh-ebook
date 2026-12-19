/**
 * 电子书工具按需启用。
 *
 * 6 个 ebook_* 工具的 schema 每轮都会进入模型上下文；不用的时候把这些 token
 * 省掉：默认对每个 agent 用 `tools.restrict({ deny })` 隐藏它们，
 * 用户在输入框里输入 `/ebook` 才放出来；`/ebook off` 再藏回去。
 *
 * 默认状态由设置页「工具调用」开关决定（默认关闭）：
 * - 关闭：每个 agent 默认隐藏，`/ebook` 只放行当前 agent（不影响其他对话）；
 * - 开启：每个 agent 默认放行，仍可用 `/ebook off` 单独关闭某个对话。
 * 按 agent 手动切换的状态只保存在本进程，DSH 重启 / 插件重载后恢复全局默认。
 */

/** 默认隐藏的电子书工具名（实际值以 tools 注册出来的为准，构造时可传）。 */
export const DEFAULT_EBOOK_TOOLS = [
  'ebook_search',
  'ebook_fetch',
  'ebook_translate',
  'ebook_ask',
  'ebook_read',
  'ebook_library',
]

/**
 * 管理「每个 agent 是否放行电子书工具」的门。
 */
export class EbookToolGate {
  /**
   * @param {object} [options] 选项。
   * @param {string[]} [options.names] 工具名列表。
   * @param {boolean} [options.defaultEnabled] 新 agent 是否默认放行。
   * @param {(line:string)=>void} [options.log] 日志。
   */
  constructor(options = {}) {
    this.names = [...new Set(options.names ?? DEFAULT_EBOOK_TOOLS)]
    this.log = options.log ?? (() => {})
    this.defaultEnabled = options.defaultEnabled === true
    /** @type {Map<object, {active:boolean, mask:((()=>void)|null)}>} */
    this.entries = new Map()
  }

  /**
   * 把一个 agent 纳入管控：默认隐藏。重复调用无副作用。
   * @param {object} agent Agent。
   * @returns {boolean} 是否成功挂上。
   */
  attach(agent) {
    if (!agent || this.entries.has(agent)) return Boolean(agent && this.entries.has(agent))
    if (!agent.ctx?.tools?.restrict) {
      this.log('agent 没有 tools 服务，跳过电子书工具门控')
      return false
    }
    const entry = { active: false, mask: null }
    this.entries.set(agent, entry)
    try {
      if (this.defaultEnabled) this.unmask(entry)
      else this.hide(agent, entry)
      return true
    } catch (error) {
      this.entries.delete(agent)
      this.log(`隐藏电子书工具失败：${error.message}`)
      return false
    }
  }

  /**
   * 给 agent 挂上「拒绝这些工具」的掩码。
   * @param {object} agent Agent。
   * @param {{active:boolean, mask:((()=>void)|null)}} entry 条目。
   */
  hide(agent, entry) {
    if (entry.mask) return
    entry.active = false
    entry.mask = agent.ctx.tools.restrict({ deny: this.names })
  }

  /**
   * 去掉「拒绝这些工具」的掩码，让 agent 看到电子书工具。
   * @param {{active:boolean, mask:((()=>void)|null)}} entry 条目。
   */
  unmask(entry) {
    const mask = entry.mask
    entry.mask = null
    entry.active = true
    try { mask?.() } catch { /* 已撤销 */ }
  }

  /**
   * agent 销毁时撤销掩码并清理记录。
   * @param {object} agent Agent。
   */
  detach(agent) {
    const entry = this.entries.get(agent)
    if (!entry) return
    this.entries.delete(agent)
    try { entry.mask?.() } catch { /* agent 可能已销毁 */ }
  }

  /**
   * 当前是否已对本 agent 放行。
   * @param {object} agent Agent。
   * @returns {boolean}
   */
  isActive(agent) {
    return this.entries.get(agent)?.active === true
  }

  /**
   * 放行电子书工具（用户输入 `/ebook`）。
   * @param {object} agent Agent。
   * @returns {boolean} 是否成功放行。
   */
  enable(agent) {
    if (!this.attach(agent)) return false
    const entry = this.entries.get(agent)
    if (entry.active) return true
    this.unmask(entry)
    this.log('电子书工具已启用（本会话）')
    return true
  }

  /**
   * 重新隐藏电子书工具（用户输入 `/ebook off`）。
   * @param {object} agent Agent。
   * @returns {boolean} 是否成功隐藏。
   */
  disable(agent) {
    if (!this.attach(agent)) return false
    const entry = this.entries.get(agent)
    if (!entry.active && entry.mask) return true
    entry.active = false
    try {
      this.hide(agent, entry)
    } catch (error) {
      this.log(`隐藏电子书工具失败：${error.message}`)
      return false
    }
    this.log('电子书工具已隐藏（本会话）')
    return true
  }

  /**
   * 切换全局默认：对所有已接管的 agent 生效，也决定之后新 agent 的初始状态。
   * 单个 agent 之后仍可用 `/ebook` / `/ebook off` 单独覆盖，不影响其他对话。
   * @param {boolean} enabled 是否默认放行。
   * @returns {boolean} 新的默认状态。
   */
  setDefault(enabled) {
    const next = enabled === true
    this.defaultEnabled = next
    for (const [agent, entry] of this.entries) {
      try {
        if (next) {
          if (!entry.active) this.unmask(entry)
        } else {
          entry.active = false
          this.hide(agent, entry)
        }
      } catch (error) {
        this.log(`切换电子书工具默认状态失败：${error.message}`)
      }
    }
    this.log(next
      ? '电子书工具默认开启（所有对话）'
      : '电子书工具默认关闭（可在对话里用 /ebook 单独开启）')
    return this.defaultEnabled
  }

  /**
   * 插件卸载时撤销所有掩码（agent.ctx 上的注册不会随插件卸载自动消失）。
   */
  disposeAll() {
    for (const entry of this.entries.values()) {
      try { entry.mask?.() } catch { /* 已经撤销 */ }
    }
    this.entries.clear()
  }

  /**
   * 执行期守卫：拦住模型手里残留的旧工具声明 / agent 自己注册的同名工具
   * （掩码只能隐藏继承来的工具，直接调用仍要挡住）。
   * 供 `ctx.tools.guard()` 调用。
   * @param {{ name?: string, agent?: object }} exec 工具执行上下文。
   * @returns {{reason:string, info:{name:string, code:string}}|undefined} 拒绝原因。
   */
  guard(exec) {
    const agent = exec?.agent
    if (!agent) return undefined
    if (!this.names.includes(exec.name)) return undefined
    if (this.isActive(agent)) return undefined
    return {
      reason: '电子书工具当前未启用：请让用户在输入框发送 /ebook 开启后再调用。',
      info: { name: 'EbookToolGateError', code: 'EBOOK_TOOLS_DISABLED' },
    }
  }

  /**
   * 当前受控 agent 数量（给日志/测试用）。
   * @returns {number}
   */
  get size() {
    return this.entries.size
  }
}

/**
 * 生成 `/ebook` 命令定义。
 * @param {object} deps 依赖。
 * @param {EbookToolGate} deps.gate 门。
 * @param {string[]} [deps.toolNames] 启用时提示的工具名。
 * @returns {object} CommandDefinition。
 */
export function createEbookCommand(deps) {
  const { gate } = deps
  const names = deps.toolNames ?? gate.names
  return {
    name: 'ebook',
    description: '启用电子书工具（ebook_search / ebook_fetch / ebook_translate / ebook_ask / ebook_read / ebook_library）；/ebook off 关闭，/ebook status 查看状态',
    input: { hint: 'on | off | status（留空 = 开启）' },
    handler: ({ agent, rawInput }) => {
      const arg = String(rawInput ?? '').trim().toLowerCase()
      if (!arg || arg === 'on') {
        if (!gate.enable(agent)) return { kind: 'error', text: '这个会话暂时不能启用电子书工具（没有 tools 服务）' }
        return {
          kind: 'success',
          text: `电子书工具已启用（${names.join(' / ')}）。下一轮消息起模型可见；输入 /ebook off 可关闭。`,
        }
      }
      if (arg === 'off') {
        if (!gate.disable(agent)) return { kind: 'error', text: '关闭电子书工具失败' }
        return { kind: 'success', text: '电子书工具已关闭：本会话后续消息不再携带它们的 schema。' }
      }
      if (arg === 'status') {
        gate.attach(agent)
        return {
          kind: 'success',
          text: gate.isActive(agent)
            ? `电子书工具：已启用（${names.join(' / ')}）${gate.defaultEnabled ? '；全局默认：开启' : ''}`
            : `电子书工具：未启用（输入 /ebook 开启）${gate.defaultEnabled ? '；全局默认：开启，本对话可用 /ebook 打开' : '；全局默认：关闭'}`,
        }
      }
      return { kind: 'error', text: '用法：/ebook [on | off | status]' }
    },
  }
}
