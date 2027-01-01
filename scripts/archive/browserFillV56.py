"""Run the bundled worker client in a clean browser context with offline routes."""
from pathlib import Path
from PIL import Image
from playwright.sync_api import sync_playwright
import json
import sys
version=sys.argv[1] if len(sys.argv)>1 else 'v56'
assert version in ('v56','v57')
root=Path('reports')/version
atlas=Image.open('public/assets/gaf/decorations.png').convert('RGBA')
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path='C:/Program Files/Google/Chrome/Application/chrome.exe',headless=True)
    page=browser.new_page()
    errors=[]
    workers=[]
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.on('worker',lambda w:workers.append(w.url))
    def route(r):
        url=r.request.url
        if url=='http://localhost/':
            r.fulfill(content_type='text/html',body=f'<script>window.w={atlas.width};window.h={atlas.height}</script><script type=module src="/client.mjs"></script>')
        elif url=='http://localhost/rgba':
            r.fulfill(body=atlas.tobytes(),content_type='application/octet-stream')
        elif url in ('http://localhost/client.mjs','http://localhost/workers/blackAreaFill.worker.ts'):
            r.fulfill(path=root/('client.mjs' if url.endswith('mjs') else 'worker.mjs'),content_type='text/javascript')
        else:r.abort()
    page.route('**/*',route)
    page.add_init_script('window.v57='+json.dumps(version=='v57'))
    page.goto('http://localhost/')
    page.wait_for_function('!!window.start')
    for flag,action in [(True,'cancelTest'),(True,'stopTest'),(False,'stopTest')]:
        page.evaluate('start('+str(flag).lower()+')')
        page.wait_for_function('runs.at(-1).updates.length>0||errors.length>0')
        page.wait_for_timeout(2500)
        assert page.evaluate(action+'()'),(errors,page.evaluate('errors'))
    report=page.evaluate('({runs,errors})')
    report.update(workerCount=len(workers),pageErrors=errors)
    (root/'browser.json').write_text(json.dumps(report))
    print(report)
    assert not errors and not report['errors'] and not any(run['late'] for run in report['runs'])
    assert len(workers)>=5
    browser.close()
