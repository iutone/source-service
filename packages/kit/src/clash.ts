// 出口换节点（SERVER.md §18.4）：出口是 Clash（OpenClash、mihomo）里一个选择组的代理端口时，被平台限了不必冷却整个
// 出口，而是经 Clash 的管理接口（external-controller）把这个组切到下一个节点再试。订阅里的全部节点都能轮到，
// 被限过的节点冷却一段时间先跳过；不依赖节点名（订阅改名后重新读一遍就行）。
import type { Logger } from './plugin.ts'

/** 出口背后能换节点的东西（ExitPool 用）。 */
export interface NodeRotator {
  /** 每换一次节点加一：出口池据此判断「被限的那次请求之后已经有人换过了」，不再重复换。 */
  readonly generation: number
  /**
   * 当前节点被限了：记下它（冷却），切到下一个没在冷却的节点。`seenGeneration` 是那次请求开始时的 `generation`：
   * 期间别的请求已经换过就不再换。返回 true 表示可以用新节点重试，false 表示没有可换的了。
   */
  rotate(seenGeneration: number, reason: string): Promise<boolean>
  status(): NodeRotatorStatus
}

export interface NodeRotatorStatus {
  group: string
  /** 当前节点（最近一次读到或切到的）。 */
  node?: string
  /** 组里可轮换的节点数。 */
  nodes: number
  /** 在冷却的节点：名字、冷却到何时。 */
  cooling: { node: string; until: string; reason?: string }[]
  switches: number
  lastSwitchAt?: string
}

export interface ClashRotatorOptions {
  /** 管理接口地址，如 `http://192.168.31.207:9090`。 */
  controller: string
  secret?: string
  /** 选择组的名字，如 `IYT 1`。 */
  group: string
  /** 被限的节点冷却多久，毫秒；默认 6 小时（YouTube 的 IP 拦截通常持续很久）。 */
  cooldownMs?: number
  /** 名字匹配的不当节点用（订阅里的「剩余流量」「到期时间」之类提示项）。 */
  exclude?: RegExp
  /** 请求管理接口用的 dispatcher（局域网地址，不能走全局代理）。 */
  dispatcher?: unknown
  log?: Logger
  now?: () => number
}

/** 不是节点的类型：组、直连、拒绝。 */
const NOT_NODES = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay', 'Direct', 'Reject', 'RejectDrop', 'Compatible', 'Pass', 'Dns'])
export const DEFAULT_EXCLUDE = /剩余|流量|到期|过期|官网|重置|套餐|expire|traffic|reset/i

export class ClashRotator implements NodeRotator {
  generation = 0
  private readonly options: ClashRotatorOptions
  private readonly now: () => number
  private readonly cooling = new Map<string, { until: number; reason?: string }>()
  private nodes?: { at: number; list: string[] }
  private node?: string
  private switches = 0
  private lastSwitchAt?: number
  private busy?: Promise<boolean>

  constructor(options: ClashRotatorOptions) {
    this.options = options
    this.now = options.now ?? Date.now
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.options.secret) headers.authorization = `Bearer ${this.options.secret}`
    return fetch(new URL(path, this.options.controller), {
      ...init, headers, signal: AbortSignal.timeout(8000), dispatcher: this.options.dispatcher,
    } as RequestInit)
  }

  /** 组里的节点（打乱顺序：相邻的节点常是同一地区、一起被限，跳着换更快找到能用的）；10 分钟读一次。 */
  private async list(): Promise<string[]> {
    if (this.nodes && this.now() - this.nodes.at < 10 * 60_000) return this.nodes.list
    const response = await this.request('/proxies')
    if (!response.ok) throw new Error(`Clash 管理接口返回 ${response.status}`)
    const proxies = ((await response.json()) as { proxies: Record<string, { type: string; now?: string; all?: string[] }> }).proxies
    const group = proxies[this.options.group]
    if (!group?.all) throw new Error(`Clash 里没有选择组「${this.options.group}」`)
    const exclude = this.options.exclude ?? DEFAULT_EXCLUDE
    const list = group.all.filter((name) => !NOT_NODES.has(proxies[name]?.type ?? 'Selector') && !exclude.test(name))
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[list[i], list[j]] = [list[j], list[i]]
    }
    this.node = group.now
    this.nodes = { at: this.now(), list }
    return list
  }

  async rotate(seenGeneration: number, reason: string): Promise<boolean> {
    // 同时被限的几个请求只换一次。
    while (this.busy) await this.busy.catch(() => false)
    if (seenGeneration !== this.generation) return true
    this.busy = this.switch(reason)
    try {
      return await this.busy
    } finally {
      this.busy = undefined
    }
  }

  private async switch(reason: string): Promise<boolean> {
    const log = this.options.log
    let list: string[]
    try {
      this.nodes = undefined
      list = await this.list()
    } catch (error) {
      log?.error('读不到 Clash 的节点，没法换', { group: this.options.group, error: String(error) })
      return false
    }
    const now = this.now()
    const from = this.node
    if (from) this.cooling.set(from, { until: now + (this.options.cooldownMs ?? 6 * 3600_000), reason })
    const start = from ? list.indexOf(from) + 1 : 0
    const ordered = [...list.slice(start), ...list.slice(0, start)]
    const next = ordered.find((name) => name !== from && (this.cooling.get(name)?.until ?? 0) <= now)
    if (!next) {
      log?.error('Clash 组里的节点都在冷却', { group: this.options.group, nodes: list.length })
      return false
    }
    try {
      const response = await this.request(`/proxies/${encodeURIComponent(this.options.group)}`, { method: 'PUT', body: JSON.stringify({ name: next }) })
      if (!response.ok && response.status !== 204) throw new Error(`HTTP ${response.status}`)
    } catch (error) {
      log?.error('Clash 换节点失败', { group: this.options.group, to: next, error: String(error) })
      return false
    }
    this.node = next
    this.generation += 1
    this.switches += 1
    this.lastSwitchAt = now
    const left = list.filter((name) => (this.cooling.get(name)?.until ?? 0) <= now).length
    log?.warn('出口换节点', { group: this.options.group, from, to: next, reason, available: left })
    return true
  }

  status(): NodeRotatorStatus {
    const now = this.now()
    return {
      group: this.options.group,
      node: this.node,
      nodes: this.nodes?.list.length ?? 0,
      cooling: [...this.cooling.entries()].filter(([, c]) => c.until > now)
        .map(([node, c]) => ({ node, until: new Date(c.until).toISOString(), reason: c.reason })),
      switches: this.switches,
      lastSwitchAt: this.lastSwitchAt ? new Date(this.lastSwitchAt).toISOString() : undefined,
    }
  }

  /** 启动时读一次当前节点（调试页显示用；失败不要紧）。 */
  async prime(): Promise<void> {
    await this.list().catch((error) => this.options.log?.warn('读不到 Clash 的节点', { group: this.options.group, error: String(error) }))
  }
}
