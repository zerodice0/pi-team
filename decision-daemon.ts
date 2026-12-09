import { startDecisionDaemon } from './decision-server.ts';
import { decisionConfig, external } from './decision-store.ts';

try {
  const config = decisionConfig(JSON.parse(process.argv[3]));
  if (external(config)) throw new Error('Expected built-in decision server configuration.');
  await startDecisionDaemon(process.argv[2], config, false, process.argv[4] === undefined ? undefined : Number(process.argv[4]));
} catch (e) {
  console.error(e);
  process.exitCode = 1;
}
