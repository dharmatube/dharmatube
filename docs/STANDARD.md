# DharmaTube channel standard v1 (2026-11-04)

In one sentence: **a channel first passes six hard gates, then gets a score out of 100 from five parts, and the score decides its band: featured, listed or reserve.** The site files channels along two lines: lineage and school (who the channel is) and content type (what it mainly posts); within one tradition, channels are ordered in four layers. Language and region are recorded as fields.

We choose the channels, and the AI then chooses the best talks from them. Most of what keeps people from the Dharma is language and school, so channels in smaller languages and from smaller communities are not held back by low subscriber counts: official channels, monastic communities and institutions have no subscriber minimum.

The data stores the bands under their Chinese names: `主推` (featured), `收录` (listed), `候补` (reserve); `不收` means not included.

## 1. Hard gates (failing any one keeps the channel out)

| gate | rule |
|---|---|
| G1 a real channel | The channel id has been checked; an official channel must belong to whom it claims (handle, name and description agree). Secondary channels under the same name, reupload channels, clip channels and squatted empty channels are never included. Unsigned Dharma compilations where you cannot tell who is speaking, or that look AI-generated, are not included either, however many subscribers they have. One exception, see kind = lineage: when a teacher who has died has no official channel, an archive channel kept by recognized students or a foundation is included, and `why` says who keeps it. Another exception (since 2026-11-09): when a well-known teacher has no official channel and only channels compiled by students or followers, the most complete one is included with kind `archive`; the site marks it "unofficial compilation", and its layer goes no higher than listed |
| G2 share of Dharma | At least half of the videos are Dharma: talks, teaching on sutras and treatises, meditation, chanting, Buddhist scholarship, Buddhist art and history, Buddhist news. Channels mainly about general spirituality, general mindfulness, Chinese classical learning in general or travel are not included |
| G3 enough videos | At least 10 videos. Official channels (kind = official) are not held to the video count: a seed whose flags say `exempt` is held to neither G3 nor G4 (since 2026-11-09) |
| G4 active, or of archival value | An upload in the last 24 months; or no longer updated, but with at least 20 videos and kind official / lineage / pro / archive; an official channel marked `exempt` is included even when it has stopped; or a creator with at least 100 videos and at least 10,000 subscribers. The Dharma does not go out of date, so archives count the same as new channels |
| G5 minimum size | Creators (kind = creator / creator-pro) need at least 1,000 subscribers; official channels, monastic communities, institutions and scholars have no minimum |
| G6 right view and good will | See below |

### G6 in detail

**Not included:**
- Organizations, and their channels, that the mainstream Buddhist bodies of their region have publicly judged to be outside Buddhism while presenting themselves as Buddhist.
- Channels mainly about fortune telling, feng shui, changing one's luck, paid rites for the dead, selling ritual objects, or raising money through animal release.
- Channels that stir up ethnic or religious hatred (whatever the tradition, whatever the country).
- Channels mainly given to attacking other traditions or other teachers.
- Channels mainly given to political propaganda.

**When a teacher faces serious allegations:**
- Where a court ruling or an independent investigation has confirmed sexual abuse or a serious financial crime, the teacher's own channel and archive channels centered on that teacher are not included.
- Where there are only media reports and nothing is settled, the seed is marked `?` and the maintainers decide.

**How it is written down:**
- The grounds for a decision go only into the maintainers' review notes (`data/review-<group>.md`, ignored by git, not published): facts and source links, no judgments. The `why` field is public and gives only the positive reason.
- Where legitimacy is disputed and each side has its own followers (for example, the recognition of two Karmapas), each is included as it describes itself and shown side by side; the platform does not decide.

## 2. Score (out of 100)

| part | points | how it is given |
|---|---|---|
| authority: kind | 40 | official 40: monasteries, monastic communities, foundations, Buddhist colleges, research institutes, publishers, or the official channel of a teacher and their team · lineage 36: the archive channel of a teacher who has died, kept by recognized students or a foundation · archive 32: an unofficial compilation channel of a well-known teacher who has no official channel (band and layer go no higher than listed) · pro 32: the personal or unofficial channel of a fully ordained monastic, a teacher recognized by a lineage, a Buddhist scholar or a Buddhist media outlet · creator-pro 24: a lay teacher or creator with solid study and practice behind them, who publishes well-made work steadily and is cited by peers · creator 12: an ordinary creator |
| relevance: dharma | 20 | core 20: over 90 % Dharma · major 14: 70 to 90 % · half 8: half |
| activity | 15 | last upload ≤ 30 days 15 · ≤ 90 days 12 · ≤ 12 months 9 · ≤ 24 months 5 · stopped, but of archival value 2 |
| size | 15 | subscribers ≥ 1 million 15 · ≥ 100,000 12 · ≥ 10,000 9 · ≥ 1,000 6 · fewer 3 |
| depth | 10 | videos ≥ 500 10 · ≥ 100 8 · ≥ 30 5 · ≥ 10 2 |

kind and dharma are judged by a person (or an agent) and written into the seed; activity, size and depth are computed by the scripts from the channel's figures (section 6).

| total | band | meaning |
|---|---|---|
| ≥ 85 and subscribers ≥ 3,000 | featured (`主推`) | pulled first, labeled first, translated first |
| 60–84 | listed (`收录`) | the main list |
| 45–59 | reserve (`候补`) | kept on file and watched; not in the main list |
| < 45, or a hard gate failed | not included (`不收`) | |

## 3. Lineage and school, content type, and the four layers

The one source is `pipeline/taxonomy.py`. `category` is still the fine-grained internal label, and `band` and `score` stay in the data, where they are used to work out the layer. The site shows and orders channels by the three fields below only.

### Lineage and school: `school` (31)

Every school belongs to one tradition. A channel that belongs to a tradition but cannot be said to belong to one school has an empty `school`; the site shows it under that tradition as "General".

| tradition | slug | name | what it holds (examples) |
|---|---|---|---|
| Theravada | `thai-forest` | Thai Forest | Ajahn Chah's lineage and its monasteries abroad (Abhayagiri, Amaravati, Wat Pah Nanachat), Buddhadāsa Bhikkhu |
| Theravada | `thai-lao` | Thailand & Laos | monasteries and teachers of Thailand and Laos, such as Luang Por Pramote |
| Theravada | `myanmar` | Myanmar: Insight & Abhidhamma | the lineages of Mahāsī, Pa-Auk, Mogok and Goenka, insight meditation centers in Myanmar and abroad, teaching of the Abhidhamma |
| Theravada | `sri-lanka` | Sri Lanka | monasteries and teachers of Sri Lanka |
| Theravada | `cambodia` | Cambodia | Theravada monasteries of Cambodia and of the Khmer people |
| Theravada | `south-asia` | Bangladesh & India | Theravada monasteries in Bangladesh, among the Chakma and across India |
| Theravada | `theravada-global` | Theravada worldwide | Theravada monasteries in Europe, the Americas, Australia, Malaysia, Singapore and elsewhere; Theravada monks who belong to none of the national schools above |
| Theravada | `insight` | Western Insight | Spirit Rock, IMS, Dharma Seed, Tara Brach, Jack Kornfield |
| Mahayana | `chan` | Chinese Chan | the lineage of Xuyun, Sheng Yen, Wei Chueh, Chi Chern, Minghai, Bailin Chan Monastery |
| Mahayana | `pure-land` | Chinese Pure Land | the lineage of Yin Guang, Donglin Temple, Ven. Da'an, Ven. Hui Lu, Ven. Dao Zheng |
| Mahayana | `chinese-doctrinal` | Tiantai, Huayan, Yogācāra & Vinaya | centers and teachers of the Tiantai, Huayan, Yogācāra, Madhyamaka and Vinaya schools |
| Mahayana | `humanistic` | Humanistic Buddhism | general centers such as Fo Guang Shan, Tzu Chi and Ling Jiou Mountain; monastics and lay teachers who teach Chinese Buddhism as a whole |
| Mahayana | `japanese-zen` | Japanese Zen | the head temples and teachers of Sōtō, Rinzai and Ōbaku, and their Western lineages |
| Mahayana | `japanese-pure-land` | Jōdo & Shin | Jōdo-shū, Jōdo Shinshū, Yūzū Nembutsu-shū |
| Mahayana | `shingon-tendai` | Shingon, Tendai & Nara schools | Kōyasan Shingon-shū, the Tendai-shū of Mount Hiei, Shugendō, Kegon-shū, Hossō-shū, Risshū |
| Mahayana | `nichiren` | Nichiren | the Nichiren schools, Soka Gakkai included |
| Mahayana | `korean` | Korean Buddhism | the Jogye Order, the Taego Order, Jungto Society, the Kwan Um School of Zen |
| Mahayana | `won` | Won Buddhism | Won Buddhism |
| Mahayana | `plum-village` | Plum Village | Thich Nhat Hanh and the Plum Village practice centers |
| Mahayana | `vietnamese` | Vietnamese Buddhism | the Trúc Lâm Zen school, Vietnamese Pure Land, the Mendicant (Khất Sĩ) Sangha, Vietnamese teachers everywhere |
| Tibetan | `nyingma` | Nyingma | Nyingma monasteries and teachers, the Dzogchen lineages |
| Tibetan | `kagyu` | Kagyu | Karma, Drikung, Drukpa and Shangpa Kagyu, Tergar |
| Tibetan | `sakya` | Sakya | the Sakya Trizin, Ngor, Tsar, Sakya monasteries and centers |
| Tibetan | `gelug` | Gelug | the Dalai Lama's official channels, FPMT, the three great monasteries, Sravasti Abbey |
| Tibetan | `jonang-rime` | Jonang & Rimé | the Jonang school, Rimé teachers, Shambhala |
| Tibetan | `bon` | Bön | Bön monasteries and teachers |
| Tibetan | `himalaya` | Nepal & Himalaya | Nepal, Tamang, Newar, Ladakh |
| Secular | `secular` | Secular Dharma | secular Dharma, recovery groups grounded in the Dharma |
| Across traditions | `navayana` | Navayana | Ambedkar's Navayana Buddhism in India |
| Across traditions | `new-regions` | Emerging regions | Buddhist communities in Russia, Indonesia, Latin America and elsewhere |
| Across traditions | `cross` | Across traditions | institutions, media and teachers that belong to no one tradition |

### Content type: `content` (11)

| slug | name | what it holds (examples) |
|---|---|---|
| `teaching` | Teachings | the default. Talks and sutra lectures by centers and teachers |
| `meditation` | Guided meditation | meditation guidance with Buddhist roots |
| `canon` | Texts & translation | 84000, SuttaCentral, CBETA, Buddhist publishers, Pali and Abhidhamma literature |
| `academic` | Scholarship | university centers of Buddhist studies, Buddhist colleges, Buddhist scholars |
| `science` | Mind science | Mind & Life Institute, contemplative science, Buddhist psychology |
| `media` | Media | Korea's BBS and BTN, Da Ai, Beautiful Life TV, Lion's Roar, Tricycle |
| `talk` | Films, interviews & podcasts | Buddhist documentaries, Dharma interviews, Dharma podcasts |
| `chant` | Chanting | monastic chanting, liturgical chanting, Tibetan sacred sound |
| `art` | Art & pilgrimage | Dunhuang, the Rubin Museum, pilgrimage to the holy sites, Buddhist art history, film archives |
| `beginner` | Beginners & children | introductions to the Dharma, the life of the Buddha and Jātaka tales, animation, Buddhism for children |
| `care` | End-of-life care & chaplaincy | care for the dying, Buddhist chaplains |

### How the school and the content type are worked out

1. School: first from `category` (the `CAT_SCHOOL` table); failing that, from the old tier letter in the seed's first column (useful only while the group files still carry that column); then by language, to a national school (for example, Theravada + Burmese → `myanmar`); cross-tradition channels go to `cross`, secular ones to `secular`; if nothing fits, the school is left empty (General).
2. Content type: first from `category` (the `CAT_CONTENT` table); failing that, from the old tiers S–Z; otherwise `teaching`.
3. The merged `channels/channels-v1.jsonl` already carries `school` and `content` and no longer carries the tier letter. A row that already has a `school` keeps it when the fields are worked out again.

### The four layers: `layer`

| layer | slug | rule | ranking bonus |
|---|---|---|---|
| Core | `core` | featured | +100 |
| Major | `major` | listed, with a score ≥ 85 | +40 |
| Listed | `listed` | the other listed channels | 0 |
| Watch | `watch` | reserve | −40 |

A reviewer can give a channel a `layer_cap` (for example "listed, not major"); it only ever pushes the layer down, never up. Layers are used only for ordering, and the site shows no badge for them (the watch layer may carry a small mark). The bonus only compares channels within one tradition: tradition and school pages use it; lists across traditions do not.

### Filing rules

1. `category` takes one value, for what the channel mainly is. Centers and teachers that belong to a school get the school's subcategory (`thai-forest`, `gelug`, `soto` …); institutions and media across traditions get a content subcategory (`academic`, `media`, `chant` …).
2. The lineage of a teacher or a center comes before the form of the content. A Chinese monastic who teaches both Yogācāra and Pure Land is filed by what they mainly teach; when unsure, `humanistic`.
3. Branches abroad follow their parent lineage: Plum Village's US centers are `plum-village`; FPMT centers are `gelug`; Goenka's Vipassana is `myanmar`.
4. One organization with channels in several languages: every one whose content is clearly different is included (both the Chinese and the English Tergar channels), and so are translated and dubbed ones, because language is the barrier we set out to remove. This is the opposite of keeping only the main channel.
5. When a teacher and their monastery each have a channel, both are included.
6. A channel mainly of chanting gets `category` `chant`, and its content type is chanting; `tradition` gives its actual tradition.

## 4. The fields of each record

| field | value |
|---|---|
| tier | old field: the tier letter in the first column of the seed and group files, only a fallback when working out the school and the content type; the site does not use it; new seeds may write `-` |
| category | internal subcategory, in English with hyphens: thai-forest · mahasi · pa-auk · chan · pure-land · tiantai · huayan · yogacara · vinaya · humanistic · nyingma · kagyu · sakya · gelug · jonang · rime · bon · soto · rinzai · jodo · shin · shingon · tendai · nichiren · seon · won · thien · plum-village · truc-lam · insight · secular · navayana · academic · canon · media · chant · art · beginner · science … |
| language | the main language, ISO code: en zh zh-Hant ja ko vi th my si km lo bo hi ne bn id es pt fr de it ru mn … |
| region | two-letter country code (th mm lk cn tw hk my sg jp kr vn in np us gb au …); `global` for a worldwide channel |
| tradition | theravada · mahayana · vajrayana · secular · pan (across traditions) |
| kind | official · lineage · pro · archive · creator-pro · creator |
| dharma | core · major · half |
| subscribers / videos / last_upload_days | filled in by script |
| score / band / gates | computed by script |
| why | one line: why the channel can be trusted. Plain, facts only |
| school / content / layer | computed by `pipeline/taxonomy.py`, see section 3 |
| layer_cap | optional, set by a reviewer: lowers the highest layer the channel can reach; in the seed's flags, `cap=listed` and the like. kind = archive is capped at listed automatically |
| gate_exempt | optional: an official channel not held to G3 and G4; in the seed's flags, `exempt` |

## 5. Numbers

There is no target count for any school. Every real channel that passes the gates is included: none is dropped because a school already has many channels, and the standard is not lowered to fill a quota.

## 6. How channels are checked

1. Seeds are written in the v1 format (see `CONTRIBUTING.md`), with optional flags in column 12 (`exempt`, `cap=<layer>`, see `pipeline/verify_channels.py`). A batch of additions checked through the API is written to `data/additions-<date>.json` and put into the seeds and the list with `pipeline/apply_additions.py`. When the handle is uncertain, leave it empty and give search terms; when the channel is certainly the right one but its name does not match, put `!` before the handle to force it.
2. Channels are checked only through the YouTube Data API (`channels.list`: channel id, name, subscribers, video count; the latest upload is read from the videos the API returns). No web pages are read: since 2026-11-27 `verify_channels.py` no longer goes online. It used to read YouTube's pages, which the API Developer Policies forbid (III.E.6, III.I.14). The list files no longer store subscribers, video counts or the latest upload either: statistics may be kept for at most 30 days (III.E.4.b), so they live only in the `api_*` columns of the pipeline database and are refreshed every month.
3. Squatted empty channels and reupload channels are deleted; a real channel whose name does not match gets `!handle` in the seed.
4. When unsure, put `?` before the seed's first column (the old tier column), say what is uncertain, and leave it out of the totals.
