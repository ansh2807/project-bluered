import { parseMatch } from '../faces.ts';
import { bool, clamp, num, str, type Tool } from './types.ts';

export const visionTools: Tool[] = [
  {
    name: 'look_through_camera',
    description: 'Take a webcam photo and answer a question about it ("what am I holding?", "how do I look?"). Optionally save the photo.',
    parameters: { type: 'object', properties: { question: { type: 'string' }, save: { type: 'boolean' } }, required: ['question'] },
    async run(a, ctx) {
      const [frame] = await ctx.ui.cameraFrames(1, 'look');
      if (!frame) return 'I couldn\'t get a camera picture (no webcam, or camera access is blocked in Windows privacy settings).';
      let saved = '';
      if (bool(a.save)) {
        const fs = await import('node:fs/promises');
        const path = await import('node:path');
        const dir = path.join(ctx.host.homeDir, 'Pictures', 'BlueRed Camera');
        await fs.mkdir(dir, { recursive: true });
        const f = path.join(dir, `Photo ${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.jpg`);
        await fs.writeFile(f, Buffer.from(frame.base64, 'base64'));
        saved = `\n(Saved ${f})`;
      }
      return (await ctx.askVision(str(a.question), frame)) + saved;
    },
  },
  {
    name: 'read_screen_text',
    description: 'Read (OCR) all the text currently visible on screen, or just one part of it.',
    parameters: { type: 'object', properties: { focus: { type: 'string', description: 'Optional: which part, e.g. "the error dialog"' } } },
    async run(a, ctx) {
      const shot = await ctx.host.captureScreen();
      return ctx.askVision(`Transcribe ${a.focus ? `the text in ${str(a.focus)}` : 'all readable text on this screen'} exactly, keeping line breaks and structure. No commentary.`, shot);
    },
  },
  {
    name: 'analyze_diagram',
    description: 'Explain a chart, diagram, graph, formula or table that is on screen (or in an image file).',
    parameters: { type: 'object', properties: { question: { type: 'string' }, image_path: { type: 'string' } } },
    async run(a, ctx) {
      let img;
      if (a.image_path) {
        const fs = await import('node:fs/promises');
        const { resolveUserPath } = await import('./files.ts');
        const p = resolveUserPath(str(a.image_path), ctx.host);
        const st = await fs.stat(p).catch(() => null);
        if (!st?.isFile()) return `${p} does not exist.`;
        if (st.size > 20_000_000) return 'That image is over 20 MB — too large to send to the vision model.';
        if (!/\.(png|jpe?g|webp|gif|bmp)$/i.test(p)) return 'analyze_diagram needs an image file (png, jpg, webp). For PDFs use ask_documents.';
        const ext = p.split('.').pop()?.toLowerCase();
        img = { mimeType: ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg', base64: (await fs.readFile(p)).toString('base64') };
      } else img = await ctx.host.captureScreen();
      return ctx.askVision(`${str(a.question) || 'Explain this diagram/chart clearly'}. Walk through it step by step, then give the key takeaway.`, img);
    },
  },
  {
    name: 'watch_screen',
    description: 'Keep an eye on the screen in the background and tell the user when something happens ("tell me when the download finishes", "alert me when the build fails"). Checks every ~20 seconds.',
    parameters: { type: 'object', properties: { condition: { type: 'string' }, minutes: { type: 'number', description: 'Give up after this long (default 30)' } }, required: ['condition'] },
    async run(a, ctx) {
      const condition = str(a.condition);
      const until = Date.now() + clamp(num(a.minutes, 30), 1, 240) * 60_000;
      const job = ctx.jobs.start('research', `Watching for: ${condition}`, async (h) => {
        let checks = 0;
        while (Date.now() < until) {
          if (h.signal.aborted) throw new Error('cancelled');
          checks++;
          const shot = await ctx.host.captureScreen();
          const reply = await ctx.askVision(`Is this true on the screen right now: "${condition}"? Answer "YES: <one-line detail>" or "NO".`, shot);
          if (/^\s*yes/i.test(reply)) {
            const detail = reply.replace(/^\s*yes[:\s-]*/i, '');
            ctx.host.notify('BlueRed noticed', `${condition} — ${detail}`.slice(0, 200));
            ctx.host.speak(`Heads up: ${condition}. ${detail}`);
            return { summary: `Spotted after ${checks} checks: ${detail}` };
          }
          h.log(`Check ${checks}: not yet`);
          await new Promise((r) => setTimeout(r, 20_000));
        }
        return { summary: `Stopped watching after ${checks} checks — it didn't happen.` };
      });
      return `Watching the screen for "${condition}" (job ${job.id}). I'll speak up when it happens.`;
    },
  },
  {
    name: 'set_live_commentary',
    description: 'Turn live commentary on or off: BlueRed watches the screen and reacts out loud every so often — like a co-host while gaming, coding or demoing.',
    parameters: { type: 'object', properties: { on: { type: 'boolean' }, style: { type: 'string', description: 'e.g. "hype gaming caster", "calm code reviewer"' } }, required: ['on'] },
    async run(a, { ui }) { return ui.setCommentary(bool(a.on), str(a.style) || undefined); },
  },

  // ── faces ─────────────────────────────────────────────────
  {
    name: 'introduce_person',
    description: 'Remember someone\'s face: "this is Alex, remember her". Takes a few webcam photos of the person in front of the camera.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run(a, ctx) {
      const frames = await ctx.ui.cameraFrames(3, `introduce ${str(a.name)}`);
      if (!frames.length) return 'I couldn\'t get camera pictures.';
      const check = await ctx.askVision('Is there exactly one clearly visible human face in this photo? Answer YES or NO.', frames[0]);
      if (!/yes/i.test(check)) return 'I couldn\'t see one clear face — ask them to face the camera in good light and try again.';
      const p = ctx.faces.add(str(a.name), frames);
      return `Nice to meet you, ${p.name}. I'll recognise you next time.`;
    },
  },
  {
    name: 'who_is_this',
    description: 'Recognise who is in front of the webcam among people the user has introduced.',
    parameters: { type: 'object', properties: {} },
    async run(_a, ctx) {
      const people = ctx.faces.list();
      if (!people.length) return 'I haven\'t been introduced to anyone yet. Say "this is <name>, remember them".';
      const [frame] = await ctx.ui.cameraFrames(1, 'identify');
      if (!frame) return 'I couldn\'t get a camera picture.';
      const req = ctx.faces.identificationRequest(frame);
      const reply = await ctx.askVision(req.prompt, req.images[0], req.images.slice(1));
      const name = parseMatch(reply, people.map((p) => p.name));
      const detail = reply.split('\n').slice(1).join(' ').trim();
      return name ? `That's ${name}. ${detail}` : `I don't recognise this person. ${detail}`;
    },
  },
  {
    name: 'list_known_people',
    description: 'Who BlueRed can recognise by face.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { faces }) {
      const l = faces.list();
      return l.length ? l.map((p) => `${p.name} (${p.frames.length} photos, added ${new Date(p.added).toLocaleDateString('en-IN')})`).join('\n') : 'Nobody yet.';
    },
  },
  {
    name: 'forget_person',
    description: 'Delete someone\'s stored face photos.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run(a, { faces }) { return faces.remove(str(a.name)) ? `Forgot ${a.name}'s face.` : 'I don\'t know anyone by that name.'; },
  },

  // ── voice guardian ────────────────────────────────────────
  {
    name: 'enroll_voiceprint',
    description: 'Learn the owner\'s voice from the request they just SPOKE ("learn my voice"). Needs 3+ samples before the guardian can be armed.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { guardian, request }) {
      if (!request.voiceProfile) return 'Say it out loud (use the mic or "Hey BlueRed") so I can hear your voice.';
      const n = guardian.enroll(request.voiceProfile);
      return n < 3 ? `Got sample ${n}. Say "learn my voice" ${3 - n} more time${3 - n > 1 ? 's' : ''}.` : `Got sample ${n}. Your voiceprint is ready — say "arm voice guardian" to turn it on.`;
    },
  },
  {
    name: 'arm_voice_guardian',
    description: 'Turn the voice guardian on or off. When on, voices that aren\'t the owner\'s get guest mode (no messages, email, files, power, memory or agents).',
    parameters: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'] },
    async run(a, { guardian }) { guardian.arm(bool(a.on)); return bool(a.on) ? 'Voice guardian armed. Guests get limited access.' : 'Voice guardian off.'; },
  },
  {
    name: 'forget_voiceprint',
    description: 'Delete the stored voiceprint and disarm the guardian.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { guardian }) { guardian.forget(); return 'Voiceprint deleted.'; },
  },
  {
    name: 'who_spoke_recently',
    description: 'What guests (voices that weren\'t the owner) asked BlueRed recently, e.g. while the owner was away.',
    parameters: { type: 'object', properties: { hours: { type: 'number' } } },
    async run(a, { guardian }) {
      const l = guardian.guestLog(Date.now() - clamp(num(a.hours, 24), 1, 720) * 3600_000);
      return l.length ? l.map((x) => `${new Date(x.at).toLocaleString('en-IN', { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' })}: "${x.text}"`).join('\n') : 'No guests spoke to me in that time.';
    },
  },
];
