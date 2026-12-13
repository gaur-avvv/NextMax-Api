$root = "C:\Users\Dell\Projects\netmirror-omss-adapter"
$stage = Join-Path $env:TEMP "nm-adapter-stage"
Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $stage | Out-Null

Copy-Item "$root\package.json","$root\tsconfig.json","$root\.env.example","$root\make-zip.ps1" $stage
Copy-Item "$root\src" $stage -Recurse
Copy-Item "$root\testing" $stage -Recurse
if (Test-Path "$root\extension") { Copy-Item "$root\extension" $stage -Recurse }

$zip = Join-Path $root "netmirror-omss-adapter.zip"
Remove-Item $zip -Force -ErrorAction SilentlyContinue
Compress-Archive -Path "$stage\*" -DestinationPath $zip
Write-Host "wrote $zip"
