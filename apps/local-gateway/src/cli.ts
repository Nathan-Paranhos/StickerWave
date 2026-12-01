#!/usr/bin/env node
import { loadLocalGatewayConfig, LocalGatewayConfigError } from './config.js';
import { createLocalGatewayRuntime } from './http/server.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let config;
  try {
    config = loadLocalGatewayConfig({ argv });
  } catch (err) {
    if (err instanceof LocalGatewayConfigError) {
      console.error(`[StickerWave Local Gateway] Configuração inválida: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  const runtime = createLocalGatewayRuntime(config);
  const { host, port } = await runtime.start();
  const chromium = runtime.gateway.getChromiumDiagnostics();

  console.log(
    `[StickerWave Local Gateway] Escutando em http://${host}:${port} | sessionId=${config.sessionId} | chromium=${chromium.ready ? chromium.source : 'indisponível'}`,
  );

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    runtime.logger.info(`Encerrando gateway local (${signal})...`);
    await runtime.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

void main().catch((err) => {
  console.error('[StickerWave Local Gateway] Erro fatal ao iniciar:', err);
  process.exit(1);
});
