import { readConfig } from './config.mjs';
import { createSignalingServer } from './server.mjs';

const config = readConfig();
const service = createSignalingServer(config);

service.server.listen(config.port, config.host, () => {
  console.info(`Remote assistance signaling listening on ${config.host}:${config.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => service.close());
}
