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
ℹ tests 21
ℹ suites 4
ℹ pass 21
ℹ fail 0
```

Typecheck (`tsc --noEmit`): bersih, tanpa error.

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
