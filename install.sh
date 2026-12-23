#!/usr/bin/env bash
# Instala a versão mais recente do Tiggo no macOS.
#   curl -fsSL https://raw.githubusercontent.com/GermanoRoberto/tiggodock/main/install.sh | bash
# Repositório privado: export GITHUB_TOKEN=<token com acesso de leitura> antes.
set -euo pipefail
REPO="GermanoRoberto/tiggodock"
AUTH=()
[ -n "${GITHUB_TOKEN:-}" ] && AUTH=(-H "Authorization: Bearer $GITHUB_TOKEN")

case "$(uname -m)" in
  arm64) ARCH=arm64 ;;
  *) ARCH=x64 ;;
esac

echo "Procurando a versão mais recente do Tiggo ($ARCH)..."
JSON=$(curl -fsSL ${AUTH[@]+"${AUTH[@]}"} -H "Accept: application/vnd.github+json" "https://api.github.com/repos/$REPO/releases/latest")
ASSET_URL=$(printf '%s' "$JSON" | /usr/bin/python3 -c "
import json, sys
d = json.load(sys.stdin)
for a in d.get('assets', []):
    if a['name'].endswith('-mac-$ARCH.dmg'):
        print(a['url']); break
")
[ -n "$ASSET_URL" ] || { echo "A versão mais recente do Tiggo ainda não tem o arquivo para este Mac ($ARCH). Nada foi alterado. Tente de novo em alguns dias."; exit 1; }

TMP=$(mktemp -d)
trap 'hdiutil detach "$TMP/mnt" -quiet >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
echo "Baixando..."
curl -fL --progress-bar ${AUTH[@]+"${AUTH[@]}"} -H "Accept: application/octet-stream" -o "$TMP/tiggo.dmg" "$ASSET_URL"

echo "Instalando em /Applications..."
pkill -x Tiggo >/dev/null 2>&1 || true
hdiutil attach "$TMP/tiggo.dmg" -nobrowse -quiet -mountpoint "$TMP/mnt"
rm -rf /Applications/Tiggo.app
cp -R "$TMP/mnt/Tiggo.app" /Applications/
# O app não é assinado pela Apple: tira a quarentena e aplica assinatura local
xattr -cr /Applications/Tiggo.app
codesign --force --deep --sign - /Applications/Tiggo.app >/dev/null 2>&1 || true

open /Applications/Tiggo.app
echo "Tiggo instalado."
