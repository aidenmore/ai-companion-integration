/**
 * Unified AI Companion Server
 * 
 * Integrates:
 * - SillyTavern character cards (personality, world info, memory)
 * - eros-engine relationship model (affinity, time-decay, mood)
 * - Dalai local LLM / OpenAI cloud (brain)
 * - Virtual-Girlfriend 3D avatar protocol (facial expressions, lip-sync, voice)
 * - AIRI-style architecture (extensible, provider-agnostic)
 * 
 * Endpoints:
 *   GET  /                    — Health check + status
 *   GET  /api/characters      — List loaded characters
 *   POST /api/characters/import — Import a character card (PNG/JSON)
 *   GET  /api/characters/:id  — Get character details + relationship state
 *   POST /api/chat             — Chat with companion (returns text + avatar data)
 *   GET  /api/relationship/:id — Get relationship state
 *   POST /api/relationship/:id/fact — Save a stable fact about the user
 *   GET  /api/providers        — List available LLM providers
 *   GET  /api/games            — List game integrations (Minecraft, Factorio, etc.)
 *   POST /api/games/:game/start — Start a game integration
 */

import express from 'express'
import cors from 'cors'
import { createServer } from 'node:http'
import { Server as SocketServer } from 'socket.io'
import * as path from 'node:path'
import * as fs from 'node:fs'

import {
  readCharacterCard,
  toUnifiedCharacter,
  buildCharacterPrompt,
  importCharacterDirectory,
  type UnifiedCharacter,
} from '../character/card-parser'

import {
  createProvider,
  MockProvider,
  type UnifiedLLMProvider,
} from '../providers/dalai-provider'

import { RelationshipEngine } from '../relationship/eros-bridge'
import {
  MAX_IMPORT_BYTES,
  bearerToken,
  createImportScratchDir,
  generateApiToken,
  importScratchPath,
  looksLikeCharacterCard,
  resolveListenHost,
  tokensMatch,
} from './security'

// --- Game Integration Types ---

interface GameIntegration {
  id: string
  name: string
  description: string
  available: boolean
  // AIRI integrations path
  airiPath?: string
}

const GAME_INTEGRATIONS: GameIntegration[] = [
  {
    id: 'minecraft',
    name: 'Minecraft',
    description: 'Play Minecraft with your AI companion. She can mine, build, chat, and explore alongside you.',
    available: true,
    airiPath: 'integrations/minecraft',
  },
  {
    id: 'factorio',
    name: 'Factorio',
    description: 'Co-play Factorio. Your companion helps with factory planning and automation (WIP, PoC available).',
    available: true,
    airiPath: 'integrations/factorio',
  },
  {
    id: 'ksp',
    name: 'Kerbal Space Program',
    description: 'Play KSP with your companion. She helps with rocket design and mission planning.',
    available: false,
    airiPath: 'integrations/ksp',
  },
  {
    id: 'helldivers2',
    name: 'Helldivers 2',
    description: 'Co-play Helldivers 2. Your companion fights alongside you (WIP).',
    available: false,
    airiPath: 'integrations/helldivers2',
  },
  {
    id: 'chess',
    name: 'Chess',
    description: 'Play chess against your AI companion.',
    available: true,
    airiPath: 'plugins/airi-plugin-game-chess',
  },
]

// --- Server Setup ---

export interface CompanionServerOptions {
  port?: number
  host?: string
  token?: string
  allowRemote?: boolean
  corsOrigin?: string | string[] | boolean
  skipProviderInit?: boolean
}

export class CompanionServer {
  private app: express.Application
  private httpServer: ReturnType<typeof createServer>
  private io: SocketServer
  private characters: Map<string, UnifiedCharacter> = new Map()
  private provider: UnifiedLLMProvider | null = null
  private relationship: RelationshipEngine
  private port: number
  private host: string
  private token: string
  private tokenWasGenerated: boolean
  private skipProviderInit: boolean
  private importDir: string

  constructor(portOrOptions: number | CompanionServerOptions = 3000) {
    const options: CompanionServerOptions = typeof portOrOptions === 'number'
      ? { port: portOrOptions }
      : portOrOptions
    this.port = options.port ?? parseInt(process.env.PORT || '3000', 10)
    const configuredToken = options.token ?? process.env.COMPANION_API_TOKEN ?? ''
    const allowRemote = options.allowRemote ?? process.env.COMPANION_ALLOW_REMOTE === '1'
    const resolved = resolveListenHost({
      host: options.host ?? process.env.COMPANION_HOST,
      allowRemote,
      hasToken: configuredToken.length > 0,
    })
    if (!resolved.ok) {
      throw new Error('error' in resolved ? resolved.error : 'invalid listen host')
    }
    this.host = resolved.host
    this.tokenWasGenerated = configuredToken.length === 0
    this.token = configuredToken || generateApiToken()
    this.skipProviderInit = options.skipProviderInit === true
    this.importDir = createImportScratchDir()
    this.app = express()
    this.httpServer = createServer(this.app)
    const corsOrigin = options.corsOrigin ?? process.env.COMPANION_CORS_ORIGIN ?? false
    this.io = new SocketServer(this.httpServer, {
      cors: { origin: corsOrigin },
    })
    this.relationship = new RelationshipEngine(process.env.EROS_API_URL)
    this.setupMiddleware(corsOrigin)
    this.setupRoutes()
    this.setupSocketHandlers()
  }

  get apiToken(): string {
    return this.token
  }

  get importDirectory(): string {
    return this.importDir
  }

  private setupMiddleware(corsOrigin: string | string[] | boolean): void {
    this.app.use(cors({ origin: corsOrigin }))
    this.app.use((req, res, next) => {
      if (req.method === 'GET' && req.path === '/') {
        next()
        return
      }
      const presented = bearerToken(req.header('authorization') || '')
      if (!tokensMatch(presented, this.token)) {
        res.status(401).json({ error: 'unauthorized' })
        return
      }
      next()
    })
    // Authenticate before parsing so an unauthenticated caller cannot force a large JSON parse.
    this.app.use(express.json({ limit: '12mb' }))
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/', (_req, res) => {
      res.json({
        status: 'ok',
        service: 'Unified AI Companion Platform',
        version: '0.1.0',
        integrations: {
          sillytavern: 'Character card parsing (V2/V3)',
          airi: 'Avatar system (VRM/Live2D/3D)',
          eros_engine: 'Relationship model (6-dimension affinity)',
          dalai: 'Local LLM backend (llama.cpp)',
          virtual_girlfriend: '3D avatar with facial expressions',
          open_llm_vtuber: 'Live2D + voice interaction',
        },
        characters: this.characters.size,
        provider: this.provider?.name || 'not initialized',
        games: GAME_INTEGRATIONS.filter(g => g.available).length,
      })
    })

    // Characters
    this.app.get('/api/characters', (_req, res) => {
      const list = Array.from(this.characters.values()).map(c => ({
        id: c.id,
        name: c.name,
        personality: c.personality.slice(0, 100),
        tags: c.tags,
        creator: c.creator,
        source: c.source.originalFormat,
        relationship: this.relationship.getState(c.id).dimensions,
      }))
      res.json(list)
    })

    this.app.post('/api/characters/import', async (req, res) => {
      const { filePath, directory, base64Data } = req.body ?? {}
      if (directory || filePath) {
        res.status(400).json({ error: 'Filesystem paths are not accepted. Upload the card bytes instead.' })
        return
      }
      if (typeof base64Data !== 'string' || base64Data.length === 0) {
        res.status(400).json({ error: 'base64Data is required' })
        return
      }

      let buffer: Buffer
      try {
        buffer = Buffer.from(base64Data, 'base64')
      } catch {
        res.status(400).json({ error: 'invalid upload' })
        return
      }
      if (buffer.length === 0) {
        res.status(400).json({ error: 'invalid upload' })
        return
      }
      if (buffer.length > MAX_IMPORT_BYTES) {
        res.status(413).json({ error: 'upload exceeds size limit' })
        return
      }
      if (!looksLikeCharacterCard(buffer)) {
        res.status(400).json({ error: 'upload must be a PNG or JSON character card' })
        return
      }

      const tmpPath = importScratchPath(this.importDir)
      try {
        fs.writeFileSync(tmpPath, buffer, { flag: 'wx', mode: 0o600 })
        const card = readCharacterCard(tmpPath)
        const char = toUnifiedCharacter(card)
        if (!char.name) {
          throw new Error('missing name')
        }
        this.characters.set(char.id, char)
        res.json({ imported: 1, character: { id: char.id, name: char.name } })
      } catch {
        if (!res.headersSent) {
          res.status(400).json({ error: 'could not import character card' })
        }
      } finally {
        try {
          fs.unlinkSync(tmpPath)
        } catch {
          // The scratch file is removed even when parsing fails.
        }
      }
    })

    this.app.get('/api/characters/:id', (req, res) => {
      const char = this.characters.get(req.params.id)
      if (!char) {
        res.status(404).json({ error: 'Character not found' })
        return
      }
      const relState = this.relationship.getState(char.id)
      res.json({
        ...char,
        relationship: relState,
      })
    })

    // Chat — the main endpoint
    this.app.post('/api/chat', async (req, res) => {
      try {
        const { characterId, message, stream } = req.body

        if (!characterId || !message) {
          res.status(400).json({ error: 'characterId and message are required' })
          return
        }

        const char = this.characters.get(characterId)
        if (!char) {
          res.status(404).json({ error: 'Character not found' })
          return
        }

        if (!this.provider) {
          this.provider = await createProvider()
        }

        // Get relationship state and relevant memories
        const relState = this.relationship.getState(characterId)
        const memories = this.relationship.getRelevantMemories(characterId, message)

        // Build system prompt with character + relationship context
        const systemPrompt = buildCharacterPrompt(char, relState.currentMood)
        const relSummary = this.relationship.getRelationshipSummary(characterId)
        const memoryContext = memories.length > 0
          ? `\n## Memories\n${memories.map(m => `- ${m.content}`).join('\n')}`
          : ''

        const messages = [
          { role: 'system', content: systemPrompt + '\n\n' + relSummary + memoryContext },
          ...(char.firstMessage ? [{ role: 'assistant', content: char.firstMessage }] : []),
          { role: 'user', content: message },
        ]

        // Call LLM
        const response = await this.provider.chat({
          model: 'gpt-4o-mini',
          messages,
          temperature: 0.7,
          max_tokens: 500,
        })

        // Process interaction through relationship engine
        const updatedState = await this.relationship.processInteraction(
          characterId,
          message,
          response.text,
        )

        // Determine avatar expression
        const mood = response.mood || updatedState.currentMood
        const avatarExpr = char.avatarExpressions[mood as keyof typeof char.avatarExpressions] || char.avatarExpressions.default

        // Return unified response (compatible with VGF frontend)
        res.json({
          text: response.text,
          mood,
          facialExpression: response.facialExpression || avatarExpr.facialExpression,
          animation: response.animation || avatarExpr.animation,
          relationship: {
            dimensions: updatedState.dimensions,
            mood: updatedState.currentMood,
            innerState: updatedState.innerState,
          },
          provider: this.provider.name,
          timestamp: Date.now(),
        })
      } catch {
        console.error('[Chat] Error')
        res.status(500).json({ error: 'chat failed' })
      }
    })

    // Relationship
    this.app.get('/api/relationship/:characterId', (req, res) => {
      const state = this.relationship.getState(req.params.characterId)
      res.json(state)
    })

    this.app.post('/api/relationship/:characterId/fact', (req, res) => {
      const { fact } = req.body
      if (!fact) {
        res.status(400).json({ error: 'fact is required' })
        return
      }
      this.relationship.saveStableFact(req.params.characterId, fact)
      res.json({ saved: true })
    })

    // Providers
    this.app.get('/api/providers', async (_req, res) => {
      const providers: any[] = []

      // Check Dalai
      const { DalaiLLMProvider } = await import('../providers/dalai-provider')
      const dalai = new DalaiLLMProvider()
      const dalaiAvailable = await dalai.isAvailable()
      providers.push({ name: 'dalai-local', available: dalaiAvailable, type: 'local' })

      // Check OpenAI
      providers.push({
        name: 'openai',
        available: !!process.env.OPENAI_API_KEY,
        type: 'cloud',
      })

      // Check current provider
      providers.push({
        name: this.provider?.name || 'none',
        available: true,
        type: 'active',
      })

      res.json(providers)
    })

    // Game integrations
    this.app.get('/api/games', (_req, res) => {
      res.json(GAME_INTEGRATIONS)
    })

    this.app.post('/api/games/:game/start', (req, res) => {
      const game = GAME_INTEGRATIONS.find(g => g.id === req.params.game)
      if (!game) {
        res.status(404).json({ error: 'Game not found' })
        return
      }
      if (!game.available) {
        res.status(503).json({ error: `${game.name} integration is not yet available` })
        return
      }
      res.json({
        game: game.id,
        name: game.name,
        status: 'starting',
        message: `${game.name} integration starting. In AIRI, this launches the integration module at ${game.airiPath}.`,
        airiPath: game.airiPath,
      })
    })

    // Voice proxy (for VGF compatibility — ElevenLabs TTS)
    this.app.post('/api/tts', async (req, res) => {
      const { text, voice } = req.body
      const elevenLabsKey = process.env.ELEVEN_LABS_API_KEY

      if (!elevenLabsKey) {
        res.status(503).json({ error: 'ElevenLabs API key not configured' })
        return
      }

      const voiceId = typeof voice === 'string' && voice.length > 0 ? voice : 'kgG7dCoKCfLehAPWkJOE'
      if (!/^[A-Za-z0-9]{10,40}$/.test(voiceId)) {
        res.status(400).json({ error: 'invalid voice' })
        return
      }

      try {
        const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'xi-api-key': elevenLabsKey,
          },
          body: JSON.stringify({
            text,
            model_id: 'eleven_turbo_v2',
            voice_settings: { stability: 0.5, similarity_boost: 0.75 },
          }),
        })

        if (!response.ok) {
          throw new Error(`ElevenLabs error: ${response.status}`)
        }

        const audioBuffer = Buffer.from(await response.arrayBuffer())
        res.set('Content-Type', 'audio/mpeg')
        res.send(audioBuffer)
      } catch {
        res.status(500).json({ error: 'tts failed' })
      }
    })
  }

  private setupSocketHandlers(): void {
    this.io.use((socket, next) => {
      const authToken = typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : ''
      const header = socket.handshake.headers.authorization
      const headerToken = bearerToken(typeof header === 'string' ? header : undefined)
      if (!tokensMatch(authToken || headerToken, this.token)) {
        next(new Error('unauthorized'))
        return
      }
      next()
    })

    // Socket.io for streaming responses and real-time avatar updates
    this.io.on('connection', (socket) => {
      console.log('[Socket.io] Client connected:', socket.id)

      socket.on('chat', async (data: { characterId: string; message: string }) => {
        try {
          if (!this.provider) {
            this.provider = await createProvider()
          }

          const char = this.characters.get(data.characterId)
          if (!char) {
            socket.emit('error', { message: 'Character not found' })
            return
          }

          const relState = this.relationship.getState(data.characterId)
          const systemPrompt = buildCharacterPrompt(char, relState.currentMood)
          const relSummary = this.relationship.getRelationshipSummary(data.characterId)

          const messages = [
            { role: 'system', content: systemPrompt + '\n\n' + relSummary },
            { role: 'user', content: data.message },
          ]

          const response = await this.provider.chat({
            model: 'gpt-4o-mini',
            messages,
            temperature: 0.7,
            max_tokens: 500,
          })

          const updatedState = await this.relationship.processInteraction(
            data.characterId, data.message, response.text,
          )

          const mood = response.mood || updatedState.currentMood
          const avatarExpr = char.avatarExpressions[mood as keyof typeof char.avatarExpressions] || char.avatarExpressions.default

          socket.emit('chat:response', {
            text: response.text,
            mood,
            facialExpression: response.facialExpression || avatarExpr.facialExpression,
            animation: response.animation || avatarExpr.animation,
            relationship: updatedState.dimensions,
          })
        } catch {
          socket.emit('error', { message: 'chat failed' })
        }
      })

      socket.on('disconnect', () => {
        console.log('[Socket.io] Client disconnected:', socket.id)
      })
    })
  }

  /**
   * Load default characters from a directory.
   */
  loadCharacters(dir: string): void {
    if (!fs.existsSync(dir)) {
      console.warn(`[Server] Character directory not found: ${dir}`)
      return
    }
    const chars = importCharacterDirectory(dir)
    for (const char of chars) {
      this.characters.set(char.id, char)
    }
    console.log(`[Server] Loaded ${chars.length} characters from ${dir}`)
  }

  listeningAddress(): { address: string; port: number } | null {
    const addr = this.httpServer.address()
    if (!addr || typeof addr === 'string') return null
    return { address: addr.address, port: addr.port }
  }

  /**
   * Start the server. Binds to numeric loopback unless remote access was
   * explicitly allowed at construction time.
   */
  async start(): Promise<{ host: string; port: number }> {
    if (this.skipProviderInit) {
      this.provider = new MockProvider()
    } else {
      this.provider = await createProvider()
    }

    // Start relationship decay timer
    this.relationship.startDecayTimer()

    await new Promise<void>((resolve, reject) => {
      this.httpServer.once('error', reject)
      this.httpServer.listen(this.port, this.host, () => resolve())
    })

    const bound = this.listeningAddress()
    const port = bound?.port ?? this.port
    const tokenLine = this.tokenWasGenerated
      ? `║  API token:    ${this.token.padEnd(37)}║\n`
      : ''
    console.log(`
╔══════════════════════════════════════════════════════╗
║     Unified AI Companion Platform v0.1.0             ║
║     Integrating 8 repos into one companion           ║
╠══════════════════════════════════════════════════════╣
║  REST API:     http://${this.host}:${port}              ║
║  Socket.io:    ws://${this.host}:${port}              ║
║  Provider:     ${(this.provider?.name || 'pending').padEnd(37)}║
║  Characters:   ${String(this.characters.size).padEnd(37)}║
║  Games:        ${String(GAME_INTEGRATIONS.filter(g => g.available).length).padEnd(37)}║
${tokenLine}╠══════════════════════════════════════════════════════╣
║  Auth: Bearer token on every /api and socket call    ║
║  Import: POST base64 card bytes (no filesystem paths)║
╚══════════════════════════════════════════════════════╝
`)
    return { host: this.host, port }
  }

  stop(): void {
    this.relationship.stopDecayTimer()
    this.io.close()
    this.httpServer.close()
    try {
      fs.rmSync(this.importDir, { recursive: true, force: true })
    } catch {
      // Scratch dir cleanup is best-effort on shutdown.
    }
  }
}

// Auto-start if run directly
if (import.meta.url === `file://${process.argv[1]}`) {
  const server = new CompanionServer(parseInt(process.env.PORT || '3000'))
  
  // Load characters from SillyTavern's default directory if available
  const stCharsDir = path.resolve('../../SillyTavern/data/default-user/characters')
  if (fs.existsSync(stCharsDir)) {
    server.loadCharacters(stCharsDir)
  }

  server.start().catch(console.error)
}
