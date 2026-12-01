# Prontidão de produção

**Bloqueada.** A base Windows verificou a API da aplicação, limites de borda e execução do FFmpeg com mídia sintética. Ainda faltam o ensaio Linux da implantação, controles operacionais comprovados e a prova de envio individual com reprodução no aparelho destinatário. A publicação pública depende desses gates e de autorização.

## Topologia

Para a primeira implantação, use um host Linux persistente com a aplicação Node e o gateway em processos separados, atrás de um proxy TLS. Mantenha uma única instância gravadora do gateway por volume de sessões. A aplicação autentica a conta e encaminha as operações pessoais pela rota de serviço com credencial distinta. A infraestrutura atual dispensa Redis e Kubernetes.

| Componente | Estado e limite |
| --- | --- |
| Frontend Vite | O build estático pode continuar no Netlify. A combinação atual de funções e Blobs pode servir autenticação e dados da aplicação. Use a API de mesma origem para o fluxo pessoal. |
| Netlify Functions | Limite síncrono de 60 s e 6 MB de payload em buffer, com cerca de 4,5 MB úteis nos pedidos binários. A função agendada tem limite de 30 s. Meça o envio composto ou use a API persistente para o fluxo de mídia. [Configuração de funções](https://docs.netlify.com/build/functions/configuration/) |
| Gateway persistente | O Dockerfile usa usuário sem privilégios, inclui FFmpeg e expõe `/health` e `/ready`. O Compose adiciona volume, reinício, loopback, raiz somente leitura, `/tmp` com 512 MiB, 2 CPUs, 1 GiB de memória, 256 processos e rotação de logs. Dimensione com ensaio de carga antes de aumentar sessões. |
| Render | O blueprint usa disco montado em `/data`, plano Starter, `/ready` e funções de WhatsApp desativadas por padrão. O plano gratuito suspende processos ociosos e perde o sistema de arquivos local em reinício, suspensão e redeploy. Um keepalive periódico não fornece persistência. [Health checks](https://render.com/docs/health-checks) · [Discos](https://render.com/docs/disks) · [Plano gratuito](https://render.com/docs/free) |
| CI Linux | A configuração roda testes e builds dos três pacotes, Chromium via Playwright, auditoria crítica e smoke test da imagem sem rede externa e sem WhatsApp habilitado. A execução do workflow e da imagem ainda precisa ser observada em Linux. |

## Configuração e fronteiras

- Termine TLS no proxy. Encaminhe o esquema e o host originais para a aplicação por um proxy controlado e sobrescreva metadados de encaminhamento de origem externa. Restrinja o acesso direto às portas dos serviços. Os limites de IP do Cloud Media usam a conexão TCP imediata, portanto conexões por um mesmo proxy compartilham o orçamento. Aplique controle por cliente no proxy. As rotas de sessões individuais têm limite próprio por usuário.
- Configure `WHATSAPP_GATEWAY_URL` exclusivamente no ambiente do servidor para o endereço público validado de Cloud Media. A API de descoberta é somente leitura. URLs antigas no banco ou Blobs ficam inativas. O keepalive usa somente o destino configurado e recusa redirecionamentos. O proxy legado encaminha apenas a API pública, `/health` e `/ready` para a origem fixa. Ele remove os cookies nos dois sentidos.
- Mantenha `ENABLE_WA_BOT=false` na implantação de sessões individuais. O bot legado usa permissões, sessão e modo de operação próprios. `ENABLE_WA_USER_SESSIONS` admite sessões individuais e `ENABLE_EXPERIMENTAL_WA_SOUND_SEND` libera a operação nativa experimental. Os dois padrões são `false`. Só libere a capacidade experimental na instância e conta autorizadas para homologação.
- Configure `WA_USER_GATEWAY_URL` no backend da aplicação e `WA_USER_GATEWAY_SECRET` nos dois backends. Requer URL HTTPS em produção e segredo aleatório exclusivo do canal interno. O frontend não recebe o segredo. Restringir a rota `/internal/user-whatsapp/` à origem da aplicação também reduz a superfície de rede.
- Forneça `GATEWAY_ADMIN_SECRET` e `GATEWAY_SESSION_SECRET` separadamente. Guarde o segredo de sessão fora do disco de credenciais e do backup de dados. Use volume cifrado e ACL restrita à conta do serviço. O local gateway mantém o perfil Chromium na máquina do usuário e é uma opção auxiliar, com risco próprio de acesso local ao perfil.
- Comece com `WA_USER_MAX_SESSIONS=8` e `WA_USER_SESSION_IDLE_MS=900000`. Configure `DATA_DIR`, `SESSION_DIR` e `DB_PATH` em volume persistente. Mantenha os diretórios temporários fora do backup e com quota de disco. Os valores e limites do processamento estão no arquivo [de configuração do gateway](../../apps/whatsapp-gateway/.env.example).

## Evidências de segurança e pendências

| Controle | Evidência | Gate restante |
| --- | --- | --- |
| Identidade e autorização de projetos | `qa/api.test.ts` verifica sessões e dois usuários com Prisma SQLite e simulador de Blobs. Cookies de sessão usam HttpOnly, SameSite Lax e Secure em HTTPS. | Homologar TLS, cookies e armazenamento no serviço escolhido. Definir limitação de login e cadastro na borda. |
| Vínculo individual, IDOR/BOLA e filas | Inspecionar as verificações de usuário nas fronteiras app–gateway e a cobertura em `apps/whatsapp-gateway/tests/integration/hosted-whatsapp.test.ts`. A integração de contrato usa doubles. | Ensaiar duas contas reais autorizadas e revogação pelo aparelho. A validação precisa comprovar segregação da conta, jobs, arquivos temporários e QR. |
| Credenciais persistentes | `EncryptedSessionStore` usa AES-256-GCM, nomes derivados por SHA-256, arquivos de acesso restrito, gravação atômica e descarte da geração após limpeza. | Exercitar restart, perda de disco, restauração, rotação com revinculação e revogação no Linux. Proteger backups com chave independente e testar exclusão. |
| SSRF e cache | Escrita global de URL e fallback do armazenamento foram retirados. Testes da API verificam ausência de requisição externa na leitura ou na tentativa de alteração. Métodos privados usam `Cache-Control: no-store`. | Validar proxy TLS e política de egress no ambiente escolhido. |
| Upload, CPU, memória e duração | Assinaturas binárias, limites de corpo e de arquivos, saída temporal limitada e diretórios descartados em `finally`. FFmpeg usa argumentos explícitos, protocolos de entrada `file,pipe`, teto de 16.777.216 pixels, 128 MiB por alocação, limites de threads e buffers e timeout. Fontes com duração conhecida acima de `HARD_MAX_SECONDS` são rejeitadas. [FFmpeg Protocols](https://ffmpeg.org/ffmpeg-protocols.html) | Medir memória, CPU e duração sob carga concorrente na imagem Linux, incluindo entrada longa, cancelamento e falta de disco. Os limites do processo e do contêiner são complementares. |
| Abuso e logs | Regressão HTTP verifica autenticação administrativa, CORS, upload excessivo e 429 com cabeçalho encaminhado não confiável. Os componentes de observabilidade mascaram tokens, QR, telefones e JIDs. | Medir taxa por conta e por destinatário com tráfego sintético. Definir alerta de volume e resposta operacional a abuso. As rotas legadas sem token configurado têm capacidade compartilhada. |
| Gerência de dados | Exclusão de projetos e favoritos vinculados ao usuário e desvinculação da conta no fluxo pessoal. URLs de Cloud Media e dados de sessão do WhatsApp têm armazenamentos separados. | Definir e implementar retenção automática para jobs e sessões vencidas, política de backup, exclusão de conta e descarte verificável de material temporário após falha abrupta. |
| Dependências | Na auditoria reproduzida com `npm audit --omit=dev --json`, gateway Cloud 0 achados, aplicação 4 altos no encadeamento Prisma, gateway local 11 altos e 5 moderados via dependências de whatsapp-web.js/Puppeteer. A consulta reportou 0 críticos nos três snapshots. | Revisar e corrigir os altos antes de compartilhar o gateway local ou a toolchain afetada. Validar atualização sem regressão, incluindo Chromium real. Cobrir imagem base, FFmpeg e navegador com scanner de sistema na homologação. |
| Fornecedor e importação | Baileys e whatsapp-web.js dependem de interfaces não oficiais. Ensaios sintéticos exercitam mídia e serialização do protocolo, inclusive envelope e áudio. [Pesquisa de integração](SOUND_STICKER_RESEARCH.md) | Confirmar recebimento, toque para reprodução, favoritos e encaminhamento em clientes autorizados. Publicar consentimento e termos adequados à operação. |

Os avisos altos do npm têm causas distintas. Na aplicação, os avisos publicados são de dependências da configuração Prisma e a correção automática proposta cruza a versão principal. No gateway local, o resultado inclui bibliotecas de arquivamento, proxy e protocolos usadas por Puppeteer. [Prisma / deepmerge-ts](https://github.com/advisories/GHSA-ggr8-5vv4-36mx) · [Prisma / effect](https://github.com/advisories/GHSA-7589-6fvf-x4pw) · [Puppeteer / extract-zip](https://github.com/advisories/GHSA-jmr9-qjv8-65gv).

## Operação, recuperação e reversão

1. Gere e identifique a imagem e o build pelo commit. Verifique `GET /health` para processo e `GET /ready` para FFmpeg e SQLite. Mantenha os dois envios desabilitados durante o primeiro boot. Exercite criação, login, expiração, erro de mídia e cada gate com uma base sintética.
2. Registre status HTTP, tempo de processamento, saturação da fila, taxa de 429, reinícios, RAM, CPU e disco. Revise a redação de logs no proxy e agregador com usuários sintéticos. QR, material de autenticação, conteúdo de mídia e endereço completo de destinatário ficam fora dos registros operacionais.
3. Para backup consistente do gateway, pare a instância única durante a cópia protegida do banco e do diretório de credenciais. Inclua dados do aplicativo no procedimento de backup correspondente. Guarde a chave de sessão em cofre separado, com acesso restrito e inventário de versões. Defina retenção e responsáveis antes de receber dados reais.
4. Teste a restauração em isolamento com as saídas desligadas, no mesmo formato de dados e com a chave correspondente. Confirme integridade do banco, segregação, saúde e fila antes de ativar o serviço. Sessões revogadas devem permanecer revogadas. Em caso de dúvida, descarte as credenciais restauradas daquela conta e solicite novo vínculo pelo aparelho autorizado.
5. Em regressão, desligue os flags de envio, suspenda novas operações e mantenha o volume. Reimplante o último build compatível. Se o schema avançou de forma incompatível, restaure o snapshot anterior em ambiente isolado e reconcilie a fila antes de retomar. Uma tentativa com resultado incerto não deve gerar novo envio automático.

## Verificações executadas nesta auditoria

- Windows, Node 24.21.0 e FFmpeg 9.1. `node --import tsx --test qa/api.test.ts` passou em 5 testes. `npm --prefix apps/whatsapp-gateway run test:security` passou no cenário HTTP. `npm --prefix apps/local-gateway run test:unit` passou em 16 testes.
- A máquina não tinha Docker, Podman ou distribuição WSL instalada. O smoke test da imagem ficou definido no pipeline Ubuntu, sem execução observada nesta máquina.
- Nenhuma conexão autenticada do WhatsApp, entrega a aparelho ou implantação externa faz parte dessas evidências.

### Continuação em 01/12/2026

- `npm --prefix apps/whatsapp-gateway run build` passou.
- `npm --prefix apps/whatsapp-gateway run test:security` passou (2/2), incluindo
  regressões para os dois segredos-placeholder do `.env.example`.
- `npm --prefix apps/whatsapp-gateway test` passou (27/27). Isso inclui
  integração simulada do gateway e não equivale a teste com WhatsApp real.
- `node --import tsx --test --test-name-pattern="T2-F1-04" qa/e2e/tiers/tier2-boundary-corner.test.ts`
  passou (1/1) depois de reconstruir `dist/`; a suíte fechou sem atualização de
  job após o fechamento do banco.
- O gateway agora interrompe a aceitação de novos envios e drena/aborta jobs
  ativos antes de fechar a conexão e o SQLite. Isso melhora o shutdown normal;
  não prova recuperação após encerramento forçado do contêiner.
- `node qa/e2e/run.mjs --harness-check` passou com 62 testes aprovados, 54
  ignorados e zero falhas. Os skips são legacy M2/M3 ou cenários aposentados;
  não representam cobertura da conexão WhatsApp hospedada.
- `npm test` passou em 25 testes após corrigir cleanup assíncrono do Prisma
  antes da remoção do banco SQLite de teste no Windows.
