# Instala a versão mais recente do Tiggo no Windows.
#   irm https://raw.githubusercontent.com/GermanoRoberto/tiggodock/main/install.ps1 | iex
# Repositório privado: defina antes $env:GITHUB_TOKEN = '<token com acesso de leitura>'
$ErrorActionPreference = 'Stop'
$repo = 'GermanoRoberto/tiggodock'
$headers = @{ 'User-Agent' = 'tiggo-installer'; 'Accept' = 'application/vnd.github+json' }
if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $env:GITHUB_TOKEN" }

Write-Host 'Procurando a versão mais recente do Tiggo...'
$release = Invoke-RestMethod -Headers $headers "https://api.github.com/repos/$repo/releases/latest"
$asset = $release.assets | Where-Object { $_.name -like 'Tiggo-Setup-*.exe' } | Select-Object -First 1
if (-not $asset) { throw "Instalador não encontrado no release $($release.tag_name)." }

# Fecha um Tiggo aberto para o instalador conseguir substituir os arquivos
Get-Process -Name 'Tiggo' -ErrorAction SilentlyContinue | Stop-Process -Force

$dest = Join-Path $env:TEMP $asset.name
Write-Host "Baixando $($asset.name)..."
$dl = $headers.Clone(); $dl['Accept'] = 'application/octet-stream'
Invoke-WebRequest -Headers $dl -Uri $asset.url -OutFile $dest -UseBasicParsing
$sumsName = "SHA256SUMS-$($release.tag_name -replace '^v','').txt"
$sums = $release.assets | Where-Object { $_.name -eq $sumsName } | Select-Object -First 1
if (-not $sums) { Remove-Item $dest -Force; throw 'Esta versão não tem o arquivo de conferência. Nada foi instalado.' }
$sumsFile = "$dest.sums"
Invoke-WebRequest -Headers $dl -Uri $sums.url -OutFile $sumsFile -UseBasicParsing
$hash = (Get-FileHash $dest -Algorithm SHA256).Hash
$match = Select-String -Path $sumsFile -Pattern "^$hash\s+\*?$([regex]::Escape($asset.name))$"
Remove-Item $sumsFile -Force
if (-not $match) { Remove-Item $dest -Force; throw 'O arquivo baixado não confere. Nada foi instalado.' }
Unblock-File -Path $dest -ErrorAction SilentlyContinue

Write-Host 'Instalando...'
Start-Process -FilePath $dest -ArgumentList '/S' -Wait
Remove-Item $dest -Force -ErrorAction SilentlyContinue

$exe = Join-Path $env:LOCALAPPDATA 'Programs\Tiggo\Tiggo.exe'
if (Test-Path $exe) { Start-Process $exe }
Write-Host "Tiggo $($release.tag_name) instalado."
