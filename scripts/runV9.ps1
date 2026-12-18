# Run from the project root with Node, esbuild, Python, NumPy, Pillow and Microsoft JhengHei.
$ErrorActionPreference='Stop'
function Invoke-V9Step {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed: $LASTEXITCODE" }
}
$previousDiagnostic = $env:V55_DIAGNOSTIC
try {
    $env:V55_DIAGNOSTIC='1'
    foreach ($file in @('gap55','benchV8','auditV8')) {
        Invoke-V9Step 'node_modules\.bin\esbuild.cmd' @("scripts/$file.mjs",'--bundle','--platform=node','--format=esm',"--outfile=reports/$file-v9.mjs")
    }
    Invoke-V9Step 'node' @('reports/gap55-v9.mjs','--recover','hat','ribbon','contrast')
    Invoke-V9Step 'node' @('reports/benchV8-v9.mjs','--compare9')
    Invoke-V9Step 'node' @('reports/auditV8-v9.mjs','--compare9')
    Invoke-V9Step 'python' @('scripts/plotV9.py')
    Invoke-V9Step 'python' @('scripts/reportV9.py')
} finally {
    $env:V55_DIAGNOSTIC=$previousDiagnostic
}
