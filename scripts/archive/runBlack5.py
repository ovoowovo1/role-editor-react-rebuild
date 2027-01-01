"""Run from the project root. Resume completed shards, then evaluate held-out edits."""
import argparse
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

root=Path('reports/black-fill-visuals/V5-data')
parser=argparse.ArgumentParser()
parser.add_argument('--hours',type=float,default=8)
parser.add_argument('--stage',choices=['a','b','c','d','e'],default='b')
parser.add_argument('--workers',type=int,default=8)
parser.add_argument('--resume',action='store_true')
args=parser.parse_args()
root.mkdir(parents=True,exist_ok=True)
end=time.time()+max(0,min(args.hours,8))*3600
clock=root/('clock-'+args.stage+'.json')
if args.resume and clock.exists():
    end=min(end,json.loads(clock.read_text())['end'])
clock.write_text(json.dumps({'end':end}))
env=dict(os.environ,BLACK_STAGE=args.stage,BLACK_END=str(end-10))
def run(*cmd):
    if time.time()>=end-10:raise TimeoutError('Budget reached')
    subprocess.run(list(map(str,cmd)),check=True,timeout=end-time.time(),env=env)
def gen(item):
    name,n=item
    run('node','--import','tsx','scripts/black5.ts',name,n,int((end-20)*1000))
jobs={'train1':100,'train2':100,'train3':100,'train4':100,'val':40,'test':60,
      **{'train'+str(k):180 for k in range(10,14)},'val10':80,'test10':100,
      **{'train'+str(k):400 if k in (20,24) else 800 for k in range(20,27)},
      'val20':200,'test20':400}
if args.stage>='b':
    jobs.update({**{'train'+str(k):1560 for k in range(30,38)},'train14':1600,'val31':400,'test31':800})
for stage,first,count in [('c',40,30000),('d',50,50000),('e',60,100000)]:
    if args.stage>=stage:
        jobs.update({'train'+str(k):count//10 for k in range(first,first+10)})
        jobs['val'+str(first)]=count//50
        jobs['test'+str(first)]=count//10
env['BLACK_SHARDS']=str(30+10*'abcde'.index(args.stage))
env['BLACK_EPOCHS']='4'
with ThreadPoolExecutor(max_workers=args.workers) as pool:
    list(pool.map(gen,jobs.items()))
    run(sys.executable,'-B','scripts/trainBlack5.py')
    env['BLACK_MODEL']=args.stage+'cnn'
    replay={'loop'+str(i):128 for i in range(20,int(env['BLACK_SHARDS'])) if 'train'+str(i) in jobs}
    list(pool.map(gen,replay.items()))
    env['BLACK_EPOCHS']='2'
    run(sys.executable,'-B','scripts/trainBlack5.py','loop')
    run(sys.executable,'-B','scripts/benchBlack5.py')
