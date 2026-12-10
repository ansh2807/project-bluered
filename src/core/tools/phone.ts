import { normalizePhone } from '../memory.ts';
import { bool, num, str, type PhoneBridge, type Tool, type ToolContext } from './types.ts';

/**
 * Extra phone actions. PhoneServer implements all of them; they are optional here so a bridge
 * without them (tests, older builds) degrades to a friendly message instead of crashing.
 */
export interface PhoneActions {
  call(number: string, label?: string): Promise<string>;
  sms(number: string, body: string, label?: string): Promise<string>;
  torch(on: boolean): Promise<string>;
  stopRing(): Promise<string>;
  info(): Promise<{
    name: string; live: boolean; at: number;
    battery?: { level: number; charging: boolean; chargingTime?: number | null; dischargingTime?: number | null } | null;
    network?: { online: boolean; type?: string; effectiveType?: string; downlinkMbps?: number; rttMs?: number; saveData?: boolean } | null;
  } | null>;
  sharedInbox(limit?: number): { at: number; from: string; title?: string; text?: string; url?: string; file?: string }[];
}

type Bridge = PhoneBridge & Partial<PhoneActions>;
const UNSUPPORTED = 'This BlueRed build\'s phone companion doesn\'t support that yet.';

/** A saved contact name or a raw number → dialable number (+country code for saved contacts). */
export function resolveDialable(to: string, ctx: Pick<ToolContext, 'memory'>): { number?: string; label: string; error?: string } {
  const raw = to.trim();
  if (!raw) return { label: '', error: 'Who should I call or text?' };
  // Raw numbers: keep short service codes (e.g. 121, *123#) as typed, normalise full numbers.
  if (/^[+\d*#(][\d\s().*#-]*$/.test(raw)) {
    const digits = raw.replace(/\D/g, '');
    if (digits.length < 3) return { label: raw, error: `"${raw}" is too short to be a phone number.` };
    if (/[*#]/.test(raw) || digits.length <= 6) return { number: raw.replace(/[^\d+*#]/g, ''), label: raw };
    return { number: `+${normalizePhone(raw)}`, label: raw };
  }
  const p = ctx.memory.findPerson(raw);
  if (!p) return { label: raw, error: `I don't have a contact called "${raw}". Tell me their number and I'll remember it.` };
  if (!p.phone) return { label: p.name, error: `I know ${p.name} but don't have their phone number yet.` };
  return { number: `+${String(p.phone).replace(/^\+/, '')}`, label: p.name };
}

export function describeInfo(i: Awaited<ReturnType<PhoneActions['info']>>): string {
  if (!i) return 'I haven\'t heard from the phone yet — open the BlueRed app on it once.';
  const parts: string[] = [];
  if (i.battery) {
    const pct = Math.round(i.battery.level * 100);
    let b = `battery ${pct}%${i.battery.charging ? ', charging' : ''}`;
    const t = i.battery.charging ? i.battery.chargingTime : i.battery.dischargingTime;
    if (t && Number.isFinite(t) && t > 0 && t < 1e6) b += ` (${i.battery.charging ? 'full' : 'empty'} in about ${t >= 3600 ? `${Math.floor(t / 3600)} h ${Math.round((t % 3600) / 60)} min` : `${Math.round(t / 60)} min`})`;
    parts.push(b);
  } else parts.push('battery level not available (this phone\'s browser doesn\'t share it — Chrome on Android does)');
  if (i.network) {
    if (!i.network.online) parts.push('no internet connection');
    else {
      const kind = i.network.type && i.network.type !== 'unknown' ? i.network.type : '';
      const speed = i.network.effectiveType ? `${i.network.effectiveType.toUpperCase()}-like speed` : '';
      const dl = i.network.downlinkMbps ? `~${i.network.downlinkMbps} Mbps` : '';
      parts.push(['online', kind && `via ${kind}`, speed, dl, i.network.saveData && 'data saver on'].filter(Boolean).join(', '));
    }
  }
  const when = i.live ? 'right now' : `as of ${new Date(i.at).toLocaleString('en-IN')}`;
  return `${i.name} (${when}): ${parts.join('; ')}.`;
}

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
    description: 'Find my phone: make the paired phone play a loud alarm and vibrate until found. Set stop=true to silence it.',
    parameters: { type: 'object', properties: { stop: { type: 'boolean', description: 'Stop a ringing alarm instead' } } },
    async run(a, { phone }) {
      const p = phone as Bridge;
      if (bool(a.stop)) return p.stopRing ? p.stopRing() : UNSUPPORTED;
      return phone.ring();
    },
  },
  {
    name: 'phone_call',
    description: 'Place a phone call from the paired phone. "to" is a saved contact name or a number. The phone shows a big Call button — the user taps it to dial (browsers never dial silently).',
    parameters: { type: 'object', properties: { to: { type: 'string', description: 'Contact name or phone number' } }, required: ['to'] },
    async run(a, ctx) {
      const p = ctx.phone as Bridge;
      if (!p.call) return UNSUPPORTED;
      const r = resolveDialable(str(a.to), ctx);
      if (r.error || !r.number) return r.error ?? 'No number.';
      return p.call(r.number, r.label !== r.number ? r.label : undefined);
    },
  },
  {
    name: 'phone_sms',
    description: 'Text someone (SMS) from the paired phone. Opens the phone\'s Messages app with the text filled in; the user taps Send there.',
    parameters: { type: 'object', properties: { to: { type: 'string', description: 'Contact name or phone number' }, message: { type: 'string' } }, required: ['to', 'message'] },
    async run(a, ctx) {
      const p = ctx.phone as Bridge;
      if (!p.sms) return UNSUPPORTED;
      const r = resolveDialable(str(a.to), ctx);
      if (r.error || !r.number) return r.error ?? 'No number.';
      return p.sms(r.number, str(a.message), r.label !== r.number ? r.label : undefined);
    },
  },
  {
    name: 'phone_flashlight',
    description: 'Turn the paired phone\'s flashlight (torch) on or off. Works in Chrome on Android with the BlueRed app open.',
    parameters: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'] },
    async run(a, { phone }) {
      const p = phone as Bridge;
      return p.torch ? p.torch(bool(a.on)) : UNSUPPORTED;
    },
  },
  {
    name: 'phone_info',
    description: 'The paired phone\'s battery level / charging state and network connection (Wi-Fi/cellular, speed), where the phone\'s browser exposes them.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { phone }) {
      const p = phone as Bridge;
      if (!p.info) return UNSUPPORTED;
      if (!phone.status().paired.length) return 'No phone paired yet. Say "pair my phone".';
      return describeInfo(await p.info());
    },
  },
  {
    name: 'phone_shared_inbox',
    description: 'Things recently shared from the phone to this PC via the phone\'s Share menu (links, text, photos, files).',
    parameters: { type: 'object', properties: { limit: { type: 'number', description: 'How many, default 5' } } },
    async run(a, { phone }) {
      const p = phone as Bridge;
      if (!p.sharedInbox) return UNSUPPORTED;
      const items = p.sharedInbox(num(a.limit, 5));
      if (!items.length) return 'Nothing has been shared from the phone yet. On the phone: Share → BlueRed (the app must be installed to the home screen).';
      return items.map((i) => `${new Date(i.at).toLocaleString('en-IN')} from ${i.from}: ${i.file ? `file ${i.file}` : [i.title, i.url, i.text].filter(Boolean).join(' — ')}`).join('\n');
    },
  },
];
