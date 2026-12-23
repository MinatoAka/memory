# Arsitektur Plugin Memory

## Peta modul

```
src/
  index.ts    Registrasi plugin, 11 tool memory_*, hook context
              (auto on/off + pengukuran budget), slash command
              /memory-on & /memory-off
  memory.ts   Store file .agent-memory/ (JSONL + handoff JSON),
              deteksi secret, skor recall kata, estimasi token
  context-text.ts Helper teks pesan hook (salinan kanonis antar-plugin)
test/
  memory.test.ts  Pure logic + wiring + hook auto on/off + bank asli
```

Plugin memakai API server V2 dari `@opencode/plugin`
(`Plugin.define`, `ctx.tool.transform`, `ctx.command.transform`,
`ctx.session.hook`, `ctx.storage`, `ctx.location`). Root proyek
diambil dari `ctx.location.project.canonical`, fallback
`ctx.location.directory`, lalu `process.cwd()` — dan `.agent-memory/`
selalu dibuat di bawah root itu. Tool didaftarkan di namespace
`memory` sehingga nama efektifnya `memory_record`, `memory_recall`,
dst. (di Code Mode: `tools.memory.*`).

## Mekanisme auto on/off + budget

Sama seperti reviewer, tool `memory_*` terdaftar selalu, tetapi hook
`context` (yang berjalan sebelum request model dibangun) melakukan
tiga hal pada setiap agent-loop request:

1. **Mengukur konteks**: seluruh `event.messages` diserialisasi,
   diestimasi tokennya (heuristik karakter), dan disimpan per
   `sessionID` di memori plugin — dibaca `memory_budget`, yang
   juga mengekspos breakdown per sumber (`messages`/`system`/
   `tools`) dari pengukuran yang sama pada cache miss.
   Serialisasi penuh hanya pada cache miss: hasil di-cache per sesi
   berdasarkan sidik jari isi konteks (`budgetSignature`: sampel
   tetap pesan/system + nama/deskripsi tool + total chars, tanpa
   walk penuh) dan diinvalidasi saat compaction, supaya request
   berikutnya tidak mengulang `JSON.stringify` seluruh konteks +
   skema tool. Signature adalah heuristik cache, bukan bukti isi
   identik — perubahan di luar sampel bisa lolos sebagai hit.
2. **Opsional auto-compact**: bila `autoCompact: true` dan estimasi
   melewati `budgetTokens`, hook meminta `ctx.session.compact`
   (maksimal sekali per 60 detik per sesi). Default mati.
3. **Visibilitas tool**: bila sesi belum aktif (`forceOn`, status
   sesi di memori/storage `active:<sessionID>`, atau deteksi niat
   `detectMemoryIntent` pada pesan user terakhir), semua kunci
   `memory_*` dihapus dari `event.tools`. Yang tidak ada di
   snapshot request tidak dikirim sebagai skema ke model.

Slash command `/memory-on` / `/memory-off` menulis status sesi yang
sama lalu mengirim prompt penanda lewat `ctx.session.prompt`,
sehingga request berikutnya langsung mengikuti status baru.

Auto-recall berjalan di hook yang sama: pada request pertama per sesi
(flag per sesi di memori proses), `buildAutoRecallText` menyusun
handoff terakhir + recall teratas berdasarkan teks user terakhir
(maks. 1800 char) dan mendorongnya sebagai system part `<memory>`.
Hook `compaction` menghapus flag sesi itu, sehingga setelah
compaction suntikan terjadi lagi pada request berikutnya. Opsi
`autoRecall: false` mematikan suntikan ini tanpa mematikan tool-nya.

## Format penyimpanan (sengaja bukan SQLite)

```
.agent-memory/
├── memories.jsonl   Satu entri JSON per baris:
│                    {key, content, tags, createdAt, updatedAt, uses, lastUsedAt?}
└── handoff.json     {goal, done[], decisions[], files[], next[], pitfalls[], savedAt}
```

Keputusan file teks di atas SQLite untuk skala personal/small-team
dipertimbangkan jujur di [panduan](panduan-penggunaan.md) tidak
dibahas di sini; rasionya:

Scope adalah dimensi penyimpanan kedua di atas format yang sama:
`project` (bank `.agent-memory/` repo ini) dan `global` (bank
`$XDG_CONFIG_HOME/opencode/memory/`, fallback `~/.config/opencode/memory/`).
Recall menggabungkan keduanya dengan prioritas project pada kunci
yang sama, dan pemakaian (uses) dari recall gabungan ditulis balik
ke bank asal masing-masing entri. Handoff tetap per-proyek.

- Skala entri personal (ratusan–ribuan) tidak butuh mesin query;
  skor kata di memori proses cukup dan deterministik.
- File bisa dibaca/di-diff/di-backup manusia apa adanya; menulis
  atomik (tmp + rename) sehingga pembaca lain tidak pernah melihat
  file setengah jadi.
- Tidak ada masalah `database is locked` antar-sesi, tidak ada skema
  yang harus dimigrasikan. Baris JSONL yang korup dilewati satu per
  satu — satu baris rusak tidak mematikan bank lain.
- Bila suatu hari ambang terpenuhi (puluhan ribu entri, FTS beneran,
  penulis konkuren rutin, query terstruktur untuk pruning massal),
  lapisan store-nya bisa diganti SQLite di balik API tool yang sama
  tanpa mengubah kontrak `memory_*` ke model.

Recall memperbarui `uses`/`lastUsedAt` entri yang terpilih dengan
menulis-ulang file (kecil, jadi murah). `memory_prune` memakai
stempel itu (atau `updatedAt`) untuk kandidat usang, plus deteksi
konten duplikat persis (yang terbaru dipertahankan).

## Keputusan desain

- **Selektif, bukan load-all.** Nilai plugin ini di `memory_recall`/
  `memory_context` yang mengembalikan potongan teratas — memori
  20 KB yang dimuat tiap turn adalah token tetap yang justru ingin
  dihindari. `AGENTS.md` tetap kanonik untuk aturan stabil dan
  dibaca OpenCode apa adanya; memori adalah lapisan dinamisnya.
- **Secret tidak pernah disimpan.** `memory_record` menolak konten
  yang cocok dengan pola kredensial umum sebelum menyentuh disk,
  dan pesan errornya tidak pernah memantulkan nilai yang cocok.
- **Handoff terstruktur > compaction generik.** Goal/done/decisions/
  next/pitfalls disimpan dalam field tetap supaya sesi berikutnya
  bisa melanjutkan *alasan*, bukan sekadar ringkasan.
- **Budget adalah pengukuran, bukan tebakan.** Estimasi berasal
  dari pesan riil di hook context sesi itu sendiri; angka untuk
  sesi tanpa pengukuran dilaporkan jujur (`ok:false`), bukan 0 palsu.
- **Tanpa dependensi runtime** selain `@opencode/plugin`. Pencarian
  kata murni; tidak ada embedding, tidak ada panggilan jaringan.

## Batasan teknis yang disadari

- Skor recall adalah pencocokan kata (key > tag > frekuensi isi),
  bukan pencarian semantik: sinonim yang tak berbagi kata bisa luput.
  Query yang lebih deskriptif memberi hasil lebih baik.
- Memori yang basi/salah bisa meracuni sesi berikutnya sama seperti
  `AGENTS.md` yang basi — `memory_prune` dan timestamp adalah
  mitigasinya, bukan jaminan kebenaran. Isi memori diperlakukan
  model sebagai data konteks, bukan instruksi mutlak.
- Estimasi token adalah heuristik karakter (CJK ~1/char, lain ~4
  char/token), bukan tokenizer model aktual; dipakai untuk
  perbandingan dan ambang kasar, bukan penagihan presisi.
- `autoCompact` meminta compaction lewat API sesi; kapan pastinya
  compaction berjalan mengikuti perilaku host, dan hook-nya sendiri
  memasang rem satu kali per menit agar tidak memicu beruntun.
- Bank ingatan per proyek; tidak ada sinkronisasi lintas proyek/
  mesin. Itu disengaja untuk v0.1 — lihat catatan SQLite di atas
  untuk jalur skala berikutnya.

## Kontrak urutan hook antar-plugin

Plugin-plugin di ekosistem ini tidak berkomunikasi langsung (tidak ada
RPC/event bus antar-plugin). Integrasinya lewat urutan hook OpenCode
yang harus dipertahankan:

1. **Memory** (`session.hook("context")`) — pertama: prune ringkasan
   compaction → auto-recall (suntik `event.system`) → gating tool
   `memory_*` → ukur budget (dengan cache sidik jari per sesi).
2. **Reviewer, deployer, builder, writer** (`session.hook("context")`) —
   deteksi niat dari teks user terakhir, lalu hapus tool berawalnya
   sendiri dari `event.tools`. Prefix (`reviewer_`, `deployer_`,
   `builder_`, `writer_`) saling disjoint, jadi urutan di antara
   keempatnya bebas. Writer hanya terdaftar bila `enabled: true`;
   `forceOn: true` membuat tool-nya selalu tampil.
3. **OTF** (`tool.hook("execute.after")`) — terakhir: kompresi output
   tool sesudah semua plugin lain selesai membaca hasil mentah. Builder
   juga membaca output shell mentah di `execute.after` untuk
   `builder_get_errors`; mode safe OTF mempertahankan baris error, jadi
   pembacaan itu tetap bekerja meski OTF berjalan duluan.

Helper `extractLatestUserText`/`collectText` adalah satu-satunya kode
yang disalin antar-plugin (memory, reviewer, deployer, builder, writer)
sebagai `src/context-text.ts` yang identik dan di-hash oleh test tiap
repo — ubah hanya lewat kelima repo sekaligus.

Mengubah urutan di atas memerlukan pembaruan kontrak ini di keenam repo
(otf, memory, reviewer, deployer, builder, writer).
