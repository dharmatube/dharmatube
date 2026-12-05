#!/usr/bin/env python3
"""Merge the per-group v1 lists into channels/channels-v1.{jsonl,md,html}.
Every row gets school / content / layer from pipeline/taxonomy.py; the merged output drops the old A–Z `tier`
(the group files still carry it, as a fallback input for taxonomy). Grouped by tradition, then school.
Dedup by channel_id; a channel claimed by two groups with different (legacy) tier letters is reported in data/merge_conflicts.txt
and the first group in GROUPS wins unless OVERRIDE says otherwise. Groups with no file yet are skipped, so this
can run while the lists are still being built.
Usage: python3 -I pipeline/merge_channels.py [--channels-dir DIR]
"""
import json, html, pathlib, collections, datetime, sys
ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "pipeline"))
from verify_channels import has_stats, score  # noqa: E402  (offline: the STANDARD score, no network)
import taxonomy  # noqa: E402
CH = pathlib.Path(sys.argv[sys.argv.index("--channels-dir") + 1]).resolve() if "--channels-dir" in sys.argv else ROOT / "channels"
CONFLICTS = CH / "merge_conflicts.txt" if "--channels-dir" in sys.argv else ROOT / "data" / "merge_conflicts.txt"

GROUPS = ["sea", "zh", "tib", "jkv", "west", "cross"]  # earlier wins on conflict
REMAP = {}        # old tier letter -> new, for group files written before a re-lettering (legacy input only)
BAND_RANK = {"主推": 0, "收录": 1, "候补": 2, "不收": 3}
BAND_CAP = {}     # name -> highest band allowed, decided by hand
# name -> legacy tier letter of the group row that wins, cross-group conflicts decided by hand (2026-11-04): TV and media channels go to U, research institutes to S,
# a teacher's or temple's own channel stays with its tradition.
OVERRIDE = {
    "The Buddhist Media Network": "U", "The Buddhist TV Live Stream": "U", "NB TV": "U",
    "Shraddha TV": "U", "Shraddha TV Daily": "U", "Shraddha TV Dhamma Series": "U",
    "สำนักงานพระพุทธศาสนาแห่งชาติ": "A", "Luangta TV โทรทัศน์เสียงธรรมเพื่อประชาชน บ้านตาด": "A",
    "IEB (Institut d'Etudes Bouddhiques)": "S", "Central Institute of Higher Tibetan Studies": "S",
    "Zentrum für Buddhismus": "Q", "SamadhiSanghaBerlin": "Q", "Study Buddhism": "Y",
}
TRAD_ORDER = ["theravada", "mahayana", "vajrayana", "secular", "pan"]
SCHOOL_ORDER = {s: i for i, s in enumerate(taxonomy.SCHOOLS)}
LAYER_ZH = taxonomy.LAYER_ZH
TRADITION = {"theravada": "南传", "mahayana": "大乘", "vajrayana": "藏传", "secular": "世俗与西方内观", "pan": "跨传承"}
LANGUAGE = {"en": "英语", "zh": "中文", "zh-Hant": "繁体中文", "ja": "日语", "ko": "韩语", "vi": "越南语", "th": "泰语", "my": "缅甸语",
            "si": "僧伽罗语", "km": "柬埔寨语", "lo": "老挝语", "bo": "藏语", "hi": "印地语", "ne": "尼泊尔语", "bn": "孟加拉语", "mr": "马拉地语",
            "ta": "泰米尔语", "id": "印尼语", "ms": "马来语", "es": "西班牙语", "pt": "葡萄牙语", "fr": "法语", "de": "德语", "it": "意大利语",
            "nl": "荷兰语", "pl": "波兰语", "cs": "捷克语", "ru": "俄语", "mn": "蒙古语", "xal": "卡尔梅克语", "bua": "布里亚特语", "pi": "巴利语", "sa": "梵语",
            "yue": "粤语", "nan": "闽南语", "dz": "宗卡语", "new": "尼瓦尔语", "ccp": "查克玛语", "shn": "掸语", "mnw": "孟语", "te": "泰卢固语",
            "hu": "匈牙利语", "uk": "乌克兰语", "he": "希伯来语", "et": "爱沙尼亚语", "sk": "斯洛伐克语", "ro": "罗马尼亚语", "el": "希腊语"}
REGION = {"global": "全球", "th": "泰国", "la": "老挝", "mm": "缅甸", "lk": "斯里兰卡", "kh": "柬埔寨", "bd": "孟加拉", "in": "印度", "np": "尼泊尔", "bt": "不丹",
          "cn": "中国大陆", "tw": "台湾", "hk": "香港", "mo": "澳门", "my": "马来西亚", "sg": "新加坡", "jp": "日本", "kr": "韩国", "vn": "越南", "id": "印尼",
          "ph": "菲律宾", "mn": "蒙古", "ru": "俄罗斯", "us": "美国", "ca": "加拿大", "mx": "墨西哥", "br": "巴西", "ar": "阿根廷", "cl": "智利", "co": "哥伦比亚", "pe": "秘鲁",
          "gb": "英国", "ie": "爱尔兰", "fr": "法国", "de": "德国", "ch": "瑞士", "at": "奥地利", "nl": "荷兰", "be": "比利时", "it": "意大利", "es": "西班牙", "pt": "葡萄牙",
          "se": "瑞典", "dk": "丹麦", "no": "挪威", "fi": "芬兰", "pl": "波兰", "cz": "捷克", "au": "澳大利亚", "nz": "新西兰", "za": "南非", "ae": "阿联酋", "il": "以色列"}

rows, conflicts, unsure, dropped, skipped_groups, bad_lines = {}, [], [], 0, [], 0
for g in GROUPS:
    p = CH / f"channels-v1-{g}.jsonl"
    if not p.exists():
        skipped_groups.append(g)
        print("missing", p.name, file=sys.stderr)
        continue
    for line in p.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            r = json.loads(line)
        except json.JSONDecodeError:      # a group file caught mid-write: the next merge picks it up
            bad_lines += 1
            continue
        if not r.get("verified") or not r.get("channel_id"):
            continue
        r["group"] = g
        if r.get("tier"):
            r["tier"] = REMAP.get(r["tier"], r["tier"])
        if has_stats(r):   # API numbers present: recompute under the current STANDARD
            r["score"], r["band"], r["gates"] = score(r)
        else:              # no statistics stored here any more (they were scraped, compliance P0-1): keep the given score
            r["gates"] = r.get("gates") or []
        if r.get("name") in BAND_CAP and BAND_RANK.get(r["band"], 9) < BAND_RANK[BAND_CAP[r["name"]]]: r["band"] = BAND_CAP[r["name"]]
        cid = r["channel_id"]
        want = OVERRIDE.get(r["name"])
        if cid in rows:
            old = rows[cid]
            if old.get("tier") != r.get("tier"):
                conflicts.append(f"{r['name']} {r['handle']}: {old['group']}→{old.get('tier')} vs {g}→{r.get('tier')}")
                if want and r.get("tier") == want:
                    rows[cid] = r
            continue
        if want and r.get("tier") != want:
            continue
        rows[cid] = r
    md = CH / f"channels-v1-{g}.md"
    if md.exists() and "## 我拿不准" in md.read_text(encoding="utf-8"):
        for line in md.read_text(encoding="utf-8").split("## 我拿不准")[1].splitlines():
            if line.startswith("|") and not line.startswith("|---") and "候选" not in line:
                c = [x.strip() for x in line.strip("|").split("|")]
                if len(c) >= 4:
                    unsure.append((c[0], c[1], c[-1]))

dropped = sum(1 for r in rows.values() if r.get("band") == "不收")
rows = [taxonomy.classify(r) for r in rows.values() if r.get("band") != "不收"]
CONFLICTS.parent.mkdir(exist_ok=True)
CONFLICTS.write_text("\n".join(conflicts) + "\n", encoding="utf-8")

def school_zh(s): return taxonomy.SCHOOLS[s][1] if s else "综合"
def content_zh(c): return taxonomy.CONTENTS.get(c, (c,))[0]
def group_key(r): return (r.get("tradition") or "pan", r.get("school"))
rows.sort(key=lambda r: (TRAD_ORDER.index(r.get("tradition") or "pan"), SCHOOL_ORDER.get(r.get("school"), 99),
                         taxonomy.LAYERS.index(r["layer"]), -(r.get("score") or 0), r.get("name") or ""))
by = collections.defaultdict(list)       # (tradition, school) -> rows, in output order
for r in rows: by[group_key(r)].append(r)
bands = collections.Counter(r.get("band") for r in rows)
layers = collections.Counter(r["layer"] for r in rows)
regions = collections.Counter(r.get("region") or "global" for r in rows)
languages = collections.Counter(r.get("language") or "?" for r in rows)
traditions = collections.Counter(r.get("tradition") or "pan" for r in rows)
schools = collections.Counter(r.get("school") for r in rows)
contents = collections.Counter(r["content"] for r in rows)
cats = collections.Counter(r.get("category") or "" for r in rows)

with (CH / "channels-v1.jsonl").open("w", encoding="utf-8") as f:
    for r in rows: f.write(json.dumps({k: v for k, v in r.items() if k not in ("group", "tier")}, ensure_ascii=False) + "\n")

today = datetime.date.today().isoformat()
have = len(GROUPS) - len(skipped_groups)
L = ["# DharmaTube 频道名单 v1", "", f"共 **{len(rows)}** 个（{have} 组核实，按 channel_id 去重，去掉「不收」{dropped} 个），拿不准 {len(unsure)} 个另列。",
     f"主推 {bands['主推']} · 收录 {bands['收录']} · 候补 {bands['候补']}。层级：" + " · ".join(f"{LAYER_ZH[k]} {layers[k]}" for k in taxonomy.LAYERS) + "。标准见 docs/STANDARD.md，分类见 pipeline/taxonomy.py。", ""]
if skipped_groups:
    L += [f"还没有文件的组：{'、'.join(skipped_groups)}。", ""]
L += ["内容类型：" + " · ".join(f"{content_zh(k)} {v}" for k, v in contents.most_common()), "",
      "语言：" + " · ".join(f"{LANGUAGE.get(k, k)} {v}" for k, v in languages.most_common()), "",
      "传承：" + " · ".join(f"{TRADITION.get(k, k)} {v}" for k, v in traditions.most_common()), ""]
for trad in TRAD_ORDER:
    keys = [k for k in by if k[0] == trad]
    if not keys: continue
    L += [f"## {TRADITION[trad]}（{traditions[trad]}）", "", "各宗派：" + " · ".join(f"{school_zh(k[1])} {len(by[k])}" for k in keys), ""]
    for k in keys:
        L += [f"### {school_zh(k[1])}（{len(by[k])}）", "", "| 名字 | handle | 语言 | 国家 | 小类 | 内容 | 层级 | 分 | 档 | 为什么信它 |", "|---|---|---|---|---|---|---|---|---|---|"]
        L += [f"| {r['name']} | {r['handle']} | {r.get('language','')} | {r.get('region','')} | {r.get('category','')} | {content_zh(r['content'])} | {LAYER_ZH[r['layer']]} | {r.get('score')} | {r.get('band')} | {r['why']} |" for r in by[k]]
        L.append("")
L += ["## 我拿不准，待定（不在总数里）", "", "| 候选 | handle | 拿不准在哪 |", "|---|---|---|"]
L += [f"| {c[0]} | {c[1]} | {c[2]} |" for c in unsure]
(CH / "channels-v1.md").write_text("\n".join(L) + "\n", encoding="utf-8")

e = html.escape
sections = []
for (trad, sch), rs in by.items():
    sid = f"s-{trad}-{sch or 'general'}"
    trs = "".join(
        f'<tr data-l="{e(r.get("language") or "?")}" data-a="{e(trad)}" data-r="{e(r.get("region") or "global")}" data-c="{e(r.get("category") or "")}" data-n="{e(r["content"])}" data-y="{e(r["layer"])}" data-b="{e(r.get("band",""))}" data-q="{e((r["name"]+" "+r["handle"]+" "+r["why"]+" "+(r.get("category") or "")).lower())}">'
        f'<td><a href="https://www.youtube.com/{e(r["handle"])}" target="_blank" rel="noopener">{e(r["name"])}</a><span class="h">{e(r["handle"])} · {e(r.get("category") or "")} · {e(content_zh(r["content"]))}</span></td>'
        f'<td class="n">{e(LANGUAGE.get(r.get("language"), r.get("language") or ""))}</td><td class="n">{e(REGION.get(r.get("region") or "global", r.get("region") or ""))}</td>'
        f'<td class="n s"><b>{r.get("score")}</b> <i class="b{ {"core":1,"major":1,"listed":2,"watch":3}[r["layer"]]}">{e(LAYER_ZH[r["layer"]])}</i></td><td class="w">{e(r["why"])}</td></tr>'
        for r in rs)
    sections.append(f'<section id="{e(sid)}" data-s><h2><span class="k">{e(TRADITION[trad])}</span>{e(school_zh(sch))}<span class="c">{len(rs)}</span></h2><div class="scroll"><table><thead><tr><th>频道</th><th>语言</th><th>国家</th><th>分·层级</th><th>为什么信它</th></tr></thead><tbody>{trs}</tbody></table></div></section>')
undrows = "".join(f'<tr><td><a href="https://www.youtube.com/{e(c[1])}" target="_blank" rel="noopener">{e(c[0])}</a><span class="h">{e(c[1])}</span></td><td class="w">{e(c[2])}</td></tr>' for c in unsure)
chips = "".join(f'<a href="#s-{e(t)}-{e(s or "general")}"><b>{e(TRADITION[t][:2])}</b> {e(school_zh(s))} <i>{len(by[(t, s)])}</i></a>' for t, s in by)
lopts = "".join(f'<option value="{e(k)}">{e(LANGUAGE.get(k, k))} {v}</option>' for k, v in languages.most_common())
aopts = "".join(f'<option value="{e(k)}">{e(TRADITION.get(k, k))} {v}</option>' for k, v in traditions.most_common())
ropts = "".join(f'<option value="{e(k)}">{e(REGION.get(k, k))} {v}</option>' for k, v in regions.most_common())
copts = "".join(f'<option value="{e(k)}">{e(k)} {v}</option>' for k, v in cats.most_common() if k)
nopts = "".join(f'<option value="{e(k)}">{e(content_zh(k))} {v}</option>' for k, v in contents.most_common())
yopts = "".join(f'<option value="{k}">只看{LAYER_ZH[k]} {layers[k]}</option>' for k in taxonomy.LAYERS)
stat_cards = "".join(f'<div><b>{traditions[t]}</b><span>{e(TRADITION[t])}</span></div>' for t in TRAD_ORDER if traditions[t])
missing_note = f'<p class="sub">还没有文件的组：{e("、".join(skipped_groups))}。</p>' if skipped_groups else ""
page = f'''<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DharmaTube 频道名单 v1</title>
<style>
:root{{--bg:#fafafa;--fg:#111;--mut:#666;--line:#e5e5e5;--card:#fff;--acc:#1a1a1a;--chip:#f0f0f0;--b1:#0a7f3f;--b2:#1f5fbf;--b3:#9a6700}}
@media (prefers-color-scheme:dark){{:root:not([data-theme="light"]){{--bg:#111;--fg:#eee;--mut:#9a9a9a;--line:#2a2a2a;--card:#181818;--acc:#eee;--chip:#222;--b1:#4ade80;--b2:#7fb0ff;--b3:#e3b341}}}}
:root[data-theme="dark"]{{--bg:#111;--fg:#eee;--mut:#9a9a9a;--line:#2a2a2a;--card:#181818;--acc:#eee;--chip:#222;--b1:#4ade80;--b2:#7fb0ff;--b3:#e3b341}}
*{{box-sizing:border-box}}body{{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,"PingFang SC","Helvetica Neue",sans-serif}}
main{{max-width:1240px;margin:0 auto;padding:32px 16px 80px}}
h1{{font-size:28px;margin:0 0 6px;letter-spacing:-.02em}}.sub{{color:var(--mut);margin:0 0 18px}}
.stats{{display:flex;gap:10px;flex-wrap:wrap;margin:0 0 14px}}.stats div{{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px;min-width:110px}}.stats b{{font-size:22px;display:block}}.stats span{{color:var(--mut);font-size:13px}}
.chips{{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 14px;position:sticky;top:0;background:var(--bg);padding:10px 0;z-index:2;max-height:40vh;overflow:auto}}.chips a{{background:var(--chip);color:var(--fg);text-decoration:none;border-radius:999px;padding:4px 10px;font-size:12.5px}}.chips a b{{margin-right:3px;font-weight:500;color:var(--mut)}}.chips a i{{font-style:normal;color:var(--mut);margin-left:3px}}
.bar{{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 20px}}.bar input,.bar select{{padding:10px 12px;font-size:14px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--fg);max-width:100%}}.bar input{{flex:1;min-width:220px}}
.note{{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 18px;margin:0 0 24px}}.note h3{{margin:0 0 8px;font-size:15px}}.note p{{margin:4px 0;padding:0}}
section{{margin:0 0 34px}}h2{{font-size:18px;margin:0 0 10px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}}h2 .k{{background:var(--acc);color:var(--bg);border-radius:6px;padding:1px 8px;font-size:13px}}h2 .c{{color:var(--mut);font-weight:400;font-size:14px}}
.scroll{{overflow-x:auto}}table{{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}}th{{text-align:left;font-weight:500;color:var(--mut);font-size:12px;padding:8px 10px;border-bottom:1px solid var(--line)}}td{{padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}}tr:last-child td{{border-bottom:0}}
td a{{color:var(--fg);font-weight:600;text-decoration:none}}td a:hover{{text-decoration:underline}}.h{{display:block;color:var(--mut);font-size:12px}}.n{{white-space:nowrap;font-variant-numeric:tabular-nums;font-size:13.5px}}.w{{color:var(--mut);font-size:13.5px}}
.s i{{font-style:normal;font-size:12px;margin-left:3px}}.b1{{color:var(--b1)}}.b2{{color:var(--b2)}}.b3{{color:var(--b3)}}
tr.hide,section.hide{{display:none}}@media(max-width:720px){{.w{{font-size:13px}}}}
</style></head><body><main>
<h1>DharmaTube 频道名单 v1</h1><p class="sub">按传承、宗派分组，按 channel id 去重。分数和档位按 docs/STANDARD.md 给出（{today} 生成）。点名字开频道。</p>{missing_note}
<div class="stats"><div><b>{len(rows)}</b><span>频道总数</span></div>{stat_cards}<div><b>{layers['core']}</b><span>核心</span></div><div><b>{layers['major']}</b><span>重要</span></div><div><b>{layers['listed']}</b><span>收录</span></div><div><b>{layers['watch']}</b><span>观察</span></div><div><b>{len(languages)}</b><span>语言</span></div><div><b>{len(regions)}</b><span>国家与地区</span></div></div>
<div class="chips">{chips}<a href="#und"><b>?</b> 拿不准 <i>{len(unsure)}</i></a></div>
<div class="bar"><input id="q" placeholder="搜频道名、handle、小类或理由…"><select id="l"><option value="">所有语言</option>{lopts}</select><select id="a"><option value="">所有传承</option>{aopts}</select><select id="r"><option value="">所有国家</option>{ropts}</select><select id="c"><option value="">所有小类</option>{copts}</select><select id="n"><option value="">所有内容类型</option>{nopts}</select><select id="y"><option value="">所有层级</option>{yopts}</select></div>
<div class="note"><h3>评估标准（全文 docs/STANDARD.md）</h3>
<p>六道硬门槛：真号本尊 · 佛法占比过半 · 视频 ≥10 条 · 两年内有更新或有档案价值 · 创作者订阅 ≥1000 · 正信与善意。</p>
<p>五项打分：权威 40（官方 40 / 门人档案 36 / 法师学者 32 / 专业创作者 24 / 一般 12）· 佛法相关 20 · 活跃 15 · 规模 15 · 深度 10。≥85 且订阅 ≥3000 主推，60–84 收录，45–59 候补，其余不收。</p>
<p>分类：每个频道一个传承宗派（没有单一宗派的记「综合」）和一个内容类型，由小类推出，规则在 pipeline/taxonomy.py。层级：主推为核心，收录且 ≥85 分为重要，其余收录为收录，候补为观察；层级只在同一传承内比。</p></div>
{"".join(sections)}
<section id="und"><h2><span class="k">?</span>我拿不准，待定<span class="c">不在总数里</span></h2><div class="scroll"><table><thead><tr><th>候选</th><th>拿不准在哪</th></tr></thead><tbody>{undrows}</tbody></table></div></section>
</main><script>
const $=id=>document.getElementById(id),F=['q','l','a','r','c','n','y'].map($),K=[null,'l','a','r','c','n','y'];
function f(){{const v=F.map(x=>x.value.trim().toLowerCase());
document.querySelectorAll('tr[data-q]').forEach(tr=>tr.classList.toggle('hide',(!!v[0]&&!tr.dataset.q.includes(v[0]))||K.some((k,i)=>k&&!!v[i]&&tr.dataset[k].toLowerCase()!==v[i])));
document.querySelectorAll('section[data-s]').forEach(s=>{{const n=s.querySelectorAll('tr[data-q]:not(.hide)').length;s.classList.toggle('hide',n===0);s.querySelector('h2 .c').textContent=n;}});}}
F.forEach(x=>x.addEventListener('input',f));
</script></body></html>'''
(CH / "channels-v1.html").write_text(page, encoding="utf-8")
print("total", len(rows), "dropped(不收)", dropped, "unsure", len(unsure), "conflicts", len(conflicts),
      "groups missing", skipped_groups or "none", "unreadable lines", bad_lines)
print("school", len(schools), dict(schools.most_common()))
print("content", len(contents), dict(contents.most_common()))
print("layer", dict(layers.most_common()))
print("bands", dict(bands), "languages", len(languages), "traditions", dict(traditions), "regions", len(regions))
