from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED
import hashlib
d=Path('reports/black-fill-visuals')
out=d/'V5'
data=d/'V5-data'
scripts=['black42.ts','bestBlack5.ts','exportBlackFillV4.ts','black5.ts','blackSeeds5.ts',
         'optimizeBlackBoundary.py','analyzeBlackStrokes.ts','trainBlack5.py','benchBlack5.py',
         'runBlack5.py','holdBlack5.py','curveBlack5.py','jointBlack5.py','exportBlack5.py',
         'browserBlack5.mjs','liveBlack5.ts','plotBlack5.mjs']
def verify(file):
    with ZipFile(file) as z:
        assert z.testzip() is None
        print(file,len(z.namelist()),file.stat().st_size,flush=True)
for name in ['learning.json','regression.json','holdout.json','b-benchmark.json','bcnn-browser.json','bcnn-live.json','bcnn-31-live.json','curve.jsonl','bmodels.json','bloop-report.json']:
    (out/name).write_bytes((data/name).read_bytes())
dest=d/'Skydow-V5.zip'
with ZipFile(dest,'w',ZIP_DEFLATED) as z:
    for p in out.iterdir():
        if p.is_file() and 'preview' not in p.name:z.write(p,p.name)
    for f in scripts:z.write('scripts/'+f)
    for f in ('patchFit.ts','solver.ts','blackFillV3.test.ts'):
        z.write('src/lib/conversion/black-fill-v2/'+f)
    for p in data.iterdir():
        if p.is_file() and p.suffix in ('.pt','.onnx','.json','.jsonl') and not p.name.startswith('package'):
            z.write(p)
    for p in (d/'V42').glob('*.json'):
        if p.name in ('human5.json','edits-model.json') or '-v5' in p.name or p.name.endswith('-finish.json'):
            z.write(p)
verify(dest)
samples=d/'V5-training-samples.zip'
with ZipFile(samples,'w',ZIP_STORED) as z:
    for p in data.glob('*.gz'):
        if not p.name.startswith('pilot'):z.write(p)
verify(samples)
