import { MEMORY_KINDS, type MemoryKind } from '../memory.ts';
import { str, type Tool } from './types.ts';

export const memoryTools: Tool[] = [
  {
    name: 'remember',
    description: 'Save something to long-term memory: a person (with phone/email), a preference, a project or a fact. Saving the same name again updates it.',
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
      const item = memory.upsert(kind, str(a.name), { details: a.details, phone: a.phone, email: a.email });
      return `Remembered ${item.kind} "${item.name}".`;
    },
  },
  {
    name: 'recall',
    description: 'Search long-term memory for people, preferences, projects or facts.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, kind: { type: 'string', enum: MEMORY_KINDS } }, required: ['query'] },
    async run(a, { memory }) {
      const hits = memory.search(str(a.query), MEMORY_KINDS.includes(a.kind) ? a.kind : undefined).slice(0, 10);
      if (!hits.length) return 'Nothing in memory matches that.';
      return hits.map((i) => `${i.id} [${i.kind}] ${i.name}${i.details ? `: ${i.details}` : ''}${i.phone ? ` · phone ${i.phone}` : ''}${i.email ? ` · ${i.email}` : ''}`).join('\n');
    },
  },
  {
    name: 'forget',
    description: 'Delete a memory by its id (get the id from recall first).',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    async run(a, { memory }) {
      return memory.remove(str(a.id)) ? 'Forgotten.' : 'No memory with that id.';
    },
  },
];
