# Panduan Penggunaan Memory Tools

Dokumentasi lengkap plugin **memory** untuk OpenCode. Ringkasannya ada di
[README.md](../README.md).

## Konsep: dua lapis ingatan

| | `AGENTS.md` (bawaan OpenCode) | Plugin memory |
|---|---|---|
| Isi | Aturan main proyek yang **stabil**: konvensi, cara test, larangan | Pengetahuan yang **berubah**: keputusan sesi, progres, gotcha terbaru |
| Kapan dibaca | Otomatis tiap sesi, seluruhnya | Hanya saat recall relevan dengan tugas |
| Sifat | Kontrak resmi proyek, di-commit, di-review manusia | Catatan kerja agent, ada umur pakainya, di-prune |
| Tanpa plugin? | Tetap bekerja di agent mana pun | — |

Jadi `AGENTS.md` **tidak digantikan** — ia dibuat ramping sebagai
standing orders, dan detail dinamisnya tinggal di memori yang ditarik
on-demand. Tanpa plugin pun proyek tetap terarah; dengan plugin,
sesi-sesi tidak mengulang penemuan yang sama.

## Mode on/off otomatis

- Plugin termuat seperti biasa, tetapi hook `context` mencabut semua
  tool `memory_*` dari request model selama sesi belum dalam mode
  memori. Nol beban skema saat coding biasa.
- **Otomatis menyala** begitu pesan user terakhir mengandung niat
  memori: *memory, memori, ingat, recall, handoff, serah terima,
  lanjutkan sesi, sesi sebelumnya, session summary, konteks sesi*.
  Status menempel per sesi (memori + storage plugin).
- **Manual**: `/memory-on` menyalakan paksa sesi ini, `/memory-off`
  mematikannya.
- **Config**: `forceOn: true` membuatnya selalu tampil (mis. di config
  proyek yang khusus untuk kerja panjang), `enabled: false` mematikan
  plugin total.

### Auto-recall di awal sesi

Terpisah dari visibilitas tool: pada request pertama tiap sesi, hook
`context` menyuntikkan paket memori awal ke system prompt — handoff
terakhir (goal, keputusan, langkah berikutnya, pitfalls) plus sampai
5 memori paling relevan dengan teks tugas pertama itu, dibatasi
maks. 1800 karakter. Penyuntikan terjadi **sekali per sesi** dan
diulang setelah compaction mengosongkan konteks. Ini yang membuat
sesi baru mulai dari "kita sampai di sini" tanpa model harus memanggil
`memory_context` dulu. Matikan dengan `"autoRecall": false` bila
tidak ingin suntikan otomatis apa pun.

### Auto-prune ringkasan compaction

Hook `context` yang sama memangkas teks ringkasan compaction
(`## Objective` yang panjang) sebelum request dikirim: versi yang
terkirim ke model dipotong sampai ~1.800 karakter dengan catatan
bahwa detail awet hidup di memory — karena duplikasi summary panjang
dengan bank memory hanya membakar window dan bisa mentok output
limit saat compaction berikutnya. Record compaction di database
sesi tidak disentuh; pemangkasan hanya terjadi di request yang
sedang disusun. Matikan dengan `"pruneSummary": false`.

### Preservasi lintas compaction: augment + pin (default aktif)

Dua hook tambahan memakai permukaan compaction v2
(`ctx.session.hook`):

- **`compactPreserve`** (default `true`): hook `compaction`
  menyisipkan instruksi preservasi ke system prompt request
  summarizer bawaan — pertahankan instruksi/keputusan user
  verbatim seperlunya, path/nama/angka persis, bedakan selesai vs
  rencana vs belum pasti, jangan mengarang; sekaligus ringkas.
  Summarizer tetap milik server; bentuk event ditangani defensif
  multi-shape dan kegagalan apa pun diabaikan (fail-open).
  Matikan dengan `"compactPreserve": false`.
- **`pinFirstUser`** (default `true`): pesan user pertama yang
  substantif ditangkap dari context hook sebelum compaction, lalu
  disuntik ulang verbatim ke system prompt setiap request sesudah
  jejak ringkasan compaction terdeteksi (maks 800 char; yang
  terpotong ditandai). Ini retensi deterministik yang tidak
  bergantung ingatan summarizer. Duplikat dicegah bila isi pin
  sudah ada di system. Matikan dengan `"pinFirstUser": false`.

## Tool

### `memory_record` `{key, content, tags?, scope?, sources?}` → `{ok, key, scope, replaced, total}`

`scope` adalah `project` (default, bank `.agent-memory/` proyek ini)
atau `global` (bank bersama di `~/.config/opencode/memory/`, berlaku
lintas proyek — cocok untuk gotcha API/konvensi fleet yang sama di
banyak repo). Kunci yang sama di kedua scope adalah entri berbeda;
saat recall digabung, entri project menang.

Menyimpan satu pengetahuan atomik per slug kunci (huruf kecil
`[a-z0-9-_:.]`, maks. 80 char). Content wajib 10–2000 karakter —
ringkas jadi pengetahuan, bukan dump. Kunci yang sama menimpa entri
lama (`replaced: true`) dan mempertahankan `createdAt`/`uses`-nya.
Konten yang terlihat seperti kredensial (private key, token API,
assignment `password=`/`api_key=` ber-quote, URL berkredensial)
**ditolak tanpa menyimpan apa pun** dan nilainya tidak pernah ikut
ke pesan error. Tersimpan di `.agent-memory/memories.jsonl`
(scope `project`) atau bank global (scope `global`). `sources` (path relatif proyek)
mencatat file dasar pengetahuan itu: SHA-256 isinya direkam saat
penyimpanan, dan hasil recall menandai `stale_sources` bila file
berubah atau hilang sejak direkam — entri basi ditandai, bukan
disembunyikan.

### `memory_recall` `{query, limit?, scope?}` → `{ok, total, results:[{key,scope,tags,score,updated_at,content}]}`

`scope` memilih bank yang dicari: `project`, `global`, atau `all`
(default `all`, dengan entri project menang pada kunci yang sama).

Mencari entri bank berdasarkan kata kunci query (tokenisasi +
stopword ID/EN dibuang): skor dari kecocokan nama kunci (paling
berat), tag, dan kemunculan kata di isi. Hanya yang relevan yang
kembali (maks. 10, default 5), masing-masing terpotong 400 karakter —
seluruh bank tidak pernah ikut ke konteks. Entri yang ter-recall
ditandai `uses` bertambah dan `lastUsedAt` diperbarui, bahan baku
`memory_prune` sesudahnya. Urutan: skor turun, lalu nama kunci.

### `memory_handoff` `{goal, done?, decisions?, files?, next?, pitfalls?}`

Menyimpan ringkasan akhir sesi yang terstruktur ke
`.agent-memory/handoff.json` (menimpa handoff sebelumnya): tujuan,
yang selesai, keputusan beserta alasannya, file yang disentuh,
langkah berikutnya, dan jebakan. `goal` wajib ≥10 karakter.
Format tetap inilah yang membuat sambungan sesi berikutnya jauh
lebih tajam daripada compaction generik.

### `memory_context` `{query?}` → `{ok, has_handoff, memories, pack, estimated_tokens}`

Membangun paket konteks ringkas untuk tugas baru: handoff terakhir
(bila ada) + sampai 5 memori paling relevan dengan query (atau
dengan goal handoff bila query kosong). Balasan menyertakan
`estimated_tokens` paketnya — kamu bisa melihat biaya konteks itu
sebelum memakainya. Ini titik masuk sesi baru yang murah:
satu panggilan, bukan membaca ulang riwayat.

### `memory_budget` `{}`

Melaporkan estimasi ukuran konteks sesi ini dari pengukuran hook
`context` (karakter pesan yang diagregasi, dikonversi dengan
estimasi token kasar), dibandingkan `budgetTokens` dari config.
Field `breakdown` memecah estimasi itu per sumber —
`messages`/`system`/`tools`, masing-masing `{chars, tokens}` —
dari pengukuran yang sama (jumlah bagian ≈ total; selisih hanya
overhead kunci JSON pembungkus dan pembulatan estimator).
Pengukuran di-cache per sesi berdasarkan sidik jari struktural isi
konteks dan dihitung ulang hanya bila isi berubah atau compaction
terjadi:

```json
{"ok":true,"estimated_tokens":1200,"chars":4800,"messages":9,"budget_tokens":120000,"over_budget":false,"measured_at":"…"}
```

Belum ada pengukuran untuk sesi ini → `ok:false` dengan penjelasan.

### `memory_prune` `{maxAgeDays?, confirm?, scope?, mode?}`

Melaporkan kandidat pembersihan tanpa menghapus apa pun:
entri yang tidak dipakai/diperbarui lebih lama dari ambang hari
(default 90) dan entri duplikat konten (yang dipertahankan adalah
yang paling baru diperbarui). Duplikat persis dideteksi lewat
`content_hash` SHA-256 atas konten ternormalisasi (trim + lowercase)
yang direkam per entri; entri lama tanpa field ini dihitung saat
dimuat. `scope` memilih banknya (`project`
default / `global` / `all`); kandidat selalu disertai field
`scope`-nya masing-masing. Dengan `confirm: true`, tepat
kandidat itulah yang dihapus dari banknya dan sisanya ditulis ulang.

Dengan `mode: "consolidate"` perilakunya berganti ke konsolidasi
DREAM berbasis aturan: entri yang berbagi ≥2 token kuat dari
key+tags (duplikat konten persis tetap wilayah mode biasa)
diusulkan melebur ke satu entri kanonis — `uses` tertinggi, lalu
terbaru — yang membawa jejak `[digabung dari: ...]`; `uses` entri
sumber dijumlahkan ke kanonis. Tanpa `confirm` hanya laporan
usulan (`proposals` + `merged: 0`); dengan `confirm: true` usulan
itu diterapkan per bank.

Catatan penyimpanan: setiap save juga menulis `memories.md`
human-readable di folder bank yang sama (di-regenerasi penuh,
diurutkan per kunci). `memories.jsonl` tetap source of truth
mesin — mengedit `.md` dengan tangan tidak dibaca balik; koreksi
isi selalu lewat `memory_record`.

Salah satu dari `memory_recall` kini menambah bonus recency kecil
yang dibatasi (maks. +2) dari `lastUsedAt` — entri segar sedikit
diutamakan, tapi tidak pernah membalikkan relevansi kata.

### `memory_blocks` `{}` → `{ok, blocks_enabled, text, chars}`

M-render memory blocks bernama dari entri bertag `block:<nama>`
(mis. `block:persona`) dengan anggaran total 4.000 char (dipotong
di batas baris). Blocks hanya di-inject otomatis bersama
auto-recall bila opsi plugin `"blocks": true` — default mati,
nol beban tambahan per request. Tool ini tetap bisa dipanggil
untuk preview kapan pun.

### `memory_storage` `{dbPath?, limit?, warnSessionMB?}` → `{ok, db_path, sizes, freelist_bytes, counts, integrity, top_sessions, oversized_sessions}`

Laporan read-only satu panggilan atas database sesi OpenCode
(`~/.local/share/opencode/opencode.db`): ukuran file DB/WAL/SHM,
freelist, total sesi/pesan/part, baris compaction per status
(total/completed/failed/superseded), jumlah orphan, daftar sesi
tergemuk (pesan/part/byte + jumlah compaction), dan sesi yang
melewati ambang `warnSessionMB` (default 10 MB). Agregasinya
dihitung server-side (query baca-saja); tidak ada yang diubah.

### `memory_maintenance` `{confirm?, vacuumThresholdMB?, dbPath?}` → `{ok, dry_run, backup_path?, deleted?, counts_before/after, sizes_before/after, freelist_before/after, checkpoint_busy, integrity, vacuum_done}`

Pemeliharaan terkonfirmasi satu panggilan, menggantikan script SQL
ad-hoc agen ke file DB yang sedang dipakai server:

- Tanpa `confirm`: dry-run — hanya melaporkan hitungan kandidat
  (persis seperti `memory_storage`, tanpa menghapus apa pun).
- Dengan `confirm: true`: **backup otomatis dulu** (terverifikasi
  `quick_check`, tersimpan di folder `backups/` sebelah DB), lalu
  dalam satu transaksi: hapus baris compaction `failed` dan
  compaction `completed` yang sudah tergantikan (selalu
  dipertahankan compaction completed terbaru per sesi — praktis
  ≤1 compaction hidup per sesi), hapus pesan/part orphan (sesinya
  sudah tidak ada). Setelah commit: `wal_checkpoint(TRUNCATE)`,
  `integrity_check`, dan `VACUUM` hanya bila freelist ≥
  `vacuumThresholdMB` (default 10 MB). Hasilnya terstruktur:
  MB sebelum/sesudah, baris terhapus per kategori, status
  integritas, dan status vacuum.

Batasan jujur: pruning *otomatis terjadwal di dalam server*
setiap compaction selesai adalah wewenang core OpenCode (plugin
tidak bisa mengubah penyimpanan server dari API resmi); tool ini
adalah jalur aman yang terenkapsulasi untuk melakukannya
on-demand dengan backup + konfirmasi.

### `memory_catalog` `{plugins?, catalogDirs?}` → `{ok, cached, catalog, plugins}`

Cheat-sheet signature tool se-ecosystem dalam satu panggilan:
nama tool, daftar parameter (plus yang required), dan kalimat
pertama deskripsinya — diparse dari registrasi `editor.add` di
repo plugin lokal (builder/deployer/reviewer/memory/otf/
ollama-nothink/writer) dan **ter-cache di proses** sampai salah
satu file `src/index.ts` berubah (kunci cache = mtime+ukuran).
Panggil sekali per sesi alih-alih menemukan ulang signature lewat
discovery berulang tiap tugas. `plugins` memfilter nama folder
plugin (koma-separated); `catalogDirs` menimpa daftar direktori.
Output ditutup catatan metode hitung: angka berasal dari registrasi
`editor.add` di source (termasuk yang ter-gate), sedangkan
`reviewer_schema_audit` menghitung registrasi live — selisih angka
antar-tool adalah perbedaan definisi yang disengaja, bukan drift.

### `memory_db_inspect` `{dbPath?, table? | query?, explain?, limit?}` → `{ok, schema_sql?, columns, row_count?, rows, truncated}`

Inspeksi SQLite **read-only** (koneksi URI `mode=ro`, tidak pernah
menulis): dengan `table`, balasannya berisi SQL skema, info kolom,
row count, dan sampel baris ter-cap; dengan `query`, satu query
`SELECT`/`WITH`/`EXPLAIN` saja yang boleh jalan (multi-statement
dan kata tulis ditolak), boleh dibungkus `EXPLAIN QUERY PLAN` lewat
`explain: true`. Hasil dibatasi baris (`limit`, maks 100) dan tiap
sel teks dipotong 500 karakter (blob besar diringkas jadi ukuran +
prefix hex). Ini jalur aman untuk mengecek cache/prune/tabel
aplikasi tanpa `sqlite3` shell dan tanpa output membanjir.

## Workflow yang disarankan

1. **Selama sesi**: setiap keputusan penting selesai, catat atomik
   dengan `memory_record` (satu kunci, maks. 2000 char, tanpa secret).
2. **Akhir sesi**: `memory_handoff` dengan goal/done/decisions/next/
   pitfalls — jangan biarkan sesi berikutnya menebak.
3. **Awal sesi berikutnya**: `memory_context` (atau `memory_recall`
   dengan query tugas) — muat hanya yang relevan.
4. **Secara berkala**: `memory_prune` tanpa confirm untuk melihat
   kandidat, putuskan, lalu confirm bila memang sampah.
5. `AGENTS.md` proyek tetap ramping: aturan stabil saja; pengetahuan
   yang berubah hidup di `.agent-memory/`.

## Konfigurasi

Plugin ini default menyala sebagai plugin, tetapi tool-nya tersembunyi
sampai mode memori aktif (lihat Mode on/off di atas).

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    { "package": "/home/kamu/memory", "options": { "enabled": true, "forceOn": false, "budgetTokens": 120000, "autoCompact": false, "autoRecall": true } }
  ]
}
```

| Opsi | Default | Keterangan |
|---|---|---|
| `enabled` | `true` | `false` = plugin tidak mendaftar tool/command/hook sama sekali |
| `forceOn` | `false` | `true` = tool selalu tampil tanpa deteksi niat |
| `budgetTokens` | `120000` | Anggaran estimasi konteks untuk `memory_budget` (dan ambang `autoCompact`) |
| `autoCompact` | `false` | `true` = hook meminta compaction sesi saat estimasi melewati `budgetTokens` (maks. sekali semenit per sesi) — default mati karena compaction adalah aksi sesi yang besar |
| `autoRecall` | `true` | `false` = tidak ada suntikan handoff/memori otomatis di awal sesi (tool-nya tetap bisa dipanggil manual) |
| `pruneSummary` | `true` | `false` = ringkasan compaction diteruskan apa adanya; default `true` memangkasnya di context hook (detail awet ada di memory) |
| `compactPreserve` | `true` | `false` = hook `compaction` tidak menyisipkan instruksi preservasi ke request summarizer bawaan |
| `pinFirstUser` | `true` | `false` = pesan user pertama sesi tidak disuntik ulang verbatim setelah compaction |
| `sizeWarnPct` | `75` | Persen `budgetTokens` tempat peringatan ukuran sesi disuntikkan sekali per sesi (anjuran handoff + sesi baru/compaction manual sebelum histori menumpuk); `0` = mati. Direset tiap compaction. |

Atau pakai installer (folder plugins global terdeteksi otomatis):

```bash
curl -fsSL https://raw.githubusercontent.com/MinatoAka/memory/main/install.sh | sh
```

Folder `.agent-memory/` berisi bank ingatan proyekmu — tambahkan ke
`.gitignore` proyek bila tidak ingin ikut ter-commit.
