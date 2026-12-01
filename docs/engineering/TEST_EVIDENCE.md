# Evidências de teste

## Ambiente e baseline

Verificação iniciada em 30 de novembro de 2026, horário de São Paulo, no Windows com Node 24.21.0, npm 11.19.0 e FFmpeg/FFprobe 9.1. O checkout StickerWave estava em `3d44af4`, com alterações preexistentes em `packages/contracts/src/index.ts` e arquivos ainda sem rastreamento em `apps/local-gateway`, `qa/e2e` e `docs/architecture/local-whatsapp-web-gateway.md`. Os testes usaram fixtures sintéticas, servidores em loopback e diretórios temporários. A baseline foi iniciada antes das correções do código.

| Comando | Resultado | Escopo comprovado |
| --- | --- | --- |
| `npm test` | 21 passaram | APIs de conta, sessão e isolamento de projetos em Prisma SQLite, adaptador Blobs em memória, backup, mídia e armazenamento do editor |
| `npm run build` | Passou | TypeScript, bundle Vite e artefatos estáticos. O Vite reportou avisos de anotações do Zod e tamanho de chunks |
| `npm run test:dist` | 1 passou | Servidor de distribuição, deep links, assets, cabeçalhos e proteção de API |
| `npm run test:browser` | Primeira tentativa bloqueada pelo executável headless ausente | O Playwright instalado esperava o Chromium headless 1234. O executável local disponível foi localizado pelo harness e selecionado por `QA_CHROMIUM_PATH` para a reexecução |

## Interpretação da cobertura

| Evidência | Implementação exercitada | Limite da comprovação |
| --- | --- | --- |
| Mídia local e Cloud Media | Chromium, FFmpeg/FFprobe, processamento de fixtures e inspeção de bytes e streams | Compatibilidade de mídia, artefato de conversão e execução local |
| Protocolo Baileys | `apps/whatsapp-gateway/tests/protocol/sound-sticker-protocol.test.ts`, serialização e leitura de protobuf para `envelope-134` e `sticker-26` | Formato binário construído localmente |
| Integração do bot herdado | `apps/whatsapp-gateway/tests/integration/gateway-e2e.test.ts`, sockets simulados | QR e ACK simulados, opt-in, persistência, idempotência e fila no processo do bot |
| Isolamento do gateway local | `apps/local-gateway/tests/integration/session-isolation.test.ts`, dois gateways/portas, credenciais e diretórios distintos, adaptadores simulados | Separação no modelo de gateway local |
| Chromium real do gateway local | `apps/local-gateway/tests/integration/wwebjs-chromium.test.ts`, perfis temporários e navegação real até QR | Inicialização, QR e limpeza sem pareamento com celular |
| Tiers herdados | `qa/e2e/run.mjs`, tiers 1, 2 e 3. A opção `--harness-check` aceita skips declarados por marcos pendentes | Os probes M2/M3 verificam a antiga API/UI de configuração de gateway local; 404 indica que foram substituídas e não comprova prontidão da API/UI hospedada atual. |

## Homologação real pendente

O gate de figurinhas sonoras exige uma conta de envio e uma de destino autorizadas em ambiente privado, o provider habilitado e os clientes WhatsApp disponíveis. O roteiro e os resultados devem registrar cliente e versão, tipo de entrada, estado de entrega, reprodução, encaminhamento e possibilidade de favoritar. Registre resultados redigidos, omitindo QR, credenciais, números e conversas.

1. Vincule a conta de teste no site. No celular da conta de envio, abra **Aparelhos conectados**, toque em **Conectar um aparelho**, autentique no celular e leia o QR exibido no site privado.
2. Envie uma figurinha convencional para confirmar o caminho de entrega. Envie uma composição sintética com imagem e tom e, em seguida, um vídeo sintético com áudio no arquivo original. Para as duas composições sonoras, selecione envio nativo.
3. No destino autorizado, confirme que cada composição sonora aparece como uma única figurinha e que o toque reproduz áudio audível. Confirme se o cliente oferece favoritar e encaminhar e repita nos clientes Android, iOS e Web/desktop disponíveis.
4. Use duas contas de aplicação para conferir isolamento de QR, status, arquivos e jobs. Revogue um dispositivo pelo celular e confira que apenas a sessão correspondente deixa de aceitar envios. Desvincule as sessões de teste e confira a limpeza.

A evidência Linux de homologação e as medições de recursos do gateway hospedado ainda estão pendentes. Não havia Docker disponível nem distribuição WSL instalada no host da baseline. Resultados históricos em outros documentos não foram reexecutados nesse ambiente.

## Atualização em 01/12/2026

| Comando | Resultado | Escopo comprovado |
| --- | --- | --- |
| `npm --prefix apps/whatsapp-gateway run build` | Passou após as alterações de configuração e encerramento | Compilação TypeScript do gateway e dos contratos. |
| `npm test` | 25 passaram | API, sessão, armazenamento, isolamento de usuários, proxy individual e editor. A primeira execução encontrou uma condição de corrida ao remover SQLite no Windows; o cleanup agora aguarda `$disconnect()` e a reexecução passou. |
| `npm run build` | Passou; avisos existentes de comentários Zod e chunks >500 KB | TypeScript, Vite e artefatos PWA. |
| `npm run test:dist` | 1 passou | Rotas, assets, CSP, cabeçalhos e limpeza Prisma awaited. |
| `npm run test:browser` | Passou | Chromium real, editor, importação, mídia, áudio/vídeo, microfone, acessibilidade, `/whatsapp` indisponível sem gateway e ausência de erros/off-origin writes. |
| `npm --prefix apps/local-gateway test` | 23 passaram | Inicialização Chromium até QR real, isolamento, CORS/PNA e teardown; sem leitura do QR ou pareamento. |
| `npm --prefix apps/whatsapp-gateway run test:security` | 2 passaram | Segredos-placeholder de admin e sessão recusados; segredos exclusivos válidos aceitos; controles HTTP de segurança continuam aprovados. |
| `npm --prefix apps/whatsapp-gateway test` | 27 passaram | Suíte completa incluindo mídia sintética, provider doubles, isolamento hospedado, recuperação, protocolo e testes de segurança. Não é envio real. |
| `node --import tsx --test --test-name-pattern="T2-F1-04" qa/e2e/tiers/tier2-boundary-corner.test.ts` | 1 passou | Confirmação HTTP continua em 403; serviço e banco encerram sem atividade assíncrona pendente após atualizar `dist/`. |
| `node --import tsx --test --test-name-pattern="T1-F7-0[2-5]\|T1-F9-0[245]\|T3-0[25689]" qa/e2e/tiers/tier1-feature-coverage.test.ts qa/e2e/tiers/tier3-cross-feature.test.ts` | 12 ignorados explicitamente, 0 falhas | Casos de interface/configuração local antiga; motivo da retirada impresso por caso. |
| `node qa/e2e/run.mjs --harness-check` | 62 passaram, 54 ignorados, 0 falharam | Typecheck, Chromium, FFmpeg/FFprobe, ZIP, Cloud Media e tiers 1–3. Os skips incluem marcos legados M2/M3 e 12 cenários explicitamente aposentados. |
| `node qa/e2e/run.mjs --harness-check --tier=2` | 31 passaram, 19 ignorados, 0 falharam | Reexecução após o ajuste de teardown Prisma nos helpers E2E; typecheck de 8 arquivos e self-check completo também passaram. Os skips são dependências explícitas dos marcos M2/M3 descontinuados. |

O teste T2-F1-04 chegou inicialmente a observar 400 porque o helper E2E preferiu
um `dist/` anterior ao código-fonte. A reconstrução produziu o 403 esperado.
Os casos T1-F7, parte de T1-F9 e T3 citados acima dependiam da antiga interface
de configuração de gateway local, de downloads `.env`/JSON ou de rotas de
fallback de exportação que foram removidos do fluxo hospedado. São skips
declarados, não testes aprovados nem evidência de conexão pessoal. As 42
verificações restantes puladas dependem dos probes antigos M2/M3, cujos
nomes agora identificam explicitamente a UI/API local descontinuada. O fluxo
atual mantém evidência de API/provider em testes separados e da página sem
gateway configurado em `npm run test:browser`.
