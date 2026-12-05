import sqlite3, json, os, re, sys, time, urllib.request, math, glob
ACC=os.environ['CF_ACCOUNT_ID']; TOK=os.environ['CF_AI_TOKEN']
DB=glob.glob(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'data', '*.db'))[0]
Q={'th':250,'zh-Hant':300,'zh':150,'en':350,'vi':200,'ko':200,'si':150,'ja':200,'km':120,'my':150,'bo':150,'id':60,'hi':60,'es':50,'pt':40,'fr':40,'ru':30}
LONE=re.compile(r'[\ud800-\udfff]')
def clean(d):
    d=re.sub(r'https?://\S+|www\.\S+|\S+@\S+\.\w+',' ',d or ''); d=re.sub(r'\s+',' ',d).strip(); return d[:300]
def call(model,body):
    for a in range(5):
        try:
            r=urllib.request.Request(f'https://api.cloudflare.com/client/v4/accounts/{ACC}/ai/run/{model}',data=json.dumps(body).encode(),headers={'Authorization':'Bearer '+TOK,'Content-Type':'application/json'})
            return json.load(urllib.request.urlopen(r,timeout=90))['result']
        except Exception as e:
            err=e; time.sleep(2+a*3)
    raise err
def vecs(r):
    return [x['embedding'] if isinstance(x,dict) else x for x in r['data']]
G='@cf/google/embeddinggemma-2'; GQ='task: search result | query: '; GD='title: none | text: '   # Google's retrieval prompts
def norm(v,d=None):
    v=v[:d] if d else v; n=math.sqrt(sum(x*x for x in v)) or 1; return [x/n for x in v]
if not os.path.exists('docs.json'):
    con=sqlite3.connect('file:'+DB+'?mode=ro',uri=True); docs=[]
    for lang,n in Q.items():
        for vid,title,desc,ch,school in con.execute("select v.video_id,v.title,v.description,c.name,c.school from videos v join channels c using(channel_id) where c.language=? and c.excluded=0 and v.title is not null and v.detail_fetched=1 and v.rowid in (select v2.rowid from videos v2 join channels c2 using(channel_id) where c2.language=? order by random() limit ?)",(lang,lang,n)):
            t=LONE.sub('', f"{title}\n{ch}\n{clean(desc)}".strip())
            docs.append({'id':vid,'lang':lang,'title':title,'ch':ch,'text':t})
    json.dump(docs,open('docs.json','w'),ensure_ascii=False)
docs=json.load(open('docs.json')); print(len(docs),'docs',file=sys.stderr)
tok={'bge':0,'q':0}
if not os.path.exists('vec_bge.json'):
    V=[]
    for i in range(0,len(docs),100):
        r=call('@cf/baai/bge-m3',{'text':[d['text'] for d in docs[i:i+100]]}); V+=r['data']
    json.dump(V,open('vec_bge.json','w'))
if not os.path.exists('vec_q.json'):
    V=[]
    for i in range(0,len(docs),32):
        r=call('@cf/qwen/qwen3-embedding-0.6b',{'documents':[d['text'] for d in docs[i:i+32]]}); V+=r['data']
        if i==0: print('q keys',list(r.keys()),len(r['data'][0]),file=sys.stderr)
    json.dump(V,open('vec_q.json','w'))
if not os.path.exists('vec_g.json'):
    V=[]
    for i in range(0,len(docs),64):
        r=call(G,{'input':[GD+d['text'] for d in docs[i:i+64]],'dimensions':256}); V+=vecs(r)
        if i==0: print('g keys',list(r.keys()),len(V[0]),r.get('usage'),file=sys.stderr)
    json.dump(V,open('vec_g.json','w'))
QUERIES=json.load(open('queries.json'))
INS='Given a Buddhist teaching video search query, retrieve videos whose title and description match it'
qb=call('@cf/baai/bge-m3',{'text':QUERIES})['data']
qq=call('@cf/qwen/qwen3-embedding-0.6b',{'queries':QUERIES,'instruction':INS})['data']
qg=vecs(call(G,{'input':[GQ+q for q in QUERIES],'dimensions':256}))
VG=[norm(v) for v in json.load(open('vec_g.json'))]
VB=[norm(v) for v in json.load(open('vec_bge.json'))]; VQ=json.load(open('vec_q.json'))
VQ1=[norm(v) for v in VQ]; VQ2=[norm(v,256) for v in VQ]
def top(qv,V,k=8):
    s=[(sum(a*b for a,b in zip(qv,v)),i) for i,v in enumerate(V)]; s.sort(reverse=True); return s[:k]
out=[]
for j,q in enumerate(QUERIES):
    res={'q':q}
    for name,qv,V in (('bge1024',norm(qb[j]),VB),('q1024',norm(qq[j]),VQ1),('q256',norm(qq[j],256),VQ2),('g256',norm(qg[j]),VG)):
        res[name]=[(round(s,3),i) for s,i in top(qv,V)]
    out.append(res)
json.dump(out,open('results.json','w'))
if '--timing' in sys.argv:
    T={}
    for name,model,body in (('q256','@cf/qwen/qwen3-embedding-0.6b',lambda q:{'queries':[q],'instruction':INS}),('g256',G,lambda q:{'input':[GQ+q],'dimensions':256})):
        ms=[]
        for k in range(40):
            t=time.time(); call(model,body(QUERIES[k%len(QUERIES)])); ms.append(round((time.time()-t)*1000))
        ms.sort(); T[name]={'p50':ms[20],'p90':ms[36],'max':ms[-1],'over_2s':sum(m>2000 for m in ms),'all':ms}
        print(name,{k:v for k,v in T[name].items() if k!='all'},file=sys.stderr)
    json.dump(T,open('timing.json','w'))
print('done',file=sys.stderr)
