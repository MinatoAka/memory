import { Plugin } from "@opencode/plugin"
import { extractLatestUserText } from "./context-text.ts"

export { extractLatestUserText }
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  applyConsolidation,
  estimateTokens,
  loadEntriesFor,
  loadHandoff,
  looksLikeSecret,
  proposeConsolidations,
  pruneCompactionSummaries,
  recallEntries,
  renderMemoryBlocks,
  saveEntriesFor,
  hashSourceFiles,
  staleSourcesFor,
  contentHashOf,
  saveHandoff,
  storeDirFor,
  type Handoff,
  type MemoryEntry,
  type MemoryScope,
} from "./memory.ts"

// Memory tools: ingatan proyek selektif untuk sesi agent.
// Tool terdaftar selalu, tetapi hook `context` menyembunyikannya
// dari request model sampai niat memori terdeteksi (atau
// /memory-on / forceOn) — nol beban skema di sesi biasa.

export interface MemoryOptions {
  enabled: boolean
  forceOn: boolean
  budgetTokens: number
  autoCompact: boolean
  autoRecall: boolean
  /** Pangkas ringkasan compaction panjang di context hook (detail awet hidup di memory). */
  pruneSummary: boolean
  /** Suntikkan instruksi preservasi ke request compaction bawaan lewat hook compaction v2 (fail-open, multi-shape). */
  compactPreserve: boolean
  /** Pin pesan user pertama sesi (ditangkap sebelum compaction) dan suntikkan ulang verbatim setelah compaction terdeteksi. */
  pinFirstUser: boolean
  /** Persen budgetTokens tempat peringatan ukuran sesi disuntikkan sekali per sesi (0 = mati). */
  sizeWarnPct: number
  /** Memory blocks bernama yang selalu di-inject bersama auto-recall (default mati = nol beban tambahan). */
  blocks: boolean
}

export function resolveOptions(raw: Record<string, unknown> | undefined): MemoryOptions {
  const o = raw ?? {}
  const budget =
    typeof o.budgetTokens === "number" && Number.isFinite(o.budgetTokens) && o.budgetTokens > 0
      ? Math.round(o.budgetTokens)
      : 120000
  return {
    enabled: o.enabled !== false,
    forceOn: o.forceOn === true,
    budgetTokens: budget,
    autoCompact: o.autoCompact === true,
    autoRecall: o.autoRecall !== false,
    pruneSummary: o.pruneSummary !== false,
    compactPreserve: o.compactPreserve !== false,
    pinFirstUser: o.pinFirstUser !== false,
    sizeWarnPct:
      typeof o.sizeWarnPct === "number" && Number.isFinite(o.sizeWarnPct) && o.sizeWarnPct >= 0 && o.sizeWarnPct <= 100
        ? Math.round(o.sizeWarnPct)
        : 75,
    blocks: o.blocks === true,
  }
}

/** Batas panjang pin pesan user pertama yang disuntikkan ulang lintas compaction. */
export const PIN_FIRST_USER_MAX_CHARS = 800

const PIN_MARKER = "[memory:pinned-first-user]"
const COMPACT_PRESERVE_MARKER = "[memory:preserve-requirements]"

const COMPACT_PRESERVE_TEXT = `${COMPACT_PRESERVE_MARKER} Preservation requirements for this compaction summary: keep the user's original instructions, constraints, and decisions verbatim where wording matters; keep exact file paths, names/keys, numbers, dates, and commitments; distinguish done vs planned vs uncertain; never invent facts or completions. Hard limit: keep the ENTIRE summary at or under 2500 characters total. Cut detail ruthlessly — durable detail lives in external memory and git history, not in this summary; when in doubt, drop narrative and keep only objective, requirements, decisions, files, and next moves.`

function collectTextLocal(value: unknown, depth = 0): string {
  if (depth > 4 || value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map((v) => collectTextLocal(v, depth + 1)).filter(Boolean).join("\n")
  if (typeof value === "object") {
    const o = value as Record<string, unknown>
    if (typeof o.text === "string" && (o.type === "text" || o.type === "input_text" || o.type === undefined)) {
      return o.text
    }
    return [o.content, o.parts, o.text].map((v) => collectTextLocal(v, depth + 1)).filter(Boolean).join("\n")
  }
  return ""
}

/** Teks pesan user pertama yang substantif (≥20 char), dipotong ke batas pin. Lokal untuk memory (bukan file kanonis context-text). */
export function extractFirstUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return ""
  for (const msg of messages as Array<Record<string, unknown> | undefined>) {
    if (!msg || msg.role !== "user") continue
    const text = collectTextLocal(msg.content ?? msg.parts ?? msg.text).trim()
    if (text.length < 20) continue
    return text.length > PIN_FIRST_USER_MAX_CHARS ? `${text.slice(0, PIN_FIRST_USER_MAX_CHARS)} […dipin terpotong]` : text
  }
  return ""
}

/** Deteksi jejak compaction pada messages: string ringkasan berawalan "## Objective" (marker sama dengan pruneCompactionSummaries). */
export function hasCompactionSummary(messages: unknown, depth = 0): boolean {
  if (depth > 6 || messages === null || messages === undefined) return false
  if (typeof messages === "string") return messages.trimStart().startsWith("## Objective")
  if (Array.isArray(messages)) return messages.some((v) => hasCompactionSummary(v, depth + 1))
  if (typeof messages === "object") {
    return Object.values(messages as Record<string, unknown>).some((v) => hasCompactionSummary(v, depth + 1))
  }
  return false
}

/**
 * Sisipkan instruksi preservasi ke system prompt request compaction
 * bawaan. Bentuk event hook compaction tidak terdeklarasi di SDK
 * terpasang, jadi pencarian multi-shape yang defensif: array system di
 * event/request/options, atau string system. Idempoten via marker.
 * Mengembalikan true bila benar-benar menyisipkan.
 */
export function augmentCompactionSystem(event: any): boolean {
  const arrays: unknown[] = []
  if (Array.isArray(event?.system)) arrays.push(event.system)
  if (Array.isArray(event?.request?.system)) arrays.push(event.request.system)
  if (Array.isArray(event?.options?.system)) arrays.push(event.options.system)
  for (const arr of arrays as Array<Record<string, unknown>[]>) {
    if (arr.some((i) => typeof i?.text === "string" && i.text.includes(COMPACT_PRESERVE_MARKER))) return false
    arr.push({ type: "text", text: COMPACT_PRESERVE_TEXT })
    return true
  }
  if (typeof event?.system === "string" && !event.system.includes(COMPACT_PRESERVE_MARKER)) {
    event.system += `\n\n${COMPACT_PRESERVE_TEXT}`
    return true
  }
  if (typeof event?.request?.system === "string" && !event.request.system.includes(COMPACT_PRESERVE_MARKER)) {
    event.request.system += `\n\n${COMPACT_PRESERVE_TEXT}`
    return true
  }
  return false
}

/** Susun teks auto-recall awal sesi dari handoff + recall relevan (dibatasi ukuran). */
export function buildMemoryBlocksText(root: string): string {
  const byKey = new Map<string, MemoryEntry>()
  for (const e of loadEntriesFor(root, "global")) byKey.set(e.key, e)
  for (const e of loadEntriesFor(root, "project")) byKey.set(e.key, e)
  const blocks: Array<{ name: string; content: string }> = []
  for (const e of byKey.values()) {
    const blockTag = e.tags.map((t) => t.trim().toLowerCase()).find((t) => t.startsWith("block:"))
    if (!blockTag) continue
    const name = blockTag.slice("block:".length).trim()
    if (!name) continue
    blocks.push({ name, content: e.content })
  }
  if (!blocks.length) return ""
  blocks.sort((a, b) => a.name.localeCompare(b.name))
  return renderMemoryBlocks(blocks)
}

/** Susun teks auto-recall awal sesi dari handoff + recall relevan (dibatasi ukuran). */
export function buildAutoRecallText(root: string, query: string, includeBlocks: boolean = false): string {
  const parts: string[] = []
  const handoff = loadHandoff(root)
  if (handoff) {
    const lines = [`Handoff terakhir (${handoff.savedAt}): ${handoff.goal}`]
    if (handoff.decisions.length) lines.push(`Keputusan: ${handoff.decisions.join(" | ")}`)
    if (handoff.next.length) lines.push(`Langkah berikutnya: ${handoff.next.join(" | ")}`)
    if (handoff.pitfalls.length) lines.push(`Pitfalls: ${handoff.pitfalls.join(" | ")}`)
    parts.push(lines.join("\n"))
  }
  const byKey = new Map<string, MemoryEntry>()
  for (const e of loadEntriesFor(root, "global")) byKey.set(e.key, e)
  for (const e of loadEntriesFor(root, "project")) byKey.set(e.key, e)
  const entries = [...byKey.values()]
  // Auto-recall proaktif: buang hanya noise yang terbukti generik, jangan korbankan
  // entri yang sungguh relevan. Entri lolos bila salah satu:
  //  - ada kecocokan di key/tag (sinyal topik yang disengaja), atau
  //  - minimal 2 token query berbeda yang cocok, atau
  //  - satu token yang cocok DAN token itu langka di bank (frekuensi kemunculan
  //    rendah = kata topik, mis. "database"; bukan kata generik seperti "plugin"
  //    yang muncul di sebagian besar entri).
  // Recall eksplisit via tool tetap longgar seperti sebelumnya.
  const docFreq = (tok: string): number =>
    entries.reduce((n, e) => n + (e.content.toLowerCase().includes(tok) || e.key.toLowerCase().includes(tok) ? 1 : 0), 0)
  const autoRecalled = query
    ? recallEntries(entries, query, 5).filter((s) => {
        if (s.strongHit || s.matchedTokens >= 2) return true
        const tok = s.matchedTokenList[0]
        if (!tok) return true
        const df = docFreq(tok)
        return df <= 2 || df / Math.max(1, entries.length) <= 0.34
      })
    : []
  if (autoRecalled.length) {
    parts.push(
      ["Ingatan relevan:", ...autoRecalled.map((s) => `- [${s.entry.key}] ${truncate(s.entry.content, 300)}`)].join("\n"),
    )
  }
  // Konten bank tidak boleh bisa menutup bingkai <memory> kita sendiri.
  const clean = parts.join("\n\n").replace(/<\s*\/\s*memory/gi, "[memory]")
  const blocksText = includeBlocks ? buildMemoryBlocksText(root) : ""
  const body = [clean, blocksText].filter(Boolean).join("\n\n")
  return body ? `<memory>\n${truncate(body, 1800)}\n</memory>` : ""
}

const MEMORY_INTENT =
  /\b(memory(?:nya)?|memori(?:nya)?|recall|remember|ingat(?:an|kan)?|handoff|serah\s+terima|lanjutkan\s+sesi|sesi\s+sebelumnya|session\s+summary|konteks\s+sesi|context\s+pack|storage|penyimpanan|housekeeping|vacuum|opencode\.db|ukuran\s+(db|database))\b|\b(simpan|catat|catatkan|save|note|record)\b[^.?\n]{0,60}\b(sesi|memory|memori|ingatan|berikutnya|nanti|session|later|future)\b|\b(jangan\s+lupa|lupakan|don'?t\s+forget)\b[^.?\n]{0,40}\b(ini|memori|memory|ingatan|this|that|it)\b|\bkeep\s+(this|that|it)\s+in\s+mind\b|\bcatat(kan)?\s+(keputusan|hasil|temuan)\b|\b(note|record)\b[^.?\n]{0,40}\b(decision|finding|result|choice)\b/i

export function detectMemoryIntent(text: string): boolean {
  return MEMORY_INTENT.test(text)
}

// collectText + extractLatestUserText ada di ./context-text.ts — salinan
// kanonis identik antar-plugin (memory/reviewer/deployer/builder/writer),
// di-hash oleh test agar tidak drift. Lihat docs/arsitektur.md.

/**
 * Sidik jari murah isi konteks untuk cache pengukuran budget.
 *
 * Bentuk baru (sampel tetap): hitungan pesan/tool + total chars semua
 * string di messages/system/tools + hash atas SAMPEL string terpilih
 * (pesan pertama, kedua, tengah, terakhir; system pertama/terakhir;
 * tools dari nama yang terurut). Tidak pernah menelusuri seluruh
 * pohon — biayanya O(jumlah string terpilih), bukan O(ukuran konteks).
 * Dipakai hanya untuk memutuskan hit/miss cache — angka token tetap
 * dihitung penuh lewat estimateTokens pada miss pertama.
 *
 * KEJUJURAN CACHE: signature adalah heuristik, bukan bukti isi
 * identik. Perubahan di pesan tengah yang tidak mengubah hitungan,
 * chars, maupun sampel bisa lolos sebagai hit. Itu trade-off yang
 * disengaja: estimasi budget di context hook bersifat indikatif
 * (peringatan ukuran + auto-compact), bukan hitungan tagihan.
 */
function textLenOf(value: unknown): number {
  if (typeof value === "string") return value.length
  if (Array.isArray(value)) return value.reduce((n, v) => n + textLenOf(v), 0)
  if (value && typeof value === "object") {
    let n = 0
    for (const v of Object.values(value as Record<string, unknown>)) n += textLenOf(v)
    return n
  }
  return 0
}

function sampleHashOf(value: unknown, mix: (n: number) => void): void {
  if (typeof value === "string") {
    if (value.length > 0) {
      mix(value.length)
      mix(value.charCodeAt(0))
      mix(value.charCodeAt(value.length >> 1))
      mix(value.charCodeAt(value.length - 1))
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) sampleHashOf(item, mix)
    return
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) sampleHashOf(v, mix)
  }
}

function pickSamples<T>(arr: readonly T[]): T[] {
  if (arr.length === 0) return []
  const idx = [...new Set([0, 1, arr.length >> 1, arr.length - 2, arr.length - 1].filter((i) => i >= 0 && i < arr.length))]
  return idx.sort((a, b) => a - b).map((i) => arr[i])
}

export function budgetSignature(messages: unknown, system: unknown, tools: unknown): string {
  let hash = 0
  const mix = (n: number) => {
    hash = Math.imul(hash ^ (n | 0), 2654435761) >>> 0
  }
  // Sampel hash: pesan/system terpilih saja; chars tetap total semua
  // string (murah: hanya .length, tanpa menyentuh isi selain sampel).
  const msgArr = Array.isArray(messages) ? messages : []
  const sysArr = Array.isArray(system) ? system : []
  for (const m of pickSamples(msgArr)) sampleHashOf(m, mix)
  for (const s of pickSamples(sysArr)) sampleHashOf(s, mix)
  const toolNames = tools && typeof tools === "object" ? Object.keys(tools as Record<string, unknown>).sort() : []
  for (const name of toolNames) {
    for (let i = 0; i < name.length; i++) mix(name.charCodeAt(i))
    const desc = (tools as Record<string, { description?: unknown }>)[name]?.description
    if (typeof desc === "string" && desc.length > 0) {
      mix(desc.length)
      mix(desc.charCodeAt(0))
      mix(desc.charCodeAt(desc.length >> 1))
      mix(desc.charCodeAt(desc.length - 1))
    }
  }
  const chars = textLenOf(messages) + textLenOf(system) + textLenOf(tools)
  const msgCount = msgArr.length
  const toolCount = toolNames.length
  return `${msgCount}|${toolCount}|${chars}|${hash.toString(36)}`
}

interface BudgetPart {
  chars: number
  tokens: number
}

interface BudgetBreakdown {
  messages: BudgetPart
  system: BudgetPart
  tools: BudgetPart
}

interface BudgetEstimate {
  tokens: number
  chars: number
  messages: number
  at: string
  breakdown?: BudgetBreakdown
}

interface State {
  root: string
  options: MemoryOptions
  activeSessions: Map<string, boolean>
  budgetBySession: Map<string, BudgetEstimate>
  budgetCacheBySession: Map<string, { sig: string; tokens: number; chars: number; breakdown?: BudgetBreakdown }>
  compactRequestedAt: Map<string, number>
  recalledSessions: Set<string>
  sizeWarnedSessions: Set<string>
  pinnedFirstUser: Map<string, string>
  storage?: {
    get?: (key: string) => Promise<unknown>
    set?: (key: string, value: unknown) => Promise<unknown>
  }
}

function jsonResult(output: Record<string, unknown>, metadata?: Record<string, unknown>) {
  return { output, content: JSON.stringify(output), metadata: metadata ? { memory: metadata } : undefined }
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : ""
}

function strList(v: unknown, maxItems = 50, maxLen = 500): string[] {
  if (!Array.isArray(v)) return []
  return v.map((x) => str(x).slice(0, maxLen)).filter(Boolean).slice(0, maxItems)
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`
}

/** Gabung bank project+global; kunci yang sama dimenangkan entri project. */
function mergedEntries(root: string, scopes: MemoryScope[]): { entry: MemoryEntry; scope: MemoryScope }[] {
  const byKey = new Map<string, { entry: MemoryEntry; scope: MemoryScope }>()
  if (scopes.includes("global")) {
    for (const entry of loadEntriesFor(root, "global")) byKey.set(entry.key, { entry, scope: "global" })
  }
  if (scopes.includes("project")) {
    for (const entry of loadEntriesFor(root, "project")) byKey.set(entry.key, { entry, scope: "project" })
  }
  return [...byKey.values()]
}

function parseScope(input: any, allowed: MemoryScope[], dflt: MemoryScope): MemoryScope | undefined {
  const raw = str(input?.scope)
  if (!raw) return dflt
  return (allowed as string[]).includes(raw) ? (raw as MemoryScope) : undefined
}

function buildTools(state: State) {
  const { root, options } = state

  // --- Laporan + pemeliharaan penyimpanan opencode.db (read-only /
  // terkonfirmasi+backup) ------------------------------------------
  // Plugin tidak bisa mengubah perilaku compaction server OpenCode,
  // tetapi bisa melaporkan ukuran sesi/DB secara teragregasi dan,
  // dengan confirm eksplisit, membersihkan baris compaction lama/
  // gagal + orphan lewat koneksi SQLite dengan backup otomatis —
  // terenkapsulasi di sini, bukan script SQL ad-hoc agen.
  const STORAGE_PY = `
import sqlite3, json, sys, os, datetime
mode = sys.argv[1]
db = sys.argv[2]
opts = json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}
def file_sizes():
    out = {}
    for suffix, key in (("", "db_bytes"), ("-wal", "wal_bytes"), ("-shm", "shm_bytes")):
        p = db + suffix
        out[key] = os.path.getsize(p) if os.path.exists(p) else 0
    return out
def freelist_bytes(con):
    try:
        return con.execute("PRAGMA freelist_count").fetchone()[0] * con.execute("PRAGMA page_size").fetchone()[0]
    except Exception:
        return 0
def count1(con, sql):
    try:
        return con.execute(sql).fetchone()[0]
    except Exception:
        return 0
def counts(con):
    return {
        "sessions": count1(con, "SELECT count(*) FROM session_v2"),
        "messages": count1(con, "SELECT count(*) FROM session_message"),
        "parts": count1(con, "SELECT count(*) FROM session_part"),
        "compaction_total": count1(con, "SELECT count(*) FROM session_message WHERE type='compaction'"),
        "compaction_failed": count1(con, "SELECT count(*) FROM session_message WHERE type='compaction' AND json_extract(data,'$.status')='failed'"),
        "compaction_completed": count1(con, "SELECT count(*) FROM session_message WHERE type='compaction' AND json_extract(data,'$.status')='completed'"),
        "compaction_superseded": count1(con, "SELECT count(*) FROM session_message m WHERE m.type='compaction' AND json_extract(m.data,'$.status')='completed' AND m.id NOT IN (SELECT id FROM session_message m2 WHERE m2.session_id=m.session_id AND m2.type='compaction' AND json_extract(m2.data,'$.status')='completed' ORDER BY m2.seq DESC LIMIT 1)"),
        "orphan_messages": count1(con, "SELECT count(*) FROM session_message m WHERE NOT EXISTS (SELECT 1 FROM session_v2 s WHERE s.id=m.session_id)"),
        "orphan_parts": count1(con, "SELECT count(*) FROM session_part p WHERE NOT EXISTS (SELECT 1 FROM session_v2 s WHERE s.id=p.session_id) OR NOT EXISTS (SELECT 1 FROM session_message m WHERE m.id=p.message_id)"),
    }
COMPACT_COND = "type='compaction' AND (json_extract(data,'$.status')='failed' OR (json_extract(data,'$.status')='completed' AND id NOT IN (SELECT id FROM session_message m2 WHERE m2.session_id=session_message.session_id AND m2.type='compaction' AND json_extract(m2.data,'$.status')='completed' ORDER BY m2.seq DESC LIMIT 1)))"
if mode == "report":
    con = sqlite3.connect("file:" + db + "?mode=ro", uri=True, timeout=15)
    top = []
    try:
        rows = con.execute("SELECT s.id, s.title, s.directory, (SELECT count(*) FROM session_message m WHERE m.session_id=s.id), (SELECT count(*) FROM session_part p WHERE p.session_id=s.id), COALESCE((SELECT sum(length(m.data)) FROM session_message m WHERE m.session_id=s.id),0) + COALESCE((SELECT sum(length(p.data)) FROM session_part p WHERE p.session_id=s.id),0), (SELECT count(*) FROM session_message m WHERE m.session_id=s.id AND m.type='compaction'), (SELECT count(*) FROM session_message m WHERE m.session_id=s.id AND m.type='compaction' AND json_extract(m.data,'$.status')='failed') FROM session_v2 s ORDER BY 6 DESC LIMIT ?", (int(opts.get("limit", 20)),)).fetchall()
        top = [{"id": r[0], "title": r[1], "directory": r[2], "messages": r[3], "parts": r[4], "bytes": r[5], "compactions": r[6], "compaction_failed": r[7]} for r in rows]
    except Exception as e:
        top = []
        print(json.dumps({"ok": False, "error": "query sesi gagal: " + str(e)}))
        raise SystemExit(0)
    try:
        integrity = con.execute("PRAGMA quick_check").fetchone()[0]
    except Exception as e:
        integrity = "error: " + str(e)
    print(json.dumps({"ok": True, "sizes": file_sizes(), "freelist_bytes": freelist_bytes(con), "counts": counts(con), "top_sessions": top, "integrity": integrity}))
    con.close()
    raise SystemExit(0)
confirm = bool(opts.get("confirm"))
threshold = int(opts.get("vacuumThresholdBytes", 10485760))
if not confirm:
    con = sqlite3.connect("file:" + db + "?mode=ro", uri=True, timeout=15)
    print(json.dumps({"ok": True, "dry_run": True, "sizes": file_sizes(), "freelist_bytes": freelist_bytes(con), "counts": counts(con)}))
    con.close()
    raise SystemExit(0)
con = sqlite3.connect(db, timeout=30)
con.execute("PRAGMA busy_timeout=30000")
before_sizes = file_sizes()
before_counts = counts(con)
before_freelist = freelist_bytes(con)
backup_path = None
try:
    backup_dir = os.path.join(os.path.dirname(db) or ".", "backups")
    os.makedirs(backup_dir, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    backup_path = os.path.join(backup_dir, "opencode-backup-" + stamp + ".db")
    dest = sqlite3.connect(backup_path)
    con.backup(dest)
    bcheck = dest.execute("PRAGMA quick_check").fetchone()[0]
    dest.close()
    if bcheck != "ok":
        print(json.dumps({"ok": False, "error": "backup gagal verifikasi quick_check: " + str(bcheck), "backup_path": backup_path}))
        raise SystemExit(0)
except SystemExit:
    raise
except Exception as e:
    print(json.dumps({"ok": False, "error": "backup gagal: " + str(e)}))
    raise SystemExit(0)
cur = con.cursor()
cur.execute("BEGIN IMMEDIATE")
cur.execute("DELETE FROM session_part WHERE message_id IN (SELECT id FROM session_message WHERE " + COMPACT_COND + ") OR session_id NOT IN (SELECT id FROM session_v2) OR message_id NOT IN (SELECT id FROM session_message)")
parts_deleted = cur.rowcount
cur.execute("DELETE FROM session_message WHERE " + COMPACT_COND)
compaction_deleted = cur.rowcount
cur.execute("DELETE FROM session_message WHERE session_id NOT IN (SELECT id FROM session_v2)")
orphan_deleted = cur.rowcount
con.commit()
try:
    crow = con.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
    checkpoint_busy = bool(crow[0]) if crow else False
except Exception:
    checkpoint_busy = True
try:
    integrity = con.execute("PRAGMA integrity_check").fetchone()[0]
except Exception as e:
    integrity = "error: " + str(e)
vacuum_done = False
vacuum_error = None
if freelist_bytes(con) >= threshold:
    try:
        con.execute("VACUUM")
        vacuum_done = True
    except Exception as e:
        vacuum_error = str(e)
print(json.dumps({"ok": True, "dry_run": False, "backup_path": backup_path, "deleted": {"parts": parts_deleted, "compaction": compaction_deleted, "orphan_messages": orphan_deleted}, "counts_before": before_counts, "counts_after": counts(con), "sizes_before": before_sizes, "freelist_before": before_freelist, "sizes_after": file_sizes(), "freelist_after": freelist_bytes(con), "checkpoint_busy": checkpoint_busy, "integrity": integrity, "vacuum_done": vacuum_done, "vacuum_error": vacuum_error}))
con.close()
`

  const defaultOpencodeDbPath = (): string => {
    const dataHome = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), ".local", "share")
    return path.join(dataHome, "opencode", "opencode.db")
  }

  const runStorageScript = (
    mode: "report" | "maintain" | "inspect",
    dbPath: string,
    opts: Record<string, unknown>,
    script: string = STORAGE_PY,
  ): Promise<{ ok: boolean; [k: string]: unknown }> =>
    new Promise((resolve) => {
      if (!fs.existsSync(dbPath)) {
        resolve({ ok: false, error: `file db tidak ditemukan: ${dbPath}` })
        return
      }
      const child = spawn("python3", ["-c", script, mode, dbPath, JSON.stringify(opts)], {
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {}
      }, 180000)
      timer.unref?.()
      child.stdout?.on("data", (d: Buffer) => {
        stdout = (stdout + d.toString()).slice(-2000000)
      })
      child.stderr?.on("data", (d: Buffer) => {
        stderr = (stderr + d.toString()).slice(-4000)
      })
      child.on("error", (err) => {
        clearTimeout(timer)
        resolve({ ok: false, error: `python3 tidak bisa dijalankan: ${err.message}` })
      })
      child.on("close", (code) => {
        clearTimeout(timer)
        const lines = stdout.trim().split("\n").filter(Boolean)
        const last = lines[lines.length - 1]
        if (last) {
          try {
            resolve(JSON.parse(last) as { ok: boolean; [k: string]: unknown })
            return
          } catch {}
        }
        resolve({
          ok: false,
          error: `script storage keluar tanpa JSON (exit ${code})${stderr.trim() ? ` — ${stderr.trim().split("\n").slice(-2).join(" | ").slice(0, 300)}` : ""}`,
        })
      })
    })

  const resolveDbPath = (input: any): string => {
    const raw = typeof input?.dbPath === "string" && input.dbPath.trim() ? input.dbPath.trim() : ""
    return raw ? (path.isAbsolute(raw) ? raw : path.resolve(root, raw)) : defaultOpencodeDbPath()
  }

  const clampNum = (v: unknown, dflt: number, min: number, max: number): number => {
    const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : dflt
    return Math.min(max, Math.max(min, n))
  }

  const storageTool = async (input: any) => {
    const dbPath = resolveDbPath(input)
    const limit = clampNum(input?.limit, 20, 1, 100)
    const warnMB = typeof input?.warnSessionMB === "number" && Number.isFinite(input.warnSessionMB) && input.warnSessionMB > 0 ? input.warnSessionMB : 10
    const r = await runStorageScript("report", dbPath, { limit })
    if (!r.ok) return jsonResult({ ok: false, error: String(r.error ?? "laporan storage gagal"), db_path: dbPath })
    const top = (r.top_sessions as { id: string; title?: string; bytes?: number }[] | undefined) ?? []
    const oversized = top.filter((s) => (s.bytes ?? 0) > warnMB * 1024 * 1024)
    return jsonResult({
      ok: true,
      db_path: dbPath,
      sizes: r.sizes,
      freelist_bytes: r.freelist_bytes,
      counts: r.counts,
      integrity: r.integrity,
      top_sessions: top,
      oversized_sessions: oversized.map((s) => ({ id: s.id, title: s.title ?? "", bytes: s.bytes ?? 0, warn_mb: warnMB })),
    })
  }

  const maintenanceTool = async (input: any) => {
    const dbPath = resolveDbPath(input)
    const vacuumMB =
      typeof input?.vacuumThresholdMB === "number" && Number.isFinite(input.vacuumThresholdMB) && input.vacuumThresholdMB >= 0
        ? input.vacuumThresholdMB
        : 10
    const r = await runStorageScript("maintain", dbPath, {
      confirm: input?.confirm === true,
      vacuumThresholdBytes: Math.round(vacuumMB * 1024 * 1024),
    })
    return jsonResult({ ...r, db_path: dbPath, dry_run: input?.confirm !== true })
  }

  const DB_INSPECT_PY = `
import sqlite3, json, sys, re
db = sys.argv[2]
opts = json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}
limit = int(opts.get("limit", 20))
limit = max(1, min(100, limit))
def clean(v):
    if isinstance(v, bytes):
        return {"$bytes": len(v), "hex_prefix": v[:32].hex()}
    if isinstance(v, str) and len(v) > 500:
        return v[:500] + "...[terpotong]"
    return v
con = sqlite3.connect("file:" + db + "?mode=ro", uri=True, timeout=15)
con.row_factory = sqlite3.Row
try:
    table = opts.get("table")
    query = opts.get("query")
    explain = bool(opts.get("explain"))
    if table:
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", table):
            print(json.dumps({"ok": False, "error": "nama tabel tidak valid"})); raise SystemExit(0)
        quoted = '"' + table.replace('"', '""') + '"'
        schema_row = con.execute("SELECT sql FROM sqlite_master WHERE type IN ('table','view') AND name=?", (table,)).fetchone()
        if not schema_row:
            print(json.dumps({"ok": False, "error": "tabel tidak ditemukan: " + table})); raise SystemExit(0)
        cols = [dict(r) for r in con.execute("PRAGMA table_info(" + quoted + ")")]
        total = con.execute("SELECT count(*) FROM " + quoted).fetchone()[0]
        cur = con.execute("SELECT * FROM " + quoted + " LIMIT ?", (limit,))
        rows = [{k: clean(r[k]) for k in r.keys()} for r in cur.fetchall()]
        print(json.dumps({"ok": True, "table": table, "schema_sql": schema_row[0], "columns": cols, "row_count": total, "rows": rows, "truncated": total > len(rows)}))
    elif query:
        q = str(query).strip()
        if q.endswith(";"):
            q = q[:-1].strip()
        if ";" in q:
            print(json.dumps({"ok": False, "error": "query majemuk (multi-statement) ditolak"})); raise SystemExit(0)
        first = q.split(None, 1)[0].upper() if q else ""
        if first not in ("SELECT", "WITH", "EXPLAIN"):
            print(json.dumps({"ok": False, "error": "hanya SELECT/WITH/EXPLAIN yang boleh (read-only)"})); raise SystemExit(0)
        sql = q
        if explain and not sql.upper().startswith("EXPLAIN"):
            sql = "EXPLAIN QUERY PLAN " + sql
        cur = con.execute(sql)
        fetched = cur.fetchmany(limit + 1)
        truncated = len(fetched) > limit
        rows = [{k: clean(r[k]) for k in r.keys()} for r in fetched[:limit]]
        print(json.dumps({"ok": True, "columns": [d[0] for d in cur.description] if cur.description else [], "rows": rows, "truncated": truncated, "explain": explain}))
    else:
        print(json.dumps({"ok": False, "error": "beri table atau query"}))
except SystemExit:
    raise
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}))
finally:
    con.close()
`

  // Cache katalog signature tool: dihindari discover ulang tiap tugas.
  // Sumbernya parsing registrasi editor.add di repo plugin se-ecosystem;
  // kunci cache = gabungan mtime+ukuran file index.ts tiap plugin.
  let catalogCache: { key: string; catalog: string; plugins: { plugin: string; dir: string; tools: number }[] } | null = null

  const catalogTool = async (input: any) => {
    const defaultDirs = ["/root/builder", "/root/deployer", "/root/reviewer", "/root/memory", "/root/otf", "/root/ollama-nothink", "/root/writer"]
    let dirs: string[]
    if (Array.isArray(input?.catalogDirs) && input.catalogDirs.length) {
      dirs = input.catalogDirs
        .filter((x: unknown): x is string => typeof x === "string" && !!x.trim())
        .map((x: string) => (path.isAbsolute(x) ? x : path.resolve(root, x)))
      if (!dirs.length) return jsonResult({ ok: false, catalog: "", plugins: [], error: "catalogDirs tidak berisi path valid" })
    } else {
      dirs = defaultDirs.filter((d) => fs.existsSync(path.join(d, "src/index.ts")))
    }
    const pluginFilter = typeof input?.plugins === "string" && input.plugins.trim() ? input.plugins.trim().split(",").map((s: string) => s.trim()) : null
    if (pluginFilter) dirs = dirs.filter((d) => pluginFilter.includes(path.basename(d)))
    if (!dirs.length) return jsonResult({ ok: false, catalog: "", plugins: [], error: "tidak ada direktori plugin ditemukan (beri catalogDirs)" })

    const cacheKey = dirs
      .map((d) => {
        try {
          const st = fs.statSync(path.join(d, "src/index.ts"))
          return `${d}:${st.mtimeMs}:${st.size}`
        } catch {
          return `${d}:missing`
        }
      })
      .join("|")
    if (catalogCache && catalogCache.key === cacheKey) {
      return jsonResult({ ok: true, cached: true, catalog: catalogCache.catalog, plugins: catalogCache.plugins })
    }

    const plugins: { plugin: string; dir: string; tools: number }[] = []
    const allLines: string[] = []
    for (const dir of dirs) {
      const pluginName = path.basename(dir)
      let text: string
      try {
        text = fs.readFileSync(path.join(dir, "src/index.ts"), "utf8")
      } catch {
        continue
      }
      const lines: string[] = []
      for (const chunk of text.split("editor.add({").slice(1)) {
        const nameM = chunk.match(/name:\s*"([^"]+)"/)
        if (!nameM) continue
        const descM = chunk.match(/description:\s*\n?\s*"((?:[^"\\]|\\.)*)"/s)
        const desc = descM ? descM[1].replace(/\\"/g, '"').replace(/\s+/g, " ").trim().split(". ")[0].slice(0, 120) : ""
        const propsIdx = chunk.indexOf("properties:")
        let keys: string[] = []
        let required: string[] = []
        if (propsIdx >= 0) {
          const segEndRel = chunk.slice(propsIdx).indexOf("additionalProperties")
          const seg = chunk.slice(propsIdx, segEndRel > 0 ? propsIdx + segEndRel : propsIdx + 3000)
          keys = [...seg.matchAll(/^\s*(\w+):\s*\{/gm)].map((m) => m[1]).filter((k) => k !== "type" && k !== "properties")
          const reqM = seg.match(/required:\s*\[([^\]]*)\]/)
          if (reqM) required = [...reqM[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
        }
        const sig = `{${keys.join(", ")}${required.length ? `} required:[${required.join(",")}]` : "}"}`
        lines.push(`${pluginName}.${nameM[1]} ${sig} — ${desc}`)
        if (lines.length >= 60) break
      }
      if (lines.length) {
        plugins.push({ plugin: pluginName, dir, tools: lines.length })
        allLines.push(`## ${pluginName}`, ...lines)
      }
    }
    let catalog = allLines.join("\n")
    if (catalog.length > 12000) catalog = catalog.slice(0, 12000) + "\n…[katalog terpotong di 12000 karakter; pakai filter plugins untuk satu plugin]"
    catalog += "\nCatatan hitung: jumlah tools per plugin di atas berasal dari registrasi editor.add di source (termasuk tool yang ter-gate per grup); reviewer_schema_audit menghitung tools live terdaftar — angka bisa berbeda tanpa ada drift."
    catalogCache = { key: cacheKey, catalog, plugins }
    return jsonResult({ ok: true, cached: false, catalog, plugins })
  }

  const dbInspectTool = async (input: any) => {
    const dbPath = resolveDbPath(input)
    const r = await runStorageScript(
      "inspect",
      dbPath,
      {
        table: typeof input?.table === "string" ? input.table.trim() : undefined,
        query: typeof input?.query === "string" ? input.query : undefined,
        explain: input?.explain === true,
        limit: clampNum(input?.limit, 20, 1, 100),
      },
      DB_INSPECT_PY,
    )
    return jsonResult({ ...r, db_path: dbPath })
  }

  const record = async (input: any) => {
    const key = str(input?.key).toLowerCase()
    const content = typeof input?.content === "string" ? input.content.trim() : ""
    if (!/^[a-z0-9][a-z0-9-_:.]{0,79}$/.test(key)) {
      return jsonResult({ ok: false, key, total: 0, error: "key harus slug 1-80 karakter [a-z0-9-_:.] (huruf kecil)" })
    }
    if (!content || content.length < 10) {
      return jsonResult({ ok: false, key, total: 0, error: "content terlalu pendek (minimal 10 karakter) — memori harus pengetahuan, bukan catatan satu kata" })
    }
    if (content.length > 2000) {
      return jsonResult({ ok: false, key, total: 0, error: "content terlalu panjang (maks. 2000 karakter) — ringkas jadi pengetahuan atomik, simpan sisanya di docs proyek" })
    }
    const secretType = looksLikeSecret(content)
    if (secretType) {
      return jsonResult({ ok: false, key, total: 0, error: `konten terlihat mengandung kredensial (tipe: ${secretType}) — tidak disimpan` })
    }
    const scope = parseScope(input, ["project", "global"], "project")
    if (!scope) {
      return jsonResult({ ok: false, key, total: 0, error: 'scope harus "project" atau "global"' })
    }
    const now = new Date().toISOString()
    const entries = loadEntriesFor(root, scope)
    const existing = entries.find((e) => e.key === key)
    const sources: string[] = [
      ...new Set(
        (Array.isArray(input?.sources) ? (input.sources as unknown[]) : [])
          .map((s) => str(s).replace(/\\/g, "/").replace(/^\.\//, ""))
          .filter((s) => s && s.length <= 300),
      ),
    ].slice(0, 20)
    const tags = strList(input?.tags, 10, 40).map((t) => t.toLowerCase())
    // Idempoten anti-loop: konten+tags+sources identik dengan entri yang
    // ada -> no-op tanpa menulis ulang (updatedAt tidak bergerak, file
    // tidak berubah). Model tidak bisa terjebak record->recall->record
    // yang sama berulang kali membakar write yang sama.
    if (
      existing &&
      (existing.content_hash ?? contentHashOf(existing.content)) === contentHashOf(content) &&
      JSON.stringify(tags) === JSON.stringify(existing.tags ?? []) &&
      JSON.stringify(sources) === JSON.stringify(existing.sources ?? [])
    ) {
      return jsonResult({ ok: true, key, scope, replaced: false, unchanged: true, total: entries.length })
    }
    const entry: MemoryEntry = {
      key,
      content,
      tags,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      uses: existing?.uses ?? 0,
      lastUsedAt: existing?.lastUsedAt,
      content_hash: contentHashOf(content),
      ...(sources.length ? { sources, source_hashes: hashSourceFiles(root, sources) } : {}),
    }
    const next = existing ? entries.map((e) => (e.key === key ? entry : e)) : [...entries, entry]
    try {
      saveEntriesFor(root, scope, next)
    } catch (err) {
      return jsonResult({ ok: false, key, total: entries.length, error: `gagal menyimpan memori: ${(err as Error).message}` })
    }
    return jsonResult({ ok: true, key, scope, replaced: !!existing, total: next.length })
  }

  const recall = async (input: any, ctx: any) => {
    const query = str(input?.query)
    if (!query) return jsonResult({ ok: false, results: [], total: 0, error: "query kosong" })
    const scopeRaw = str(input?.scope)
    if (scopeRaw && scopeRaw !== "project" && scopeRaw !== "global" && scopeRaw !== "all") {
      return jsonResult({ ok: false, results: [], total: 0, error: 'scope harus "project", "global", atau "all"' })
    }
    const scopes: MemoryScope[] = scopeRaw === "project" ? ["project"] : scopeRaw === "global" ? ["global"] : ["project", "global"]
    const limit = typeof input?.limit === "number" && Number.isFinite(input.limit) ? Math.min(10, Math.max(1, Math.round(input.limit))) : 5
    const merged = mergedEntries(root, scopes)
    const scored = recallEntries(merged.map((m) => m.entry), query, limit)
    const now = new Date().toISOString()
    if (scored.length) {
      const scopeByKey = new Map(merged.map((m) => [m.entry.key, m.scope]))
      for (const scope of scopes) {
        const list = loadEntriesFor(root, scope)
        const usedHere = scored.filter((s) => scopeByKey.get(s.entry.key) === scope)
        if (!usedHere.length) continue
        const usedKeys = new Set(usedHere.map((s) => s.entry.key))
        try {
          saveEntriesFor(
            root,
            scope,
            list.map((e) => (usedKeys.has(e.key) ? { ...e, uses: e.uses + 1, lastUsedAt: now } : e)),
          )
        } catch {}
      }
    }
    void ctx
    return jsonResult({
      ok: true,
      total: merged.length,
      results: scored.map((s) => {
        const stale = staleSourcesFor(s.entry, root)
        return {
          key: s.entry.key,
          scope: merged.find((m) => m.entry.key === s.entry.key)?.scope ?? "project",
          tags: s.entry.tags,
          ...(s.entry.sources?.length ? { sources: s.entry.sources } : {}),
          ...(stale.length ? { stale_sources: stale } : {}),
          score: s.score,
          updated_at: s.entry.updatedAt,
          content: truncate(s.entry.content, 400),
        }
      }),
    })
  }

  const handoff = async (input: any) => {
    const goal = str(input?.goal)
    if (!goal || goal.length < 10) {
      return jsonResult({ ok: false, saved_at: "", error: "goal wajib dan minimal 10 karakter" })
    }
    const data: Handoff = {
      goal,
      done: strList(input?.done),
      decisions: strList(input?.decisions),
      files: strList(input?.files, 50, 300),
      next: strList(input?.next),
      pitfalls: strList(input?.pitfalls),
      savedAt: new Date().toISOString(),
    }
    // Validasi kelengkapan di sumber (sekali jalan, tanpa retry): handoff
    // tanpa done/decisions/next adalah penyebab utama handoff tak berguna
    // yang baru terdeteksi sesudahnya oleh doctor (REV-DOC-009). Satu item
    // pun cukup untuk tiap bagian; pesan error menyebut yang kosong.
    const missingHandoff = (["done", "decisions", "next"] as const).filter((f) => data[f].length === 0)
    if (missingHandoff.length) {
      return jsonResult({
        ok: false,
        saved_at: "",
        error: `handoff tidak lengkap — bagian wajib yang kosong: ${missingHandoff.join(", ")}. Isi satu item pun cukup (mis. next: "tidak ada — selesai"), lalu tulis ulang sekali.`,
      })
    }
    const secretType = looksLikeSecret(
      [data.goal, ...data.done, ...data.decisions, ...data.files, ...data.next, ...data.pitfalls].join("\n"),
    )
    if (secretType) {
      return jsonResult({
        ok: false,
        saved_at: "",
        error: `handoff terlihat mengandung kredensial (tipe: ${secretType}) — tidak disimpan`,
      })
    }
    try {
      saveHandoff(root, data)
    } catch (err) {
      return jsonResult({ ok: false, saved_at: "", error: `gagal menyimpan handoff: ${(err as Error).message}` })
    }
    return jsonResult({
      ok: true,
      saved_at: data.savedAt,
      counts: {
        done: data.done.length,
        decisions: data.decisions.length,
        files: data.files.length,
        next: data.next.length,
        pitfalls: data.pitfalls.length,
      },
    })
  }

  const contextPack = async (input: any) => {
    const handoffData = loadHandoff(root)
    const query = str(input?.query) || handoffData?.goal || ""
    const merged = mergedEntries(root, ["project", "global"])
    const recalled = query ? recallEntries(merged.map((m) => m.entry), query, 5) : []
    const pack: Record<string, unknown> = {
      ...(handoffData
        ? {
            handoff: {
              goal: handoffData.goal,
              done: handoffData.done,
              decisions: handoffData.decisions,
              next: handoffData.next,
              pitfalls: handoffData.pitfalls,
              files: handoffData.files,
              saved_at: handoffData.savedAt,
            },
          }
        : {}),
      memories: recalled.map((s) => ({
        key: s.entry.key,
        scope: merged.find((m) => m.entry.key === s.entry.key)?.scope ?? "project",
        tags: s.entry.tags,
        content: truncate(s.entry.content, 400),
      })),
    }
    const packed = JSON.stringify(pack)
    return jsonResult({
      ok: true,
      has_handoff: !!handoffData,
      memories: recalled.length,
      pack,
      estimated_tokens: estimateTokens(packed),
    })
  }

  const budget = async (input: any, ctx: any) => {
    void input
    const sessionID = String(ctx?.sessionID ?? "")
    const est = state.budgetBySession.get(sessionID)
    if (!est) {
      return jsonResult({
        ok: false,
        estimated_tokens: 0,
        messages: 0,
        budget_tokens: options.budgetTokens,
        over_budget: false,
        error: "belum ada estimasi konteks untuk sesi ini (hook context belum tercatat)",
      })
    }
    return jsonResult({
      ok: true,
      estimated_tokens: est.tokens,
      chars: est.chars,
      messages: est.messages,
      budget_tokens: options.budgetTokens,
      over_budget: est.tokens > options.budgetTokens,
      measured_at: est.at,
      breakdown: est.breakdown ?? null,
    })
  }

  const prune = async (input: any) => {
    const maxAgeDays =
      typeof input?.maxAgeDays === "number" && Number.isFinite(input.maxAgeDays) && input.maxAgeDays >= 0
        ? Math.round(input.maxAgeDays)
        : 90
    const confirm = input?.confirm === true
    const mode = str(input?.mode)
    const scopeRaw = str(input?.scope)
    if (scopeRaw && scopeRaw !== "project" && scopeRaw !== "global" && scopeRaw !== "all") {
      return jsonResult({ ok: false, total: 0, candidates: [], removed: 0, error: 'scope harus "project", "global", atau "all"' })
    }
    const scopes: MemoryScope[] = scopeRaw === "global" ? ["global"] : scopeRaw === "all" ? ["project", "global"] : ["project"]

    // Mode consolidate (DREAM berbasis aturan): usulan merge entri
    // tumpang-tindih ke satu kanonis. Tanpa confirm hanya laporan;
    // tanpa mode ini perilaku prune lama (stale + duplikat persis).
    if (mode === "consolidate") {
      const proposalsAll: Array<Record<string, unknown>> = []
      let totalBefore = 0
      for (const scope of scopes) {
        const entries = loadEntriesFor(root, scope)
        totalBefore += entries.length
        for (const p of proposeConsolidations(entries)) {
          proposalsAll.push({ ...p, scope, reason: `DREAM: ${p.merge.length} entri tumpang-tindih (token bersama: ${p.sharedTokens.join(", ")})` })
        }
      }
      if (!confirm) {
        return jsonResult({ ok: true, mode: "consolidate", total: totalBefore, proposals: proposalsAll, merged: 0 })
      }
      let mergedCount = 0
      let remainingTotal = 0
      const errors: string[] = []
      for (const scope of scopes) {
        let current = loadEntriesFor(root, scope)
        const mine = proposalsAll.filter((p) => p.scope === scope)
        try {
          for (const p of mine) {
            const before = current.length
            current = applyConsolidation(current, p as never)
            if (current.length < before) mergedCount += before - current.length
          }
          saveEntriesFor(root, scope, current)
          remainingTotal += current.length
        } catch (err) {
          remainingTotal += current.length
          errors.push(`${scope}: ${(err as Error).message}`)
        }
      }
      if (errors.length) {
        return jsonResult({ ok: false, partial: true, mode: "consolidate", total: remainingTotal, proposals: proposalsAll, merged: mergedCount, error: `consolidate sebagian gagal: ${errors.join("; ")}` })
      }
      return jsonResult({ ok: true, mode: "consolidate", total: remainingTotal, proposals: proposalsAll, merged: mergedCount })
    }
    const cutoff = Date.now() - maxAgeDays * 86400000
    const candidates: { key: string; scope: MemoryScope; reason: string; updated_at: string }[] = []
    const keysByScope = new Map<MemoryScope, Set<string>>()
    let totalBefore = 0
    for (const scope of scopes) {
      const entries = loadEntriesFor(root, scope)
      totalBefore += entries.length
      const keys = new Set<string>()
      keysByScope.set(scope, keys)
      for (const e of entries) {
        const stamp = Date.parse(e.lastUsedAt ?? e.updatedAt ?? e.createdAt)
        if (Number.isFinite(stamp) && stamp < cutoff) {
          candidates.push({ key: e.key, scope, reason: `tidak dipakai/diperbarui >${maxAgeDays} hari`, updated_at: e.updatedAt })
          keys.add(e.key)
        }
      }
      const byHash = new Map<string, MemoryEntry[]>()
      for (const e of entries) {
        const h = e.content_hash ?? contentHashOf(e.content)
        if (!byHash.has(h)) byHash.set(h, [])
        byHash.get(h)!.push(e)
      }
      for (const group of byHash.values()) {
        if (group.length < 2) continue
        const sorted = [...group].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        const [keep, ...dupes] = sorted
        for (const dup of dupes) {
          if (keys.has(dup.key)) continue
          candidates.push({ key: dup.key, scope, reason: `konten duplikat dari ${keep.key}`, updated_at: dup.updatedAt })
          keys.add(dup.key)
        }
      }
    }
    if (!confirm) {
      return jsonResult({ ok: true, total: totalBefore, candidates, removed: 0 })
    }
    let removed = 0
    let remainingTotal = 0
    const errors: string[] = []
    for (const scope of scopes) {
      const keys = keysByScope.get(scope)!
      const current = loadEntriesFor(root, scope)
      const remaining = current.filter((e) => !keys.has(e.key))
      try {
        saveEntriesFor(root, scope, remaining)
        removed += keys.size
        remainingTotal += remaining.length
      } catch (err) {
        remainingTotal += current.length
        errors.push(`${scope}: ${(err as Error).message}`)
      }
    }
    if (errors.length) {
      return jsonResult({ ok: false, partial: true, total: remainingTotal, candidates, removed, error: `prune sebagian gagal: ${errors.join("; ")}` })
    }
    return jsonResult({ ok: true, total: remainingTotal, candidates, removed })
  }

  const blocksTool = async () => {
    const text = buildMemoryBlocksText(root)
    return jsonResult({ ok: true, blocks_enabled: options.blocks, text: text || "", chars: text.length })
  }

  // Health bank sekali-scan, read-only, bounded: duplikat persis,
  // key kontradiktif, baris korup, sumber basi (scope proyek), dan
  // kelengkapan handoff. Satu panggilan = satu laporan selesai;
  // tidak ada write/retry/loop — perbaikan lewat record/prune biasa.
  const health = async (input: any) => {
    void input
    const issues: string[] = []
    const banks: Array<Record<string, unknown>> = []
    for (const scope of ["project", "global"] as MemoryScope[]) {
      const entries = loadEntriesFor(root, scope)
      let corrupt = 0
      let truncated = false
      try {
        const text = fs.readFileSync(path.join(storeDirFor(root, scope), "memories.jsonl"), "utf8")
        truncated = text.length > 8_000_000
        const scan = truncated ? text.slice(0, 8_000_000) : text
        for (const line of scan.split("\n")) {
          const t = line.trim()
          if (!t) continue
          try {
            const p = JSON.parse(t)
            if (!p || typeof p.key !== "string" || typeof p.content !== "string") corrupt++
          } catch {
            corrupt++
          }
        }
      } catch {}
      const byHash = new Map<string, Set<string>>()
      const byKey = new Map<string, Set<string>>()
      for (const e of entries) {
        const h = e.content_hash ?? contentHashOf(e.content)
        const hs = byHash.get(h) ?? new Set<string>()
        hs.add(e.key)
        byHash.set(h, hs)
        const ks = byKey.get(e.key) ?? new Set<string>()
        ks.add(h)
        byKey.set(e.key, ks)
      }
      const duplicateGroups = [...byHash.values()].filter((s) => s.size > 1).length
      const contradictoryKeys = [...byKey.values()].filter((s) => s.size > 1).length
      const redundantLines = entries.length - byKey.size
      const staleEntries = scope === "project" ? entries.filter((e) => (e.sources?.length ?? 0) > 0 && staleSourcesFor(e, root).length > 0).length : 0
      banks.push({ scope, entries: entries.length, corrupt_lines: corrupt, duplicate_groups: duplicateGroups, contradictory_keys: contradictoryKeys, redundant_lines: redundantLines, stale_entries: staleEntries, truncated })
      if (corrupt > 0) issues.push(`${scope}: ${corrupt} baris korup di memories.jsonl`)
      if (duplicateGroups > 0) issues.push(`${scope}: ${duplicateGroups} kelompok konten duplikat persis lintas key (prune untuk dedupe)`)
      if (contradictoryKeys > 0) issues.push(`${scope}: ${contradictoryKeys} key berkonten berbeda (kontradiktif — tulis ulang lewat record)`)
      if (staleEntries > 0) issues.push(`${scope}: ${staleEntries} entri bersumber basi (file sumber berubah sejak direkam)`)
    }
    const handoffData = loadHandoff(root)
    const handoffMissing = handoffData
      ? (["done", "decisions", "next"] as const).filter((f) => !Array.isArray(handoffData[f]) || handoffData[f].length === 0)
      : []
    if (handoffData && handoffMissing.length) issues.push(`handoff.json tanpa bagian wajib: ${handoffMissing.join(", ")}`)
    return jsonResult({
      ok: issues.length === 0,
      banks,
      handoff: { present: !!handoffData, missing: handoffMissing },
      issues,
    })
  }

  return { record, recall, handoff, context: contextPack, budget, prune, health, storage: storageTool, maintenance: maintenanceTool, dbInspect: dbInspectTool, catalog: catalogTool, blocks: blocksTool }
}

export default Plugin.define({
  id: "memory",
  async setup(ctx) {
    const options = resolveOptions(ctx.options as Record<string, unknown> | undefined)
    const loc = ctx.location as any
    const root: string = loc?.project?.canonical ?? loc?.directory ?? process.cwd()
    const state: State = {
      root: String(root),
      options,
      activeSessions: new Map(),
      budgetBySession: new Map(),
      budgetCacheBySession: new Map(),
      compactRequestedAt: new Map(),
      recalledSessions: new Set(),
      sizeWarnedSessions: new Set(),
      pinnedFirstUser: new Map(),
      storage: (ctx as any).storage,
    }

    if (!options.enabled) {
      console.log("[memory] nonaktif")
      return
    }
    console.log(
      `[memory] aktif (root=${state.root}, forceOn=${options.forceOn}, budgetTokens=${options.budgetTokens}, autoCompact=${options.autoCompact}, tools tersembunyi sampai niat memori terdeteksi)`,
    )

    const tools = buildTools(state)

    const capSessionMap = (map: Map<string, unknown> | Set<string>, max = 500) => {
      while (map.size > max) {
        const oldest = map.keys().next().value
        if (oldest === undefined) break
        map.delete(oldest)
      }
    }
    const setActive = async (sessionID: string, value: boolean) => {
      state.activeSessions.set(sessionID, value)
      capSessionMap(state.activeSessions)
      try {
        await state.storage?.set?.(`active:${sessionID}`, value)
      } catch {}
    }
    const isActive = async (sessionID: string): Promise<boolean> => {
      if (options.forceOn) return true
      const local = state.activeSessions.get(sessionID)
      if (local !== undefined) return local
      try {
        const stored = await state.storage?.get?.(`active:${sessionID}`)
        if (stored === true) {
          state.activeSessions.set(sessionID, true)
          return true
        }
      } catch {}
      return false
    }

    // Hook context: ukur konteks untuk memory_budget, aktifkan mode
    // memori saat niat terdeteksi, dan sembunyikan tool memory_*
    // dari request di luar mode itu (nol beban skema).
    try {
      if (typeof ctx.session?.hook === "function") {
        await ctx.session.hook("context", async (event: any) => {
          const sessionID = String(event.sessionID ?? "")
          // Auto-prune ringkasan compaction panjang: detail awetnya
          // sudah hidup di memory (handoff + recall), summary di
          // request cukup versi tipisnya. DB sesi tidak disentuh.
          if (options.pruneSummary) {
            try {
              pruneCompactionSummaries(event.messages)
            } catch {}
          }

          // Pin pesan user pertama: ditangkap sebelum compaction (messages
          // masih memuatnya), lalu disuntik ulang verbatim ke system setelah
          // jejak ringkasan compaction terdeteksi — retensi deterministik
          // yang tidak bergantung ingatan summarizer.
          if (options.pinFirstUser && sessionID) {
            try {
              if (!state.pinnedFirstUser.has(sessionID)) {
                const first = extractFirstUserText(event.messages)
                if (first) {
                  state.pinnedFirstUser.set(sessionID, first)
                  capSessionMap(state.pinnedFirstUser as Map<string, unknown>)
                }
              }
              const pin = state.pinnedFirstUser.get(sessionID)
              if (pin && Array.isArray(event.system) && hasCompactionSummary(event.messages)) {
                const head = pin.slice(0, 60)
                const already = event.system.some(
                  (s: any) => typeof s?.text === "string" && (s.text.includes(PIN_MARKER) || s.text.includes(head)),
                )
                if (!already) {
                  event.system.push({
                    type: "text",
                    text: `${PIN_MARKER} Instruksi pertama pengguna sesi ini (verbatim, dipertahankan lintas compaction):\n${pin}`,
                  })
                }
              }
            } catch {}
          }

          // Auto-recall awal sesi: suntikkan handoff + memori relevan
          // sekali per sesi (diulang setelah compaction mengosongkan sesi).
          // Sesi ditandai hanya setelah suntikan berhasil (atau memang kosong).
          if (options.autoRecall && sessionID && !state.recalledSessions.has(sessionID)) {
            try {
              const query = extractLatestUserText(event.messages)
              const text = buildAutoRecallText(state.root, query, options.blocks)
              if (!text) {
                state.recalledSessions.add(sessionID)
                capSessionMap(state.recalledSessions)
              } else if (Array.isArray(event.system)) {
                event.system.push({ type: "text", text })
                state.recalledSessions.add(sessionID)
                capSessionMap(state.recalledSessions)
              }
            } catch {}
          }

          let active = await isActive(sessionID)
          if (!active) {
            const text = extractLatestUserText(event.messages)
            if (text && detectMemoryIntent(text)) {
              active = true
              await setActive(sessionID, true)
            }
          }
          if (!active && event.tools && typeof event.tools === "object") {
            for (const key of Object.keys(event.tools)) {
              if (key.startsWith("memory_")) delete event.tools[key]
            }
          }

          // Ukur konteks SETELAH auto-recall + pruning tool, termasuk
          // system prompt dan skema tool yang benar-benar terkirim —
          // messages saja meremehkan biaya tetap request secara sistematis.
          try {
            // Cache pengukuran per sesi: sidik jari struktural dibandingkan
            // dulu — hit memakai token/chars tersimpan tanpa JSON.stringify
            // seluruh konteks + regex estimasi ulang (skema tool besar).
            const sig = budgetSignature(event.messages ?? [], event.system ?? [], event.tools ?? {})
            const cached = sessionID ? state.budgetCacheBySession.get(sessionID) : undefined
            let tokens: number
            let chars: number
            let breakdown: BudgetBreakdown | undefined
            if (cached && cached.sig === sig) {
              tokens = cached.tokens
              chars = cached.chars
              breakdown = cached.breakdown
            } else {
              const serialized = JSON.stringify({
                messages: event.messages ?? [],
                system: event.system ?? [],
                tools: event.tools ?? {},
              })
              // Divisor 3 untuk konteks ter-serialized (campuran JSON/kode
              // terukur 2.0-3.5 char/token di DB sesi nyata; prosa polos
              // tetap ~3.8 sehingga jalur pack di bawah tetap default 4).
              tokens = estimateTokens(serialized, 3)
              chars = serialized.length
              // Breakdown per sumber dari pengukuran yang sama: jumlah
              // chars per bagian ≈ total (selisih hanya overhead kunci
              // JSON di objek pembungkus). Token per bagian memakai
              // estimator yang sama, jadi jumlahnya konsisten.
              const partOf = (v: unknown): BudgetPart => {
                const s = JSON.stringify(v)
                return { chars: s.length, tokens: estimateTokens(s, 3) }
              }
              breakdown = {
                messages: partOf(event.messages ?? []),
                system: partOf(event.system ?? []),
                tools: partOf(event.tools ?? {}),
              }
              if (sessionID) {
                state.budgetCacheBySession.set(sessionID, { sig, tokens, chars, breakdown })
                capSessionMap(state.budgetCacheBySession)
              }
            }
            state.budgetBySession.set(sessionID, {
              tokens,
              chars,
              messages: Array.isArray(event.messages) ? event.messages.length : 0,
              at: new Date().toISOString(),
              breakdown,
            })
            capSessionMap(state.budgetBySession)
            // Peringatan dini ukuran sesi: sekali per sesi saat estimasi
            // melewati ambang sizeWarnPct dari budget — sebelum compaction
            // gagal, bukan sesudahnya. Direset oleh hook compaction.
            if (
              options.sizeWarnPct > 0 &&
              sessionID &&
              tokens >= (options.budgetTokens * options.sizeWarnPct) / 100 &&
              !state.sizeWarnedSessions.has(sessionID)
            ) {
              state.sizeWarnedSessions.add(sessionID)
              capSessionMap(state.sizeWarnedSessions)
              if (Array.isArray(event.system)) {
                const pct = Math.round((tokens / Math.max(1, options.budgetTokens)) * 100)
                event.system.push({
                  type: "text",
                  text: `[memory] Peringatan ukuran sesi: konteks terestimasi ${tokens} token (${pct}% dari budget ${options.budgetTokens}). Segera tulis memory_handoff, lalu pertimbangkan compaction manual atau sesi baru sebelum histori menumpuk.`,
                })
              }
            }
            if (options.autoCompact && tokens > options.budgetTokens) {
              const last = state.compactRequestedAt.get(sessionID) ?? 0
              if (Date.now() - last > 60000) {
                state.compactRequestedAt.set(sessionID, Date.now())
                capSessionMap(state.compactRequestedAt)
                void ctx.session
                  .compact?.({ sessionID })
                  ?.catch?.(() => {})
              }
            }
          } catch {}
        })
      }
    } catch (err) {
      console.error("[memory] pendaftaran hook context dilewati:", err)
    }

    // Compaction mengosongkan konteks sesi — izinkan auto-recall menyuntik ulang.
    try {
      if (typeof ctx.session?.hook === "function") {
        await ctx.session.hook("compaction", async (event: any) => {
          if (options.compactPreserve) {
            try {
              augmentCompactionSystem(event)
            } catch {}
          }
          state.recalledSessions.delete(String(event.sessionID ?? ""))
          state.sizeWarnedSessions.delete(String(event.sessionID ?? ""))
          state.budgetCacheBySession.delete(String(event.sessionID ?? ""))
        })
      }
    } catch {}

    try {
      if (typeof ctx.command?.transform === "function") {
        await ctx.command.transform((editor: any) => {
          editor.add({
            name: "memory-on",
            description: "Aktifkan mode memori untuk sesi ini (tool memory_* muncul pada request berikutnya)",
            execute: async ({ sessionID, prompt, delivery }: any) => {
              await setActive(String(sessionID), true)
              await ctx.session.prompt({
                ...prompt,
                sessionID,
                text: `Mode memori aktif untuk sesi ini. Pakai tool memory_* (record, recall, handoff, context, budget, prune) untuk ingatan proyek yang hemat token.\n${prompt?.text ?? ""}`,
                delivery,
              })
            },
          })
          editor.add({
            name: "memory-off",
            description: "Nonaktifkan mode memori untuk sesi ini (tool memory_* disembunyikan lagi)",
            execute: async ({ sessionID, prompt, delivery }: any) => {
              await setActive(String(sessionID), false)
              await ctx.session.prompt({
                ...prompt,
                sessionID,
                text: `Mode memori nonaktif untuk sesi ini. Jangan pakai tool memory_*.\n${prompt?.text ?? ""}`,
                delivery,
              })
            },
          })
        })
      }
    } catch (err) {
      console.error("[memory] pendaftaran command dilewati:", err)
    }

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "memory",
        description:
          "Memory tools for token-efficient agents: selective project memory (record/recall), session handoffs, compact context packs, context budget estimates, and pruning",
      })
      editor.add({
        name: "record",
        description:
          "Save one atomic piece of durable project knowledge under a slug key (decision, convention, gotcha). Secrets-looking content is rejected.",
        input: {
          type: "object",
          properties: {
            key: { type: "string", description: "Slug key, e.g. deploy-flow or db-choice" },
            content: { type: "string", description: "The knowledge, max 2000 chars" },
            tags: { type: "array", items: { type: "string" } },
            scope: { type: "string", enum: ["project", "global"], description: "project (default, in this repo) or global (shared across projects)" },
            sources: { type: "array", items: { type: "string" }, description: "Project-relative source files this knowledge depends on; SHA-256 recorded now and stale_sources flagged on recall when they change" },
          },
          required: ["key", "content"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            key: { type: "string" },
            scope: { type: "string" },
            replaced: { type: "boolean" },
            total: { type: "number" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "memory", codemode: true },
        execute: tools.record,
      })
      editor.add({
        name: "recall",
        description:
          "Recall the most relevant stored memories for a query (keyword-scored snippets only, never the whole bank). Returned entries are marked used.",
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "What you need to know for the current task" },
            limit: { type: "integer", minimum: 1, maximum: 10 },
            scope: { type: "string", enum: ["project", "global", "all"], description: "Which banks to search (default all; project entries win key ties)" },
          },
          required: ["query"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            total: { type: "number" },
            results: { type: "array", items: { type: "object", additionalProperties: true } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "memory", codemode: true },
        execute: tools.recall,
      })
      editor.add({
        name: "handoff",
        description:
          "Save a structured session handoff: goal, done, decisions with reasons, touched files, next steps, and pitfalls — for the next session to resume from.",
        input: {
          type: "object",
          properties: {
            goal: { type: "string" },
            done: { type: "array", items: { type: "string" } },
            decisions: { type: "array", items: { type: "string" } },
            files: { type: "array", items: { type: "string" } },
            next: { type: "array", items: { type: "string" } },
            pitfalls: { type: "array", items: { type: "string" } },
          },
          required: ["goal"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            saved_at: { type: "string" },
            counts: { type: "object", additionalProperties: true },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "memory", codemode: true },
        execute: tools.handoff,
      })
      editor.add({
        name: "context",
        description:
          "Build a compact context pack: the latest handoff plus the memories most relevant to a query (or the handoff goal) — the cheap substitute for rereading project history.",
        input: {
          type: "object",
          properties: { query: { type: "string", description: "Optional task query (defaults to the handoff goal)" } },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            has_handoff: { type: "boolean" },
            memories: { type: "number" },
            pack: { type: "object", additionalProperties: true },
            estimated_tokens: { type: "number" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "memory", codemode: true },
        execute: tools.context,
      })
      editor.add({
        name: "budget",
        description:
          "Report the estimated context size of this session (measured by the context hook) against the configured budgetTokens option.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            estimated_tokens: { type: "number" },
            chars: { type: "number" },
            messages: { type: "number" },
            budget_tokens: { type: "number" },
            over_budget: { type: "boolean" },
            measured_at: { type: "string" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "memory", codemode: true },
        execute: tools.budget,
      })
      editor.add({
        name: "prune",
        description:
          "List stale (older than maxAgeDays since last use/update) and duplicate-content memories; with confirm:true, delete exactly those candidates. With mode:'consolidate', instead proposes deterministic merges of strongly overlapping entries (shared key/tag tokens) into one canonical entry carrying provenance; confirm:true applies them.",
        input: {
          type: "object",
          properties: {
            maxAgeDays: { type: "integer", minimum: 0, description: "Staleness threshold in days (default 90)" },
            confirm: { type: "boolean", description: "Actually delete/merge the candidates (default false: report only)" },
            scope: { type: "string", enum: ["project", "global", "all"], description: "Which banks to prune (default project)" },
            mode: { type: "string", enum: ["consolidate"], description: "Optional consolidation (DREAM) mode instead of stale/duplicate deletion" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            total: { type: "number" },
            candidates: { type: "array", items: { type: "object", additionalProperties: true } },
            removed: { type: "number" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "memory", codemode: true },
        execute: tools.prune,
      })
      editor.add({
        name: "blocks",
        description:
          "Render named memory blocks (entries tagged block:<name>, e.g. block:persona) within a fixed character budget, the same rendering auto-recall injects when the blocks option is on. Read-only; with blocks off it still renders so you can preview.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "memory", codemode: true },
        execute: tools.blocks,
      })
      editor.add({
        name: "health",
        description:
          "One-shot read-only health report for the memory banks (project + global): entry counts, corrupt JSONL lines, exact-duplicate content groups, contradictory duplicate keys, stale-source entries (project scope), and handoff completeness. Bounded single pass, writes nothing, retries nothing — fixes go through the normal record/prune tools afterwards.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            banks: { type: "array", items: { type: "object", additionalProperties: true } },
            handoff: { type: "object", additionalProperties: true },
            issues: { type: "array", items: { type: "string" } },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "memory", codemode: true },
        execute: tools.health,
      })
      editor.add({
        name: "storage",
        description:
          "Read-only report of the OpenCode session database: file/WAL sizes, freelist bytes, row counts, compaction rows by status per top sessions, orphan counts, and sessions over a size threshold. Aggregation is done server-side in one call.",
        input: {
          type: "object",
          properties: {
            dbPath: { type: "string", description: "Database path (default: ~/.local/share/opencode/opencode.db)" },
            limit: { type: "integer", minimum: 1, maximum: 100, description: "Top sessions to list (default 20)" },
            warnSessionMB: { type: "number", description: "Flag sessions larger than this as oversized (default 10)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            db_path: { type: "string" },
            sizes: { type: "object", additionalProperties: true },
            freelist_bytes: { type: "number" },
            counts: { type: "object", additionalProperties: true },
            integrity: { type: "string" },
            top_sessions: { type: "array", items: { type: "object", additionalProperties: true } },
            oversized_sessions: { type: "array", items: { type: "object", additionalProperties: true } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "memory", codemode: true },
        execute: tools.storage,
      })
      editor.add({
        name: "maintenance",
        description:
          "Safe one-call database housekeeping (dry-run by default): reports orphan rows and superseded/failed compaction rows; with confirm:true it backs up the DB first, deletes those rows (keeping the latest completed compaction per session), checkpoints the WAL, vacuums when freelist exceeds the threshold, and verifies integrity. Returns before/after sizes and deleted counts.",
        input: {
          type: "object",
          properties: {
            confirm: { type: "boolean", description: "Actually delete + checkpoint/vacuum (default false: report only)" },
            vacuumThresholdMB: { type: "number", minimum: 0, description: "Vacuum when freelist reaches this many MB (default 10)" },
            dbPath: { type: "string", description: "Database path (default: ~/.local/share/opencode/opencode.db)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            dry_run: { type: "boolean" },
            db_path: { type: "string" },
            backup_path: { type: "string" },
            deleted: { type: "object", additionalProperties: true },
            counts_before: { type: "object", additionalProperties: true },
            counts_after: { type: "object", additionalProperties: true },
            sizes_before: { type: "object", additionalProperties: true },
            sizes_after: { type: "object", additionalProperties: true },
            freelist_before: { type: "number" },
            freelist_after: { type: "number" },
            checkpoint_busy: { type: "boolean" },
            integrity: { type: "string" },
            vacuum_done: { type: "boolean" },
            vacuum_error: { type: "string" },
            counts: { type: "object", additionalProperties: true },
            sizes: { type: "object", additionalProperties: true },
            freelist_bytes: { type: "number" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "memory", codemode: true },
        execute: tools.maintenance,
      })
      editor.add({
        name: "db_inspect",
        description:
          "Read-only SQLite inspection (URI mode=ro, never writes): inspect a table's schema, row count, and a capped row sample, or run a capped SELECT/WITH query (EXPLAIN optionally). Multi-statement and write queries are rejected; rows and cell values are truncated.",
        input: {
          type: "object",
          properties: {
            dbPath: { type: "string", description: "Database path (default: ~/.local/share/opencode/opencode.db)" },
            table: { type: "string", description: "Table to inspect: schema + row count + capped sample" },
            query: { type: "string", description: "Single read-only SELECT/WITH/EXPLAIN query (semicolon-separated multi-statements rejected)" },
            explain: { type: "boolean", description: "Prefix the query with EXPLAIN QUERY PLAN" },
            limit: { type: "integer", minimum: 1, maximum: 100, description: "Max rows returned (default 20)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            db_path: { type: "string" },
            table: { type: "string" },
            schema_sql: { type: "string" },
            columns: { type: "array", items: { type: "object", additionalProperties: true } },
            row_count: { type: "number" },
            rows: { type: "array", items: { type: "object", additionalProperties: true } },
            truncated: { type: "boolean" },
            explain: { type: "boolean" },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "memory", codemode: true },
        execute: tools.dbInspect,
      })
      editor.add({
        name: "catalog",
        description:
          "Compact cheat-sheet of tool signatures across the local plugin ecosystem (builder/deployer/reviewer/memory/otf/ollama-nothink/writer), parsed from their registrations and cached in-process until a plugin file changes — call once per session instead of rediscovering signatures with search() every task.",
        input: {
          type: "object",
          properties: {
            plugins: { type: "string", description: "Comma-separated plugin folder names to include (default: all found)" },
            catalogDirs: { type: "array", items: { type: "string" }, description: "Plugin directories to scan (default: the standard ecosystem folders that exist)" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            cached: { type: "boolean" },
            catalog: { type: "string" },
            plugins: { type: "array", items: { type: "object", additionalProperties: true } },
            error: { type: "string" },
          },
          required: ["ok"],
          additionalProperties: true,
        },
        options: { namespace: "memory", codemode: true },
        execute: tools.catalog,
      })
    })
  },
})
