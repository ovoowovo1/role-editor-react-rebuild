from pathlib import Path
from collections import Counter
import csv,json
out=Path('reports/v57')
old=Path('reports/v56')
records=[]
def read(p):return json.loads(p.read_text(encoding='utf8'))
for path in sorted(out.glob('*.jsonl')):
    name=path.stem
    rows=[json.loads(s) for s in path.read_text().splitlines() if s.endswith('}')]
    records.extend(dict(case=name,index=i+1,**r) for i,r in enumerate(rows))
    match=out/f'replay-{name}.json'
    if match.exists():
        result=read(match)
        assert result['target']==result['total']==len(rows)
        assert sorted(result['matches'])==[90,300,900],result
        for t in [90,300,900]:
            snap=read(old/f'v56-{name}-{t}.json')
            counts=Counter({k:v['trials'] for k,v in snap['stats'].items()})
            actual=Counter(str(r['size'])+('-middle' if r['middle'] else '-other') for r in rows[:sum(counts.values())])
            assert actual==counts,(name,t)
    print(name,len(rows),Counter(r['reason'] for r in rows),match.exists())
print(len(records),Counter(r['reason'] for r in records))
print('coverage lower',sum(r.get('coveredRatio',0)<r['base'] for r in records),'leak increased',sum(r.get('leakSamples',0)>r['baseLeak'] for r in records),'higher coverage',sum(r.get('coveredRatio',0)>r['base'] for r in records))
if len(records)==402:
    with (out/'replay.csv').open('w',encoding='utf-8-sig',newline='') as file:
        writer=csv.DictWriter(file,list(dict.fromkeys(k for r in records for k in r)))
        writer.writeheader()
        writer.writerows(records)
