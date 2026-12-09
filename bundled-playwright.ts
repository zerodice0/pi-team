import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

export function bundledPlaywrightPaths() {
  try {
    const modules = realpathSync(new URL('./node_modules', import.meta.url));
    // Return only the npm bin directory and the packages its Playwright links need.
    const dirs = ['.bin', '@playwright/cli', 'playwright', 'playwright-core'].map(name => join(modules, name));
    for (const dir of dirs) {
      if (!statSync(dir).isDirectory() || realpathSync(dir) !== dir) return null;
      accessSync(dir, constants.R_OK | constants.X_OK);
    }
    const bin = join(dirs[0], 'playwright-cli');
    accessSync(bin, constants.X_OK);
    return statSync(bin).isFile() && realpathSync(bin) === join(dirs[1], 'playwright-cli.js') ? dirs : null;
  } catch {
    return null;
  }
}

export function qaPlaywrightInstruction() {
  const playwright = bundledPlaywrightPaths();
  if (!playwright) return 'The pinned pi-team playwright-cli is unavailable. Report the missing dependency and skip browser checks; do not substitute another CLI or try `npx` or `playwright_cli.sh`.';
  const bin = join(playwright[0], 'playwright-cli').replaceAll("'", `'\\''`);
  return `Run Playwright as \`NO_UPDATE_NOTIFIER=1 '${bin}'\` plus arguments. Use the playwright skill only as a reference; do not run playwright-cli from PATH, through \`npx\`, or via \`playwright_cli.sh\`.`;
}
