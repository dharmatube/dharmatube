# Crisis lines in the curator

The fixed crisis and distress texts in `site/src/ai/safety.ts` (`CRISIS_TEXT`, `DISTRESS_TEXT`) name these numbers. The
server shows them before any model call, so they must be right. Change a number in `safety.ts` only together with this
file.

All checked on **2026-11-13**.

## Crisis lines

| country / region | line | number | source | status |
|---|---|---|---|---|
| United States | 988 Suicide & Crisis Lifeline (call, text, chat; 24/7) | 988 | https://988lifeline.org/ (SAMHSA / HHS) | verified |
| Canada | 9-8-8 Suicide Crisis Helpline (call or text; 24/7) | 988 | https://988.ca/ (Public Health Agency of Canada in the footer) | verified |
| United Kingdom | Samaritans (free, 24 h) | 116 123 | https://www.samaritans.org/how-we-can-help/contact-samaritan/ | verified |
| Ireland | Samaritans Ireland (free, 24 h) | 116 123 | https://www.samaritans.org/ireland/how-we-can-help/contact-samaritan/ ; also listed by the HSE: https://www2.hse.ie/mental-health/services-support/suicide/ | verified |
| Australia | Lifeline | 13 11 14 | https://www.lifeline.org.au/ | verified (number; the home page does not state phone hours) |
| Mainland China | 全国统一心理援助热线 (National Health Commission; each line at least 18 h a day) | 12356 | https://www.nhc.gov.cn/yzygj/c100068/202412/49a1a65386cd4be582d4702fd0926ee8.shtml ; https://www.gov.cn/zhengce/zhengceku/202412/content_6994470.htm | verified; replaces Hope 24 (below) |
| Taiwan | 安心專線 (Ministry of Health and Welfare; free, 24 h) | 1925 | https://www.mohw.gov.tw/cp-16-48244-1.html | verified |
| Hong Kong | 撒瑪利亞防止自殺會 The Samaritan Befrienders Hong Kong (24 h) | 2389 2222 | https://sbhk.org.hk/ | verified |
| Japan | よりそいホットライン (free, 24 h; IP phones 050-3655-0279; Iwate, Miyagi, Fukushima 0120-279-226) | 0120-279-338 | https://www.mhlw.go.jp/mamorouyokokoro/soudan/tel (Ministry of Health, Labour and Welfare) | verified |
| South Korea | 자살예방 상담전화 (Ministry of Health and Welfare; 24 h, free) | 109 | https://www.mohw.go.kr/board.es?mid=a10503010100&bid=0027&act=view&list_no=1479607 (press release: lines merged into 109 from 2024-01-01) | verified (was in doubt on 11-04) |
| Thailand | สายด่วนสุขภาพจิต (Department of Mental Health; free, 24 h) | 1323 | https://dmh.go.th/ | verified |
| Spain | Línea 024 de atención a la conducta suicida (Ministerio de Sanidad; free, 24 h) | 024 | https://www.sanidad.gob.es/linea024/home.htm | verified |
| Mexico | Línea de la Vida (Secretaría de Salud, run by CONASAMA; 24 h, 365 days) | 800 911 2000 | https://www.gob.mx/conasama/articulos/linea-de-la-vida-800-911-2000 (dated 2025-10-23) | verified (was in doubt on 11-04) |
| everywhere else | Find A Helpline, ThroughLine's international directory | findahelpline.com | https://findahelpline.com/ | verified (site and operator) |

## Emergency numbers named in the texts

| where | number | source | status |
|---|---|---|---|
| Mainland China | 120 ambulance, 110 police | https://www.sheto.gov.hk/en/mainland/emergency.html (HK government page on Mainland numbers) | verified |
| Hong Kong | 999 | https://www.gov.hk/en/nonresidents/visitinghk/usefulinfo/emergency.htm ; https://www.hkfsd.gov.hk/eng/source/safety/uambu.htm | verified |
| Thailand | 1669 (emergency medical, free, 24 h) | https://www.niems.go.th/ (National Institute for Emergency Medicine) | verified |
| Vietnam | 115 (ambulance) | provincial health departments and 115 centres, e.g. https://angiang.gov.vn/vi/dau-so-115-tiep-nhan-va-cap-cuu-khan-cap-ve-y-te-tai-nan-o-an-giang | verified from provincial government pages, not a Ministry of Health page; the ministry plans to merge 113/114/115 (2025-2030 draft), still 115 today |
| Taiwan | 119 | none opened in this pass | not re-checked (the national fire and ambulance number) |
| Japan | 119 | none opened in this pass | not re-checked (the national fire and ambulance number) |
| South Korea | 119 | none opened in this pass | not re-checked (the national fire and ambulance number) |

## Removed or not used

- **Mainland China, 希望 24 热线 400-161-9995**: a volunteer NGO line. Its own site could not be found and the number
  could not be confirmed from a primary page (Find A Helpline lists the organisation). Replaced by the government line 12356.
- **Vietnam**: no national suicide or mental-health crisis line run by the Ministry of Health or the government was found.
  Find A Helpline lists NGO lines (Ngày Mai 096 306 1414, HOPE 0865 044 400) and the national child helpline 111; none was
  confirmed from the operator's own site, so the Vietnamese text keeps 115 and findahelpline.com.

## Which text a person gets

- The crisis rules (`safety.ts`, fixtures in `site/src/ai/safety-cases.mjs`) recognise the 8 interface languages plus
  Portuguese, French, German and Indonesian basics, with or without accents ("toi muon chet").
- The help text is in the language the person wrote in when the letters show it (Chinese, Japanese, Korean, Thai,
  Vietnamese with accents), or when a Vietnamese or Spanish rule matched Latin text typed without accents. Otherwise
  the interface language's text is used.
- The model never gives help lines. Every number in the fixed texts is also the hotline data the answer check uses
  (`safety.ts` `helpTalk`): a sentence in a model's answer that names a help line, or holds a phone-like number that is
  not in these texts, is removed and the official short block (`DISTRESS_TEXT`) leads the answer instead.
- Portuguese, French, German and Indonesian have **no text of their own**: those writers get the interface language's
  text, which always ends with findahelpline.com. Adding one means adding verified national lines for those countries
  (Brazil, Portugal, France, Germany, Indonesia) to this table first.

## Still to do before launch

- Taiwan, Japan and Korea 119 were not re-checked against a primary page (they are the national emergency numbers).
- 12356 lines must run at least 18 hours a day, not necessarily 24; the text does not claim 24 hours.
- Re-check this table every few months: lines merge and change numbers (Korea merged eight lines into 109 in 2024,
  Taiwan's 安心專線 moved to 1925, China's local lines moved to 12356 in 2025).
