import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import * as fs from 'node:fs'
import { BlockList, isIP } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'

/** Decoded character-card uploads larger than this are rejected. */
export const MAX_IMPORT_BYTES = 8 * 1024 * 1024

const LOOPBACK = new BlockList()
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4')
LOOPBACK.addAddress('::1', 'ipv6')

export function tokensMatch(presented: string, expected: string): boolean {
  if (!presented || !expected) return false
  const a = createHash('sha256').update(presented, 'utf8').digest()
  const b = createHash('sha256').update(expected, 'utf8').digest()
  return timingSafeEqual(a, b)
}

/** RFC 7235 auth schemes are case-insensitive. Returns '' when the header is not Bearer. */
export function bearerToken(header: string | undefined): string {
  if (!header) return ''
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim())
  return match?.[1] ?? ''
}

export function generateApiToken(): string {
  return randomBytes(24).toString('base64url')
}

function isLoopbackAddress(host: string): boolean {
  if (host.includes('%')) return false
  const kind = isIP(host)
  if (kind === 4) return LOOPBACK.check(host, 'ipv4')
  if (kind === 6) return LOOPBACK.check(host, 'ipv6')
  return false
}

/**
 * Default to numeric loopback. Off-loopback binds require an explicit opt-in
 * and a configured API token. Hostnames, zone ids, and non-addresses are
 * rejected so "localhost" aliases and DNS rebinding cannot widen the bind.
 */
export function resolveListenHost(input: {
  host?: string
  allowRemote: boolean
  hasToken: boolean
}): { ok: true; host: string } | { ok: false; error: string } {
  const raw = (input.host ?? '').trim()
  const normalized = raw === '' || raw.toLowerCase() === 'localhost' ? '127.0.0.1' : raw
  if (isLoopbackAddress(normalized)) {
    return { ok: true, host: normalized }
  }
  if (!input.allowRemote) {
    return {
      ok: false,
      error: 'Refusing to bind off loopback. Set COMPANION_ALLOW_REMOTE=1 only behind authentication and network controls.',
    }
  }
  if (!input.hasToken) {
    return {
      ok: false,
      error: 'COMPANION_API_TOKEN is required when binding off loopback.',
    }
  }
  if (normalized.includes('%') || isIP(normalized) === 0) {
    return { ok: false, error: 'Listen host must be a numeric IP address.' }
  }
  return { ok: true, host: normalized }
}

export function createImportScratchDir(): string {
  const dir = path.join(os.tmpdir(), `companion-imports-${randomBytes(8).toString('hex')}`)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  return dir
}

/** Server-chosen name. Client filenames are never used as paths. */
export function importScratchPath(dir: string): string {
  return path.join(dir, `card-${randomBytes(16).toString('hex')}.card`)
}

export function looksLikeCharacterCard(buffer: Buffer): boolean {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return true
  }
  const start = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8').trimStart()
  return start.startsWith('{')
}