import { MEMORY_KINDS, type MemoryKind } from '../memory.ts';
import { clamp, num, str, type Tool } from './types.ts';

export const memoryTools: Tool[] = [
  {
    name: 'remember',
    description: 'Save something to long-term memory: a person (with phone/email), a preference, a project or a fact. Saving the same name again adds to it (repeats are ignored), so recall first if unsure.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: MEMORY_KINDS },
        name: { type: 'string', description: 'Person name, preference topic, project name or short fact title' },
        details: { type: 'string', description: 'What to remember' },
        phone: { type: 'string', description: 'Phone number, for people' },
        email: { type: 'string', description: 'Email address, for people' },
      },
      required: ['kind', 'name'],
    },
    async run(a, { memory }) {
      const kind = (MEMORY_KINDS.includes(a.kind) ? a.kind : 'fact') as MemoryKind;
      const name = str(a.name).trim();
      if (!name) return 'Give the memory a name (the person, topic or project).';
      if (a.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str(a.email).trim())) return `"${a.email}" doesn't look like an email address.`;
      if (a.phone && str(a.phone).replace(/\D/g, '').length < 7) return `"${a.phone}" doesn't look like a phone number.`;
      const item = memory.upsert(kind, name, { details: a.details ? str(a.details) : undefined, phone: a.phone ? str(a.phone) : undefined, email: a.email ? str(a.email) : undefined });
      return `Remembered ${item.kind} "${item.name}"${item.details ? `: ${item.details.slice(0, 200)}` : ''}.`;
    },
  },
  {
    name: 'recall',
    description: 'Search long-term memory for people, preferences, projects or facts. Matches names, details, phone digits and emails, tolerating small typos; best matches first. Empty query lists recent memories.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A name, topic or keywords, e.g. "Sam", "coffee", "landlord phone"' },
        kind: { type: 'string', enum: MEMORY_KINDS },
        limit: { type: 'number', description: 'Default 10, max 50' },
      },
      required: ['query'],
    },
    async run(a, { memory }) {
      const hits = memory.search(str(a.query), MEMORY_KINDS.includes(a.kind) ? a.kind : undefined).slice(0, clamp(Math.round(num(a.limit, 10)), 1, 50));
      if (!hits.length) return `Nothing in memory matches "${str(a.query)}".`;
      return hits.map((i) => `${i.id} [${i.kind}] ${i.name}${i.details ? `: ${i.details}` : ''}${i.phone ? ` · phone ${i.phone}` : ''}${i.email ? ` · ${i.email}` : ''}`).join('\n');
    },
  },
  {
    name: 'forget',
    description: 'Delete a memory by its id from recall (an exact name also works).',
    parameters: { type: 'object', properties: { id: { type: 'string', description: 'The id shown by recall, e.g. "m1abc2d"' } }, required: ['id'] },
    async run(a, { memory }) {
      const key = str(a.id).trim();
      if (memory.remove(key)) return 'Forgotten.';
      const byName = memory.all().filter((i) => i.name.toLowerCase() === key.toLowerCase());
      if (byName.length === 1 && memory.remove(byName[0].id)) return `Forgot "${byName[0].name}".`;
      return byName.length > 1 ? `Several memories are called "${key}" — use recall and pass the id.` : 'No memory with that id. Use recall to find it.';
    },
  },
];
