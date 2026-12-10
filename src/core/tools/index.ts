import { agentTools } from './agents.ts';
import { automationTools } from './automation.ts';
import { commsTools } from './comms.ts';
import { creatorTools } from './creator.ts';
import { docTools } from './docs.ts';
import { extraTools } from './extras.ts';
import { fileTools } from './files.ts';
import { fileTools2 } from './files2.ts';
import { memoryTools } from './memory.ts';
import { moneyTools } from './money.ts';
import { pcTools } from './pc.ts';
import { phoneTools } from './phone.ts';
import { systemTools } from './system.ts';
import type { Tool } from './types.ts';
import { updateTools } from './updates.ts';
import { visionTools } from './vision.ts';
import { webTools } from './web.ts';

export const ALL_TOOLS: Tool[] = [
  ...systemTools, ...pcTools, ...fileTools, ...fileTools2, ...webTools, ...memoryTools, ...commsTools, ...moneyTools,
  ...agentTools, ...automationTools, ...extraTools, ...visionTools, ...creatorTools, ...docTools, ...phoneTools, ...updateTools,
];

export function getTool(name: string): Tool | undefined {
  return ALL_TOOLS.find((t) => t.name === name);
}

export type { Host, MailClient, MailSummary, Tool, ToolContext, UiBridge, PhoneBridge, YouTubeBridge, Prefs, InputCommand, RequestInfo } from './types.ts';
