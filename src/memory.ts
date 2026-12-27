import * as crypto from "node:crypto"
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
  /** File sumber relatif proyek yang menjadi dasar entri ini (provenance). */
  sources?: string[]
  /** SHA-256 isi sumber saat direkam, per path sumber. */
  source_hashes?: Record<string, string>
  /** SHA-256 konten ternormalisasi (trim + lowercase) — kunci dedupe persis di prune. */
  content_hash?: string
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

/** Hash konten ternormalisasi (trim + lowercase) — kunci dedupe persis prune. */
export function contentHashOf(content: string): string {
  return crypto.createHash("sha256").update(content.trim().toLowerCase()).digest("hex")
}

function sameContentHash(a: MemoryEntry, b: MemoryEntry): boolean {
  return (a.content_hash ?? contentHashOf(a.content)) === (b.content_hash ?? contentHashOf(b.content))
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
            sources: Array.isArray(parsed.sources)
              ? parsed.sources.filter((s: unknown) => typeof s === "string").slice(0, 20)
              : undefined,
            source_hashes:
              parsed.source_hashes && typeof parsed.source_hashes === "object" && !Array.isArray(parsed.source_hashes)
                ? (Object.fromEntries(
                    Object.entries(parsed.source_hashes).filter(([k, v]) => typeof k === "string" && typeof v === "string"),
                  ) as Record<string, string>)
                : undefined,
            content_hash:
              typeof parsed.content_hash === "string" && parsed.content_hash ? parsed.content_hash : contentHashOf(parsed.content),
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

const SOURCE_HASH_MAX_BYTES = 1_000_000

function hashSourceFile(rootAbs: string, rel: string): string | undefined {
  const abs = path.resolve(rootAbs, rel)
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return undefined
  try {
    const buf = fs.readFileSync(abs)
    if (buf.length > SOURCE_HASH_MAX_BYTES) return undefined
    return crypto.createHash("sha256").update(buf).digest("hex")
  } catch {
    return undefined
  }
}

/** SHA-256 tiap sumber yang bisa dibaca (di dalam root, maks 1MB) untuk provenance. */
export function hashSourceFiles(root: string, sources: string[]): Record<string, string> {
  const rootAbs = path.resolve(root)
  const out: Record<string, string> = {}
  for (const rel of sources.slice(0, 20)) {
    const h = hashSourceFile(rootAbs, rel)
    if (h) out[rel] = h
  }
  return out
}

/** Sumber yang hash-nya berubah (atau hilang) sejak direkam — ditandai basi, bukan disembunyikan. */
export function staleSourcesFor(entry: MemoryEntry, root: string): string[] {
  if (!entry.sources?.length || !entry.source_hashes) return []
  const rootAbs = path.resolve(root)
  const stale: string[] = []
  for (const rel of entry.sources) {
    const recorded = entry.source_hashes[rel]
    if (!recorded) continue
    if (hashSourceFile(rootAbs, rel) !== recorded) stale.push(rel)
  }
  return stale
}

function saveEntriesToDir(dir: string, entries: MemoryEntry[]): void {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, MEMORIES_FILE)
  const tmp = `${file}.tmp-${process.pid}`
  const text = entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "")
  fs.writeFileSync(tmp, text, "utf8")
  fs.renameSync(tmp, file)
  writeEntriesMarkdown(dir, entries)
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

/**
 * Stemming-lite Indonesia yang deterministik: SATU prefix (dengan
 * recoding asimilasi nasal seperlunya) lalu SATU suffix, hanya untuk
 * kata ≥6 huruf. Tujuannya bukan akar linguistik yang benar, melainkan
 * normalisasi yang KONSISTEN di kedua sisi (query dan entri), supaya
 * "keputusan" ketemu "memutuskan" dan "penyimpanan" ketemu
 * "menyimpan". Kata pendek/root yang kebetulan berakhiran -an/-kan
 * dijaga tidak terpotong (guard panjang). Habis ini hit stem hanya
 * dipakai sebagai sinyal LEBIH LEMAH dari hit persis di scoring.
 */
export function stemLite(rawWord: string): string {
  const w = rawWord.toLowerCase()
  if (w.length < 6 || !/^[\p{L}]+$/u.test(w)) return w
  let s = w
  const vowel = (c: string) => "aiueo".includes(c)
  const prefixes: Array<[string, (rest: string) => string]> = [
    ["meng", (r) => r],
    ["meny", (r) => `s${r}`],
    ["men", (r) => (vowel(r[0]) ? `t${r}` : r)],
    ["mem", (r) => (vowel(r[0]) ? `p${r}` : r)],
    ["peng", (r) => r],
    ["peny", (r) => `s${r}`],
    ["pen", (r) => (vowel(r[0]) ? `t${r}` : r)],
    ["pem", (r) => (vowel(r[0]) ? `p${r}` : r)],
    ["pel", (r) => r],
    ["ber", (r) => r],
    ["ter", (r) => r],
    ["pe", (r) => r],
    ["di", (r) => r],
    ["be", (r) => r],
    ["ke", (r) => r],
    ["se", (r) => r],
  ]
  let usedPrefix = ""
  for (const [pre, recode] of prefixes) {
    if (s.startsWith(pre)) {
      const cand = recode(s.slice(pre.length))
      if (cand.length >= 4) {
        s = cand
        usedPrefix = pre
      }
      break
    }
  }
  // -an pada circumfix pe-…-an / ke-…-an (pengalaman, keputusan) boleh
  // dipotong meski sisanya pendek; kata akar berakhir -an yang dipotong
  // prefix nasal biasa (menyimpan -> simpan) TIDAK boleh ikut terpotong.
  const circumfix = ["pe", "peng", "peny", "pen", "pem", "pel", "ke"].includes(usedPrefix)
  if (s.length >= 7 && s.endsWith("nya") && s.length - 3 >= 4) s = s.slice(0, -3)
  else if (s.length >= 7 && s.endsWith("kan") && s.length - 3 >= 4) s = s.slice(0, -3)
  else if (s.endsWith("an") && ((s.length >= 7 && s.length - 2 >= 5) || (circumfix && s.length >= 6 && s.length - 2 >= 4))) s = s.slice(0, -2)
  else if (s.endsWith("i") && s.length - 1 >= 4 && (s.length >= 7 || usedPrefix)) s = s.slice(0, -1)
  return s
}

function stemSetOf(textLower: string): Set<string> {
  const out = new Set<string>()
  for (const w of textLower.match(/[\p{L}\p{N}]+/gu) ?? []) out.add(stemLite(w))
  return out
}

export function scoreEntry(entry: MemoryEntry, queryTokens: string[]): number {
  return scoreEntryDetailed(entry, queryTokens).score
}

/**
 * Komponen recency (decay) yang DIBATASI: bonus kecil maksimum +2,
 * hanya bila entri baru saja dipakai/diupdate. Entri tanpa cap waktu
 * yang terbaca mendapat 0. Sengaja kecil supaya tidak pernah
 * membalikkan relevansi keyword — entri basi yang sangat cocok
 * tetap mengalahkan entri segar yang hanya cocok sebagian.
 */
export function recencyBonus(entry: MemoryEntry, now: number = Date.now()): number {
  const stamp = Date.parse(entry.lastUsedAt ?? entry.updatedAt ?? entry.createdAt)
  if (!Number.isFinite(stamp)) return 0
  const ageDays = (now - stamp) / 86400000
  if (ageDays < 0) return 2
  if (ageDays < 1) return 2
  if (ageDays < 7) return 1
  if (ageDays < 30) return 0.5
  return 0
}

export function scoreEntryDetailed(
  entry: MemoryEntry,
  queryTokens: string[],
  now: number = Date.now(),
): { score: number; matchedTokens: number; strongHit: boolean; matchedTokenList: string[] } {
  if (!queryTokens.length) return { score: 0, matchedTokens: 0, strongHit: false, matchedTokenList: [] }
  const keyLower = entry.key.toLowerCase()
  const tagsLower = entry.tags.map((t) => t.toLowerCase())
  const contentLower = entry.content.toLowerCase()
  const keyStems = stemSetOf(keyLower)
  const tagStems = new Set<string>()
  for (const t of tagsLower) for (const s of stemSetOf(t)) tagStems.add(s)
  const contentStems = stemSetOf(contentLower)
  let score = 0
  let matchedTokens = 0
  let strongHit = false
  const matchedTokenList: string[] = []
  for (const tok of queryTokens) {
    let hit = false
    const stemTok = stemLite(tok)
    const stemOk = stemTok.length >= 4
    if (keyLower === tok || keyLower.includes(tok)) {
      score += 5
      hit = true
      strongHit = true
    } else if (stemOk && keyStems.has(stemTok)) {
      score += 3
      hit = true
      strongHit = true
    }
    if (tagsLower.some((t) => t === tok || t.includes(tok))) {
      score += 3
      hit = true
      strongHit = true
    } else if (stemOk && tagStems.has(stemTok)) {
      score += 2
      hit = true
      strongHit = true
    }
    const hits = contentLower.split(tok).length - 1
    if (hits > 0) {
      score += Math.min(hits, 5)
      hit = true
    } else if (stemOk && contentStems.has(stemTok)) {
      // Hit stem saja (bentuk berimbuhan beda): sinyal nyata tapi
      // lebih lemah dari kemunculan harfiah — jangan menyaingi hit persis.
      score += 2
      hit = true
    }
    if (hit) {
      matchedTokens++
      matchedTokenList.push(tok)
    }
  }
  if (score > 0) score += recencyBonus(entry, now)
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
  now: number = Date.now(),
): ScoredEntry[] {
  const toks = tokenize(query)
  if (!toks.length) return []
  const minScore = thresholds?.minScore ?? 0
  const minMatched = thresholds?.minMatched ?? 1
  return entries
    .map((entry) => {
      const { score, matchedTokens, strongHit, matchedTokenList } = scoreEntryDetailed(entry, toks, now)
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

export function estimateTokens(text: string, charsPerToken = 4): number {
  if (!text) return 0
  const per = Number.isFinite(charsPerToken) && charsPerToken >= 1 ? charsPerToken : 4
  const cjk = text.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/g)?.length ?? 0
  return Math.max(1, cjk + Math.ceil((text.length - cjk) / per))
}

// --- konsolidasi DREAM (usulan merge berbasis aturan) ------------------------
// Mengelompokkan entri yang sangat tumpang tindih (berbagi >=2 token
// kuat dari key+tags, BUKAN duplikat konten persis — itu wilayah prune
// yang sudah ada) dan mengusulkan satu entri kanonis: uses tertinggi,
// lalu terbaru. Tanpa confirm tidak ada yang berubah; dengan confirm
// entri sumber dihapus dan kanonis menanggung jejak asal + uses gabungan.

export interface ConsolidationProposal {
  keep: string
  merge: string[]
  sharedTokens: string[]
  provenance: string[]
}

function strongTokensOf(entry: MemoryEntry): Set<string> {
  const toks = new Set<string>()
  for (const t of tokenize(entry.key)) toks.add(t)
  for (const tag of entry.tags) for (const t of tokenize(tag)) toks.add(t)
  return toks
}

export function proposeConsolidations(entries: MemoryEntry[]): ConsolidationProposal[] {
  const byPair = new Map<string, string[]>()
  const tokenSets = entries.map((e) => strongTokensOf(e))
  const parent = entries.map((_, i) => i)
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]]
      x = parent[x]
    }
    return x
  }
  const union = (a: number, b: number) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[rb] = ra
  }
  const sharedByRoot = new Map<number, Set<string>>()
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const shared = [...tokenSets[i]].filter((t) => tokenSets[j].has(t))
      if (shared.length < 2) continue
      // Duplikat konten persis sudah ditangani prune lama; jangan dobel.
      if (sameContentHash(entries[i], entries[j])) continue
      union(i, j)
      const rootIdx = find(i)
      if (!sharedByRoot.has(rootIdx)) sharedByRoot.set(rootIdx, new Set())
      for (const t of shared) sharedByRoot.get(rootIdx)!.add(t)
      void byPair
    }
  }
  const groups = new Map<number, number[]>()
  entries.forEach((_, i) => {
    const r = find(i)
    if (!groups.has(r)) groups.set(r, [])
    groups.get(r)!.push(i)
  })
  const proposals: ConsolidationProposal[] = []
  for (const idxs of groups.values()) {
    if (idxs.length < 2) continue
    const sorted = [...idxs].sort((a, b) => {
      const ea = entries[a]
      const eb = entries[b]
      if (eb.uses !== ea.uses) return eb.uses - ea.uses
      return String(eb.updatedAt).localeCompare(String(ea.updatedAt))
    })
    const [keepIdx, ...rest] = sorted
    const keep = entries[keepIdx]
    const mergedKeys = rest.map((i) => entries[i].key)
    proposals.push({
      keep: keep.key,
      merge: mergedKeys,
      sharedTokens: [...(sharedByRoot.get(find(keepIdx)) ?? [])].sort(),
      provenance: mergedKeys,
    })
  }
  proposals.sort((a, b) => a.keep.localeCompare(b.keep))
  return proposals
}

export function applyConsolidation(entries: MemoryEntry[], proposal: ConsolidationProposal): MemoryEntry[] {
  const drop = new Set(proposal.merge)
  const keepEntry = entries.find((e) => e.key === proposal.keep)
  if (!keepEntry) return entries
  const merged = entries.filter((e) => drop.has(e.key))
  const totalUses = [keepEntry, ...merged].reduce((n, e) => n + (e.uses || 0), 0)
  const provenanceLine = merged.length ? `\n[digabung dari: ${merged.map((e) => e.key).join(", ")}]` : ""
  const nowIso = new Date().toISOString()
  return entries
    .filter((e) => !drop.has(e.key))
    .map((e) => {
      if (e.key !== proposal.keep) return e
      const content = e.content.includes("[digabung dari:") ? e.content : e.content + provenanceLine
      return { ...e, content, content_hash: contentHashOf(content), uses: totalUses, updatedAt: nowIso, lastUsedAt: nowIso }
    })
}

// --- mirror Markdown (human-readable, turunan dari JSONL) -------------------
// JSONL tetap source of truth mesin. File ini di-regenerasi SETIAP save
// supaya manusia bisa membaca/mengoreksi bank tanpa membuka JSON mentah.
// Edit manual pada .md TIDAK dibaca balik — koreksi harus lewat record.

export const MEMORIES_MD_FILE = "memories.md"

export function renderEntriesMarkdown(entries: MemoryEntry[]): string {
  const lines: string[] = [
    "# Agent Memory Bank",
    "",
    `> ${entries.length} entri. File ini turunan dari memories.jsonl (source of truth) — di-regenerasi tiap save. Koreksi isi lewat memory_record, bukan edit file ini.`,
    "",
  ]
  for (const e of [...entries].sort((a, b) => a.key.localeCompare(b.key))) {
    lines.push(`## ${e.key}`)
    lines.push("")
    if (e.tags.length) lines.push(`Tags: ${e.tags.join(", ")}`)
    lines.push(`Uses: ${e.uses} · Updated: ${e.updatedAt || "-"}${e.lastUsedAt ? ` · Last used: ${e.lastUsedAt}` : ""}`)
    lines.push("")
    lines.push(e.content)
    lines.push("")
  }
  return lines.join("\n")
}

export function writeEntriesMarkdown(dir: string, entries: MemoryEntry[]): void {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, MEMORIES_MD_FILE), renderEntriesMarkdown(entries), "utf8")
  } catch {}
}

// --- memory blocks (blok bernama beranggaran, ala tier inti) ----------------

export interface MemoryBlock {
  name: string
  content: string
}

export const MEMORY_BLOCK_MAX_CHARS = 4000

/** Render blok-blok bernama dengan anggaran total; blok yang tak muat dipotong di batas baris. */
export function renderMemoryBlocks(blocks: MemoryBlock[], maxChars: number = MEMORY_BLOCK_MAX_CHARS): string {
  const parts: string[] = ["<memory_blocks>"]
  let used = parts[0].length
  for (const b of blocks) {
    const head = `[${b.name}]`
    const room = Math.max(0, maxChars - used - head.length - 2)
    if (room <= 0) break
    let body = b.content
    if (body.length > room) {
      const cut = body.lastIndexOf("\n", room)
      body = (cut > 200 ? body.slice(0, cut) : body.slice(0, room)) + "\n…[blok terpotong anggaran]"
    }
    parts.push(`${head}\n${body}`)
    used += head.length + 2 + body.length
  }
  parts.push("</memory_blocks>")
  return parts.join("\n")
}
