[English](README.md) · [Español](README.es.md) · [Português](README.pt.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [العربية](README.ar.md)&lrm; · [हिन्दी](README.hi.md)<br>
[简体中文](README.zh.md) · [繁體中文](README.zh-Hant.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Tiếng Việt](README.vi.md) · [ไทย](README.th.md) · **Bahasa Indonesia**

# DharmaTube

**Memilih yang pokok, dan meruntuhkan sekat informasi serta bahasa.**

DharmaTube (**https://dharmatube.tv**) mengumpulkan ajaran Buddha dari YouTube, dari semua tradisi dan dalam semua bahasa, lalu menatanya dan menerjemahkannya ke bahasa lain, agar siapa pun yang ingin belajar Dharma dapat menemukan ceramah yang layak didengar, dan memahaminya.

![Halaman utama DharmaTube](docs/screenshot.png)

## Bangun perpustakaan serupa untuk keyakinan Anda sendiri

Kami menerbitkan arsitektur dan desain DharmaTube agar siapa pun dapat membangun perpustakaan seperti ini sesuai dengan keyakinannya sendiri. DharmaTube adalah yang pertama dibangun di atasnya. Perpustakaan Anda bisa saja JesusTube, atau tube milik Anda sendiri.

Setiap tradisi punya ajaran yang patut dijaga dan diwariskan: khotbah, ceramah, kuliah, lantunan, dan doa, yang direkam oleh komunitasnya selama bertahun-tahun. Banyak di antaranya sudah ada di YouTube, tetapi tersebar, dan hanya didengar oleh orang yang berbicara dalam bahasanya. Mulai sekarang, setiap agama dan setiap aliran dapat meninggalkan bahan berharga yang dijaga dan diwariskan ke masa yang akan datang.

Anda mendapatkan seluruh sistem yang sudah berjalan: daftar kanal yang menjadi masukan bagi sebuah pipeline pemrosesan, situs di Cloudflare, pencarian berdasarkan makna, judul dan subtitel yang diterjemahkan ke bahasa pembaca, kurator AI yang menyebutkan sumbernya, akses untuk agen AI, dan batasan yang menjaga biaya tetap kecil. Anda membawa apa yang hanya bisa dibawa oleh tradisi Anda: kanal-kanalnya, apa yang termasuk dalam perpustakaan dan apa yang tidak, aliran dan istilahnya, serta namanya sendiri. Saat ini hal itu belum cukup dengan mengubah satu pengaturan: sebagian istilah Buddhis DharmaTube masih tertulis di dalam kode. [`docs/BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md) (dalam bahasa Inggris) mendaftar setiap berkas yang perlu diubah, secara berurutan, dan seberapa kecil Anda bisa memulai.

Tube yang sejauh ini dibangun di atas sistem ini:

- **DharmaTube** (https://dharmatube.tv): ajaran Buddha, lintas tradisi dan bahasa.

Jika Anda sedang membangun satu, buka issue "I am building a tube", dan kami akan mencantumkannya di sini setelah situsnya aktif.

## Mengapa kami membuatnya

Belum pernah ada begitu banyak ajaran Buddha dalam jangkauan seperti hari ini. YouTube menyimpan jauh lebih dari satu juta, dari semua tradisi dan dalam semua bahasa. Namun bagi orang yang ingin belajar, semuanya tercerai-berai: ceramah yang baik terkubur di bawah apa yang diutamakan algoritma rekomendasi, dan sebaik apa pun seorang guru meditasi Myanmar atau seorang khenpo Tibet mengajar, orang yang tidak berbicara dalam bahasanya tidak pernah mendengarnya.

Kami ingin siapa pun yang ingin belajar Dharma, apa pun bahasanya dan dari tradisi mana pun ia memulai, dapat menemukan ajaran yang layak didengar, dan memahaminya. DharmaTube tidak mengajar, dan tidak berbicara atas nama guru mana pun. Yang kami lakukan adalah menemukan ajaran yang baik, menatanya, menerjemahkannya, dan menyampaikannya kepada orang-orang yang sedang mencari.

Dalam jangka panjang, kami berharap bahasa maupun aliran tidak lagi menghalangi seseorang dari Dharma: agar seseorang dapat mendengar, dalam bahasanya sendiri, bagaimana para guru di seluruh dunia menjelaskan teks yang sama.

## Mengapa terbuka, dan apa arti kesetaraan di sini

Ada dua alasan. Yang pertama adalah perpustakaan ini sendiri. Ajaran-ajaran itu milik para guru dan komunitas yang menyampaikannya, dan pekerjaan mengumpulkannya terlalu besar untuk satu kelompok saja. Karena itu kodenya, daftar kanalnya, pertanyaan-pertanyaan yang menentukan kanal mana yang masuk, dan glosarium yang menjaga nama dan istilah tetap sama di semua bahasa, semuanya terbuka, bagi siapa pun untuk dipakai, dikoreksi, dan ditambah. Yang kedua, cara membangunnya adalah milik semua orang: keyakinan apa pun dapat mengambil arsitektur dan desainnya untuk membangun perpustakaannya sendiri.

Kesetaraan di sini berarti empat hal sederhana.

- **Kami tidak menerbitkan skor atau peringkat untuk kanal mana pun.** Sebuah kanal ada dalam daftar atau tidak. Setiap kanal dimasukkan ke dalam satu tradisi dan aliran serta satu jenis konten. Vihara kecil yang mengajar dalam bahasa Myanmar dinilai dengan standar yang sama seperti kanal besar berbahasa Inggris.
- **Banyak bahasa berdampingan.** Daftar ini memuat kanal dalam lebih dari 40 bahasa, dari hampir 60 negara dan wilayah. [`docs/LANGUAGES.md`](docs/LANGUAGES.md) menampilkan semuanya dalam urutan abjad; bahasa dengan dua kanal dicantumkan dengan cara yang sama seperti bahasa dengan delapan ratus kanal.
- **Setiap tradisi dengan istilahnya sendiri.** Aliran-aliran dijelaskan sebagaimana mereka menjelaskan diri sendiri, pengakuan yang masih diperdebatkan ditampilkan berdampingan, dan di mana tradisi-tradisi berbeda pendapat, AI menyajikan setiap pandangan beserta sumbernya dan tidak memutuskannya.
- **Milik bersama.** Daftar ini tumbuh lewat orang-orang yang mengenal setiap bahasa dan tradisi, dan apa pun yang ditambahkan siapa saja tetap terbuka bagi semua orang dengan cara yang sama.

Situs ini tetap harus memilih ceramah mana yang tampil lebih dulu di sebuah halaman. Sebagian besar pilihan itu menyangkut satu ceramah dan orang yang mendengarkannya: apakah ceramah itu lengkap, apakah layak didengar lagi, apakah cocok didengar pertama kali. Jumlah penayangan tidak berperan sama sekali, dan tidak ada kanal yang boleh memenuhi satu daftar. Situs yang aktif saat ini juga memberi sedikit dorongan dari sebuah nilai internal per kanal yang tidak dipublikasikan. [`docs/STANDARD.md`](docs/STANDARD.md) (dalam bahasa Inggris) menjelaskan apa itu, dan perpustakaan yang dibangun dari daftar yang dipublikasikan memperlakukan setiap kanal secara setara.

## Ikut serta

Anda tidak perlu menulis kode untuk membantu.

- **Rawat bahasa yang Anda kuasai.** Usulkan kanal yang belum ada, periksa kanal yang sudah ada di daftar, perbaiki kata dan nama dalam bahasa itu di glosarium, tinjau teks situs dalam bahasa itu. [`docs/LANGUAGES.md`](docs/LANGUAGES.md) memuat semua bahasa; buka issue "Help with a language" dan nama Anda akan dicantumkan di [`CONTRIBUTORS.md`](CONTRIBUTORS.md) di bawah bahasa tersebut. Terjemahan halaman ini ke bahasa lain, atau koreksi untuk terjemahan ini, juga kami sambut, melalui issue tersebut atau sebagai pull request.
- **Usulkan kanal**, terutama dalam bahasa atau tradisi yang belum ada di daftar: issue "Suggest a channel" berisi tautan, siapa pengelolanya, dan mengapa kanal itu layak masuk.
- **Perbaiki glosarium**: istilah, teks, dan nama guru dalam setiap bahasa ([`glossary/`](glossary)).
- **Bagikan transkrip yang berhak Anda bagikan.** Banyak ceramah belum memiliki transkrip, dan tanpa transkrip tidak ada terjemahan. Itulah pekerjaan utama mulai sekarang, satu bahasa demi satu bahasa.
- **Laporkan masalah**: label atau terjemahan yang salah, video atau kanal yang tidak semestinya tercantum, bug.
- **Kode**: pull request dipersilakan.

[`CONTRIBUTING.md`](CONTRIBUTING.md) (dalam bahasa Inggris) menjelaskan cara kerja masing-masing. Pemilik kanal yang ingin kanalnya dikeluarkan dari DharmaTube dapat menulis ke hello@dharmatube.tv. Masalah keamanan dikirim ke alamat yang sama, bukan lewat issue.

## Lisensi

Siapa pun boleh menggunakan, mengadaptasi, dan menjalankan DharmaTube, untuk tujuan apa pun, dan apa yang mereka tambahkan tetap terbuka bagi semua orang dengan cara yang sama. Itulah sebabnya kodenya berada di bawah AGPL-3.0-or-later ([`LICENSE`](LICENSE)), sedangkan daftar kanal, standar, dan glosarium berada di bawah CC BY-SA 4.0 ([`LICENSE-DATA`](LICENSE-DATA)). Nama dan logo DharmaTube tidak dilisensikan.

## Selengkapnya

Isi repositori, cara menjalankannya secara lokal, cara men-deploy versi Anda sendiri, biaya, dan pengujian: di [`README.md`](README.md) berbahasa Inggris. Untuk membangun perpustakaan bagi keyakinan lain: [`docs/BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md) (dalam bahasa Inggris). Situsnya: https://dharmatube.tv

Halaman ini adalah draf pertama yang diterjemahkan dari bahasa Inggris; koreksi dari orang-orang yang menguasai bahasa Indonesia kami terima dengan senang hati.
