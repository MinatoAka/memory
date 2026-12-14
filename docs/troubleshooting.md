# Troubleshooting Memory

## Auto-recall tidak menyuntik apa pun di awal sesi

Suntikan hanya terjadi bila ada isinya: handoff tersimpan atau
memori yang cocok dengan kata tugas pertamamu. Bank kosong dan
query tak bertema memori menghasilkan suntikan kosong (dan sesi itu
ditandai sudah dicoba). Penyebab lain: opsi `"autoRecall": false`
di config-mu, atau plugin mati (`enabled: false`). Untuk konteks
manual kapan pun, `memory_context` selalu bisa dipanggil langsung
setelah mode aktif.

## Tool memory_* tidak muncul di sesi

Itu perilaku default-nya (tersembunyi sampai mode memori aktif).
Penyebab dan jalan keluarnya:

- **Belum ada niat memori terdeteksi** — sebutkan dengan jelas
  ("ingat keputusan soal database", "lanjutkan sesi sebelumnya")
  atau ketik `/memory-on`.
- **Sesi ini sebelumnya dimatikan** dengan `/memory-off` — nyalakan
  lagi dengan `/memory-on`.
- **Di proyek ini selalu tampil**: set `"forceOn": true` pada opsi
  plugin di config proyeknya.
- **Plugin mati total**: cek `"enabled": false` di config, lalu
  `/reload` atau sesi baru setelah mengubahnya.

## memory_record menolak konten saya

Umumnya karena deteksi secret: konten yang memuat pola private key,
token API, atau assignment `password=`/`api_key=` ber-quote ditolak
sebelum disimpan. Tulis ulang pengetahuannya tanpa nilai kredensial
aslinya (rujuk nama variabel env-nya saja, mis. "kunci dibaca dari
`OPENAI_API_KEY`"). Konten juga harus 10–2000 karakter dan key berupa
slug huruf kecil — pesan errornya menyebutkan alasannya tanpa pernah
memantulkan nilai yang cocok.

## memory_recall tidak menemukan yang saya ingat

Pencariannya kata kunci, bukan semantik: query harus berbagi kata
dengan isi/key/tag entri. Perbaiki dengan:

- memakai kata yang sama seperti di entri (nama file, nama sistem,
  istilah proyek),
- memakai query yang lebih deskriptif (beberapa kata kunci topik),
- memeriksa isi `.agent-memory/memories.jsonl` langsung — bisa saja
  entri tidak pernah tercatat, atau tercatat di root proyek lain
  (bank terikat root proyek sesi ini).

## memory_budget bilang belum ada estimasi

Pengukuran berasal dari hook `context`, yang hanya jalan pada
agent-loop request. Sesi yang tool-nya dipanggil tanpaturn model
sebelumnya di sesi yang sama bisa belum punya catatan; satu pesan
biasa ke model akan mengisinya. Estimasi untuk sesi lain tidak
bisa dibaca dari sesi ini.

## Bank ingatan membengkak / terasa basi

Jalankan `memory_prune` tanpa `confirm` untuk melihat kandidat
(usang menurut `lastUsedAt`/`updatedAt`, dan duplikat konten), lalu
`confirm: true` bila setuju. Entri yang sering ter-recall punya
`uses` tinggi dan cenderung aman dari kandidat usang.

## File .agent-memory ikut ter-commit

Folder itu sengaja tidak di-gitignore oleh plugin di proyekmu
(plugin hanya membuat foldernya). Tambahkan `.agent-memory/` ke
`.gitignore` proyekmu bila banknya hanya bahan kerja lokal; commit
folder itu hanya bila memang ingin dibagikan sebagai arsip sesi.
