import { getToolConfig } from '../tools/configs.js';
import { jsonError } from './json-output.js';

export function validateAgentScope(options: {
  agent?: string[];
  global?: boolean;
  json?: boolean;
}): void {
  if (options.global) return;
  for (const name of options.agent ?? []) {
    const config = getToolConfig(name);
    if (!config || config.skillsDir) continue;
    const message = `Agent '${name}' is global-only. Use -g or --global.`;
    if (options.json) jsonError(message, 'GLOBAL_ONLY_AGENT');
    else console.error(message);
    process.exit(1);
  }
}
