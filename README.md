# Tiggo Notch 🐱

Um **notch gratuito e open-source (MIT)** para **Windows 10/11** e **macOS (Intel x64 & Apple Silicon)**, com sincronização em rede local (LAN) entre as duas máquinas.

<p align="center">
  <img src="docs/screenshots/ilha-compacta.png" width="460" alt="Ilha compacta no topo da tela">
</p>

<p align="center">
  <img src="docs/screenshots/inicio.png" width="49%" alt="Painel Início">
  <img src="docs/screenshots/musica.png" width="49%" alt="Música com disco girando">
</p>
<p align="center">
  <img src="docs/screenshots/ferramentas.png" width="49%" alt="Ditado e conversor de arquivos">
  <img src="docs/screenshots/meu-dia.png" width="49%" alt="Clima, agenda e lembretes">
</p>
<p align="center">
  <img src="docs/screenshots/foco.png" width="49%" alt="Foco e água">
  <img src="docs/screenshots/gato-plaquinha.png" width="49%" alt="Gato segurando a plaquinha de lembrete">
</p>

> **Créditos e Referência:** O **Tiggo** é inspirado e referencia oficialmente o **[Coucou](https://github.com/Louis-CFM/coucou)** (criado por Louis Raillé, licença MIT), expandindo o conceito com utilitários gratuitos para o dia a dia e ponte LAN nativa entre Windows e Mac.

---

## ✨ Recursos (100% Gratuitos)

| Módulo | O que faz |
| :--- | :--- |
| **🐱 Mascote Tiggo** | Gatinho animado com orelhinhas, piscar orgânico, olhinhos que acompanham o cursor, 7 pelagens (**Frajola**, **Branco**, **Tricolor**, **Escaminha**, **Laranja**, **Preto**, **Cinza**) e som sutil opcional. |
| **🔔 Alertas na Ilha** | Captura notificações do Windows (**WhatsApp**, **E-mail**, Discord, Telegram, Chrome/Edge, Teams, Slack), exibe na pílula, abre o app de onde o aviso veio com um clique, permite silenciar por app e **espelha pro Mac** via LAN. |
| **🤖 Agentes de IA** | Aprova ou nega comandos do **Claude Code**, **Antigravity**, **Gemini CLI** e **Codex** em 1 clique direto pela ilha (via hook local na porta `:3847`). Respondeu, a ilha volta a ser pílula. O pedido também chega no Mac/Windows conectado. |
| **🎵 Música** | Detecta mídia no Windows (SMTC / Spotify / YouTube) e no macOS (Spotify / Music) com player com capa, progresso, volume, anterior, tocar/pausar e próxima. O Tiggo inteiro ganha a cor da capa do que está tocando, em todas as telas. |
| **⏱️ Foco & Água** | Timer Pomodoro ao vivo na pílula + lembrete de beber água discreto (só na pílula) com meta diária. |
| **🪧 Gato com plaquinha** | O gato aparece segurando o lembrete (água, pausa ou o que você pedir, como `tirar o bolo em 20 min`), com botão para adiar. |
| **⌨️ Caixa de comandos** | Na tela inicial: abre programas, liga timer, faz conta (`1.200 + 15%`), muda volume e cria lembrete, sem IA. |
| **🌤️ Meu dia** | Clima da sua cidade e compromissos de hoje e amanhã por link iCal (Google, Outlook, Apple), com aviso 10 minutos antes. |
| **🤫 Discrição** | Esconde o conteúdo das notificações, escolhe quanto tempo elas ficam e silencia por um período. |
| **🗂️ Prateleira & Print** | Guarda arquivos na ilha para usar depois e tira print da tela. |
| **✨ Conversa com a IA (opcional)** | Uma tela de chat dentro do notch, com a sua chave do Groq ou do Gemini (têm plano grátis), do Claude ou da OpenAI (pagos). Se der erro, diz qual foi. A chave fica criptografada no computador e nada é enviado sem você perguntar. |
| **🕐 Relógio** | Parado, o notch mostra só a hora, e o gato aparece de vez em quando. Abre quando o mouse para em cima e fecha sozinho; passar direto não abre. Com uma janela cheia na frente, encolhe para não atrapalhar as abas. Em jogo de tela cheia, some e guarda os avisos para depois. Na primeira vez, o gato pergunta o seu nome (dá para pular); depois, ao iniciar, dá bom dia, boa tarde ou boa noite. Dá para mudar em Ajustes. |
| **🏠 Tela inicial** | Música, relógio, clima e agenda em cartões, com uma fila de atalhos. Escolha em Ajustes o que aparece. |
| **🎙️ Ditado por Voz** | Atalho global `Ctrl+Shift+Espaço` (Win) / `Cmd+Shift+Espaço` (Mac) para ditar em `pt-BR` e colar automaticamente. |
| **📦 Conversor + LAN Drop** | Arraste arquivos sobre a ilha para converter imagens (`PNG`/`JPG`/`WEBP`/`ICO`) ou dados (`CSV`/`JSON`/`MD`/`TXT`) offline, ou envie direto pro Mac/Windows (`Downloads/TiggoDrop`). |
| **📋 Clipboard & Sync** | Histórico dos últimos 15 textos copiados + opção de sincronização automática de clipboard entre Windows e Mac. |
| **⚙️ Sistema** | Animações que seguem o sistema ou ficam sempre ligadas, início automático com o Windows/macOS, atalho na Área de Trabalho e auto-recolher inteligente com botão **📌 Fixar**. |

---

## ⬇️ Instalar

**Windows** (PowerShell):

```powershell
irm https://raw.githubusercontent.com/GermanoRoberto/tiggodock/main/install.ps1 | iex
```

**macOS** (Terminal):

```bash
curl -fsSL https://raw.githubusercontent.com/GermanoRoberto/tiggodock/main/install.sh | bash
```

Ou baixe direto em [Releases](https://github.com/GermanoRoberto/tiggodock/releases/latest): `Tiggo-Setup-x.y.z.exe` (instalador), `Tiggo-Portable-x.y.z.exe` (sem instalar) ou `Tiggo-x.y.z-mac-x64.zip` / `-arm64.zip` (abra o zip e arraste o Tiggo para Aplicativos).

> **Mac:** a versão 1.2.0 saiu primeiro para Windows. O arquivo do Mac entra no mesmo Release depois de testado; até lá, o comando do Mac só avisa que ainda não está disponível.

### Primeira abertura (app ainda sem assinatura)

Pelos comandos de uma linha não aparece aviso. Se baixar pelo navegador:

- **Windows:** na tela "O Windows protegeu o computador", clique em **Mais informações** → **Executar assim mesmo**.
- **macOS:** clique com o botão direito no Tiggo em Aplicativos → **Abrir** → **Abrir**. Se ele não abrir, rode no Terminal: `xattr -cr /Applications/Tiggo.app; codesign --force --deep --sign - /Applications/Tiggo.app`.

---

## 🚀 Como rodar em desenvolvimento (Windows e Mac)

Pré-requisito: **Node.js 20+**.

```bash
git clone https://github.com/GermanoRoberto/tiggodock.git
cd tiggodock
npm install
npm start
```

> **Windows (PowerShell):** se o PowerShell bloquear `npm.ps1`, use `npm.cmd install` e `npm.cmd start`.

---

## 📦 Gerar os instaladores (Windows e Mac juntos)

Um comando gera tudo em `dist/`, em qualquer computador (Windows, Mac ou Linux), sem precisar de um Mac:

```bash
npm ci
npm run dist
```

Saem o `.exe` instalador, a versão portátil e os `.zip` do Mac (Intel e Apple Silicon), todos com o mesmo código. Nada é publicado: teste os instaladores e depois crie o Release com eles. Precisa do **Node.js 22.2+**.

Para gerar só um sistema durante o desenvolvimento: `npm run build:win` ou, num Mac, `npm run build:mac`.

### 🔄 Atualização automática

O Tiggo procura versão nova no GitHub ao abrir e uma vez por dia. Quando sai um Release mais novo, ele baixa o instalador, confere a assinatura e o SHA-256, instala sozinho e abre de novo (não interrompe se a ilha estiver aberta ou com pedido de agente). Dá para desligar em **Ajustes › Sistema**. A versão portátil só avisa.

Para o updater agir, **todo Release `vX.Y.Z` precisa ter**:

| Arquivo | Para |
| :--- | :--- |
| `Tiggo-Setup-X.Y.Z.exe` | Windows |
| `Tiggo-X.Y.Z-mac-x64.zip` (e `-arm64.zip`) | Mac |
| `SHA256SUMS-X.Y.Z.txt` | conferência dos arquivos |
| `SHA256SUMS-X.Y.Z.txt.sig` | assinatura da conferência |

Gere a conferência e a assinatura com todos os instaladores na pasta `dist`: `npm run sums`. Só funciona no computador que guarda a chave de assinatura (criada uma vez com `npm run key`; a parte pública fica em `updateKeys`, no `package.json`). A chave nunca entra no repositório. O comando recusa assinar se faltar o arquivo do Windows ou do Mac. Release sem o arquivo de um sistema, sem o SHA256SUMS ou sem a assinatura não é oferecido.

---

## 🔗 Conectando Windows ↔ Mac (LAN)

1. Nos dois computadores, na mesma rede, abra **Ajustes** e ligue **Conectar com outro computador** (vem desligado).
2. Em um deles, clique em **Mostrar código**. O código vale uma vez, por 10 minutos.
3. No outro, digite o código e clique em **Conectar** no computador que apareceu (ou digite o IP).
4. Pronto: pedidos de agentes de IA, notificações, clipboard e arquivos arrastados passam a sincronizar, criptografados. Da próxima vez não precisa de código; **Esquecer** desfaz o pareamento.

---

## ⌨️ Atalhos Globais

- `Ctrl + Shift + I` (Win) / `Cmd + Shift + I` (Mac) — Expandir / recolher ilha
- `Ctrl + Shift + Espaço` (Win) / `Cmd + Shift + Espaço` (Mac) — Iniciar ditado por voz
- `Esc` — Recolher ilha

## 🧪 Testes

```bash
npm test
```

## 🙏 Componentes

- Clima: [Open-Meteo](https://open-meteo.com/) (dados CC BY 4.0).
- Agenda: [ical.js](https://github.com/kewisch/ical.js) (MPL-2.0).

## 📄 Licença

MIT — livre para usar, modificar e compartilhar. Consulte [LICENSE](LICENSE).
