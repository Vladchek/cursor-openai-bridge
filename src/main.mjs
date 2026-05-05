import { loadConfig } from "./config.mjs";
import { createConversationState } from "./conversation-state.mjs";
import { createLogger } from "./logging.mjs";
import { createModelsService } from "./models-service.mjs";
import { createServer } from "./server.mjs";
import { createUpstreamClient } from "./upstream-client.mjs";

export function startBridge() {
  const config = loadConfig();
  const logger = createLogger(config);
  const upstreamClient = createUpstreamClient(config);
  const modelsService = createModelsService(config, upstreamClient);
  const conversationState = createConversationState();

  const server = createServer({
    config,
    logger,
    services: {
      modelsService,
      upstreamClient,
    },
    conversationState,
  });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      // eslint-disable-next-line no-console
      console.error(`Port ${config.port} is already in use. Is another bridge instance running?`);
      process.exit(1);
    }
    // eslint-disable-next-line no-console
    console.error("Server error:", err);
  });

  server.listen(config.port, config.host, () => {
    const embeddingsInfo = config.embeddings.baseUrl
      ? `; embeddings: ${config.embeddings.baseUrl} (${config.embeddings.model})`
      : "; embeddings: disabled";

    // eslint-disable-next-line no-console
    console.log(
      `Cursor bridge listening on http://${config.host}:${config.port}/v1 (upstream: ${config.upstreamBaseUrl}${embeddingsInfo})`,
    );
  });

  let shuttingDown = false;
  function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    // eslint-disable-next-line no-console
    console.log(`\n${signal} received, shutting down gracefully…`);
    server.close(() => {
      // eslint-disable-next-line no-console
      console.log("All connections closed. Bye.");
      process.exit(0);
    });
    setTimeout(() => {
      // eslint-disable-next-line no-console
      console.error("Graceful shutdown timed out, forcing exit.");
      process.exit(1);
    }, 10_000).unref();
  }

  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));

  process.on("unhandledRejection", (reason) => {
    // eslint-disable-next-line no-console
    console.error("[bridge] unhandledRejection:", reason);
  });

  return server;
}
