# Run from the repo root. Requires a verified local esbuild binary, Node 24,
# Python with Pillow and Microsoft JhengHei. Each case uses a shared 75 s seed.
$ErrorActionPreference='Stop'
$dir='reports/v57'
if (Test-Path "$dir/v57-hat-90.json") {throw 'Existing snapshots found. Archive the previous run before starting a new one.'}
New-Item -ItemType Directory -Force $dir | Out-Null
$esbuild='node_modules/@esbuild/win32-x64/esbuild.exe'
$node=(Get-Command node.exe).Source
$flags='--permission --allow-fs-read=reports/v57 --allow-fs-read=reports/black-fill-visuals/V5/Skydow-hat-V5.twrole --allow-fs-read=public/assets/gaf/decorations.png --allow-fs-write=reports/v57'
"import z from 'node:zlib';export const ungzip=b=>z.gunzipSync(b).toString('utf8')" | Set-Content "$dir/zlib.mjs" -Encoding utf8
foreach($name in 'bench','report'){
  & $esbuild "scripts/${name}FillV56.mjs" --bundle --platform=node --format=esm --alias:pako=./reports/v57/zlib.mjs "--outfile=$dir/$name.mjs"
  if($LASTEXITCODE){throw "Failed to bundle $name"}
}
Copy-Item -Path reports/v56/seed-*.json -Destination $dir
foreach($group in 'v55,v57'){
  $jobs=foreach($id in 'hat','egg','irregular','concave','ribbon','contrast'){
    foreach($v in $group.Split(',')){
      Start-Process -FilePath $node -ArgumentList $flags,"$dir/bench.mjs",$v,$id,'v57' -WindowStyle Hidden -PassThru -RedirectStandardOutput "$dir/$v-$id.log" -RedirectStandardError "$dir/$v-$id.err"
    }
  }
  foreach($j in $jobs){$j.WaitForExit()}
  foreach($j in $jobs){if($j.ExitCode -ne 0){throw "Failed process $($j.Id). See $dir/*.err"}}
}
$runtimeArgs=$flags.Split(' ')
foreach($time in 90,300,900){
  & $node @runtimeArgs "$dir/report.mjs" $time v57
  if($LASTEXITCODE){throw "Audit failed at $time"}
  python -I scripts/compareFillV56.py $time v57
  if($LASTEXITCODE){throw "Comparison failed at $time"}
  python -I scripts/zoomFillV56.py $time v57
  if($LASTEXITCODE){throw "Zoom failed at $time"}
}
