// Import this first in every *.test.ts so a file started directly (`node --test x.test.ts`) refuses to run
// outside an isolated HOME and Pi agent directory, before the file's own imports or setup can touch real data.
// `npm test` (scripts/test.mjs) sets up the isolation; test-preload.ts runs the same check.
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { assertIsolatedTestEnvironment } from './test-agent-dir.ts';

assertIsolatedTestEnvironment(getAgentDir());
