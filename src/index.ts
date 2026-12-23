import { config } from './config.js';
import { createApp } from './http/app.js';
import { createServices } from './services/index.js';

const services = createServices();
services.orders.start();
const { app, genie } = createApp(services);

const server = app.listen(config.port, () => {
  const base = config.publicBaseUrl || `http://localhost:${config.port}`;
  console.log(`Twiggy is up on ${base}`);
  console.log(`  Genie web app : ${base}/`);
  console.log(`  MCP endpoint  : ${base}/mcp  (Authorization: Bearer <token>)`);
  console.log(`  Eval token    : POST ${base}/api/eval/token`);
  console.log(`  Catalog       : ${services.catalog.stats.restaurants} restaurants, ${services.catalog.stats.dishes} dishes`);
  console.log(`  Genie agent   : ${genie.agentFor().name}${genie.agentFor().model ? ` (${genie.agentFor().model})` : ''}`);
});

function shutdown() {
  services.orders.stop();
  server.close(() => {
    services.db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
