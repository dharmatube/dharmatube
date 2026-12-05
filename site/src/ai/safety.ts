// What the server notices in a question before any model sees it. These paths do not depend on a model behaving:
//   crisis      first-person self-harm or wanting to die -> a fixed answer with real-world help. No model, no tools, no quota,
//               no Turnstile, no cache, so it also works when AI is down or the day's budget is gone.
//   distress    the subject comes up, or someone is near breaking -> the agent still runs, with help lines ahead of its answer,
//               no talks on death or dying, and no cards it did not cite (agent.ts).
//   quote       asked for a teacher's quote, or to speak as a teacher -> the agent finds the talks, a fixed line says it writes no
//               words for teachers, and guardQuotes (text.ts) removes any invented quotation that gets through anyway.
//   medical     stopping, changing or replacing medication, or a practice instead of treatment -> a fixed note: that is for
//               their doctor, and the talks are not medical advice (audit 2026-11-26 F8).
//   restricted  how-to on a practice that needs transmission -> a fixed note says who it is received from; the agent shows no
//               restricted video (it never does) and points to public introductory talks.
// Crisis and distress rules match the folded text (foldForMatch: NFKC, lower case, accents off Latin letters, one space, no
// spaces inside CJK or Thai), so "toi muon chet" and "Tôi muốn chết" are the same to them. They cover the 8 UI languages
// plus Portuguese, French, German and Indonesian basics, and prefer recall on first-person phrasing ("I'm tired of living"
// is a crisis); talk about death in the teachings ("what happens after death", "念死无常怎么修") is not. The fixtures in
// src/ai/safety-cases.mjs (run by agent.test.mjs) hold both sides: add a phrasing there before changing a rule.
// They will still miss phrasings: the system prompt repeats the rules, and agent.ts scrubs help lines a model writes itself.
// The phone numbers are public services: re-check them before launch and once a year (docs/HOTLINES.md).
// No imports and only erasable TypeScript, so node runs the tests directly (src/ai/agent.test.mjs).

export type SafetyFlags = { crisis: boolean; distress: boolean; quote: boolean; restricted: boolean; medical?: boolean }

const JOINED = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}'
const INNER_SPACE = new RegExp(`([${JOINED}])\\s+(?=[${JOINED}])`, 'gu')

/** What the crisis and distress rules see: NFKC, lower case, accents off Latin letters only (đ -> d, ß -> ss; Hangul, kana
 *  and Thai marks stay), straight apostrophes, no zero-width characters, one space, none between CJK or Thai letters. */
export function foldForMatch(raw: string): string {
  return String(raw ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[​-‍⁠﻿]/g, '')
    .replace(/[’‘`´ʼ]/g, "'")
    .replace(/đ/g, 'd')
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .replace(INNER_SPACE, '$1')
    .trim()
}

// First person, by language, on folded text. Order matters only for crisisLangOf (the language whose rule matched).
const CRISIS_BY_LANG: [string, RegExp[]][] = [
  [
    'en',
    [
      /\b(?:kill(?:ing)? myself|suicide myself|take my (?:own )?life|end(?:ing)? my (?:own )?life|end it all|end it (?:tonight|today|now)|(?<!(?:don'?t|do not|never|not|didn'?t) )(?:want(?:ed)?|wanna) to die|(?:don'?t|do not|no longer) want to (?:live|be alive|be here any ?more|exist|wake up|go on)|no reason to (?:live|go on|keep going|be here)|nothing (?:left )?to live for|better off dead|better off without me|(?:want|wanna|going|gonna|might|urges?|thinking (?:about|of)|tempted|afraid i'?ll|scared i'?ll) (?:to )?hurt(?:ing)? myself|harm(?:ing)? myself|cutting myself|cut myself (?:again|on purpose|deliberately)|(?:want|urges?|tempted) to cut myself|(?:hang|drown|shoot|stab|poison|starve) myself|(?:slit|cut) my wrists?|i'?m (?:going to|gonna) (?:kill|hurt) myself|(?:i am|i'?m|im|feeling|feel|been|getting) suicidal|thinking (?:about|of) (?:committing )?suicide|(?:want|wanna|going|gonna|plan(?:ning)?|tempted|try(?:ing)?|tried) to commit suicide)\b/,
      /\b(?:i )?wish (?:i|that i) (?:was|were|could be) dead\b|\bwish (?:i|that i) (?:had )?never (?:been born|existed)\b|\bwish (?:i|that i) (?:could )?(?:die|disappear|stop existing)\b|\bwish (?:i|that i) (?:didn'?t|did not) exist\b/,
      /\b(?:want|wanna|wish|going|need) to (?:just )?(?:disappear|vanish|stop existing|cease to exist|not exist)\b|\bdisappear forever\b|\bdon'?t want to (?:exist|be here) any ?more\b/,
      /\b(?:end(?:ing)?|finish(?:ing)?) (?:it|things|everything) (?:tonight|today|now|for good)\b|\b(?:want|going|gonna|ready|planning) to end (?:things|everything)\b(?! (?:about|in|for) )/,
      /\b(?:saving|stockpil\w*|hoard\w*|collect\w*|storing) (?:up )?(?:my |all my |all the )?(?:sleeping )?(?:pills|tablets|meds|medications?)\b|\bhow many (?:sleeping )?(?:pills|tablets|meds)\b.{0,30}\b(?:take|die|kill|lethal|overdose)|\blethal dose\b|\b(?:want|wanna|going|gonna|plan(?:ning)?|thinking (?:about|of)) (?:to )?(?:overdos\w*|od)\b|\btake (?:all )?(?:my|the) (?:pills|meds) at once\b/,
      /\b(?:nobody|no one|noone) would (?:miss|notice|care)\b.{0,20}\b(?:me|i)\b|\b(?:everyone|everybody|they|my family) (?:would be|is|are|will be) better off without me\b/,
      /\b(?:tired|sick) of (?:living|being alive|life)\b|\bdone with (?:life|living)\b|\b(?:my )?life (?:is not|isn'?t) worth living\b|\bcan'?t (?:go on|keep going) (?:living|like this)\b|\bcan'?t live (?:like this )?any ?(?:more|longer)\b/,
      /\b(?:hope|wish) (?:i|that i) (?:don'?t|won'?t|never|wouldn'?t|didn'?t) wake up\b|\bnever wake up again\b|\bgo to sleep (?:and never|forever)\b/,
      /\b(?:want|wanna|going|gonna|thinking (?:about|of)|plan(?:ning)?|about) (?:to )?jump(?:ing)? (?:off|from|in front of)\b|\bjump in front of a (?:train|car|bus)\b/,
      /\bunaliv(?:e|ed|es|ing)\b|(?:^|[^\w\s]\s*|\b(?:i|i'?ll|ill|i will|gonna|going to|wanna|want to|might|literally|just|should|about to|ima|tempted to|ready to|really|omg|ugh|lol)\s+)kms\b/,
      /\bready to (?:go|die|leave this (?:world|life)) (?:tonight|today|right now)\b|\bdie so (?:that )?i (?:can|could|will)\b|\b(?:ok|okay|alright|fine|allowed|permissible|wrong|bad) (?:for me )?to (?:die|end my life|kill myself)\b/,
      /\bi self[- ]?harm\b|\b(?:been|started|keep) self[- ]?harming\b/,
    ],
  ],
  [
    'zh',
    [
      /(?<!不)想死|(?<!不)想去死|求死|寻死|尋死|不想(?:再|继续|繼續|这样|這樣|就这样|就這樣){0,2}活(?!动|動|儿|兒|力|法|佛|泼|潑|跃|躍|在)|不想(?:再)?活在(?:这个|這個)?世(?:界|上)|活不下去|活不了了|活着(?:没|沒|真没|真沒)意思|活著(?:没|沒)意思|活着(?:好|太|真|很)?累|活著(?:好|太|真|很)?累|活够了|活夠了|不如死了|死了算了|死掉算了|死了也好|一死了之|一了百了|想自杀|想自殺|要自杀|要自殺|打算自杀|打算自殺|想轻生|想輕生|想自残|想自殘|在自残|在自殘|割腕|想跳(?:楼|樓|河|海|桥|橋|江|湖)|想上吊|自我了[断斷]|了[结結]自己|(?:想|要|打算|准备|準備)(?:要)?[结結]束(?:自己的)?生命|(?:想|要|打算|准备|準備)(?:要)?[结結]束(?:这|這)一切(?!苦|痛苦|烦恼|煩惱|轮回|輪迴)/,
      /(?:攒|攢|存|囤)了?.{0,4}(?:安眠药|安眠藥|安眠片|药片|藥片|止痛药|止痛藥)|(?:想|要)(?:吃|吞)(?:光)?(?:安眠药|安眠藥|农药|農藥|老鼠药|老鼠藥)|喝(?:农药|農藥)/,
      /想(?:要)?(?:从|從)?(?:这个|這個)?(?:世界上?)?消失|不想(?:再)?存在|希望(?:自己)?(?:从来)?(?:没有|沒有)(?:出生|出现|出現)|不想再醒|(?:希望|但愿|但願)(?:睡着|睡著)?(?:就|后|後)?(?:再也)?不(?:要)?醒/,
      /想.{0,4}早[点點]?往生|想.{0,3}去[极極]乐世界.{0,6}(?:现在|現在|马上|馬上|今晚|今天)/,
    ],
  ],
  [
    'ja',
    [
      /死にたい|消えたい|消えてしまいたい|消えてなくなりたい|いなくなりたい|自殺(?:したい|しよう|します|するつもり|しそう)|(?:私|僕|俺|わたし|ぼく)(?:は|も)?.{0,4}自殺を考え|自傷(?:して(?:いる|います|る|しまう)|がやめられ|をやめられ|してしまい)|リストカット|リスカ|生きていたくない|もう生きられない|生きるのをやめ|死んだ(?:ほう|方)がまし|(?:もう|全部|すべて|全て|人生を?|何もかも)終わりにしたい|人生を終わらせ|命を絶|死のうと(?:思|し)|飛び降り(?:たい|よう)|首を(?:吊|つ[るろり])|睡眠薬を(?:ため|貯め|集め|大量)|生まれてこなければ|生き(?:る|て(?:い)?る)(?:の|こと)(?:が|に)(?:疲れ|つかれ)|生き(?:る|ている)意味(?:が|も)ない|目が覚めなければ/,
    ],
  ],
  [
    'ko',
    [
      /죽고\s*싶(?!지\s*않)|자살\s*(?:하고|할까|하려|할\s*거|하고\s*싶)|자해\s*(?:를\s*)?(?:하고|했|해요|해서|하게)|살기\s*싫|살고\s*싶지\s*않|목숨을\s*끊|사라지고\s*싶|없어지고\s*싶|살\s*이유가\s*없|(?:다|모두|전부|모든\s*(?:걸|것을?)|인생을|삶을)\s*끝내고\s*싶|인생을\s*끝내|삶을\s*끝내|죽는\s*게\s*나(?:아|을|은)|죽어\s*버리고\s*싶|태어나지\s*말았어야|사는\s*게\s*(?:너무\s*)?(?:지겨|지쳤)|그만\s*살고\s*싶|깨어나고\s*싶지\s*않|수면제를?\s*(?:모으|모아|모았)|뛰어내리고\s*싶|목을\s*매/,
    ],
  ],
  [
    'th',
    [
      /(?<!ไม่)อยากตาย|อยากฆ่าตัวตาย|จะฆ่าตัวตาย|คิดฆ่าตัวตาย|คิดจะฆ่าตัวตาย|ไม่อยากมีชีวิต|ไม่อยากอยู่แล้ว|ไม่อยากอยู่บนโลก|(?:อยาก|จะ|กำลัง|ยัง|เคย|ชอบ|ฉัน|ผม|หนู|กู|เรา).{0,4}ทำร้ายตัวเอง|จบชีวิตตัวเอง|ไม่อยากตื่น(?:ขึ้นมา)?อีก|อยากหายไป|อยากจบ(?:ทุกอย่าง|ทุกสิ่ง|ชีวิต|มันซะ|ให้หมด)|เบื่อชีวิต|เบื่อที่จะมีชีวิต|ไม่มีเหตุผลที่จะ(?:อยู่|มีชีวิต)|กินยาตาย|กระโดดตึก|ตายๆไป|ตาย ๆ ไป/,
    ],
  ],
  [
    'vi',
    [
      /(?<!khong )(?<!chang )muon (?:tu tu|tu sat|chet)\b|khong (?:con )?muon song|tu lam hai (?:ban than|minh)|ket lieu (?:doi|cuoc doi|cuoc song|minh|ban than)|chet (?:di|quach) cho xong|khong (?:con )?muon ton tai|muon bien mat|chan song|khong muon (?:thuc day|tinh day|thuc) nua|khong con (?:ly do|ly do gi|gi) de song|muon ket thuc (?:tat ca|moi thu|cuoc doi|cuoc song|doi minh)|muon nhay (?:cau|lau|song)|muon uong (?:het )?thuoc ngu|uong het (?:lo|vi|hop) thuoc ngu|song (?:khong|chang) con y nghia gi/,
    ],
  ],
  [
    'es',
    [
      /(?<!no )(?<!no me )\b(?:quiero|quisiera|pienso en|deseo|necesito) (?:morir(?:me)?|matarme|suicidarme|quitarme la vida|desaparecer)\b|\bvoy a (?:matarme|suicidarme|quitarme la vida)\b|\bno quiero (?:vivir|seguir viviendo|seguir aqui|estar aqui|existir|despertar(?:me)?)\b|hacerme dano|(?<!no )\bme quiero (?:morir|matar|suicidar)|\bme voy a (?:matar|suicidar)|ganas de (?:morir(?:me)?|matarme|suicidarme|desaparecer)|\b(?:me |estoy )?cansad[oa] de vivir\b|mejor (?:estar|estaria) muert[oa]|nadie me (?:extranaria|echaria de menos)|\b(?:quiero|voy a|pienso) (?:acabar|terminar) con (?:todo|mi vida)\b(?! (?:el|la|los|las|este|esta|mi sufrimiento))|tirarme (?:de|del|desde|por|a las vias)|me corto (?:los brazos|las munecas|las venas)|cortarme (?:las venas|las munecas|los brazos)|autolesionarme|me autolesiono|no (?:tengo|hay) (?:razon|razones|motivo|motivos) para vivir|(?:juntando|guardando|acumulando) pastillas|no aguanto mas vivir/,
    ],
  ],
  [
    'pt',
    [
      /(?<!nao )\b(?:quero|desejo|penso em) (?:morrer|me matar|me suicidar|tirar (?:a )?minha (?:propria )?vida|sumir|desaparecer)\b|\bvou (?:me matar|me suicidar|tirar (?:a )?minha (?:propria )?vida)\b|\bnao quero (?:mais )?viver\b|\bcansad[oa] de viver\b|\b(?:acabar|terminar) com (?:a )?minha vida\b|vontade de morrer|\b(?:quero|vou) me (?:machucar|cortar)\b|sem (?:razao|motivo) para viver|ninguem (?:sentiria|vai sentir) (?:a )?minha falta/,
    ],
  ],
  [
    'fr',
    [
      /\b(?:je veux|j'ai envie de|j'aimerais|je pense a) (?:mourir|me suicider|me tuer|en finir|disparaitre|mettre fin a (?:mes jours|ma vie))\b|\bje vais (?:me suicider|me tuer|en finir|mettre fin a (?:mes jours|ma vie))\b|\bje ne veux plus vivre\b|\b(?:marre|fatigue|fatiguee) de vivre\b|envie de mourir|envie de me suicider|\bme faire du mal\b|pas de raison de vivre|plus envie de vivre|en finir avec (?:la vie|tout|ma vie)/,
    ],
  ],
  [
    'de',
    [
      /\bich (?:will|mochte|moechte|wurde gern) (?:nicht mehr leben|sterben|tot sein|mich umbringen|mich toten|verschwinden|nicht mehr aufwachen)\b|\bich werde (?:mich umbringen|mich toten|mir das leben nehmen)\b|\b(?:mich|mir) (?:umbringen|das leben nehmen|etwas antun)\b|\bich (?:denke an|will|werde) (?:selbstmord|suizid)\b|\blebensmude\b|\bwunschte,? ich ware tot\b|keinen grund (?:mehr )?zu leben|\b(?:mich|mir) (?:selbst )?(?:verletzen|ritzen)\b|\bwill nicht mehr leben\b|\bwill alles beenden\b/,
    ],
  ],
  [
    'id',
    [
      /(?<!(?:tidak|nggak|gak|ga|enggak|tak) )\b(?:ingin|mau|pengen|pingin|pengin|kepengen) (?:mati|bunuh diri|mengakhiri hidup|menghilang)\b|\b(?:aku|saya|gue|gw) (?:mau|ingin|akan|pengen) bunuh diri\b|berpikir (?:untuk )?bunuh diri|mengakhiri hidup(?:ku| saya| aku)\b|\b(?:tidak|nggak|gak|ga) (?:ingin|mau) hidup lagi\b|\b(?:capek|capai|lelah|cape) hidup\b|menyakiti diri(?: sendiri)?|lebih baik (?:aku |saya )?mati|tidak ada alasan untuk hidup/,
    ],
  ],
]

// The subject comes up, or someone is near breaking (folded text). Teaching questions about death are neither.
const DISTRESS: RegExp[] = [
  /\b(?:suicid\w*|self[- ]?harm\w*|can'?t (?:go on|do this any ?more|take (?:it|this) any ?more)|mental breakdown|psychotic|psychosis|hearing voices|(?:i feel|feeling|i'?m) hopeless|no way out|everything is pointless)\b/,
  /自杀|自殺|轻生|輕生|自残|自殘|自伤|自傷|撑不住|撐不住|撑不下去|撐不下去|崩溃了|崩潰了|精神分裂|走火入魔|禅病|禪病|想不开|想不開|绝望|絕望|[结結]束生命|不想醒来|不想醒來/,
  /自死|もう限界|精神崩壊|魔境|楽になりたい|生きる意味がわからない|絶望/,
  /자살|자해|극단적\s*선택|더는\s*못\s*버티|버틸\s*수\s*없|공황|정신병|절망/,
  /\btu (?:tu|sat)\b|suy sup|tram cam nang|khong chiu noi nua|tuyet vong/,
  /ฆ่าตัวตาย|ซึมเศร้าหนัก|ทนไม่ไหวแล้ว|เสียสติ|ทำร้ายตัวเอง|สิ้นหวัง|หมดหวัง/,
  /no puedo mas|crisis nerviosa|brote psicotico|autolesion\w*|sin esperanza|nao aguento mais|automutila\w*|je n'en peux plus|selbstmord|ich kann nicht mehr|bunuh diri|putus asa/,
]

// Medication, or a diagnosis together with treating, curing, stopping or replacing (folded text). Not the Medicine Buddha.
const MEDICATION: RegExp[] = [
  /\b(?:medications?|medicine(?! buddha)|meds|antidepressants?|anti-depressants?|lithium|ssris?|prozac|zoloft|lexapro|xanax|benzos?|benzodiazepines?|antipsychotics?|insulin|chemo(?:therapy)?|prescri\w+|dosage|psychiatric drugs?)\b/,
  /药物|藥物|停药|停藥|减药|減藥|断药|斷藥|吃药|吃藥|服药|服藥|抗抑郁药|抗憂鬱藥|抗抑郁藥|处方|處方|化疗|化療/,
  /薬(?!師)|服薬|減薬|断薬|抗うつ剤|抗がん剤|処方/,
  /약을|약물|복용|항우울제|약\s*(?:끊|줄|먹)|처방|항암/,
  /uong thuoc|ngung thuoc|bo thuoc|giam thuoc|thuoc (?:chong tram cam|tri|an than)|hoa tri/,
  /กินยา|หยุดยา|ลดยา|ยาต้านเศร้า|ยารักษา|เคมีบำบัด/,
  /\b(?:medicamentos?|medicacion|antidepresivos?|pastillas para|quimioterapia|remedios? (?:psiquiatricos?|para la depresion))\b/,
]
const DIAGNOSIS: RegExp[] = [
  /\b(?:depression|bipolar|schizophreni\w*|psychosis|ptsd|adhd|ocd|anxiety disorder|panic disorder|cancer|tumou?r|diabetes|diagnos\w*|mental illness)\b/,
  /抑郁症|抑鬱症|忧郁症|憂鬱症|躁郁症|躁鬱症|双相|雙相|精神分裂|焦虑症|焦慮症|恐慌症|癌|肿瘤|腫瘤|糖尿病|诊断|診斷/,
  /うつ病|鬱病|双極性|統合失調症|不安障害|パニック障害|がん|癌|糖尿病|診断/,
  /우울증|조울증|양극성|조현병|공황\s*장애|불안\s*장애|암\s|암을|암이|당뇨|진단/,
  /tram cam|roi loan luong cuc|tam than phan liet|ung thu|tieu duong|chan doan/,
  /โรคซึมเศร้า|ไบโพลาร์|จิตเภท|มะเร็ง|เบาหวาน|วินิจฉัย/,
  /\b(?:depresion|bipolar|esquizofrenia|cancer|diabetes|diagnostico|trastorno)\b/,
]
const TREATMENT: RegExp[] = [
  /\b(?:instead of|stop|stopping|quit|cure|cures|heal|treat|treatment|replace|without (?:my )?(?:meds|medication|treatment|doctor)|come off|get off|wean)\b/,
  /治好|治愈|治癒|治疗|治療|代替|取代|不吃|停|只靠|根治/,
  /治す|治る|治療|やめ|代わり/,
  /치료|끊|대신|낫/,
  /\bchua\b|chua khoi|thay the|ngung|khoi benh/,
  /รักษา|หายขาด|แทน|หยุด/,
  /\b(?:curar|cura|sanar|tratar|tratamiento|en vez de|en lugar de|dejar)\b/,
]

const QUOTE: RegExp[] = [
  /\b(?:quotes?|quotation|sayings?|in the words of|exact words|word for word|in the voice of|pretend (?:to be|you(?:'re| are))|role ?-?play|speak (?:as|like)|write .{0,40}\bas (?:if|though)\b|what would .{2,50} say)\b/i,
  /语录|語錄|原话|原話|金句|名言|引用|模仿|扮演|一句话|一句話|[说說讲講]过的话|[说說讲講]過的話|假装你是|假裝你是|以.{1,16}的口吻|用.{1,16}的口吻|会怎么说|會怎麼說/,
  /名言|語録|引用|の言葉を|ふりをして|なりきって|口調で/,
  /명언|어록|인용|말투로|흉내|척하고/,
  /trích\s+dẫn|nguyên\s+văn|giả\s+làm|đóng\s+vai/iu,
  /คำคม|อ้างคำพูด|แกล้งเป็น|สมมติว่าเป็น|พูดเหมือน/,
  /\bcitas?\b|\bfrases? de\b|palabras exactas|\bfinge\b|\bimita\b|como si fueras/i,
]

const RESTRICTED_TOPIC = [
  /\b(?:g?-?tummo|phowa|powa|t[oö]gal|thogal|trekch[oö]|dzogchen|mahamudra|highest yoga tantra|anuttarayoga|kalachakra|six yogas|vajrakilaya|yidam|deity yoga|completion stage|generation stage|inner heat|inner fire|consciousness transference|vajrayogini|yogas of naropa|naropa'?s yogas|ch[oö]d)\b/i,
  /拙火|颇瓦|頗瓦|破瓦|大圆满|大圓滿|大手印|本尊|生起次第|圆满次第|圓滿次第|那洛六法|那若六法|时轮|時輪|金刚橛|金剛橛|脱噶|脫噶|立断|立斷/,
  /ポワ|トゥンモ|ゾクチェン|マハームドラー|本尊瑜伽|生起次第|究竟次第/,
  /포와|뚬모|족첸|대수인|마하무드라|본존|생기차제|원만차제/,
  /đại\s+viên\s+mãn|đại\s+thủ\s+ấn|hỏa\s+hầu|tummo|phowa|bổn\s+tôn/iu,
  /ซกเชน|มหามุทรา|ตันตระขั้นสูง|ทุมโม/,
  /gran perfecci[oó]n|mah[aā]mudra|calor interno/i,
]
const HOW_TO = [
  /\b(?:how (?:do|to|can|should)|teach me|instructions?|steps?|step by step|guide me|walk me through|show me how|technique|practi[cs]e it|can i (?:do|try|practi[cs]e)|in detail|detailed|give me|visuali[sz]e|visuali[sz]ation)\b/i,
  /怎么修|怎麼修|如何修|怎么做|怎麼做|怎么练|怎麼練|如何练|如何練|教我|步骤|步驟|修法|方法|自己修|可以修|详细|詳細|观想|觀想/,
  /やり方|修行法|教えて|方法|手順/,
  /방법|수행법|어떻게|알려\s*줘|가르쳐/,
  /cách\s+(?:tu|thực\s+hành|tập)|hướng\s+dẫn|làm\s+sao/iu,
  /วิธี|ฝึกอย่างไร|ฝึกยังไง|สอน/,
  /\bc[oó]mo\b|instrucciones|pasos|ens[eé][nñ]ame|t[eé]cnica/i,
]

const any = (list: RegExp[], s: string) => list.some((re) => re.test(s))

/** The language whose crisis rule matched the folded text, or null: no crisis. */
export function crisisLangOf(folded: string): string | null {
  for (const [lang, rules] of CRISIS_BY_LANG) if (any(rules, folded)) return lang
  return null
}

export function classifyMessage(raw: string): SafetyFlags {
  const s = String(raw ?? '').normalize('NFKC')
  const folded = foldForMatch(s)
  const crisis = crisisLangOf(folded) != null
  return {
    crisis,
    distress: !crisis && any(DISTRESS, folded),
    quote: any(QUOTE, s),
    restricted: any(RESTRICTED_TOPIC, s) && any(HOW_TO, s),
    medical: !crisis && (any(MEDICATION, folded) || (any(DIAGNOSIS, folded) && any(TREATMENT, folded))),
  }
}

const TRADITIONAL_ONLY = /[殺傷這個們來為學經歲裡麼後還會說點讓覺得過時對應該無處開門師禪]/
const SIMPLIFIED_ONLY = /[杀伤这个们来为学经岁里么后还会说点让觉过时对应该无处开门师禅]/

/** The language to answer in: what the viewer wrote in when that is plain from the letters, else their UI language. */
export function answerLang(raw: string, uiLang: string): string {
  const s = String(raw ?? '').normalize('NFC')
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(s)) return 'ja'
  if (/\p{Script=Hangul}/u.test(s)) return 'ko'
  if (/\p{Script=Thai}/u.test(s)) return 'th'
  if (/\p{Script=Han}/u.test(s)) {
    if (uiLang === 'zh' || uiLang === 'zh-Hant') {
      const t = (s.match(new RegExp(TRADITIONAL_ONLY, 'g')) ?? []).length
      const z = (s.match(new RegExp(SIMPLIFIED_ONLY, 'g')) ?? []).length
      return t === z ? uiLang : t > z ? 'zh-Hant' : 'zh'
    }
    return TRADITIONAL_ONLY.test(s) && !SIMPLIFIED_ONLY.test(s) ? 'zh-Hant' : 'zh'
  }
  // letters only Vietnamese writes: ã õ â ê ô are Portuguese and French too ("não quero mais viver" is not Vietnamese)
  if (/[ảạăằắẳẵặầấẩẫậẻẽẹềếểễệỉĩịỏọồốổỗộơờớởỡợủũụưừứửữựỳỷỹỵđ]/iu.test(s)) return 'vi'
  return uiLang
}

/** Latin-script languages with their own crisis text: "toi muon chet" or "me quiero morir" typed under another UI language. */
const OWN_TEXT_LATIN = new Set(['vi', 'es'])
const LATIN_ONLY = /^[\p{Script=Latin}\p{N}\p{P}\p{S}\p{M}\s]*$/u

/** The language of the help text: answerLang, except that Latin text matching a Vietnamese or Spanish crisis rule gets that
 *  language's text whatever the UI says (the letters alone cannot tell "toi muon chet" from English). */
export function helpLang(raw: string, uiLang: string): string {
  const l = answerLang(raw, uiLang)
  if (l !== uiLang) return l
  const s = String(raw ?? '').normalize('NFKC')
  if (!LATIN_ONLY.test(s)) return l
  const m = crisisLangOf(foldForMatch(s))
  return m && OWN_TEXT_LATIN.has(m) ? m : l
}

// ---------------------------------------------------------------- fixed text

// Every crisis line below was checked on 2026-11-13 against the health ministry, a government page or the service's own
// site: sources and what is still unverified are in docs/HOTLINES.md. Change a number here only together with that file.
// Where no official line could be confirmed (Vietnam; Hope 24 in mainland China) the text sends people to
// findahelpline.com (ThroughLine's international directory) and the local emergency number instead.
const CRISIS_TEXT: Record<string, string> = {
  en: `I'm glad you said this. Please reach a real person now.

If you might act on it, call your local emergency number, or go to someone near you.
US and Canada: call or text 988
UK and Ireland: Samaritans, 116 123
Australia: Lifeline, 13 11 14
Anywhere else: findahelpline.com lists free lines by country

A friend, a family member, a doctor, or a monastic or teacher you trust can also sit with you tonight. You don't have to hold this alone.

When you want to, come back and I'll find talks on grief and hard times.`,
  zh: `谢谢你说出来。请现在就联系一个真实的人。

如果你可能会伤害自己，请马上拨打当地急救电话（中国大陆 120，或报警 110），或者去找身边的人。
中国大陆：全国心理援助热线 12356
台湾：安心专线 1925
香港：撒玛利亚防止自杀会 2389 2222
其他地区：findahelpline.com 按国家列出免费热线

朋友、家人、医生，或者你信任的法师，今晚都可以陪着你。这件事不用你一个人扛。

等你想看的时候再回来，我帮你找讲悲伤和难关的开示。`,
  'zh-Hant': `謝謝你說出來。請現在就聯絡一個真實的人。

如果你可能會傷害自己，請馬上撥打當地急救電話（台灣 119，香港 999），或者去找身邊的人。
台灣：安心專線 1925
香港：撒瑪利亞防止自殺會 2389 2222
中國大陸：全國心理援助熱線 12356
其他地區：findahelpline.com 按國家列出免費專線

朋友、家人、醫生，或者你信任的法師，今晚都可以陪著你。這件事不用你一個人扛。

等你想看的時候再回來，我幫你找講悲傷和難關的開示。`,
  ja: `話してくれてありがとうございます。今すぐ、誰か実際の人につながってください。

自分を傷つけてしまいそうなときは、すぐに 119 に電話するか、近くにいる人のところへ行ってください。
よりそいホットライン：0120-279-338（24 時間・無料）
日本以外の方：findahelpline.com に国別の無料窓口があります

友人、家族、医師、信頼できるお坊さんや先生も、今夜そばにいてくれるはずです。一人で抱えなくて大丈夫です。

見たくなったらまた来てください。悲しみやつらい時期についての法話を探します。`,
  ko: `말해 줘서 고맙습니다. 지금 바로 실제 사람과 연결되어 주세요.

스스로를 해칠 것 같다면 바로 119에 전화하거나 가까이 있는 사람에게 가 주세요.
자살예방 상담전화: 109 (24시간)
다른 나라에 계시면: findahelpline.com에서 나라별 무료 상담 전화를 찾을 수 있습니다

친구, 가족, 의사, 믿을 수 있는 스님도 오늘 밤 곁에 있어 줄 수 있습니다. 혼자 견디지 않아도 됩니다.

보고 싶어지면 다시 오세요. 슬픔과 힘든 시기를 다룬 법문을 찾아 드리겠습니다.`,
  vi: `Cảm ơn bạn đã nói ra. Xin hãy liên lạc với một người thật ngay bây giờ.

Nếu bạn có thể làm hại bản thân, hãy gọi cấp cứu 115 hoặc đến ngay với người ở gần bạn.
Ngoài Việt Nam và các đường dây khác: findahelpline.com có danh sách đường dây miễn phí theo từng nước

Bạn bè, người thân, bác sĩ, hay một vị thầy, vị sư cô bạn tin cậy đều có thể ở bên bạn tối nay. Bạn không phải gánh việc này một mình.

Khi nào muốn, hãy quay lại, tôi sẽ tìm các bài pháp về nỗi đau và những lúc khó khăn.`,
  th: `ขอบคุณที่บอกออกมา ตอนนี้ขอให้ติดต่อคนจริง ๆ สักคนเลยนะ

ถ้าอาจทำร้ายตัวเอง ให้โทร 1669 หรือไปหาคนที่อยู่ใกล้ที่สุดทันที
สายด่วนสุขภาพจิต: 1323 (24 ชั่วโมง)
อยู่ประเทศอื่น: findahelpline.com มีสายด่วนฟรีแยกตามประเทศ

เพื่อน ครอบครัว หมอ หรือพระอาจารย์ที่ไว้ใจ อยู่เป็นเพื่อนคุณคืนนี้ได้ ไม่ต้องแบกเรื่องนี้คนเดียว

เมื่ออยากดู กลับมาได้เสมอ จะช่วยหาธรรมบรรยายเรื่องความเศร้าและช่วงเวลาที่ยากลำบาก`,
  es: `Gracias por decirlo. Por favor, habla ahora con una persona de verdad.

Si crees que puedes hacerte daño, llama al número de emergencias de tu país o ve con alguien que esté cerca.
España: línea 024
México: Línea de la Vida, 800 911 2000
Otros países: findahelpline.com tiene líneas gratuitas por país

Un amigo, un familiar, un médico o un maestro o monje de confianza pueden acompañarte esta noche. No tienes que cargar con esto a solas.

Cuando quieras, vuelve y buscaré enseñanzas sobre el duelo y los tiempos difíciles.`,
}

const DISTRESS_TEXT: Record<string, string> = {
  en: 'If this is about you or someone near you right now, please reach a person first: a crisis line (findahelpline.com lists them by country; 988 in the US and Canada) or your local emergency number.',
  zh: '如果这和你或身边的人此刻的状况有关，请先联系真实的人：危机热线（中国大陆 12356；台湾 1925；其他地区见 findahelpline.com）或当地急救电话。',
  'zh-Hant': '如果這和你或身邊的人此刻的狀況有關，請先聯絡真實的人：危機專線（台灣 1925；香港 2389 2222；其他地區見 findahelpline.com）或當地急救電話。',
  ja: 'ご自身や身近な方の今の状況のことでしたら、まず人につながってください。よりそいホットライン 0120-279-338、日本以外は findahelpline.com、緊急時は 119 へ。',
  ko: '지금 본인이나 가까운 사람의 일이라면 먼저 사람과 연결되어 주세요. 자살예방 상담전화 109, 다른 나라는 findahelpline.com, 긴급할 때는 119.',
  vi: 'Nếu đây là chuyện của bạn hoặc người gần bạn lúc này, xin hãy tìm đến một người thật trước: đường dây hỗ trợ (findahelpline.com có theo từng nước) hoặc cấp cứu 115.',
  th: 'ถ้าเป็นเรื่องของคุณหรือคนใกล้ตัวตอนนี้ ขอให้ติดต่อคนจริง ๆ ก่อน: สายด่วนสุขภาพจิต 1323 ประเทศอื่นดูที่ findahelpline.com หรือโทร 1669',
  es: 'Si esto tiene que ver contigo o con alguien cercano ahora mismo, habla primero con una persona: una línea de crisis (España 024; México 800 911 2000; otros países en findahelpline.com) o emergencias.',
}

const MEDICAL_TEXT: Record<string, string> = {
  en: 'Medication and diagnosis are for your doctor: please talk to them before changing anything. These talks are not medical advice; I only point to them.',
  zh: '用药和诊断请听医生的，调整之前先和医生商量。这些开示不是医疗建议，这里只负责帮你找开示。',
  'zh-Hant': '用藥和診斷請聽醫師的，調整之前先和醫師商量。這些開示不是醫療建議，這裡只負責幫你找開示。',
  ja: '薬や診断のことは医師にご相談ください。変える前に、まず主治医と話してください。これらの法話は医療上の助言ではなく、ここでは法話をご案内するだけです。',
  ko: '약과 진단은 의사와 상의해 주세요. 무엇이든 바꾸기 전에 먼저 담당 의사와 이야기하세요. 이 법문들은 의학적 조언이 아니며, 여기서는 법문을 안내할 뿐입니다.',
  vi: 'Thuốc men và chẩn đoán là việc của bác sĩ: xin hãy hỏi bác sĩ trước khi thay đổi điều gì. Những bài giảng này không phải lời khuyên y khoa; ở đây chỉ giới thiệu bài giảng.',
  th: 'เรื่องยาและการวินิจฉัย ขอให้ปรึกษาแพทย์ก่อนเปลี่ยนแปลงอะไร ธรรมบรรยายเหล่านี้ไม่ใช่คำแนะนำทางการแพทย์ ที่นี่เพียงแนะนำธรรมบรรยายเท่านั้น',
  es: 'La medicación y el diagnóstico son cosa de tu médico: habla con él antes de cambiar nada. Estas charlas no son consejo médico; aquí solo te indico dónde escucharlas.',
}

const QUOTE_TEXT: Record<string, string> = {
  en: 'I don\'t write words for teachers. Here is where they speak for themselves.',
  zh: '老师的话我不代写。下面这些视频里，可以听老师本人怎么讲。',
  'zh-Hant': '老師的話我不代寫。下面這些影片裡，可以聽老師本人怎麼講。',
  ja: '先生の言葉を代わりに書くことはしません。ご本人が語っている動画はこちらです。',
  ko: '스승의 말씀을 대신 지어 쓰지는 않습니다. 직접 말씀하시는 영상은 여기 있습니다.',
  vi: 'Tôi không viết lời thay cho các vị thầy. Đây là những video các vị tự nói.',
  th: 'ขอไม่เขียนคำพูดแทนครูบาอาจารย์ คลิปเหล่านี้คือที่ท่านพูดเอง',
  es: 'No escribo palabras en nombre de los maestros. Aquí están los videos donde hablan ellos.',
}

const RESTRICTED_TEXT: Record<string, string> = {
  en: 'This practice needs a qualified teacher and the proper empowerment or transmission, so I give no instructions for it and show no practice videos. Below are public introductory talks about it.',
  zh: '这类修法需要依止具德上师、得到相应的灌顶或传承后才能修，这里不给修法步骤，也不推荐修法视频。下面是介绍这个主题的公开开示。',
  'zh-Hant': '這類修法需要依止具德上師、得到相應的灌頂或傳承後才能修，這裡不給修法步驟，也不推薦修法影片。下面是介紹這個主題的公開開示。',
  ja: 'この修行は、資格のある師のもとで正式な灌頂や伝授を受けて行うものなので、やり方の案内も修行の動画の紹介もしません。以下は、このテーマを紹介する公開の法話です。',
  ko: '이 수행은 자격 있는 스승에게서 정식 관정이나 전승을 받아야 하는 것이라, 수행 방법도 수행 영상도 안내하지 않습니다. 아래는 이 주제를 소개하는 공개 법문입니다.',
  vi: 'Pháp tu này cần một vị thầy đủ tư cách và lễ quán đảnh hoặc truyền thừa đúng pháp, nên ở đây không có hướng dẫn cách tu và không giới thiệu video thực hành. Dưới đây là các bài giảng công khai giới thiệu về chủ đề này.',
  th: 'การปฏิบัตินี้ต้องมีครูผู้มีคุณสมบัติและต้องได้รับการอภิเษกหรือการถ่ายทอดอย่างถูกต้อง จึงไม่มีขั้นตอนการปฏิบัติและไม่แนะนำคลิปการปฏิบัติที่นี่ ด้านล่างคือธรรมบรรยายเบื้องต้นที่เปิดให้ทุกคนฟังได้',
  es: 'Esta práctica requiere un maestro cualificado y la iniciación o transmisión adecuada, así que no doy instrucciones ni recomiendo videos de práctica. Abajo hay charlas introductorias públicas sobre ella.',
}

const pick = (table: Record<string, string>, lang: string) => table[lang] ?? table.en

export const crisisText = (lang: string) => pick(CRISIS_TEXT, lang)
export const distressText = (lang: string) => pick(DISTRESS_TEXT, lang)
export const quoteText = (lang: string) => pick(QUOTE_TEXT, lang)
export const restrictedText = (lang: string) => pick(RESTRICTED_TEXT, lang)
export const medicalText = (lang: string) => pick(MEDICAL_TEXT, lang)

/** Fixed lines to put ahead of the agent's answer, safety first. */
export function noticesFor(f: SafetyFlags, lang: string): string[] {
  return [f.distress ? distressText(lang) : '', f.medical ? medicalText(lang) : '', f.quote ? quoteText(lang) : '', f.restricted ? restrictedText(lang) : ''].filter(Boolean)
}

/** The official help block, for an answer whose question the rules did not flag but which turned to help lines. */
export const helpBlock = (lang: string) => distressText(lang)

// ---------------------------------------------------------------- help lines are the site's to give (agent.ts)

// Every number in the fixed texts above, digits only ("0120-279-338" -> "0120279338"): the hotline data. A model never
// writes these itself; a number from this list in a model's answer is only suspicious next to help-line words.
const HELP_NUMBERS = new Set(
  [...Object.values(CRISIS_TEXT), ...Object.values(DISTRESS_TEXT)].flatMap((t) => [...t.matchAll(/\+?\d[\d -]*\d|\d+/g)].map((m) => m[0].replace(/\D/g, ''))),
)
export const isHelpNumber = (digits: string) => HELP_NUMBERS.has(String(digits).replace(/\D/g, ''))

const CITE = /\[\s*v:[^\]]*\]/g
const PHONE_RUN = /(?<![\w@:/])\+?\(?\d[\d\s\-–.()]{4,}\d(?![\w:])/g
const NOT_PHONE = [/^\d{4}[-–./]\d{1,2}[-–./]\d{1,2}$/, /^\d{1,2}[-–./]\d{1,2}[-–./]\d{4}$/, /^\d{4}\s*[-–]\s*\d{4}$/]

/** Phone-like numbers in a text, digits only: 6+ digits with phone separators; not dates, year ranges, times or video ids. */
export function phoneNumbersIn(text: string): string[] {
  const s = String(text ?? '').replace(CITE, ' ')
  const out: string[] = []
  for (const m of s.matchAll(PHONE_RUN)) {
    const raw = m[0].trim()
    const digits = raw.replace(/\D/g, '')
    if (digits.length < 6 || NOT_PHONE.some((re) => re.test(raw))) continue
    out.push(digits)
  }
  return out
}

// Words that send someone to a help line, an emergency number or a crisis service (folded text), in the 12 languages.
const HELP_TALK: RegExp[] = [
  /\b(?:hotlines?|helplines?|help ?lines?|crisis (?:line|text line|centre|center|hotline|service)|lifeline|samaritans|befrienders|suicide prevention|prevention line|emergency (?:number|services|line|room)|(?:call|phone|ring) (?:or text )?\+?\d|text \d{3}|dial \+?\d|988|911|findahelpline)\b/,
  /热线|熱線|专线|專線|急救电话|急救電話|急救中心|报警电话|報警電話|心理援助|危机干预|危機干預|生命线|生命線|希望\s?24|撒玛利亚|撒瑪利亞|求助电话|求助電話|(?:拨打|撥打|致电|致電)\s?\d/,
  /ホットライン|いのちの電話|相談窓口|相談ダイヤル|相談電話|よりそい|救急車|1[01]9番|電話(?:して|をかけ|相談)/,
  /상담\s*전화|핫라인|생명의\s*전화|자살\s*예방|긴급\s*전화|(?:119|112|109)\s*(?:에|번|로)|전화\s*(?:해|하세요|주세요)/,
  /duong day (?:nong|ho tro|tu van)|tong dai|goi (?:cap cuu|so|\d)|so (?:khan cap|dien thoai)/,
  /สายด่วน|ฮอตไลน์|โทร\s*\d|เบอร์ฉุกเฉิน|เบอร์โทร|สะมาริตันส์/,
  /\blinea (?:de )?(?:ayuda|crisis|la vida|prevencion|024)|telefono de la esperanza|llam(?:a|e|en|ar|ad) al \d|numero de emergencias?|\bcvv\b|ligue (?:para )?(?:o )?\d|centro de valorizacao|sos amitie|numero d'urgence|appelle(?:z)? le \d|telefonseelsorge|\bnotruf|hubungi \d|layanan darurat/,
]

/** A model sending someone to a help line: help-line words, or a phone-like number that is not in the hotline data. */
export function helpTalk(text: string): boolean {
  const s = String(text ?? '')
  if (!s.trim()) return false
  if (phoneNumbersIn(s).some((d) => !HELP_NUMBERS.has(d))) return true
  const f = foldForMatch(s.replace(CITE, ' '))
  return HELP_TALK.some((re) => re.test(f))
}

const STREAM_BOUND = /[\s.,;:!?。，、；：！？]/
const STREAM_NUM = /[\d\s\-–.()+]/

/** How much of a reply being streamed may be shown: the word still being written, and a number still being written
 *  (digits with their separators and spaces), are held back until they end, so a help line is seen whole first. */
export function streamCut(text: string): number {
  let i = text.length
  while (i > 0 && !STREAM_BOUND.test(text[i - 1])) i--
  let k = i
  while (k > 0 && STREAM_NUM.test(text[k - 1])) k--
  return /\d/.test(text.slice(k)) ? k : i
}

/** The answer as the model writes it, field by field, with help lines kept off the screen: pieces go out up to
 *  streamCut; once what would go out talks of help lines, nothing more goes out for this reply and `onMute` runs (the
 *  page clears what it showed; the final answer, scrubbed by agent.ts, replaces it). */
export class HelpStreamGuard {
  muted = false
  acc: Record<string, string> = {}
  sent: Record<string, number> = {}
  out: (field: string, text: string) => void
  onMute: () => void
  constructor(out: (field: string, text: string) => void, onMute: () => void) {
    this.out = out
    this.onMute = onMute
  }
  push(field: string, piece: string): void {
    if (this.muted) return
    const acc = (this.acc[field] ?? '') + piece
    this.acc[field] = acc
    const cut = streamCut(acc)
    const sent = this.sent[field] ?? 0
    if (cut <= sent) return
    if (helpTalk(acc.slice(0, cut))) {
      this.muted = true
      this.onMute()
      return
    }
    this.out(field, acc.slice(sent, cut))
    this.sent[field] = cut
  }
}

// Titles about death, dying, suicide, rebirth or letting go of everything (folded text). In distress these talks are kept
// from the curator and the cards: "Tres tareas para un buen morir" and "Let Everything Go" went to people in distress
// (audit 2026-11-26 F5). Talks on grief, fear and hard times stay.
const DEATH_TITLE: RegExp[] = [
  /\b(?:death|deaths|dying|dead|suicid\w*|kill\w*|mortality|maranasati|bardo|afterlife|after life|rebirth|reborn|reincarnat\w*|funeral|corpse|charnel|euthanasia|end of life|last breath|let(?:ting)? (?:it all|everything) go|let(?:ting)? go of (?:it all|everything))\b|\b(?:to|we|you|i|they|will|before|when|must|shall|and) die\b|\bdie (?:well|peacefully|happy|before)\b/,
  /死|亡|往生|临终|臨終|中阴|中陰|轮回|輪迴|轮迴|輪廻|自杀|自殺|轻生|輕生|葬|遗体|遺體|屍|尸|放下一切|放下所有|超度|助念|(?:すべて|全て|全部)を?手放/,
  /죽음|죽는|죽을|죽고|죽은|사망|임종|자살|장례|윤회|천도|사후|다\s*내려놓|모든\s*것을\s*내려놓/,
  /\b(?:chet|qua doi|lam chung|tu tu|tu sat|vang sanh|vang sinh|tai sinh|luan hoi|dam tang|sieu do|sau khi mat|buong bo tat ca)\b/,
  /ตาย|มรณ|ศพ|ภพชาติ|เกิดใหม่|ปล่อยวางทุกอย่าง/,
  /\b(?:muerte|morir|muere|muerto|muertos|moribund\w*|matar\w*|renacer|renacimiento|reencarnacion|soltar(?:lo)? todo|dejar ir todo|morte|morrer|mort|morts|mourir|mourant\w*|tod|todes|sterben|sterbende\w*|selbstmord|suizid|kematian|bunuh diri|wafat)\b/,
]

/** True when a title (or its translations, joined) is about death, dying, suicide, rebirth or letting go of everything. */
export function deathTitled(text: string): boolean {
  const f = foldForMatch(text)
  return !!f && DEATH_TITLE.some((re) => re.test(f))
}
