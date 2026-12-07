import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { assertTempRegistry } from './test-agent-dir.ts';

const agentDir = getAgentDir();
assertTempRegistry(join(agentDir, 'teams'), agentDir);
