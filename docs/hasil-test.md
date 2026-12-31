# Hasil Test & Verifikasi

Halaman ini mendokumentasikan bukti pengujian plugin memory. Semua
angka adalah keluaran perintah yang benar-benar dijalankan di mesin
pengembangan (Linux, Node 24), bukan perkiraan.

## Test otomatis

Perintah:

```bash
npm install
npm test          # node --test test/memory.test.ts
npm run typecheck # tsc --noEmit
```

Hasil:

```text
ℹ tests 45
ℹ suites 9
ℹ pass 45
ℹ fail 0
ℹ duration_ms 13081.22213
```

(Angka commit pertama adalah 24 test/4 suite; jejak per versi di
bawah bagian ini mencatat bagaimana suite tumbuh ke angka terkini.
Hasil suite penuh v0.8.0 di mesin pengembangan sama dengan blok di
atas; typecheck bersih.)

### Jejak per versi

#### v0.8.0 — signature budget dari sampel tetap (2026-12-22)

- `budgetSignature` kini dihitung dari sampel tetap (pesan/system
  pertama, kedua, tengah, terakhir + nama & deskripsi tool) plus
  total chars semua string — tidak lagi menelusuri seluruh pohon
  konteks pada setiap request. Jujur soal trade-off-nya: signature
  adalah heuristik cache, bukan bukti isi identik; perubahan di
  pesan tengah yang tidak mengubah hitungan/chars/sampel bisa lolos
  sebagai hit. Estimasi budget bersifat indikatif (peringatan +
  auto-compact), bukan hitungan tagihan.
- Test `budgetSignature` tetap hijau: stabil untuk isi sama,
  berubah saat isi sampel berubah.

### Yang dicakup test (`test/memory.test.ts`)

| Suite | Isi |
|---|---|
| `wiring + auto on/off` | Enam tool `memory_*` + dua slash command terdaftar; opsi default (`enabled` on, `forceOn` off, budget 120000); deteksi niat memori Indonesia/Inggris; ekstraksi teks user terakhir dari berbagai bentuk pesan; hook context menyembunyikan tool pada prompt coding, memunculkannya pada prompt memori dan menempelkannya per sesi (sesi lain tetap tersembunyi); anggaran konteks sesi tercatat dari hook dan terbaca `memory_budget`; `/memory-off`→`/memory-on` membalik status sesi; `forceOn` selalu menampilkan; auto-recall awal sesi menyuntikkan handoff + memori relevan sekali per sesi, diulang setelah compaction, dan mati dengan `autoRecall: false` |
| `record + recall` | Record menyimpan per slug kunci, replace pada kunci yang sama dengan total stabil, dan isi benar-benar tertulis di `memories.jsonl`; konten pendek, key tak valid, dan konten berpola secret ditolak tanpa nilai yang bocor ke balasan; recall mengembalikan entri paling relevan lebih dulu, menandai `uses`/`lastUsedAt` di disk, dan unit murni tokenize/skor/secret-detector benar |
| `handoff + context pack` | Handoff tersimpan utuh; `memory_context` menggabungkan handoff + memori relevan dengan estimasi token, dan tetap berfungsi (tanpa handoff) dari recall saja; goal terlalu pendek ditolak |
| `prune` | Entri usang dan duplikat konten terlaporkan sebagai kandidat tanpa penghapusan; dengan `confirm: true` tepat kandidatnya yang hilang, entri segar utuh |

Semua test offline (direktori temp, mock `ctx` plugin V2 termasuk
hook context/command/storage) — tanpa jaringan, API key, atau model
sungguhan.

### Catatan cakupan

- Pembacaan baris JSONL yang korup dilewati per baris di
  `loadEntries` (tercakup implisit oleh survive-nya test bank
  normal); tidak ada test khusus untuk file korup.
- `autoCompact` tidak diuji menembak compaction sungguhan — yang
  teruji adalah jalur pengukuran dan visibilitas hook-nya; perilaku
  compaction itu sendiri milik host OpenCode.

### Jejak per versi

#### v0.8.0 — signature budget dari sampel tetap (2026-12-22)

- `budgetSignature` kini dihitung dari sampel tetap (pesan/system
  pertama, kedua, tengah, terakhir + nama & deskripsi tool) plus
  total chars semua string — tidak lagi menelusuri seluruh pohon
  konteks pada setiap request. Signature adalah heuristik cache,
  bukan bukti isi identik; perubahan di luar sampel bisa lolos
  sebagai hit. Estimasi budget bersifat indikatif (peringatan +
  auto-compact), bukan hitungan tagihan.
- Suite v0.8.0: tests 28, suites 7, pass 28, fail 0
  (duration_ms 8404.678956); typecheck bersih.

#### v0.9.0 — decay, konsolidasi DREAM, mirror Markdown, memory blocks (2026-12-22)

- **Decay ranking**: `scoreEntryDetailed` menambah bonus recency
  kecil yang dibatasi (maks. +2; <1 hari = 2, <7 hari = 1, <30 hari
  = 0,5) dari `lastUsedAt` — tidak pernah membalikkan relevansi
  keyword (teruji: entri basi yang sangat cocok tetap mengalahkan
  entri segar yang hanya cocok sebagian).
- **Konsolidasi DREAM** (`memory_prune mode:"consolidate"`):
  mengelompokkan entri yang berbagi ≥2 token kuat dari key+tags
  (duplikat konten persis tetap wilayah prune lama) dan mengusulkan
  merge ke satu kanonis (uses tertinggi, lalu terbaru) dengan jejak
  `[digabung dari: ...]`; tanpa `confirm` hanya laporan.
- **Mirror Markdown**: setiap save juga menulis `memories.md`
  human-readable yang di-regenerasi penuh; JSONL tetap source of
  truth mesin, edit manual pada `.md` tidak dibaca balik.
- **Memory blocks** (tool ke-11 `memory_blocks`): entri bertag
  `block:<nama>` di-render beranggaran (maks. 4.000 char, potong di
  batas baris). Injeksi otomatis hanya bila opsi plugin
  `blocks: true` — default mati, nol beban tambahan.
- Suite: tests 32, suites 8, pass 32, fail 0
  (duration_ms 16307.051921); typecheck bersih.

### v0.10.0 — breakdown memory_budget per sumber (2026-12-23)

- **Baru field `breakdown` di `memory_budget`**: `{messages,
  system, tools}` masing-masing `{chars, tokens}`, dihitung pada
  pengukuran hook `context` yang sama dan ikut ter-cache per sesi
  — biaya skema `tools` kini terlihat sebagai sumber tersendiri,
  bukan tenggelam dalam total. Jumlah bagian konsisten dengan
  total (selisih hanya overhead kunci JSON + pembulatan estimator;
  test mengunci toleransi itu).
- Suite: tests 33, pass 33, fail 0 (duration_ms 4599.866925);
  typecheck bersih.

### v0.11.0 — stemming-lite untuk kualitas recall (2026-12-24)

- **`stemLite` di `src/memory.ts`**: normalisasi imbuhan Indonesia
  yang deterministik dan konsisten dua sisi — satu prefix dengan
  recoding asimilasi nasal (meny→s…, men→t…, mem→p… bila vokal,
  meng/peng polos) lalu satu suffix (-nya/-kan/-an/-i), hanya kata
  ≥6 huruf, dengan guard agar root berakhir -an seperti “simpan”
  tidak terpotong dan circumfix pe-/ke-…-an ikut terpotong.
  Tujuannya konsistensi pasangan bentuk (keputusan↔memutuskan,
  penyimpanan↔menyimpan), bukan akar linguistik sempurna.
- **Scoring**: hit stem dipakai hanya bila hit persis tidak ada
  untuk token itu — key +3 (vs +5 persis), tag +2 (vs +3), konten
  +2. Jadi ranking lama tidak berubah kasar, tapi query berimbuhan
  beda tetap menemukan entri yang tepat. Tidak ada dependensi baru
  (stemmer penuh seperti Sastrawi sengaja tidak diadopsi).
- Suite: tests 35, pass 35, fail 0 (duration_ms 10299.342497);
  typecheck bersih.

### v0.11.1 — kalibrasi estimator token dari DB sesi nyata (2026-12-25)

- **Pengukuran** atas `opencode.db` lokal: pesan teks-polos
  terkalibrasi 3.83 char/token (median Muse n=43); konten campuran
  kode/JSON/tool (output+reasoning token vs semua teks/argumen
  ter-generate) terukur berbobot 3.27 DeepSeek (n=298), 3.50
  openrouter/free (n=201), 3.00 mai-code-2-flash (n=41), 3.12 hy4
  (n=10). Rasio campuran Muse (1.98) tidak dipakai: akuntansi
  reasoning/tool-call-nya mengontaminasi pembilang.
- **`estimateTokens(text, charsPerToken=4)`** kini berparameter:
  jalur budget (konteks ter-serialized JSON) memakai divisor 3,
  jalur pack (prosa memori) tetap default 4. Divisor tak valid
  jatuh ke 4. Test unit mengunci ketiga perilaku itu.
- Suite: tests 36, pass 36, fail 0 (duration_ms 11799.4201);
  typecheck bersih.

### v0.11.2 — fleksibilitas intent dua bahasa (2026-12-25)

- `MEMORY_INTENT` diperluas: simpan/catat + konteks sesi/nanti/
  berikutnya (dan save/note/record + session/later/future),
  `jangan lupa`/`lupakan` dan `don't forget`, `keep this in mind`,
  `catat keputusan/hasil/temuan`, `note/record … decision/finding`,
  serta bentuk berimbuhan `ingatan/ingatkan/memorinya`.
  Negatif terunci tetap bersih: “simpan file ini ke disk” dan
  “tambahkan fitur login” tidak memicu.
- Suite: tests 36, pass 36, fail 0 (duration_ms 15160.620776);
  typecheck bersih.

## v0.11.3 — catalog mencantumkan metode hitung tools

- Output `memory_catalog` ditutup catatan metode hitung: jumlah tools
  per plugin berasal dari registrasi `editor.add` di source (termasuk
  tool yang ter-gate per grup), sedangkan `reviewer_schema_audit`
  menghitung registrasi live terdaftar. Selisih angka antar-tool
  karena perbedaan definisi itu, bukan drift versi — kini tertulis
  di outputnya sendiri agar tak dibandingkan mentah.
- Assertion catatan hitung ditambahkan ke test catalog yang ada
  (jumlah test tetap 36).

Suite: tests 36, pass 36, fail 0 (duration_ms 7604.260258);

## v0.12.0 — provenance sumber: entri basi ditandai stale_sources

- `memory_record` menerima `sources` (path relatif proyek): SHA-256
  isinya direkam pada entri, dan hasil recall menandai
  `stale_sources` bila file berubah atau hilang sejak direkam —
  entri basi ditandai secara eksplisit, tidak disembunyikan dan
  tidak pernah diubah otomatis.
- Test baru (1): entri dengan sources segar tanpa tanda, lalu
  berubah menjadi stale_sources setelah file sumber diubah.

Suite: tests 37, suites 8, pass 37, fail 0 (duration_ms 8000.217705); typecheck bersih.

## v0.13.0 — content_hash: dedupe persis prune berbasis hash konten

- Setiap entri kini membawa `content_hash` SHA-256 atas konten
  ternormalisasi (trim + lowercase), dihitung saat record dan
  di-backfill saat dimuat untuk entri lama; slug tetap kunci utama
  dan perilaku recall tidak berubah.
- Dedupe prune kini mengelompokkan berdasarkan hash itu, dan
  pemeriksaan duplikat persis pada konsolidasi memakai helper yang
  sama — semantik pengelompokan identik dengan normalisasi lama.
- Test prune diperluas: fixture tanpa field hash ter-backfill saat
  dimuat, varian whitespace/kapital konten sama terdeteksi sebagai
  duplikat, dan tepat satu salinan selamat setelah confirm.

Suite: tests 37, suites 8, pass 37, fail 0 (duration_ms 9706.606611); typecheck bersih.

## v0.14.0 — preservasi lintas compaction via hook v2 (augment + pin)

- Hook `compaction` kini menyisipkan instruksi preservasi ke
  request summarizer bawaan (`compactPreserve`, default aktif,
  fail-open multi-shape, idempoten via marker) — summarizer tetap
  milik server.
- `pinFirstUser` (default aktif): pesan user pertama substantif
  ditangkap pre-compaction dan disuntik ulang verbatim (maks 800
  char) ke system setiap request pasca-compaction terdeteksi;
  duplikat dicegah via marker/isi yang sudah ada.
- Keduanya bisa dimatikan mandiri lewat opsi plugin (`false`);
  tanpa keduanya perilaku lama persis sama.
- Test baru: augment idempoten multi-shape, tangkap→suntik pin→
  anti-duplikat, dan no-op saat opsi mati.

Suite: tests 40, suites 8, pass 40, fail 0 (duration_ms 1100.234255
dari log CI run 52226337909); typecheck bersih.
typecheck bersih.

## v0.15.0 — penguatan anti-loop: validasi handoff, record idempoten, memory_health

- **Handoff divalidasi di sumber**: `memory_handoff` menolak
  handoff tanpa `done`/`decisions`/`next` (satu item pun cukup;
  pesan error menyebut bagian yang kosong). Sekali jalan tanpa
  retry — penyebab handoff tak lengkap yang dulu baru tertangkap
  doctor (REV-DOC-009) kini gagal sejak ditulis.
- **Record idempoten**: konten+tags+sources identik dengan entri
  yang ada menghasilkan no-op (`unchanged: true`) tanpa menulis
  ulang file — menutup loop record→recall→record. Konten berubah
  tetap jalur replace biasa.
- **Tool baru `memory_health`**: laporan sekali-scan read-only per
  bank (proyek+global) — baris korup, kelompok duplikat persis,
  key kontradiktif, entri bersumber basi (proyek), kelengkapan
  handoff. Bounded (pindai mentah maks 8 jt char, ditandai
  truncated), tanpa write/retry: perbaikan lewat record/prune
  biasa. Tool terdaftar kini 12.
- Test baru (4): no-op idempoten (file identik byte-per-byte),
  handoff tak lengkap ditolak bernama bagian, health bank bersih,
  health mendeteksi duplikat+korup+handoff tak lengkap dalam satu
  laporan. Fixture lama (auto-recall, daftar tool) disesuaikan ke
  kontrak baru.

Suite: tests 44, suites 9, pass 44, fail 0 (duration_ms
8785.892653 lokal, log suite penuh); typecheck bersih.

## v0.15.1 — generate docs/tools.md dari skema terdaftar

- `scripts/generate-docs.mjs` (pola builder/otf/deployer/reviewer):
  memuat plugin dengan ctx mock harness test (termasuk isolasi HOME
  temp), merender 12 tool ke `docs/tools.md` (hasil generate dikomit).
- `npm run docs:gen` meregenerasi; `npm run docs:check` gagal bila
  drift. CI menjalankan `docs:check` sebelum suite, dan tes penjaga
  baru menjalankan mode `--check` yang sama di suite.
- Test baru (1): `docs/tools.md tidak drift dari skema terdaftar`.
- Suite: tests 45, suites 9, pass 45, fail 0 (duration_ms
13081.22213 lokal, log suite penuh); typecheck bersih.
