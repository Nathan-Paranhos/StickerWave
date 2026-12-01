# Arquitetura do Gateway Local por Usuário (`whatsapp-web.js`)

> Este documento descreve somente a opção local de desenvolvimento/privacidade.
> Ela não é necessária para usar a interface web em produção e não implementa
> figurinha nativa com áudio. A integração hospedada por usuário fica em
> `apps/whatsapp-gateway` e está parcialmente implementada, sem homologação
> real; consulte [estado atual](../engineering/CURRENT_STATE.md). O gateway
> local oferece figurinha convencional e, se escolhido pelo usuário, áudio em
> mensagem separada ou vídeo.

## 1. Visão Geral e Separação de Responsabilidades

O StickerWave adota uma arquitetura híbrida que separa **processamento multimídia compartilhado na nuvem** da **execução individual do WhatsApp na máquina do usuário**:

```text
StickerWave SPA (https://stickerwave.netlify.app)
   │
   ├──▶ Cloud Media Engine (apps/whatsapp-gateway no Render)
   │      ├── POST /api/v1/media/convert (WebP, Ogg/Opus, MP4 com som, .wastickers)
   │      ├── POST /api/v1/stickers/process (EXIF 0x5741 + validação)
   │      └── Sem Chromium, sem ENABLE_WA_BOT central, público via CORS
   │
   └──▶ Gateway Local do Usuário (apps/local-gateway em http://127.0.0.1:3002)
          ├── Autenticado via Authorization: Bearer <GATEWAY_TOKEN> + X-Session-Id
          ├── Chrome Private Network Access (Access-Control-Allow-Private-Network: true)
          ├── whatsapp-web.js + LocalAuth (clientId = sessionId)
          └── Puppeteer + Chromium/Chrome/Edge local
```

Nenhuma conta pessoal do WhatsApp fica hospedada no servidor central, e o backend web (`server/` / `netlify/functions/`) nunca realiza proxy nem `fetch()` server-side para `127.0.0.1`.

## 2. Configuração, Autenticação e Isolamento por Usuário

1. Na página `/whatsapp` do StickerWave, cada usuário autenticado gera/rotaciona suas próprias credenciais:
   - `sessionId` (validado em `/^[a-zA-Z0-9_-]{4,64}$/`)
   - `gatewayToken` (token criptográfico individual)
   - Arquivo `gateway.config.json` ou `.env` pronto para inicialização local.
2. O `@stickerwave/local-gateway` carrega a configuração na seguinte ordem de precedência:
   - Flags CLI (`--config <caminho>`, `--port`, `--host`, `--headless`)
   - JSON configurado via `--config` ou `STICKERWAVE_GATEWAY_CONFIG`
   - Arquivo `.env`
   - Variáveis de ambiente (`GATEWAY_TOKEN`, `SESSION_ID`, `HOST`, `PORT`, `ALLOWED_ORIGINS`, `PUPPETEER_EXECUTABLE_PATH`, `DATA_DIR`, `SESSION_DIR`)
3. **Autenticação constante no tempo:** todas as rotas protegidas (`/api/v1/gateway/*`, `/api/v1/phones/*`, `/api/v1/stickers/*`) exigem `Authorization: Bearer <token>` ou `X-Gateway-Token: <token>` validado com `crypto.timingSafeEqual`. Quando o cabeçalho `X-Session-Id` é enviado pelo frontend, ele também é verificado em tempo constante; divergências retornam `401 GW-4011`.
4. **Isolamento de sessão (`LocalAuth`):** cada `sessionId` grava seus dados exclusivamente em `<SESSION_DIR>/session-<sessionId>` (padrão `./data/wwebjs-auth/session-<sessionId>`) e compartilha apenas cache estático do WhatsApp Web em `<DATA_DIR>/wwebjs-cache`. Os endpoints públicos `/health` e `/ready` não expõem `gatewayToken` e só exibem `sessionId` quando a requisição está autenticada por token.

## 3. Requisitos de Chromium / Puppeteer e Tratamento no Windows/Linux

A biblioteca `whatsapp-web.js` automatiza uma instância real do `web.whatsapp.com` via Puppeteer (`puppeteer@24.x`).

- **Detecção automática (`src/browser/chromium-detector.ts`):**
  1. Override explícito (`PUPPETEER_EXECUTABLE_PATH` / `CHROME_EXECUTABLE_PATH`);
  2. Binário em cache do Puppeteer (`puppeteer.executablePath()`);
  3. Navegadores instalados no sistema (Google Chrome, Microsoft Edge, Chromium, Brave em Windows/macOS/Linux);
  4. Fallback de cache Playwright (`ms-playwright`).
- **Consumo de recursos:** cada sessão ativa mantém um processo Chromium em execução (~200–400 MB de RAM e uso moderado de CPU durante o carregamento do WhatsApp Web).
- **Resiliência contra locks de arquivo no Windows (`EBUSY`), limite `MAX_PATH` e race de inicialização no Chrome 146+:** antes de iniciar o Puppeteer, o gateway remove arquivos órfãos `SingletonLock`, `SingletonCookie` e `SingletonSocket`, realiza warm-up do navegador (`about:blank` + estabilização de 1,5s antes da navegação para `https://web.whatsapp.com/`, evitando `net::ERR_ABORTED` no Chrome 146 Windows), utiliza uma junção NTFS curta no Windows quando o caminho de `session-<sessionId>` ultrapassa 95 caracteres (evitando erro de `MAX_PATH` em `IndexedDB`/`Service Worker` que provocava redirecionamento `?post_logout=1`) e aplica retry seguro em falhas transitórias de navegação. No encerramento/limpeza de sessão (`disconnect(clearSession=true)`), executa `logout()`, `destroy()`, finalização do processo do navegador, remoção da junção temporária e remoção da pasta `session-<sessionId>` com backoff de retries (`rmMaxRetries: 15` + `removeDirectoryWithRetry`).
- **Ambientes Linux / Containers:** quando `PUPPETEER_NO_SANDBOX=true` (padrão no Linux), inclui `--no-sandbox` e `--disable-setuid-sandbox` junto a `--disable-dev-shm-usage`.

## 4. Limitações Técnicas Honestas da `whatsapp-web.js`

| Capacidade | Cloud Media Engine (`apps/whatsapp-gateway`) | Gateway Local (`apps/local-gateway` / `whatsapp-web.js`) |
|---|---|---|
| Conversão FFmpeg (WebP, Ogg/Opus, MP4, `.wastickers`) | **Suportado** (`POST /api/v1/media/convert`) | **Não aplicável** (`cloudMediaEnabled: false`) |
| Pareamento por QR Code | Apenas se `ENABLE_WA_BOT=true` | **Suportado** (`GET /api/v1/gateway/qr`, SSE `qr`) |
| Pareamento por Código de Telefone (8 dígitos) | Não usado no fluxo atual | **Suportado** (`POST /api/v1/gateway/pairing-code` -> `client.requestPairingCode`) |
| Envio de figurinha WebP estática/animada | Via Baileys (desligado em prod) | **Suportado** (`sendMediaAsSticker: true`, preservando EXIF `0x5741` existente quando sem override) |
| Áudio embutido na figurinha (`#134` / `#26`) | Experimental via protobuf Baileys | **Não suportado** (`soundStickerEmbeddedSupported: false`, `protocolField26Supported: false`) |
| Envio com áudio (fallback honesto) | N/A | **Suportado** via `sticker-plus-audio-or-mp4` (figurinha WebP + Ogg/Opus PTT ou MP4 com som) |

### Por que figurinhas com áudio embutido não funcionam nativamente na `whatsapp-web.js`?

1. O `whatsapp-web.js` injeta scripts no cliente web oficial (`web.whatsapp.com`) e não permite montar envelopes protobuf crus com os campos experimentais `Message.audioStickerMessage (#134)` ou `StickerMessage.audioMessage (#26)`.
2. Na conversão interna de vídeo para sticker da própria biblioteca (`Util.formatVideoToWebpSticker`), a `whatsapp-web.js` passa `-an` ao FFmpeg, removendo qualquer trilha de áudio.
3. Por isso, `GET /api/v1/capabilities` declara honestamente `soundStickersEnabled: false`, `soundStickerEmbeddedSupported: false` e `soundStickerFallbackMode: 'sticker-plus-audio-or-mp4'`. Quando o usuário envia áudio junto da figurinha em `POST /api/v1/stickers/send`, o gateway envia a figurinha WebP seguida de um áudio Ogg/Opus (mensagem de voz) ou arquivo MP4 com som.

### Outras limitações operacionais

- **Dependência de mudanças no WhatsApp Web:** atualizações da Meta no `web.whatsapp.com` podem quebrar seletores/módulos internos (`WAWebAltDeviceLinkingApi`, `WAWebUploadManager`, `WAWebSocketModel`), exigindo atualização da `whatsapp-web.js` ou ajuste de `webVersionCache` (por exemplo, o fluxo `/login/` em versões `2.3000.1056+` exige ponte de compatibilidade para `WAWebBackendEventBus` na `whatsapp-web.js@1.34.8`).
- **Importação ESM no Node.js 24+:** `whatsapp-web.js` é CommonJS com spread `...Constants` no `module.exports`. Em pacotes `"type": "module"`, importações nomeadas (`import { Client, LocalAuth } from 'whatsapp-web.js'`) falham em tempo de execução no Node; deve-se usar importação default (`import pkg from 'whatsapp-web.js'`).

## 5. Conectividade Navegador (HTTPS) → Gateway Local (`127.0.0.1`)

- O app publicado em `https://stickerwave.netlify.app` possui `connect-src 'self' https: http://127.0.0.1:* http://localhost:*` em `public/_headers`.
- Todas as respostas do `@stickerwave/local-gateway` para origens permitidas ou ausentes (incluindo `OPTIONS` de preflight e respostas de erro) retornam:
  - `Access-Control-Allow-Origin` validado contra `ALLOWED_ORIGINS` (com suporte a wildcards de porta em loopback, como `http://localhost:*` e `http://127.0.0.1:*`, além de `https://stickerwave.netlify.app`);
  - `Access-Control-Allow-Private-Network: true` (exigido pelo mecanismo **Private Network Access** do Chrome/Edge para requisições HTTPS -> `127.0.0.1`);
  - `Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS`;
  - `Access-Control-Allow-Headers: Content-Type, Authorization, X-Gateway-Token, X-Session-Id, Idempotency-Key`.
  - Origens não permitidas recebem `403 GW-4030` sem nenhum cabeçalho `Access-Control-Allow-*`.
- **Limitação em dispositivos móveis / navegadores restritos:** celulares não executam Node.js + Chromium localmente, e navegadores que bloqueiam mixed content de HTTPS para `http://127.0.0.1` (como Safari sem exceção de loopback) exigem uso de navegador desktop Chromium/Edge ou túnel HTTPS privado apontado para o gateway local.
