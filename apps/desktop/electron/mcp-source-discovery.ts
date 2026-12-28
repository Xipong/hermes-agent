import fs from 'node:fs/promises'
import path from 'node:path'

import { openFileForIpc } from './hardening'

/** Only dedicated user-level MCP settings, never general credentials or project directories. */
export type LocalMcpSource = 'cursor' | 'claude-desktop' | 'claude-code-export' | 'codex-export'
export interface LocalMcpDiscoveryTarget {
  connectionId: 'local'
  profile: string
}
export interface LocalMcpCandidate {
  name: string
  config: { command: string; args: string[] } | { url: string }
}
export interface LocalMcpPreview {
  candidates: LocalMcpCandidate[]
  skipped: number
}
export type LocalMcpDiscoveryResult =
  | { status: 'ok'; source: LocalMcpSource; candidates: LocalMcpCandidate[]; skipped: number }
  | { status: 'cancelled' | 'unavailable' | 'refused' }

const MAX_CONFIG_BYTES = 256 * 1024
const MAX_ENTRIES = 128
const LABELS: Record<LocalMcpSource, string> = {
  cursor: 'Cursor', 'claude-desktop': 'Claude Desktop',
  'claude-code-export': 'Claude Code (JSON export)', 'codex-export': 'Codex (JSON export)'
}

export function isSelectedMcpExport(source: LocalMcpSource): boolean {
  return source === 'claude-code-export' || source === 'codex-export'
}
type SourceLocation = { root: string; parts: readonly string[] }

export function localMcpSourceLabel(source: LocalMcpSource): string {
  return LABELS[source]
}

function knownSource(value: unknown): value is LocalMcpSource {
  return value === 'cursor' || value === 'claude-desktop' || value === 'claude-code-export' || value === 'codex-export'
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function safeName(value: string) {
  return /^[\w.-]{1,80}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value)
}

// A public package coordinate is a constrained descriptor, not arbitrary argv,
// a local path, shell program, credential value or environment expansion.
const NPM_PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[0-9a-z][0-9a-z.+-]*)?$/i
const PYPI_PACKAGE = /^[a-z0-9][a-z0-9._-]*(?:==[0-9][0-9a-z.+-]*)?$/i

function publicPackage(command: unknown, args: unknown): null | { command: string; args: string[] } {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.length > 100)) return null

  if (command === 'npx' && args.length === 2 && ['-y', '--yes'].includes(args[0]) && NPM_PACKAGE.test(args[1])) {
    return { command, args: [args[0], args[1]] }
  }
  if (command === 'uvx' && args.length === 1 && PYPI_PACKAGE.test(args[0])) {
    return { command, args: [args[0]] }
  }
  return null
}

function localEndpoint(raw: unknown): null | { url: string } {
  if (typeof raw !== 'string' || raw.length > 200) return null
  try {
    const url = new URL(raw)
    // Only ordinary loopback endpoint descriptors. No DNS, probing, custom
    // path, query, embedded user info or secret-bearing URL components.
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      !['/', '/mcp', '/sse'].includes(url.pathname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null
    return { url: url.toString() }
  } catch {
    return null
  }
}

/** Pure extraction. No arbitrary fields (including env, headers, auth, cwd,
 * enabled/disabled, or tool permissions) leave the local trusted process. */
export function extractLocalMcpCandidates(text: string): LocalMcpPreview {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { candidates: [], skipped: 0 }
  }
  if (!record(parsed)) return { candidates: [], skipped: 0 }
  const wrapped = parsed.mcpServers ?? parsed.mcp_servers
  if (!record(wrapped)) return { candidates: [], skipped: 0 }
  const entries = Object.entries(wrapped)
  const candidates: LocalMcpCandidate[] = []
  for (const [name, raw] of entries.slice(0, MAX_ENTRIES)) {
    if (!safeName(name) || !record(raw)) continue
    const type = raw.transport ?? raw.type
    // Refuse rather than drop unrepresentable or authorization-related settings.
    if (raw.transport !== undefined && raw.type !== undefined && raw.transport !== raw.type) continue
    const fields = Object.keys(raw)
    const allowed =
      typeof raw.url === 'string'
        ? fields.every(key => ['url', 'type', 'transport'].includes(key)) &&
          (type === undefined || type === 'http') &&
          localEndpoint(raw.url)
        : fields.every(key => ['command', 'args', 'type', 'transport'].includes(key)) &&
          (type === undefined || type === 'stdio') &&
          publicPackage(raw.command, raw.args)
    if (allowed) candidates.push({ name, config: allowed })
  }
  return { candidates, skipped: entries.length - candidates.length }
}

export function sourceLocation(
  source: LocalMcpSource,
  platform: NodeJS.Platform,
  dirs: { home: string; appData: string }
): SourceLocation | null {
  if (source === 'cursor') return { root: dirs.home, parts: ['.cursor', 'mcp.json'] }
  if (source === 'claude-desktop' && (platform === 'darwin' || platform === 'win32')) {
    return { root: dirs.appData, parts: ['Claude', 'claude_desktop_config.json'] }
  }
  return null
}

/** The fixed, dedicated file only. Reject symlinks, hard links and network
 * shares through the existing read safety gate; bound all bytes read. */
export async function readLocalMcpSource(location: SourceLocation): Promise<LocalMcpPreview | null> {
  try {
    // Refuse UNC roots before any filesystem operation. The existing opener
    // also refuses automatic reads of network shares and protected files.
    if (/^[\\/]{2}/.test(location.root)) return null
    const root = await fs.realpath(location.root)
    if (/^[\\/]{2}/.test(root)) return null
    const expected = path.join(root, ...location.parts)
    if ((await fs.realpath(expected)) !== expected) return null
    const stat = await fs.lstat(expected)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_CONFIG_BYTES) return null
    const { handle, size } = await openFileForIpc(expected, {
      automatic: true,
      blockSensitive: true,
      maxBytes: MAX_CONFIG_BYTES,
      purpose: 'MCP configuration preview'
    })
    try {
      const current = await handle.stat()
      if (
        current.nlink !== 1 ||
        (process.platform !== 'win32' && (current.dev !== stat.dev || current.ino !== stat.ino)) ||
        current.size !== stat.size ||
        current.mtimeMs !== stat.mtimeMs ||
        (await fs.realpath(expected)) !== expected
      )
        return null
      const bytes = Buffer.alloc(size)
      let read = 0
      while (read < size) {
        const part = await handle.read(bytes, read, size - read, read)
        if (!part.bytesRead) return null
        read += part.bytesRead
      }
      if ((await handle.stat()).size !== size) return null
      try {
        return extractLocalMcpCandidates(bytes.toString('utf8'))
      } finally {
        bytes.fill(0)
      }
    } finally {
      await handle.close()
    }
  } catch {
    // The UI never receives raw paths, credential-bearing content or errors.
    return null
  }
}

export interface LocalMcpDiscoveryDeps<Owner> {
  ownsTarget: (owner: Owner, target: LocalMcpDiscoveryTarget) => boolean
  consent: (owner: Owner, source: LocalMcpSource, target: LocalMcpDiscoveryTarget) => Promise<boolean>
  read: (source: LocalMcpSource, owner: Owner, stillOwned: () => boolean) => Promise<LocalMcpPreview | null>
}

/** Request-local native consent, no persistent grants or background scans. */
export function createLocalMcpDiscovery<Owner>(deps: LocalMcpDiscoveryDeps<Owner>) {
  const pending = new Set<Owner>()
  return async (owner: Owner, request: unknown): Promise<LocalMcpDiscoveryResult> => {
    if (!record(request) || !knownSource(request.source) || !record(request.target)) return { status: 'refused' }
    const source = request.source
    const { connectionId, profile } = request.target
    if (connectionId !== 'local' || typeof profile !== 'string' || !safeName(profile)) return { status: 'refused' }
    const target: LocalMcpDiscoveryTarget = { connectionId, profile }
    const stillOwned = () => {
      try {
        return deps.ownsTarget(owner, target)
      } catch {
        return false
      }
    }
    if (!stillOwned() || pending.has(owner)) return { status: 'refused' }
    pending.add(owner)
    try {
      if (!(await deps.consent(owner, source, target))) return { status: 'cancelled' }
      if (!stillOwned()) return { status: 'refused' }
      const preview = await deps.read(source, owner, stillOwned)
      if (!stillOwned()) return { status: 'refused' }
      if (preview === null) return { status: 'unavailable' }
      return { status: 'ok', source, ...preview }
    } catch {
      return { status: 'unavailable' }
    } finally {
      pending.delete(owner)
    }
  }
}
