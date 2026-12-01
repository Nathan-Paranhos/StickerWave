# `@stickerwave/local-gateway`

Gateway local por usuário do StickerWave usando `whatsapp-web.js`, Puppeteer/Chromium e `LocalAuth`.

## Uso rápido

1. Instale as dependências apenas dentro deste pacote:

```bash
npm --prefix apps/local-gateway install
```

2. Gere sua configuração na página `/whatsapp` do StickerWave (`gateway.config.json` ou `.env`).
3. Inicie o gateway local:

```bash
npm --prefix apps/local-gateway run build
npm --prefix apps/local-gateway start -- --config ./gateway.config.json
```

Ou via variáveis de ambiente / `.env`:

```bash
STICKERWAVE_GATEWAY_CONFIG=./gateway.config.json npm --prefix apps/local-gateway start
```

## Limitações técnicas importantes

- **Chromium obrigatório:** `whatsapp-web.js` controla o WhatsApp Web via Puppeteer (~200–400 MB de RAM por sessão ativa).
- **Figurinhas com áudio:** `whatsapp-web.js` não suporta protobuf nativo `#134`/`#26` de áudio embutido em `StickerMessage`. Quando há áudio, o gateway envia a figurinha WebP e aplica o fallback `sticker-plus-audio-or-mp4` (áudio Ogg/Opus em seguida ou vídeo MP4 com som).
- **HTTPS -> localhost:** `https://stickerwave.netlify.app` conecta diretamente a `http://127.0.0.1:3002` usando Chrome Private Network Access (`Access-Control-Allow-Private-Network: true`) e token por usuário (`Authorization: Bearer` / `X-Gateway-Token`).

Veja detalhes completos em `../../docs/architecture/local-whatsapp-web-gateway.md`.
