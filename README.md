# Memory — OpenCode Memory Tools

[![CI](https://github.com/MinatoAka/memory/actions/workflows/ci.yml/badge.svg)](https://github.com/MinatoAka/memory/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/MinatoAka/memory)](LICENSE)
[![Version](https://img.shields.io/badge/dynamic/json?label=version&prefix=v&query=%24.version&url=https%3A%2F%2Fraw.githubusercontent.com%2FMinatoAka%2Fmemory%2Fmain%2Fpackage.json)](package.json)
[![OpenCode Plugin](https://img.shields.io/badge/OpenCode-plugin%20server-blueviolet)](https://opencode.ai/docs/build/plugins)
[![Node.js](https://img.shields.io/badge/dynamic/json?label=node&color=brightgreen&query=%24.engines.node&url=https%3A%2F%2Fraw.githubusercontent.com%2FMinatoAka%2Fmemory%2Fmain%2Fpackage.json)](package.json)
![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Termux-lightgrey)
[![Support via Saweria](https://img.shields.io/badge/Support-Saweria-orange)](https://saweria.co/AKaAturDompet)

> **English summary:** Memory tools for OpenCode: selective project memory
> (record/recall), structured session handoffs, compact context packs, a
> context-size budget guard, compaction pruning and preservation (compaction-prompt augmentation + pinned first user message across compactions) — tools stay hidden
> (zero schema cost) until memory intent is detected. Full documentation
> below is in Bahasa Indonesia.

Plugin server OpenCode (V2) untuk efisiensi memori agent: pengetahuan
proyek yang awet disimpan selektif di `.agent-memory/` (file teks biasa,
bukan SQLite), ditarik hanya yang relevan per tugas, dan sesi disambung
lewat handoff terstruktur — bukan dibaca ulang dari nol atau
di-`AGENTS.md`-kan semuanya. `AGENTS.md` tetap jadi kontrak statis
proyek; plugin ini yang dinamisnya.

## Auto on/off

Tool `memory_*` **tersembunyi secara default** — hook `context`
mencabutnya dari request model selama sesi belum dalam mode memori,
jadi nol beban skema saat coding biasa. Tool muncul otomatis begitu
niat memori terdeteksi (*ingat, memori, recall, handoff, lanjutkan
sesi…*), menempel per sesi, dan bisa dipaksa/dimatikan dengan
**`/memory-on`** / **`/memory-off`**. Opsi `forceOn: true` membuatnya
selalu tampil di proyek tertentu; `enabled: false` mematikannya total.

## Fitur

| Tool | Fungsi singkat |
|---|---|
| `memory_record` | Simpan satu pengetahuan awet per slug kunci (keputusan, konvensi, gotcha) — konten yang terlihat seperti kredensial ditolak, tidak pernah disimpan. Scope `project` (default) atau `global` (lintas proyek); `sources` ber-hash SHA-256 dan berubah → `stale_sources`. |
| `memory_recall` | Tarik hanya entri paling relevan untuk query saat ini (skor kata deterministik + stemming-lite imbuhan Indonesia, mis. “keputusan” ↔ “memutuskan”; hit stem lebih lemah dari hit persis), lengkap dengan tanda uses terbaca untuk pruning nanti. |
| `memory_handoff` | Simpan ringkasan akhir sesi terstruktur: goal, done, decisions + alasannya, files, next steps, pitfalls. |
| `memory_context` | Paket konteks ringkas: handoff terakhir + memori relevan (± estimasi token) — pengganti murah untuk membaca ulang riwayat proyek. |
| `memory_budget` | Estimasi ukuran konteks sesi ini dari hook context, dibandingkan anggaran `budgetTokens` — termasuk breakdown chars/token per sumber (`messages`/`system`/`tools`, jadi biaya skema tool terlihat tersendiri). |
| `memory_prune` | Laporkan ingatan usang/duplikat; hapus hanya bila `confirm: true`. Mode `consolidate` mengusulkan merge entri tumpang-tindih ke satu kanonis berjejak asal; duplikat persis dideteksi via `content_hash` SHA-256 per entri. |
| `memory_blocks` | Render blok memori bernama (tag `block:<nama>`) beranggaran 4.000 char; injeksi otomatis hanya bila opsi `blocks: true`. |
| `memory_health` | Laporan kesehatan sekali-scan read-only per bank (proyek + global): baris korup, duplikat persis, key kontradiktif, entri bersumber basi (proyek), dan kelengkapan handoff. Satu panggilan selesai — tanpa write/retry; perbaikan via `memory_record`/`memory_prune` biasa. |
| `memory_storage` | Laporan ukuran DB sesi OpenCode: file/WAL/freelist, sesi tergemuk, compaction per status, orphan — read-only satu panggilan. |
| `memory_maintenance` | Pemeliharaan DB terkonfirmasi: backup otomatis, prune compaction lama/gagal + orphan, checkpoint + vacuum bila freelist besar, verifikasi integritas. |
| `memory_db_inspect` | Inspeksi SQLite read-only: skema + rowcount + sampel/query ter-cap dengan EXPLAIN opsional — tidak pernah menulis. |
| `memory_catalog` | Cheat-sheet signature tool se-ecosystem dari registrasi plugin lokal, ter-cache sampai file berubah — sekali panggil per sesi. Jumlah tools per plugin berasal dari registrasi source dan dicantumkan sebagai catatan metode hitung (schema-audit menghitung registrasi live; angka bisa berbeda tanpa drift). |

## Struktur

```
memory/
├── .github/workflows/ci.yml   CI: test + typecheck
├── docs/                      Dokumentasi lengkap (lihat bawah)
├── src/
│   ├── index.ts               Registrasi plugin, 12 tool, hook auto on/off + budget, slash command
│   ├── memory.ts              Store .agent-memory/, deteksi secret, skor recall, estimasi token
│   └── context-text.ts        Helper teks pesan hook (salinan kanonis antar-plugin)
├── test/memory.test.ts        45 test (pure logic + wiring + hook + bank bahan asli + auto-recall + scope global + secret guard + prune compaction + storage/db-inspect fixture + catalog/warning + cache budget + decay/konsolidasi/mirror/blocks + health/idempoten-record + docs drift guard)
├── docs/tools.md              Referensi tool terdaftar (generate dari skema; npm run docs:gen)
├── install.sh                 Installer curl | sh
├── package.json
└── README.md                  File ini
```

## Instalasi

```bash
curl -fsSL https://raw.githubusercontent.com/MinatoAka/memory/main/install.sh | sh
```

Installer men-clone ke `~/.config/opencode/plugins/memory` (otomatis
ditemukan OpenCode, tanpa `npm install`), lalu verifikasi dengan
`opencode plugin list` → harus ada baris `memory`. Ingat: tool-nya
tersembunyi sampai mode memori aktif — ketik `/memory-on` atau minta
"ingat/recall konteks sesi sebelumnya". Detail konfigurasi ada di
[docs/panduan-penggunaan.md](docs/panduan-penggunaan.md).

## Dokumentasi

Detail lengkap ada di folder [`docs/`](docs/) — README ini sengaja hanya
ringkasan. Isinya:

- [Panduan Penggunaan](docs/panduan-penggunaan.md) — mode auto on/off, detail tiap tool, contoh input/output, workflow antar-sesi, konfigurasi
- [Arsitektur](docs/arsitektur.md) — peta modul, mekanisme hook context, format store, keputusan file-teks vs SQLite, batasan
- [Troubleshooting](docs/troubleshooting.md) — gejala umum dan perbaikan
- [Hasil Test & Verifikasi](docs/hasil-test.md) — bukti test dan keputusan-keputusan yang teruji

Lisensi: MIT ([LICENSE](LICENSE)); lisensi tambahan MITNC (MIT + No Claude) di [LICENSE-MITNC](LICENSE-MITNC).
