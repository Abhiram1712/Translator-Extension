import { createApp } from './app.js';

async function main() {
  const { app, config } = await createApp();

  const shutdown = async () => {
    app.log.info('Shutting down translation server...');
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  try {
    await app.listen({ host: config.host, port: config.port });
    app.log.info(
      `Qwen Translator server listening on http://${config.host}:${config.port} -> ${config.llmProvider} (${config.llmBaseUrl}, model=${config.defaultModel}, num_ctx=${config.numCtx})`
    );
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

void main();
