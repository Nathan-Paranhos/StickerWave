# Pesquisa de figurinhas nativas com áudio

Consulta de 30/11/2026. O resultado a homologar é uma única mensagem de figurinha nativa que reproduz o áudio ao tocar. O aceite do provedor, o recebimento e a reprodução são observações distintas.

## Integrações avaliadas

| Fonte | Evidência e implicações |
| --- | --- |
| [Anúncio OpenWA 5.14](https://openwa.dev/blog/whatsapp-sound-stickers-api) e [referência de mensagens](https://openwa.dev/docs/reference/client/messages#sendsticker) | `sendSticker(to, input, job)` aceita `audio: true` para conservar o som do trecho de vídeo, ou um arquivo de áudio separado como entrada do mesmo trabalho. O `trim` usa milissegundos. O ID retornado indica aceite da submissão e a reprodução depende do software e da conta do destinatário. |
| [Código OpenWA](https://github.com/open-wa/wa-automate-nodejs) e [licença](https://github.com/open-wa/wa-automate-nodejs/blob/master/LICENSE.md) | O SDK e o Easy API executam sobre um navegador vinculado. O repositório declara Hippocratic + Do Not Harm 1.1. A licença do código e as chaves funcionais do fornecedor são condições distintas. O anúncio do fornecedor indica envio de figurinha sonora sem chave de licença para o método. Para a PoC, usar um chat existente entre as duas contas de teste e confirmar qualquer exigência de licença na execução. |
| [OpenWA 5.15.0 no npm](https://www.npmjs.com/package/@open-wa/wa-automate/v/5.15.0), [guia de mídia](https://openwa.dev/docs/guides/media#send-a-sticker) e [incidente de runtime](https://github.com/open-wa/wa-automate-nodejs/issues/3569) | O tarball publicado de `@open-wa/client@5.15.0` checa `WAPI.sendStickerJob` e `WAPI.stickerRuntimeVersion === "1"`. A renderização é local e a submissão depende de um patch privado aplicado ao navegador. O guia informa que toda figurinha enviada pelo método contém um link irremovível ao app patrocinador Sticker Maker. O incidente da 5.9.7 mostra que estar pronto para mensagens gerais pode coexistir com indisponibilidade do runtime de figurinha. A 5.15.0 exige verificação ao vivo. |
| [Baileys #2932](https://github.com/WhiskeySockets/Baileys/issues/2932) | A issue descreve amostras e envios reais de terceiros com `7.0.0-rc14`. A estrutura observada é `Message.134 → FutureProofMessage.1 → Message.26 → StickerMessage.26`, com `AudioMessage` no último campo. A versão publicada 7.0.0-rc14 omite esses campos no WAProto. A `StickerMessage` e a `AudioMessage` referenciam uploads separados. A estrutura de transporte continua sendo uma única mensagem de figurinha. |
| [raditted/whatsapp-sound-sticker](https://github.com/raditted/whatsapp-sound-sticker) | O demo instala patch no Baileys via `postinstall`, processa com `libwebp_anim` e `libopus` e usa um dispositivo vinculado. O README salva o QR em arquivo e a autorização local em `auth/`. Nenhuma licença de reutilização explícita identificada na árvore e no README consultados. |
| [DavidRamirez206/whatsapp-sound-sticker-bot](https://github.com/DavidRamirez206/whatsapp-sound-sticker-bot) | Demonstração MIT com Baileys e FFmpeg. O README descreve WebP animado 512×512, Ogg/Opus da mesma duração e inserção do `AudioMessage` pelo encoder. O limite padrão de 25 s é do projeto. O pacote inclui scripts e configurações de bot, com autorizações e cargas distintas do serviço StickerWave. |
| [coelhobugado/whatsapp-figurinhas-com-som](https://github.com/coelhobugado/whatsapp-figurinhas-com-som) | Demonstração MIT com wrapper 134/1, figurinha no campo 26 e áudio no campo 26 interno. Usa Ogg/Opus mono 48 kHz e `streamingSidecar`, além de documentar encaminhamento e observações em Android. O código e as mídias de exemplo têm licenças distintas. O limite de 30 s do bot e os limites medidos pelo autor são dados experimentais. |
| [whatsapp-web.js #201992](https://github.com/wwebjs/whatsapp-web.js/issues/201992), [fonte de Client.js](https://docs.wwebjs.dev/Client.js.html) e [licença](https://github.com/wwebjs/whatsapp-web.js/blob/main/LICENSE) | A solicitação foi fechada pelo autor, sem alteração de API vinculada na issue. A API 1.34.8 expõe `sendMediaAsSticker`, que converte o conteúdo para WebP, e opções avulsas para mensagens de áudio. A assinatura pública consultada não oferece áudio ligado a uma figurinha. O gateway local mantém utilidade no envio convencional com a dependência Apache-2.0. Um eventual adaptador nativo precisa de suporte demonstrado. |
| [WhatsApp/stickers](https://github.com/WhatsApp/stickers) e [issue oficial #1163](https://github.com/WhatsApp/stickers/issues/1163) | O repositório é para pacotes importáveis em Android e iOS. Em 24/11/2026, um colaborador declarou que a API de áudio para pacotes de terceiros está no roadmap e ainda indisponível. Os limites oficiais publicados para figurinhas convencionais dão referência para a mídia visual. O `.wastickers` exportado pelo projeto continua sendo um artefato de arquivo, sem evidência de importação nativa com áudio. |
| [WhatsApp Business Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-vs-onprem?locale=id_ID) | A comparação da Meta lista envio de figurinhas estáticas e animadas. As fontes consultadas não descrevem áudio anexado à figurinha pela Cloud API. A autenticação do produto opera sobre número empresarial. |

## Interoperabilidade e limites

- O perfil documentado do OpenWA usa 512×512, vídeo de até 10 segundos, aproximadamente 500 KB para animação e som convertido a Ogg/Opus mono. O provedor pode repassar Ogg/Opus mono ou M4A de até 1 MB. O pacote de renderização documenta 100.000 bytes para estáticas, 512.000 para animadas, entrada de até 20 MiB e 16 milhões de pixels. Esses valores pertencem ao pipeline do fornecedor. [Guia de mídia](https://openwa.dev/docs/guides/media#send-a-sound-sticker) · [Perfil de renderização](https://openwa.dev/docs/reference/workspaces/packages/stickers)
- As experiências Baileys divergem quanto à duração e tamanho efetivamente aceitos. O MIME `audio/ogg; codecs=opus` e o `streamingSidecar` aparecem nos relatos de interoperabilidade. `ptt: false` foi observado na estratégia de envelope. Ainda precisam de medição própria os limites aceitos, os campos opcionais, o comportamento de reenvio e a estabilidade do formato. [Baileys #2932](https://github.com/WhiskeySockets/Baileys/issues/2932) · [Implementação com sidecar](https://github.com/coelhobugado/whatsapp-figurinhas-com-som#como-funciona-por-dentro)
- OpenWA documenta recusa quando a conta emissora ainda não recebeu o recurso. Um destinatário sem suporte pode renderizar a mesma mensagem como figurinha comum. Um relato no Baileys #2932 também distingue o envio avulso do envio dentro de um pacote pelo WhatsApp Web. O relato sobre Android do `coelhobugado` cobre aparelhos daquele autor. Faltam versões mínimas confirmadas de Android, iOS e Web, incluindo suporte para favoritar e encaminhar com som. [Guia de mídia OpenWA](https://openwa.dev/docs/guides/media#send-a-sound-sticker) · [Discussão de protocolo](https://github.com/WhiskeySockets/Baileys/issues/2932)
- O 1 MB e os 10 s acima são limites práticos para um perfil inicial conservador. Escolher valores de produto separadamente e condicionar sua apresentação à validação nos clientes suportados. HEVC pode requerer FFmpeg no host OpenWA, enquanto H.264 MP4 e WebM são as entradas documentadas mais portáveis. [Guia de mídia OpenWA](https://openwa.dev/docs/guides/media#animated-stickers-from-video)

## Aplicação ao StickerWave

- O gateway atual já constrói os campos do protocolo em `apps/whatsapp-gateway/src/whatsapp/sound-sticker-protocol.ts` com Baileys 7.0.0-rc14, preservando a composição em `apps/whatsapp-gateway/src/media/composition-pipeline.ts`. Os testes de serialização no diretório `tests/protocol` e `poc.ts` validam estrutura local e processamento. A homologação com destinatário permanece pendente.
- OpenWA 5.15.0 serve como controle para comparar a experiência em clientes reais, sem acoplá-lo ao editor ou alterar o gateway existente. A alternativa Baileys reaproveita o protocolo já mantido no projeto e permite testar o mesmo par de contas depois de desvincular a sessão OpenWA. A validação de `streamingSidecar`, do tipo de stanza recebido e do ecossistema de clientes permanece necessária para escolher o transporte de produção.
- A arquitetura documentada pelo OpenWA permite várias sessões por `sessionId`, arquivo de autenticação separado e um navegador por sessão. Estima cerca de 1 GB por navegador. A fronteira de autorização e os limites continuam responsabilidade do aplicativo. Para um piloto, usar um único processo dono por sessão, armazenamento privado, egress observado e capacidade medida sob a carga planejada. A dependência do CDN de patches e a atribuição de patrocinador são fatores na escolha de produção. [Múltiplas sessões](https://openwa.dev/docs/sessions/multiple-sessions) · [Operação OpenWA](https://openwa.dev/docs/operations/go-to-production)
- OpenWA, whatsapp-web.js e Baileys conectam-se por mecanismos não oficiais. Mudanças no cliente, revogação, restrições de conta e exposição de dados do dispositivo vinculado precisam ser consideradas. A PoC usa duas contas de teste que consentiram o vínculo e o envio, sem copiar conversas ou guardar mídia de terceiros. [Termos do WhatsApp](https://www.whatsapp.com/legal/terms-of-service)

## Prova de conceito reproduzível

O comando `qa/openwa-live-poc.mjs` tem três modos. `--prepare` gera mídia sintética com FFmpeg e inspeciona os streams com FFprobe. `--probe` observa o evento de QR num Chrome real sem escanear o código. `--send` requer autorização de duas contas de teste específicas, vincula a emissora em uma janela local e envia duas figurinhas independentes, uma para cada cenário. Cada cenário submete uma mensagem de figurinha com áudio. O script não imprime QR, IDs de chat, IDs de mensagens nem erros brutos do SDK.

Em PowerShell, a partir da raiz do repositório, confira Node.js 24, FFmpeg e FFprobe. Instale a versão fixada em uma pasta temporária. Caso o Chrome esteja em outro local, informe o caminho do executável de um navegador de desktop que possa abrir a tela de pareamento.

```powershell
$env:STICKERWAVE_POC_OPENWA_DIR = Join-Path ([IO.Path]::GetTempPath()) ('sw-openwa-sdk-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $env:STICKERWAVE_POC_OPENWA_DIR | Out-Null
npm install --prefix $env:STICKERWAVE_POC_OPENWA_DIR --save-exact --ignore-scripts --no-audit --no-fund @open-wa/wa-automate@5.15.0
$env:STICKERWAVE_POC_CHROME = Join-Path $env:LOCALAPPDATA 'ms-playwright/chromium-1254/chrome-win64/chrome.exe'
node qa/openwa-live-poc.mjs --prepare
node qa/openwa-live-poc.mjs --probe
```

1. Obtenha consentimento dos titulares das duas contas de teste. No aplicativo WhatsApp, confirme que emissor e destinatário já têm um chat individual. Desvincule outras execuções StickerWave/OpenWA/Baileys associadas ao emissor antes de iniciá-lo na PoC.
2. No terminal particular do operador, informe os números autorizados com DDI, somente dígitos, em `STICKERWAVE_POC_SENDER` e `STICKERWAVE_POC_RECIPIENT`. Defina a autorização e inicie a sessão.

   ```powershell
   $env:STICKERWAVE_POC_SENDER = Read-Host -MaskInput 'Número emissor autorizado'
   $env:STICKERWAVE_POC_RECIPIENT = Read-Host -MaskInput 'Número destinatário autorizado'
   $env:STICKERWAVE_POC_AUTHORIZED = 'yes'
   try { node qa/openwa-live-poc.mjs --send } finally {
     Remove-Item Env:STICKERWAVE_POC_SENDER,Env:STICKERWAVE_POC_RECIPIENT,Env:STICKERWAVE_POC_AUTHORIZED
   }
   ```

3. No emissor Android, abra `⋮ → Aparelhos conectados → Conectar um aparelho`. No iOS, abra `Configurações → Aparelhos conectados → Conectar um aparelho`. Aponte a câmera para a aba do WhatsApp Web aberta pelo script. Use a sessão de desktop particular e mantenha o QR fora de capturas e chats.
4. No destinatário, abra o chat. Verifique separadamente a figurinha de imagem com tom de 520 Hz e a de vídeo com tom original de 440 Hz. Cada uma deve aparecer como figurinha única e emitir som ao toque. Registre presença do controle de som, reprodução e comportamento de encaminhamento/favorito. Se puder encaminhar, escolha apenas o outro participante autorizado para confirmar se o áudio se mantém. Repita a observação em Android, iOS e Web conforme os clientes que o piloto precisa homologar.
5. Anote data, versão do WhatsApp de cada cliente, versão do Chrome, versão do SDK, tipo de caso e resultados, sem identificadores. Em resultado `unknown`, confira a conversa antes de considerar uma nova execução. No emissor, remova o aparelho de teste em `Aparelhos conectados` após a coleta.

| Caso | Aceite WhatsApp | Recebimento nativo | Reprodução ao toque | Favoritar | Encaminhar com som | Cliente e versão |
| --- | --- | --- | --- | --- | --- | --- |
| Imagem + áudio | Pendente | Pendente | Pendente | Pendente | Pendente | Pendente |
| Vídeo + áudio original | Pendente | Pendente | Pendente | Pendente | Pendente | Pendente |

### Evidência local em 30/11/2026

- `npm view @open-wa/wa-automate version` retornou `5.15.0`, e a instalação isolada via npm adicionou 293 pacotes. Os tarballs de `wa-automate`, `core`, `client`, `config` e `driver-puppeteer` foram examinados para conferir o contrato de inicialização e de envio.
- O ponto de entrada principal de `wa-automate` solicitou o executável `zstd` neste Windows via `session-sync` e `simple-zstd`. O comando da PoC carrega `core`, `client` e `driver-puppeteer` isoladamente e funcionou sem iniciar o Easy API ou o CLI de arquivos de sessão.
- `node --check qa/openwa-live-poc.mjs` aprovou a sintaxe. `--prepare` validou os três arquivos sintéticos com FFmpeg e FFprobe 9.1 em Windows e Node 24.21.0. `--send` recusou execução sem autorização.
- `--probe` iniciou Chromium `158.0.8127.18`, observou `launch.auth.qr.generated` do WhatsApp Web, retornou código 0 após a janela de pareamento e removeu o diretório temporário. O evento comprova a geração real de QR antes da autenticação, com o conteúdo descartado.
- `npm audit --omit=dev` na instalação isolada de OpenWA retornou código 1 com oito registros de gravidade alta e nenhum crítico. A cadeia auditada inclui `@open-wa/client`, `@open-wa/core`, `@open-wa/runtime-node`, `@open-wa/session-sync`, `@open-wa/wa-automate`, `datauri`, `image-size` e `pico-s3`. O resultado se refere à instalação temporária de QA. A adoção do OpenWA no produto exige revisar e tratar a cadeia de dependências.
- O envio, recebimento e reprodução ainda exigem os dois titulares e a confirmação no telefone. O teste local de arquivos e o evento de QR têm escopos próprios.

### Atualização em 01/12/2026

- `npm --prefix apps/whatsapp-gateway test` passou em 27 testes e o build
  TypeScript passou. A suíte comprova pipeline, serialização, provider doubles,
  isolamento sintético e recuperação; não comprova aceitação nem entrega real.
- O encerramento normal do gateway aguarda os jobs ativos abortarem/concluírem
  antes de fechar o banco. Isso evita atualização tardia em SQLite fechado, mas
  não substitui ensaio de crash/restart em Linux.
- Nenhum `--send` foi executado nesta continuação. O QR real de Chromium
  continua sendo apenas prova de geração do código; não houve pareamento,
  recebimento, reprodução, favorito ou encaminhamento.
