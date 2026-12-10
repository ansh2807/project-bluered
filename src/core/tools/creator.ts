import { resolveUserPath } from './files.ts';
import { bool, clamp, num, str, type Tool } from './types.ts';

export interface WhiteboardShape {
  type: 'text' | 'box' | 'circle' | 'arrow' | 'line' | 'path' | 'highlight';
  x?: number; y?: number; x2?: number; y2?: number; w?: number; h?: number; r?: number;
  points?: [number, number][];
  text?: string; label?: string; color?: string; size?: number;
}
export interface Lesson { title: string; steps: { say: string; draw: WhiteboardShape[] }[] }

const LESSON_PROMPT = `You design whiteboard lessons. Output ONLY JSON:
{"title": string, "steps": [{"say": string, "draw": [shape, ...]}, ...]}
The board is 1000 wide × 600 tall (x right, y down). Shapes:
{"type":"text","x","y","text","size"?(14-48),"color"?}
{"type":"box","x","y","w","h","label"?,"color"?}
{"type":"circle","x","y","r","label"?,"color"?}
{"type":"arrow","x","y","x2","y2","label"?,"color"?}
{"type":"line","x","y","x2","y2","color"?}
{"type":"highlight","x","y","w","h","color"?}
Colors: "#60a5fa" blue, "#f87171" red, "#34d399" green, "#fbbf24" yellow, "#e5e7eb" white, "#c084fc" purple.
4–8 steps. Each "say" is 1–3 spoken sentences that explain what that step draws. Build the picture up step by step, keep shapes inside the board and not overlapping, use short labels. Equations go in text shapes.`;

export function parseLesson(text: string): Lesson {
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error('The model did not return a lesson.');
  const raw = JSON.parse(json);
  const steps = (Array.isArray(raw.steps) ? raw.steps : []).slice(0, 12).map((s: any) => ({
    say: String(s?.say ?? ''),
    draw: (Array.isArray(s?.draw) ? s.draw : []).filter((d: any) => d && typeof d.type === 'string').slice(0, 30),
  }));
  if (!steps.length) throw new Error('The lesson had no steps.');
  return { title: String(raw.title ?? 'Lesson'), steps };
}

export const creatorTools: Tool[] = [
  // ── screen recording ──────────────────────────────────────
  {
    name: 'start_screen_recording',
    description: 'Start recording the screen (with system audio and optionally the mic). Saved to Videos\\BlueRed Recordings when stopped.',
    parameters: { type: 'object', properties: { mic: { type: 'boolean', description: 'Also record the microphone (default true)' } } },
    async run(a, { ui }) { return ui.recorder('start', { audio: a.mic === undefined ? true : bool(a.mic) }); },
  },
  { name: 'pause_screen_recording', description: 'Pause the screen recording.', parameters: { type: 'object', properties: {} }, async run(_a, { ui }) { return ui.recorder('pause'); } },
  { name: 'resume_screen_recording', description: 'Resume a paused screen recording.', parameters: { type: 'object', properties: {} }, async run(_a, { ui }) { return ui.recorder('resume'); } },
  { name: 'stop_screen_recording', description: 'Stop and save the screen recording; returns the file path.', parameters: { type: 'object', properties: {} }, async run(_a, { ui }) { return ui.recorder('stop'); } },
  { name: 'recording_status', description: 'Is a screen recording running, and for how long.', parameters: { type: 'object', properties: {} }, async run(_a, { ui }) { return ui.recorder('status'); } },

  // ── YouTube ───────────────────────────────────────────────
  {
    name: 'connect_youtube',
    description: 'Link the user\'s YouTube channel (opens Google sign-in in the browser). Needs an OAuth client ID in Settings first.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { youtube }) { return youtube.connect(); },
  },
  {
    name: 'youtube_channel_stats',
    description: 'Subscribers, total views and video count for the linked channel, with growth since last check.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { youtube }) { return youtube.configured() ? youtube.stats() : 'YouTube isn\'t linked yet. Say "connect my YouTube".'; },
  },
  {
    name: 'youtube_recent_uploads',
    description: 'Latest uploads with views, likes and comments.',
    parameters: { type: 'object', properties: { count: { type: 'number' } } },
    async run(a, { youtube }) { return youtube.configured() ? youtube.recentUploads(clamp(Math.round(num(a.count, 5)), 1, 20)) : 'YouTube isn\'t linked yet.'; },
  },
  {
    name: 'youtube_audience_sentiment',
    description: 'Read a video\'s comments and summarise what viewers liked, disliked and asked for.',
    parameters: { type: 'object', properties: { video_id: { type: 'string', description: 'Video ID or URL; defaults to the latest upload' } } },
    async run(a, ctx) {
      if (!ctx.youtube.configured()) return 'YouTube isn\'t linked yet.';
      const id = str(a.video_id).match(/(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/)?.[1] ?? str(a.video_id);
      const comments = await ctx.youtube.comments(id, 100);
      if (!comments.length) return 'No comments to analyse.';
      const r = await ctx.runTask(`Comments:\n${comments.map((c) => `- ${c}`).join('\n').slice(0, 20_000)}`, {
        system: 'Summarise YouTube audience sentiment: overall mood (positive/mixed/negative with rough %), what they loved, complaints, questions and video ideas they asked for. Short bullet points.',
        tools: [], category: 'creative', maxSteps: 1,
      });
      return r.text;
    },
  },
  {
    name: 'upload_to_youtube',
    description: 'Upload a video file to the linked YouTube channel. The user confirms title and privacy first. Defaults to the latest screen recording.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, privacy: { type: 'string', enum: ['private', 'unlisted', 'public'] } },
      required: ['title'],
    },
    dangerous: true,
    confirmText: (a) => `Upload to YouTube as ${a.privacy ?? 'private'}?\n\nTitle: ${a.title}\nFile: ${a.path ?? 'latest screen recording'}`,
    async run(a, ctx) {
      if (!ctx.youtube.configured()) return 'YouTube isn\'t linked yet. Say "connect my YouTube".';
      let file = a.path ? resolveUserPath(str(a.path), ctx.host) : '';
      if (!file) {
        const fs = await import('node:fs/promises');
        const path = await import('node:path');
        const dir = path.join(ctx.host.homeDir, 'Videos', 'BlueRed Recordings');
        const vids = (await fs.readdir(dir).catch(() => [])).filter((f) => /\.(webm|mp4|mkv)$/i.test(f));
        if (!vids.length) return 'No recordings found — tell me which file to upload.';
        const stats = await Promise.all(vids.map(async (f) => ({ f, t: (await fs.stat(path.join(dir, f))).mtimeMs })));
        file = path.join(dir, stats.sort((x, y) => y.t - x.t)[0].f);
      }
      const job = ctx.jobs.start('coding', `YouTube upload: ${str(a.title)}`, async (h) => {
        let last = 0;
        const url = await ctx.youtube.upload(file, str(a.title), str(a.description), str(a.privacy) || 'private', (p) => {
          if (p - last >= 0.1) { last = p; h.log(`Uploaded ${Math.round(p * 100)}%`); }
        });
        return { output: url, summary: `Uploaded: ${url}` };
      });
      return `Uploading in the background (job ${job.id}) — I'll tell you when it's live.`;
    },
  },

  // ── whiteboard ────────────────────────────────────────────
  {
    name: 'explain_with_whiteboard',
    description: 'Teach a topic visually: BlueRed opens a whiteboard and draws diagrams step by step while explaining out loud (science, maths, system design, anything).',
    parameters: { type: 'object', properties: { topic: { type: 'string' }, level: { type: 'string', description: 'e.g. "class 10", "beginner", "expert"' } }, required: ['topic'] },
    async run(a, ctx) {
      const r = await ctx.runTask(`Topic: ${str(a.topic)}${a.level ? `\nAudience level: ${a.level}` : ''}`, { system: LESSON_PROMPT, tools: [], category: 'reasoning', maxSteps: 1 });
      const lesson = parseLesson(r.text);
      await ctx.ui.whiteboard('open', lesson);
      return `Drawing "${lesson.title}" on the whiteboard (${lesson.steps.length} steps). I'll narrate as I draw — no need to repeat it.`;
    },
  },
  {
    name: 'draw_on_whiteboard',
    description: 'Draw shapes on the open whiteboard. shapes_json is an array of shapes (text, box, circle, arrow, line, highlight) on a 1000×600 board.',
    parameters: { type: 'object', properties: { shapes_json: { type: 'string' }, say: { type: 'string' } }, required: ['shapes_json'] },
    async run(a, { ui }) {
      let shapes: WhiteboardShape[];
      try { shapes = JSON.parse(str(a.shapes_json)); } catch { return 'shapes_json is not valid JSON.'; }
      return ui.whiteboard('draw', { say: str(a.say), draw: Array.isArray(shapes) ? shapes : [shapes] });
    },
  },
  { name: 'clear_whiteboard', description: 'Wipe the whiteboard.', parameters: { type: 'object', properties: {} }, async run(_a, { ui }) { return ui.whiteboard('clear'); } },
  { name: 'save_whiteboard', description: 'Save the whiteboard as a PNG in Pictures\\BlueRed Whiteboards.', parameters: { type: 'object', properties: {} }, async run(_a, { ui }) { return ui.whiteboard('save'); } },
  { name: 'close_whiteboard', description: 'Close the whiteboard.', parameters: { type: 'object', properties: {} }, async run(_a, { ui }) { return ui.whiteboard('close'); } },
];
