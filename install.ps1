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
Unblock-File -Path $dest -ErrorAction SilentlyContinue

Write-Host 'Instalando...'
Start-Process -FilePath $dest -ArgumentList '/S' -Wait
Remove-Item $dest -Force -ErrorAction SilentlyContinue

$exe = Join-Path $env:LOCALAPPDATA 'Programs\Tiggo\Tiggo.exe'
if (Test-Path $exe) { Start-Process $exe }
Write-Host "Tiggo $($release.tag_name) instalado."
