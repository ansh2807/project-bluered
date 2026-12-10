import { agentTools } from './agents.ts';
import { automationTools } from './automation.ts';
import { commsTools } from './comms.ts';
import { creatorTools } from './creator.ts';
import { desktopTools } from './desktop.ts';
import { docTools } from './docs.ts';
import { extraTools } from './extras.ts';
import { fileTools } from './files.ts';
import { fileTools2 } from './files2.ts';
import { memoryTools } from './memory.ts';
import { moneyTools } from './money.ts';
import { pcTools } from './pc.ts';
import { phoneTools } from './phone.ts';
import { productivityTools } from './productivity.ts';
import { systemTools } from './system.ts';
import type { Tool } from './types.ts';
import { updateTools } from './updates.ts';
import { visionTools } from './vision.ts';
import { webTools } from './web.ts';

export const ALL_TOOLS: Tool[] = [
  ...systemTools, ...pcTools, ...fileTools, ...fileTools2, ...webTools, ...memoryTools, ...commsTools, ...moneyTools,
  ...agentTools, ...automationTools, ...extraTools, ...visionTools, ...creatorTools, ...docTools, ...phoneTools, ...updateTools,
  ...productivityTools, ...desktopTools,
];

/**
 * Short descriptions for parameters that had none. GPT, Gemini and Claude all call tools more
 * reliably when every argument says what it wants; filling them here keeps each tool file terse.
 * Keys are "tool.param" (specific) or "param" (generic). Existing descriptions are never replaced.
 */
const PARAM_DOCS: Record<string, string> = {
  path: 'Full path, or a shortcut like "Downloads/report.pdf", "~/Desktop" or "Documents"',
  'zip_folder.path': 'File or folder to compress', 'unzip_archive.path': 'The .zip file to extract', 'index_folder.path': 'Folder whose documents should be indexed',
  'import_macro.path': 'The macro .json file', 'export_macro.path': 'Where to save (default BlueRed\\Macros)', 'upload_to_youtube.path': 'Video file; default = latest screen recording',
  'whatsapp_send_file.path': 'The file to send', 'analyze_diagram.image_path': 'Optional image file; default = the screen',
  to: 'A saved contact name, or a phone number with country code / an email address',
  'whatsapp_call.to': 'A saved contact name or a phone number', contact: 'Optional saved contact name or phone number',
  message: 'The exact message text', 'send_whatsapp.draft_only': 'true = only open the chat with the text typed, do not send',
  subject: 'Email subject line', body: 'Full email body text, ready to send', caption: 'Optional text sent with the file',
  text: 'The text', title: 'Title or name', query: 'Words to search for', search: 'Optional words to filter by',
  name: 'The name, as the user said it', new_name: 'The new name', id: 'The id shown by the matching list tool',
  period: 'e.g. "today", "this week", "this month", "last month", "last 7 days", "this year" (default this month)',
  count: 'How many to show', limit: 'How many to show (default 10)', days: 'Number of days', hours: 'How many hours back to look (default 24)',
  on: 'true = turn on, false = turn off', open: 'Open the result when done (default true)', double: 'true = double-click', relative: 'true = move by x,y from the current position',
  x: 'Screen pixel from the left', y: 'Screen pixel from the top', times: 'How many times (default 1)', keys: 'Key or shortcut, e.g. "enter", "ctrl+s", "alt+tab"',
  press_enter: 'Press Enter after typing', target: 'What to click, described as it looks, e.g. "the blue Sign in button"',
  'window_action.title': 'Part of the window title or app name, e.g. "Chrome"', question: 'What to answer about the image', save: 'Also save the photo',
  city: 'City name, e.g. "Pune"; default = the user\'s home city', 'get_weather.days': 'Forecast days, 1–7 (default 3)',
  symbol: 'Ticker, e.g. RELIANCE.NS, TCS.NS, AAPL', uid: 'Email number from check_email', unread_only: 'Only unread emails',
  phone: 'Phone number with country code if not Indian', email: 'Email address', note: 'Optional note about the person',
  project: 'Project name (default "General")', task: 'Task id or part of its title', step: 'Step number, starting at 1', remove: 'true = delete this step',
  problem: 'What the skill did wrong', input_json: 'JSON object of inputs, e.g. {"city":"Pune"}', 'compile_skill.name': 'Short name to call the skill by',
  condition: 'What to watch for, e.g. "the download finishes"', topic: 'What to explain', shapes_json: 'JSON array of shapes', say: 'Optional words to speak while drawing',
  content: 'The full content (Markdown for documents)', sheets_json: 'JSON array: [{"name","columns":[...],"rows":[[...]]}]', sheet: 'Sheet name (default the first)',
  values: 'Cell values for the new row, left to right', cell: 'Cell address like "C5"', value: 'Number, text, or a formula starting with "="',
  target_role: 'The job the résumé is aimed at', amount: 'How much money', number: 'The note number from read_notes', description: 'Video description',
  find: 'Text to replace in file names', replace: 'Replacement text', index: '1 = most recent', 'set_reminder.text': 'What to remind the user about',
  'schedule_briefing.time': 'HH:MM or "8am"', 'set_home_city.city': 'The user\'s city', 'take_note.text': 'The note',
  'translate_text.text': 'Text to translate', 'convert_units.value': 'The number to convert', 'send_to_phone.title': 'Optional notification title',
};

for (const t of ALL_TOOLS) {
  for (const [key, prop] of Object.entries(t.parameters.properties)) {
    if (prop.description || prop.enum) continue;
    const doc = PARAM_DOCS[`${t.name}.${key}`] ?? PARAM_DOCS[key];
    if (doc) prop.description = doc;
  }
}

export function getTool(name: string): Tool | undefined {
  return ALL_TOOLS.find((t) => t.name === name);
}

export type { Host, MailClient, MailSummary, Tool, ToolContext, UiBridge, PhoneBridge, YouTubeBridge, Prefs, InputCommand, RequestInfo } from './types.ts';
