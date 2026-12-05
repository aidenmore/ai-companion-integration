import { createServer } from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { io as ioClient } from 'socket.io-client'
import { CompanionServer } from '../src/server/index'
import { resolveListenHost } from '../src/server/security'

const TOKEN = 'test-token-do-not-ship'
const servers: CompanionServer[] = []

const sampleCard = {
  spec: 'chara_card_v2',
  spec_version: '2.0',
  data: {
    name: 'Ada',
    description: 'test',
    personality: 'calm',
    scenario: '',
    first_mes: 'hello',
    alternate_greetings: [],
    creator_notes: '',
    system_prompt: '',
    post_history_instructions: '',
    tags: [],
    creator: 'test',
    character_version: '1',
    extensions: {},
  },
}

function cardBase64(): string {
  return Buffer.from(JSON.stringify(sampleCard), 'utf8').toString('base64')
}

async function startServer(): Promise<{ server: CompanionServer; base: string }> {
  const server = new CompanionServer({ port: 0, token: TOKEN, skipProviderInit: true })
  servers.push(server)
  const address = await server.start()
  return { server, base: `http://127.0.0.1:${address.port}` }
}

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop()
    server?.stop()
  }
})

describe('listen host policy', () => {
  it('defaults to numeric loopback and rejects off-loopback binds', () => {
    expect(resolveListenHost({ allowRemote: false, hasToken: false })).toEqual({
      ok: true,
      host: '127.0.0.1',
    })
    expect(resolveListenHost({ host: 'localhost', allowRemote: false, hasToken: false }).ok).toBe(true)
    const remote = resolveListenHost({ host: '0.0.0.0', allowRemote: false, hasToken: true })
    expect(remote.ok).toBe(false)
    const unnamed = resolveListenHost({ host: 'example.com', allowRemote: true, hasToken: true })
    expect(unnamed.ok).toBe(false)
    const allowed = resolveListenHost({ host: '0.0.0.0', allowRemote: true, hasToken: true })
    expect(allowed).toEqual({ ok: true, host: '0.0.0.0' })
    const needsToken = resolveListenHost({ host: '0.0.0.0', allowRemote: true, hasToken: false })
    expect(needsToken.ok).toBe(false)
    expect(resolveListenHost({ host: ':::', allowRemote: true, hasToken: true }).ok).toBe(false)
    expect(resolveListenHost({ host: '::1%lo', allowRemote: true, hasToken: true }).ok).toBe(false)
    expect(resolveListenHost({ host: '0:0:0:0:0:0:0:1', allowRemote: false, hasToken: false })).toEqual({
      ok: true,
      host: '0:0:0:0:0:0:0:1',
    })
    expect(resolveListenHost({ host: '::ffff:8.8.8.8', allowRemote: false, hasToken: true }).ok).toBe(false)
  })

  it('refuses to construct a server that would listen off loopback by default', () => {
    expect(() => new CompanionServer({ host: '0.0.0.0', token: TOKEN })).toThrow(/loopback/i)
  })
})

describe('companion API authentication and imports', () => {
  it('rejects unauthenticated mutating requests before any import side effect', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-secret-'))
    const secret = path.join(dir, 'secret.json')
    fs.writeFileSync(secret, JSON.stringify(sampleCard))
    const { base } = await startServer()

    const denied = await fetch(`${base}/api/characters/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directory: dir, filePath: secret, base64Data: cardBase64(), fileName: 'x.json' }),
    })
    expect(denied.status).toBe(401)

    const chat = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ characterId: 'ada', message: 'hi' }),
    })
    expect(chat.status).toBe(401)

    const fact = await fetch(`${base}/api/relationship/ada/fact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fact: 'likes tea' }),
    })
    expect(fact.status).toBe(401)

    const listed = await fetch(`${base}/api/characters`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(await listed.json()).toEqual([])
    expect(fs.readFileSync(secret, 'utf8')).toContain('Ada')

    const lower = await fetch(`${base}/api/characters`, {
      headers: { authorization: `bearer ${TOKEN}` },
    })
    expect(lower.status).toBe(200)
  })

  it('refuses client filesystem paths even with a valid token', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-cards-'))
    fs.writeFileSync(path.join(dir, 'ada.json'), JSON.stringify(sampleCard))
    const { base } = await startServer()

    const byDir = await fetch(`${base}/api/characters/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ directory: dir }),
    })
    expect(byDir.status).toBe(400)

    const byPath = await fetch(`${base}/api/characters/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ filePath: path.join(dir, 'ada.json') }),
    })
    expect(byPath.status).toBe(400)
    const body = await byPath.json()
    expect(JSON.stringify(body)).not.toContain(dir)

    const listed = await fetch(`${base}/api/characters`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(await listed.json()).toEqual([])
  })

  it('ignores traversal filenames, cleans failed uploads, and imports only in-memory cards', async () => {
    const canary = path.join(os.tmpdir(), `companion-canary-${process.pid}.json`)
    fs.writeFileSync(canary, 'SAFE')
    const { server, base } = await startServer()

    const traversed = await fetch(`${base}/api/characters/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({
        base64Data: cardBase64(),
        fileName: `../../${path.basename(canary)}`,
      }),
    })
    expect(traversed.status).toBe(200)
    expect(fs.readFileSync(canary, 'utf8')).toBe('SAFE')
    expect(fs.readdirSync(server.importDirectory)).toEqual([])

    const broken = await fetch(`${base}/api/characters/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({
        base64Data: Buffer.from('{"not":"a card"}', 'utf8').toString('base64'),
        fileName: '../escape.json',
      }),
    })
    expect(broken.status).toBe(400)
    const brokenBody = await broken.json()
    expect(brokenBody.error).toBe('could not import character card')
    expect(JSON.stringify(brokenBody)).not.toMatch(/\/|\\/)
    expect(fs.readdirSync(server.importDirectory)).toEqual([])
    expect(fs.existsSync(path.join(os.tmpdir(), 'escape.json'))).toBe(false)

    const listed = await fetch(`${base}/api/characters`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    const names = (await listed.json()).map((row: { name: string }) => row.name)
    expect(names).toEqual(['Ada'])
    fs.unlinkSync(canary)
  })

  it('rejects oversized uploads', async () => {
    const { base } = await startServer()
    const huge = Buffer.alloc(8 * 1024 * 1024 + 1, 0x61)
    const res = await fetch(`${base}/api/characters/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ base64Data: huge.toString('base64'), fileName: 'big.png' }),
    })
    expect(res.status).toBe(413)
  })

  it('rejects a socket handshake without the API token', async () => {
    const { base } = await startServer()
    const socket = ioClient(base, {
      reconnection: false,
      timeout: 2000,
      transports: ['websocket'],
    })
    const message = await new Promise<string>((resolve, reject) => {
      socket.on('connect', () => reject(new Error('socket connected without a token')))
      socket.on('connect_error', (err: Error) => resolve(err.message))
      setTimeout(() => reject(new Error('timed out waiting for rejection')), 3000)
    })
    socket.close()
    expect(message.toLowerCase()).toContain('unauthorized')
  })
})

describe('server does not listen on all interfaces', () => {
  it('binds the accepted address to loopback', async () => {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()))
    probe.close()
    const { server } = await startServer()
    const address = server.listeningAddress()
    expect(address?.address).toBe('127.0.0.1')
  })
})
