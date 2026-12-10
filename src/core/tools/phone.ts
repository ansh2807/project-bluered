import { str, type Tool } from './types.ts';

export const phoneTools: Tool[] = [
  {
    name: 'phone_pairing',
    description: 'Show how to connect a phone to BlueRed (QR code / PIN). The pairing card also appears in the BlueRed window.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { phone }) { return phone.pairingInfo(); },
  },
  {
    name: 'phone_status',
    description: 'Which phones are paired and online.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { phone }) {
      const s = phone.status();
      if (!s.enabled) return 'The phone companion is off. Turn it on in Settings → Phone.';
      if (!s.paired.length) return 'No phone paired yet. Say "pair my phone".';
      return s.paired.map((p) => `${p.name}: ${p.online ? 'online' : `offline (last seen ${new Date(p.lastSeen).toLocaleString('en-IN')})`}`).join('\n');
    },
  },
  {
    name: 'send_to_phone',
    description: 'Send text, a link or a file from this PC to the paired phone (it pops up there as a notification).',
    parameters: { type: 'object', properties: { kind: { type: 'string', enum: ['text', 'link', 'file'] }, value: { type: 'string', description: 'The text, URL or file path' }, title: { type: 'string' } }, required: ['kind', 'value'] },
    async run(a, { phone }) { return phone.send(str(a.kind) as any, str(a.value), str(a.title) || undefined); },
  },
  {
    name: 'ring_phone',
    description: 'Find my phone: make the paired phone ring loudly and vibrate.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { phone }) { return phone.ring(); },
  },
];
