import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

// Penyimpanan ingatan proyek di .agent-memory/ (file teks biasa, bukan
// SQLite): memories.jsonl untuk entri per kunci, handoff.json untuk
// ringkasan akhir sesi. File teks = bisa dibaca/di-diff/diedit manusia,
// tanpa lock lintas proses, dan tanpa dependensi.

export interface MemoryEntry {
  key: string
  content: string
  tags: string[]
  createdAt: string
  updatedAt: string
  uses: number
  lastUsedAt?: string
}

export interface Handoff {
  goal: string
  done: string[]
  decisions: string[]
  files: string[]
  next: string[]
  pitfalls: string[]
  savedAt: string
}

const DIR = ".agent-memory"
const MEMORIES_FILE = "memories.jsonl"
const HANDOFF_FILE = "handoff.json"

export type MemoryScope = "project" | "global"

function storeDir(root: string): string {
  return path.join(path.resolve(root), DIR)
}

/** Bank global lintas proyek: $XDG_CONFIG_HOME/opencode/memory (fallback ~/.config/opencode/memory). */
export function globalStoreDir(): string {
  const base = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config")
  return path.join(base, "opencode", "memory")
}

export function storeDirFor(root: string, scope: MemoryScope): string {
  return scope === "global" ? globalStoreDir() : storeDir(root)
}

function loadEntriesFromDir(dir: string): MemoryEntry[] {
  try {
    const text = fs.readFileSync(path.join(dir, MEMORIES_FILE), "utf8")
    const entries: MemoryEntry[] = []
    for (const line of text.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed.key === "string" && typeof parsed.content === "string") {
          entries.push({
            key: parsed.key,
            content: parsed.content,
            tags: Array.isArray(parsed.tags) ? parsed.tags.filter((t: unknown) => typeof t === "string") : [],
            createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
            updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
            uses: typeof parsed.uses === "number" ? parsed.uses : 0,
            lastUsedAt: typeof parsed.lastUsedAt === "string" ? parsed.lastUsedAt : undefined,
          })
        }
      } catch {
        // baris korup dilewati — satu baris rusak tidak boleh mematikan bank lain
      }
    }
    return entries
  } catch {
    return []
  }
}

export function loadEntries(root: string): MemoryEntry[] {
  return loadEntriesFromDir(storeDir(root))
}

export function loadEntriesFor(root: string, scope: MemoryScope): MemoryEntry[] {
  return loadEntriesFromDir(storeDirFor(root, scope))
}

function saveEntriesToDir(dir: string, entries: MemoryEntry[]): void {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, MEMORIES_FILE)
  const tmp = `${file}.tmp-${process.pid}`
  const text = entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "")
  fs.writeFileSync(tmp, text, "utf8")
  fs.renameSync(tmp, file)
}

export function saveEntries(root: string, entries: MemoryEntry[]): void {
  saveEntriesToDir(storeDir(root), entries)
}

export function saveEntriesFor(root: string, scope: MemoryScope, entries: MemoryEntry[]): void {
  saveEntriesToDir(storeDirFor(root, scope), entries)
}

export function loadHandoff(root: string): Handoff | undefined {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(storeDir(root), HANDOFF_FILE), "utf8"))
    return data && typeof data.goal === "string" ? (data as Handoff) : undefined
  } catch {
    return undefined
  }
}

export function saveHandoff(root: string, handoff: Handoff): void {
  const dir = storeDir(root)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, HANDOFF_FILE)
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(handoff, null, 2) + "\n", "utf8")
  fs.renameSync(tmp, file)
}

// --- deteksi secret (konten tidak pernah disimpan bila cocok) ---------------

const SECRET_PATTERNS: { type: string; regex: RegExp }[] = [
  { type: "private_key", regex: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/ },
  { type: "aws_access_key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { type: "github_token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { type: "openai_key", regex: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/ },
  { type: "jwt", regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { type: "db_url", regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/@]+:[^@\s/]+@/i },
  { type: "assignment", regex: /\b(password|passwd|api[_-]?key|secret|access[_-]?token)\b\s*[:=]\s*['"][^'"]{8,}['"]/i },
]

const UNQUOTED_ASSIGNMENT =
  /(?<![A-Za-z0-9])(password|passwd|api[_-]?key|secret|access[_-]?token)\b\s*[:=]\s*([^\s;,\]]{8,})/i

/** Kembalikan tipe pola yang cocok, atau undefined bila bersih. Nilai tidak pernah ikut ke pesan error. */
export function looksLikeSecret(content: string): string | undefined {
  for (const p of SECRET_PATTERNS) if (p.regex.test(content)) return p.type
  // Assignment tanpa quote (YAML/.env gaya lama): nilai env-reference bukan secret.
  const m = content.match(UNQUOTED_ASSIGNMENT)
  if (m) {
    const value = m[2]
    const isEnvRef = /^(process\.env|os\.environ|environ|env\[|\$\{|<)/i.test(value)
    if (!isEnvRef && !/^(your-|example|sample|dummy|placeholder|changeme|xxx)/i.test(value)) {
      return "assignment"
    }
  }
  return undefined
}

// --- recall: skor kata deterministik -------------------------------------------

const STOPWORDS = new Set([
  "yang", "dan", "di", "ke", "dari", "untuk", "dengan", "adalah", "ini", "itu", "tidak", "pada", "juga", "akan", "sudah", "lebih", "hingga", "sangat", "atau", "karena", "dalam", "sebagai", "tersebut", "bagaimana", "apa", "apakah",
  "the", "a", "an", "and", "or", "of", "to", "in", "is", "are", "was", "were", "be", "it", "its", "this", "that", "with", "for", "on", "as", "at", "by", "how", "what",
])

export function tokenize(text: string): string[] {
  const toks = new Set<string>()
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []) {
    if (!STOPWORDS.has(w)) toks.add(w)
  }
  return [...toks]
}

export function scoreEntry(entry: MemoryEntry, queryTokens: string[]): number {
  return scoreEntryDetailed(entry, queryTokens).score
}

export function scoreEntryDetailed(
  entry: MemoryEntry,
  queryTokens: string[],
): { score: number; matchedTokens: number; strongHit: boolean; matchedTokenList: string[] } {
  if (!queryTokens.length) return { score: 0, matchedTokens: 0, strongHit: false, matchedTokenList: [] }
  const keyLower = entry.key.toLowerCase()
  const tagsLower = entry.tags.map((t) => t.toLowerCase())
  const contentLower = entry.content.toLowerCase()
  let score = 0
  let matchedTokens = 0
  let strongHit = false
  const matchedTokenList: string[] = []
  for (const tok of queryTokens) {
    let hit = false
    if (keyLower === tok || keyLower.includes(tok)) {
      score += 5
      hit = true
      strongHit = true
    }
    if (tagsLower.some((t) => t === tok || t.includes(tok))) {
      score += 3
      hit = true
      strongHit = true
    }
    const hits = contentLower.split(tok).length - 1
    if (hits > 0) {
      score += Math.min(hits, 5)
      hit = true
    }
    if (hit) {
      matchedTokens++
      matchedTokenList.push(tok)
    }
  }
  return { score, matchedTokens, strongHit, matchedTokenList }
}

export interface ScoredEntry {
  entry: MemoryEntry
  score: number
  /** Jumlah token query berbeda yang cocok (key/tag/content) — untuk ambang relevansi auto-recall. */
  matchedTokens: number
  /** Ada token query yang cocok di key atau tag (sinyal relevansi kuat, bukan sekadar kata di konten). */
  strongHit: boolean
  /** Daftar token query yang cocok untuk entri ini (untuk filter frekuensi/IDF di auto-recall). */
  matchedTokenList: string[]
}

export interface RecallThresholds {
  /** Skor minimum (default: >0 seperti sebelumnya). */
  minScore?: number
  /** Jumlah token query berbeda yang wajib cocok (default: 1). */
  minMatched?: number
}

export function recallEntries(
  entries: MemoryEntry[],
  query: string,
  limit: number,
  thresholds?: RecallThresholds,
): ScoredEntry[] {
  const toks = tokenize(query)
  if (!toks.length) return []
  const minScore = thresholds?.minScore ?? 0
  const minMatched = thresholds?.minMatched ?? 1
  return entries
    .map((entry) => {
      const { score, matchedTokens, strongHit, matchedTokenList } = scoreEntryDetailed(entry, toks)
      return { entry, score, matchedTokens, strongHit, matchedTokenList }
    })
    .filter((s) => s.score > minScore && s.matchedTokens >= minMatched)
    .sort((a, b) => b.score - a.score || a.entry.key.localeCompare(b.entry.key))
    .slice(0, Math.max(1, limit))
}

// --- estimasi token ------------------------------------------------------------

/** Estimasi token kasar: CJK ~1 token/char, sisanya ~4 char/token. */
/**
 * Auto-prune ringkasan compaction: summary panjang adalah duplikasi
 * dari apa yang sudah hidup awet di memory plugin (handoff +
 * recall otomatis), jadi yang dikirim ke model cukup versi tipisnya
 * (Objective + awal Next Move + catatan). DB sesi tidak disentuh —
 * pemangkasan terjadi di request context hook saja.
 */
export const COMPACTION_SUMMARY_MAX_CHARS = 1800

export function pruneCompactionSummaryText(text: string): string {
  if (text.length <= COMPACTION_SUMMARY_MAX_CHARS) return text
  const trimmed = text.trimStart()
  if (!trimmed.startsWith("## Objective")) return text
  let head = trimmed.slice(0, 1200)
  const lastNewline = head.lastIndexOf("\n")
  if (lastNewline > 400) head = head.slice(0, lastNewline)
  return `${head}\n\n[Ringkasan compaction lama dipangkas otomatis oleh plugin memory — detail awet ada di memory global/project dan git history.]`
}

/** Pangkas semua string ringkasan compaction di dalam messages (mutasi in-place). Kembalikan jumlah yang dipangkas. */
export function pruneCompactionSummaries(messages: unknown): number {
  let count = 0
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i]
        if (typeof item === "string") {
          const pruned = pruneCompactionSummaryText(item)
          if (pruned !== item) {
            value[i] = pruned
            count++
          }
        } else {
          walk(item)
        }
      }
      return
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof v === "string") {
          const pruned = pruneCompactionSummaryText(v)
          if (pruned !== v) {
            ;(value as Record<string, unknown>)[k] = pruned
            count++
          }
        } else {
          walk(v)
        }
      }
    }
  }
  walk(messages)
  return count
}

export function estimateTokens(text: string): number {
  if (!text) return 0
  const cjk = text.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/g)?.length ?? 0
  return Math.max(1, cjk + Math.ceil((text.length - cjk) / 4))
}
