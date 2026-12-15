import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ClashRotator, ExitPool } from '../src/index.ts'

/** 假的 Clash 管理接口：一个选择组 IYT，几个节点，记下切换。 */
let server: Server
let controller: string
let current = 'HK 1'
const switches: string[] = []
const proxies = () => ({
  proxies: {
    IYT: { type: 'Selector', now: current, all: ['HK 1', 'HK 2', 'JP 1', 'US 1', '剩余流量：10G', 'DIRECT', 'Auto'] },
    // US 1 来自订阅（proxy-provider）：不在 /proxies 的条目里，也算节点。
    'HK 1': { type: 'Shadowsocks' }, 'HK 2': { type: 'Trojan' }, 'JP 1': { type: 'Vmess' },
    '剩余流量：10G': { type: 'Shadowsocks' }, DIRECT: { type: 'Direct' }, Auto: { type: 'URLTest' },
  },
})

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.headers.authorization !== 'Bearer s3') return response.writeHead(401).end()
    if (request.method === 'GET' && request.url === '/proxies') return response.end(JSON.stringify(proxies()))
    if (request.method === 'PUT' && request.url === '/proxies/IYT') {
      let body = ''
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => {
        current = JSON.parse(body).name
        switches.push(current)
        response.writeHead(204).end()
      })
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  controller = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => server.close())
beforeEach(() => {
  current = 'HK 1'
  switches.length = 0
})

describe('ClashRotator', () => {
  it('switches the group to a node not cooling, skipping hints and groups', async () => {
    const rotator = new ClashRotator({ controller, secret: 's3', group: 'IYT' })
    expect(await rotator.rotate(0, 'bot')).toBe(true)
    expect(await rotator.rotate(1, 'bot')).toBe(true)
    expect(await rotator.rotate(2, 'bot')).toBe(true)
    expect(new Set(switches).size).toBe(3)
    expect(switches.every((n) => ['HK 2', 'JP 1', 'US 1'].includes(n))).toBe(true)
    expect(await rotator.rotate(3, 'bot')).toBe(false)
    expect(rotator.status()).toMatchObject({ group: 'IYT', nodes: 4, switches: 3 })
    // 最后一次：当时用的节点也被限了，四个都在冷却。
    expect(rotator.status().cooling.map((c) => c.node).sort()).toEqual(['HK 1', 'HK 2', 'JP 1', 'US 1'])
  })

  it('switches once for requests limited at the same time', async () => {
    const rotator = new ClashRotator({ controller, secret: 's3', group: 'IYT' })
    const results = await Promise.all([rotator.rotate(0, 'a'), rotator.rotate(0, 'b'), rotator.rotate(0, 'c')])
    expect(results).toEqual([true, true, true])
    expect(switches).toHaveLength(1)
  })
})

describe('ExitPool with a rotating exit', () => {
  it('retries on the next node instead of cooling the exit', async () => {
    const rotator = new ClashRotator({ controller, secret: 's3', group: 'IYT' })
    let renewed = 0
    const exits = new ExitPool({
      pools: { ytdlp: [{ url: 'http://p:7901', rotator, renew: () => `agent-${++renewed}` }] },
    })
    const nodes: string[] = []
    const result = await exits.run('ytdlp', async () => {
      nodes.push(current)
      if (current === 'HK 1') throw new Error('not a bot')
      return 'ok'
    }, (error) => (String(error).includes('not a bot') ? '要求验证不是机器人' : undefined), '等 {minutes} 分钟')
    expect(result).toBe('ok')
    expect(nodes[0]).toBe('HK 1')
    expect(nodes).toHaveLength(2)
    expect(renewed).toBe(1)
    const status = exits.status().ytdlp[0]
    expect(status.coolingUntil).toBeUndefined()
    expect(status.rotation).toMatchObject({ group: 'IYT', switches: 1 })
  })

  it('cools the exit once every node is cooling', async () => {
    const rotator = new ClashRotator({ controller, secret: 's3', group: 'IYT' })
    const exits = new ExitPool({ pools: { ytdlp: [{ url: 'http://p:7901', rotator }] } })
    const failure = await exits.run('ytdlp', async () => { throw new Error('not a bot') },
      () => '要求验证不是机器人', '等 {minutes} 分钟').catch((e) => e)
    expect(failure).toMatchObject({ code: 'throttled' })
    expect(switches).toHaveLength(3)
    expect(exits.status().ytdlp[0].coolingUntil).toBeDefined()
  })
})
