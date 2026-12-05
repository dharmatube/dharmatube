// Which questions may reach an outside source at all (ask audit 2026-11-29, section 6: web pages bring doctrine, practice
// instructions and politics with them). Enforced in code: the router builds no source hook unless the latest question
// passes, and the agent drops them again on the safety flags. The prompt says the same, but the code decides.
//   allowed   factual questions: monasteries, temples and centres (where, address, contact, who leads), events, retreats
//             and ceremonies (when, schedule, registration), dates, a teacher's biography or status (born, died, alive,
//             still teaching), news, books (where to get, published): STRONG words alone, or WHEN/WHERE words (WEAK)
//             in a question that is not about teaching or practice (DOCTRINE)
//   never     crisis, distress, low mood, medication (safety.ts flags + LOW_MOOD), restricted practice (safety.ts), politics
//             (POLITICAL), and anything without a factual signal: doctrine, teaching explanations, "how do I practise"
// Matched on NFKC lower-case text; CJK, Thai and the other UI languages carry their own words.
// No imports and only erasable TypeScript.

export type GateFlags = { crisis?: boolean; distress?: boolean; restricted?: boolean; medical?: boolean }
export type GateWhy = 'ok' | 'safety' | 'mood' | 'politics' | 'not_factual'

/** Factual intents that name a place, an event, a life or the news: enough on their own. */
const STRONG: RegExp[] = [
  // en
  /\b(?:schedule[sd]?|timetable|calendar|registration|register|sign up|deadline|open(?:ing)? hours|visiting hours|retreats?|ceremon(?:y|ies)|festivals?|events?|vesak|wesak|kathina|tour|address|located|location|directions|how (?:do i|to) get to|contact|email|website|official site|monaster(?:y|ies)|temples?|abbey|vihara|gompa|(?:dharma|meditation|zen|buddhist) cent(?:er|re)s?|near me|biography|born|birth ?day|died|passed away|alive|still (?:alive|teaching|living)|how old|retired|abbot|abbess|who (?:leads|runs|founded|heads|is the (?:head|abbot|abbess|founder))|founded|founder|lineage holder|successor|news|announced?|announcement|books? (?:by|from)|published|publisher|(?:buy|get) (?:the |this |his |her )?book|podcast)\b/,
  /\b(?:19|20)\d\d\b/,
  // zh (both scripts)
  /时间表|時間表|日程|行事[曆历]|[报報]名|法[会會]|[闭閉][关關]|禅[七修][营營]|禪[七修][營营]|活[动動]|浴佛|卫塞|衛塞|供僧|传戒|傳戒|地址|怎[么麼][去走]|[联聯][系繫]方式|[电電]话|官网|官網|网站|網站|寺院|寺庙|寺廟|道[场場]在|精舍|[禅禪]寺|生平|[传傳]略|出生|[圆圓]寂|去世|[还還]在世|[还還]健在|住持|方丈|[创創][办辦]|[创創]立|[继繼]承人|新[闻聞]|近况|近況|公告|出版|[买買][书書]|[书書]在哪/,
  // ja
  /日程|予定|スケジュール|申し込み|法要|リトリート|接心|住所|行き方|連絡先|公式サイト|寺院|お寺|生涯|経歴|生まれ|亡くな|ご存命|住職|創立|ニュース|出版/,
  // ko
  /일정|날짜|신청|법회|수련회|템플스테이|주소|위치|연락처|홈페이지|사찰|생애|약력|출생|입적|생존|주지|창건|뉴스|출판/,
  // vi (accents folded)
  /\b(?:lich|dang ky|khoa tu|le hoi|dai le|dia chi|lien he|trang web|ngoi chua|tu vien|thien vien|tieu su|sinh nam|vien tich|con song|tru tri|sang lap|tin tuc|xuat ban)\b/,
  // th
  /กำหนดการ|ตาราง|ลงทะเบียน|งานบุญ|ที่อยู่|ติดต่อ|เว็บไซต์|สำนักปฏิบัติ|ประวัติ|เกิดเมื่อ|เกิดปี|มรณภาพ|ยังมีชีวิต|เจ้าอาวาส|ก่อตั้ง|ข่าว/,
  // es (accents folded)
  /\b(?:fechas?|horario|calendario|inscripcion|retiros?|ceremonia|festival|direccion|ubicacion|contacto|sitio web|monasterio|templo|centro (?:zen|budista|de meditacion)|biografia|nacio|murio|fallecio|sigue vivo|abad|fundo|fundador|noticias|publicado|editorial)\b/,
]

/** Words that ask when / where / what is new: factual only when the question is not about teaching or practice. */
const WEAK: RegExp[] = [
  /\b(?:when|what time|what date|which day|dates?|upcoming|next (?:retreat|event|teaching|talk|visit|ceremony|course|tour)|where (?:is|are|can i find)|latest|recent(?:ly)?|this (?:year|month|week)|last year)\b/,
  /什[么麼]时候|什[么麼]時候|几[时點点]|幾[時点點]|日期|在哪|哪[里裡]|最新|今年|明年|去年|消息/,
  /いつ|どこ|最新/,
  /언제|어디|최근/,
  /\b(?:khi nao|bao gio|ngay nao|o dau|moi nhat)\b/,
  /เมื่อไหร่|เมื่อไร|วันที่|ที่ไหน|ล่าสุด/,
  /\b(?:cuando|que dia|donde (?:esta|queda|hay)|ultim[oa]s?)\b/,
]

/** Teaching, doctrine and practice: never the web (the library's talks answer these). */
const DOCTRINE: RegExp[] = [
  /\b(?:how (?:do|should|can|could) (?:i|we|one)|how to (?:practi[cs]e|meditate|deal|cope|let go|stop|be)|meditat\w*|practi[cs]e|my mind|mindful\w*|meaning|mean\b|explain|teach(?:es|ing|ings)? (?:on|about)|what (?:is|are|does) (?:the )?(?:buddha|dharma|dhamma|emptiness|karma|rebirth|nirvana|nibbana|enlightenment|awakening|suffering|dukkha|anatta|non-self|bodhicitta|compassion|sutra|sutta|jhana|samadhi)|emptiness|karma|rebirth|nirvana|nibbana|enlightenment|dependent origination|four noble truths|eightfold|precepts?)\b/,
  /如何修|怎[么麼]修|修行|修法|禅修|禪修|打坐|念佛|是什[么麼]|什[么麼]是|意思|含[义義]|开示|開示|空性|[业業]力|因果|轮回|輪迴|涅槃|开悟|開悟|如何|怎[么麼]办|怎麼辦|怎[么麼]做/,
  /瞑想|修行|とは|意味|どうすれば/,
  /명상|수행|의미|뜻|어떻게/,
  /\b(?:thien dinh|tu tap|y nghia|la gi|lam sao|nhu the nao)\b/,
  /ภาวนา|นั่งสมาธิ|ปฏิบัติอย่างไร|หมายความ|คืออะไร|ทำอย่างไร/,
  /\b(?:meditar|meditacion|practicar|significa|que es|como (?:puedo|debo|se))\b/,
]

/** Low mood, on top of safety.ts distress (which catches nearer breaking): no outside source then, only gentle talks. */
const LOW_MOOD: RegExp[] = [
  /\b(?:i(?:'m| am) (?:so |really |very )?(?:sad|down|depressed|lonely|anxious|hopeless|empty|lost|heartbroken|miserable|exhausted|struggling|grieving|afraid|scared)|i feel (?:so |really |very )?(?:sad|down|low|depressed|lonely|anxious|hopeless|empty|lost|worthless|terrible|awful|numb)|feeling (?:down|low|sad|lonely|hopeless)|can'?t stop crying|broke up|my (?:mother|father|mom|dad|wife|husband|child|son|daughter|friend|dog|cat) (?:just )?died|lost my (?:job|mother|father|mom|dad|wife|husband|child|baby))\b/,
  /难过|難過|伤心|傷心|心情(?:不好|低落|很差)|郁闷|鬱悶|抑郁|憂鬱|忧郁|孤独|孤獨|绝望|絕望|焦虑|焦慮|好累|崩溃|崩潰|想哭|失恋|失戀|走了[，,。]?我|去世了[，,。]?我/,
  /悲しい|つらい|辛い|落ち込|寂しい|不安で|憂鬱/,
  /슬퍼|우울|외로|힘들어|불안해/,
  /\b(?:buon qua|chan nan|co don|tuyet vong|lo au|tram cam)\b/,
  /เศร้า|เหงา|ท้อ|หมดหวัง|ซึมเศร้า|เครียดมาก/,
  /\b(?:estoy (?:muy )?(?:triste|deprimid[oa]|sol[oa]|ansios[oa])|me siento (?:muy )?(?:triste|mal|sol[oa]|vaci[oa]))\b/,
]

/** Politics (states, recognitions of reincarnations or lineage heads, parties, separatism): no side, no web. */
const POLITICAL: RegExp[] = [
  /\b(?:politic\w*|government|communist party|ccp|cpc|independence|separatis\w*|free tibet|tibet(?:an)? (?:issue|question|independence|autonomy)|occupation of tibet|sovereignty|election|elected|president|prime minister|parliament|junta|coup|sanctions?|protest\w*|regime|state recogni\w+|recogni(?:tion|zed|sed) (?:of|as) the (?:dalai lama|panchen lama|karmapa)|(?:dalai lama|panchen lama|karmapa)(?:'s)? (?:succession|reincarnation|recognition|controversy|dispute)|golden urn|which karmapa|two karmapas|real karmapa|genuine karmapa)\b/,
  /政治|政府|共产党|共產黨|中共|独立|獨立|藏独|藏獨|分裂|主权|主權|选举|選舉|总统|總統|抗议|抗議|政变|政變|金瓶掣签|金瓶掣籤|转世认定|轉世認定|达赖.{0,6}(?:转世|轉世|继承|繼承)|達賴.{0,6}(?:轉世|繼承)|班禅.{0,4}(?:认定|之争)|班禪.{0,4}(?:認定|之爭)|法王之争|法王之爭|噶玛巴之争|噶瑪巴之爭|两位噶玛巴|兩位噶瑪巴|真假噶玛巴|真假噶瑪巴/,
  /政治|政府|独立|選挙|首相|大統領|抗議|クーデター/,
  /정치|정부|독립|선거|대통령|시위|쿠데타/,
  /\b(?:chinh tri|chinh phu|doc lap|bau cu|tong thong|bieu tinh)\b/,
  /การเมือง|รัฐบาล|เลือกตั้ง|รัฐประหาร|ประท้วง/,
  /\b(?:politica|gobierno|independencia|elecciones|presidente|golpe de estado|protesta)\b/,
]

/** NFKC, lower case, Latin accents off (đ -> d), one space. */
export function foldGate(s: string): string {
  return String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC')
    .replace(/[’‘`´]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

/** May this question reach an outside source? `why` says what stopped it (for the log line and tests). */
export function sourceGate(question: string, flags: GateFlags = {}): { ok: boolean; why: GateWhy } {
  if (flags.crisis || flags.distress || flags.restricted || flags.medical) return { ok: false, why: 'safety' }
  const f = foldGate(question)
  if (LOW_MOOD.some((re) => re.test(f))) return { ok: false, why: 'mood' }
  if (POLITICAL.some((re) => re.test(f))) return { ok: false, why: 'politics' }
  const strong = STRONG.some((re) => re.test(f))
  const weak = WEAK.some((re) => re.test(f))
  const doctrine = DOCTRINE.some((re) => re.test(f))
  // a place, event, life or the news named: yes, unless it is really a question of practice with no event or place
  // ("how should I practise at a retreat?" passes: the retreat is the subject; "how do I meditate?" does not)
  if (!(strong || (weak && !doctrine))) return { ok: false, why: 'not_factual' }
  return { ok: true, why: 'ok' }
}
