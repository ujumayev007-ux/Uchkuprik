# FastFood: yangilashdan oldingi zaxira nusxadan ma'lumotlarni tiklash.
#
# Ishlatish (PowerShell, FastFood Server yopilgan holda):
#   powershell -ExecutionPolicy Bypass -File tiklash-yangilashdan-oldin.ps1 -Backup "D:\FastFood\backups\upgrade-...."
#
# Skript hech narsani o'chirmaydi: zaxira nusxa avval SHA-256 bilan tekshiriladi, joriy
# ma'lumotlar papkasi "<papka>.failed-<vaqt>" nomi bilan saqlab qo'yiladi, so'ng zaxira
# nusxa uning o'rniga ko'chiriladi. Keyin avvalgi FastFood versiyasini o'rnatib, ishga tushiring.
param(
  [Parameter(Mandatory = $true)][string]$Backup,
  [string]$DataDir = ''
)
$ErrorActionPreference = 'Stop'

if (-not (Test-Path (Join-Path $Backup 'SHA256SUMS.txt'))) {
  throw "Bu papka FastFood yangilash zaxirasi emas (SHA256SUMS.txt yo'q): $Backup"
}
$info = Get-Content (Join-Path $Backup 'verify.json') -Raw | ConvertFrom-Json
if (-not $DataDir) { $DataDir = $info.dataDir }
if (-not $DataDir) { throw "Ma'lumotlar papkasi aniqlanmadi: -DataDir bilan bering." }

$running = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
  $_.Name -match '^(FastFood|FastFoodKassaServer)\.exe$' -or
  ($_.Name -eq 'postgres.exe' -and $_.CommandLine -and $_.CommandLine.ToLower().Contains($DataDir.ToLower()))
}
if ($running) {
  throw "Avval FastFood Server'ni to'liq yoping (tray -> Chiqish). Ishlayotgan jarayonlar: $(($running | Select-Object -ExpandProperty Name -Unique) -join ', ')"
}

Write-Host "Zaxira nusxa tekshirilmoqda..."
$bad = 0
foreach ($line in Get-Content (Join-Path $Backup 'SHA256SUMS.txt')) {
  if (-not $line) { continue }
  $parts = $line -split '  '
  $file = Join-Path $Backup ($parts[1] -replace '/', '\')
  if (-not (Test-Path $file) -or (Get-FileHash $file -Algorithm SHA256).Hash.ToLower() -ne $parts[0]) {
    Write-Warning "Mos emas: $($parts[1])"
    $bad++
  }
}
if ($bad) { throw "Zaxira nusxada $bad ta fayl mos kelmadi. Tiklash to'xtatildi." }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
if (Test-Path $DataDir) {
  $kept = "$DataDir.failed-$stamp"
  Write-Host "Joriy papka saqlab qo'yildi: $kept"
  Rename-Item -LiteralPath $DataDir -NewName (Split-Path $kept -Leaf)
}
New-Item -ItemType Directory -Force $DataDir | Out-Null
$skip = @('SHA256SUMS.txt', 'verify.json', 'TIKLASH.txt', 'tiklash-yangilashdan-oldin.ps1')
Get-ChildItem -LiteralPath $Backup -Force | Where-Object { $skip -notcontains $_.Name } | ForEach-Object {
  Copy-Item -LiteralPath $_.FullName -Destination $DataDir -Recurse -Force
}
if ($kept -and (Test-Path (Join-Path $kept 'backups'))) {
  # Kundalik zaxiralar yangi papkada ham qolsin (ular nusxaga kirmagan edi).
  Copy-Item -LiteralPath (Join-Path $kept 'backups') -Destination $DataDir -Recurse -Force
}
Write-Host ""
Write-Host "Tayyor. Ma'lumotlar $($info.from) versiyasidagi holatga qaytarildi: $DataDir"
Write-Host "Endi avvalgi FastFood versiyasini o'rnating va ishga tushiring."
