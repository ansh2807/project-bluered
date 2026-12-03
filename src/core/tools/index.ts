import { agentTools } from './agents.ts';
import { commsTools } from './comms.ts';
import { fileTools } from './files.ts';
import { memoryTools } from './memory.ts';
import { systemTools } from './system.ts';
import type { Tool } from './types.ts';
import { webTools } from './web.ts';

export const ALL_TOOLS: Tool[] = [...systemTools, ...fileTools, ...webTools, ...memoryTools, ...commsTools, ...agentTools];

export function getTool(name: string): Tool | undefined {
  return ALL_TOOLS.find((t) => t.name === name);
}

export type { Host, MailClient, MailSummary, Tool, ToolContext } from './types.ts';
