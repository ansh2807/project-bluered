import { costOf, type BudgetLedger } from './router/budget.ts';
import { classify, estimateTokens, type Classification } from './router/classifier.ts';
import type { Candidate, Router } from './router/router.ts';
import { GUEST_BLOCKED } from './guardian.ts';
import type { Persona } from './personas.ts';
import type { RequestInfo, Tool, ToolContext } from './tools/types.ts';
import {
  PROVIDER_LABEL, ProviderError,
  type ChatProvider, type ChatRequest, type ChatResponse, type ImagePart, type Message, type ModelInfo, type ProviderId, type TaskCategory, type ToolSpec,
} from './types.ts';

export type AgentEvent =
  | { type: 'route'; model: string; label: string; provider: ProviderId; category: TaskCategory; reason: string }
  | { type: 'fallback'; from: string; error: string }
  | { type: 'tool'; name: string; args: Record<string, unknown> }
  | { type: 'tool_done'; name: string; preview: string };

export interface AgentReply {
  text: string;
  model: string;
  label: string;
  provider: ProviderId;
  category: TaskCategory;
  costUsd: number;
  steps: number;
}

export interface AgentDeps {
  router: Router;
  ledger: BudgetLedger;
  providers: Record<ProviderId, ChatProvider>;
  getKey(p: ProviderId): string | undefined;
  /** Static list, or a function so learned skills and plugins can appear at runtime. */
  tools: Tool[] | (() => Tool[]);
  toolCtx: Omit<ToolContext, 'askVision' | 'runTask' | 'allTools' | 'callTool' | 'request'>;
  userName(): string;
  persona?(): Persona;
  /** Short summary of what BlueRed remembers about the user, injected into the system prompt. */
  memoryContext?(): string;
}

export interface TaskOptions {
  system: string;
  tools: Tool[];
  category: TaskCategory;
  maxSteps?: number;
  signal?: AbortSignal;
  onEvent?: (e: AgentEvent) => void;
}

interface LoopOptions {
  messages: Message[];
  system: (m: ModelInfo) => string;
  tools: Tool[];
  cls: Classification;
  maxSteps: number;
  signal?: AbortSignal;
  onEvent?: (e: AgentEvent) => void;
  ctx: ToolContext;
}

const MAX_STEPS = 10;
const MAX_HISTORY = 40;
const MAX_TOOL_OUTPUT = 12_000;

const specsOf = (tools: Tool[]): ToolSpec[] => tools.map(({ name, description, parameters }) => ({ name, description, parameters }));

export class Agent {
  private history: Message[] = [];
  private ctx: ToolContext;

  constructor(private deps: AgentDeps) {
    this.ctx = {
      ...deps.toolCtx,
      request: { guest: false },
      askVision: (q, img, more) => this.askVision(q, img, more),
      runTask: (p, o) => this.runTask(p, o),
      allTools: () => this.allTools(),
      callTool: (name, args) => this.runTool(this.allTools(), name, args, this.ctx),
    } as ToolContext;
  }

  allTools(): Tool[] {
    return typeof this.deps.tools === 'function' ? this.deps.tools() : this.deps.tools;
  }

  /** The context tools see (exposed for macros, the scheduler and the phone). */
  get context(): ToolContext {
    return this.ctx;
  }

  reset() {
    this.history = [];
  }

  private systemPrompt(model: ModelInfo, req: RequestInfo = { guest: false }): string {
    const now = new Date().toLocaleString('en-IN', { dateStyle: 'full', timeStyle: 'short' });
    const memory = req.guest ? '' : this.deps.memoryContext?.().trim();
    const persona = this.deps.persona?.();
    return [
      persona ? `${persona.style}\nYour name is BlueRed; your current personality is "${persona.name}".` : '',
      req.guest ? 'IMPORTANT: the voice speaking now is NOT the owner — it is a guest. Be polite and helpful with general questions, but personal data, messages, email, files, memory and system control are unavailable. Do not reveal anything personal about the owner.' : '',
      req.fromPhone ? 'This request comes from the owner\'s phone companion app; the reply is shown on the phone.' : '',
      `You are BlueRed, a voice-first desktop assistant running on ${this.deps.userName().trim() ? `${this.deps.userName().trim()}'s` : 'the user\'s'} Windows PC.`,
      'Act, don\'t lecture: when a tool can do what the user asked, call it instead of explaining how.',
      'Replies are often spoken aloud. Keep them short (1–3 sentences) unless the user asks for detail. Use markdown only for code or lists the user needs to read.',
      'Never invent file paths, search results, phone numbers or facts — use a tool or say you don\'t know.',
      'Risky actions (sending messages, power, overwriting files) are confirmed by the app itself, so just call the tool.',
      'For music or videos, open a YouTube search URL. For quick lookups use web_search + fetch_webpage. For big research or building software, start a background job (start_research / start_coding_project) and tell the user you\'ll notify them.',
      'When the user tells you something worth keeping (a person, a phone number, a preference, a project), save it with remember. Use recall before saying you don\'t know someone.',
      `Current local time: ${now}.`,
      `You are running as ${model.label} (${PROVIDER_LABEL[model.provider]}), picked by BlueRed's router. If asked which model you are, say so.`,
      memory ? `\nWhat you remember about the user:\n${memory}` : '',
    ].filter(Boolean).join('\n');
  }

  private historyTokens(): number {
    return this.history.reduce((n, m) => n + estimateTokens(m.content) + (m.role === 'user' ? (m.images?.length ?? 0) * 1500 : 0), 0);
  }

  private trimHistory() {
    if (this.history.length <= MAX_HISTORY) return;
    let cut = this.history.length - MAX_HISTORY;
    // Never start the window on a tool result or an assistant tool call — start on a user turn.
    while (cut < this.history.length && this.history[cut].role !== 'user') cut++;
    this.history = this.history.slice(cut);
  }

  /** Try candidates in order until one answers; feeds failures back to the router. */
  private async callWithFallback(
    order: Candidate[],
    build: (m: ModelInfo) => ChatRequest,
    category: TaskCategory,
    onEvent?: (e: AgentEvent) => void,
  ): Promise<{ resp: ChatResponse; model: ModelInfo; cost: number }> {
    const errors: string[] = [];
    const deadProviders = new Set<ProviderId>();
    for (const c of order) {
      const key = this.deps.getKey(c.model.provider);
      if (!key || deadProviders.has(c.model.provider)) continue;
      try {
        const resp = await this.deps.providers[c.model.provider].chat(key, build(c.model));
        this.deps.router.reportSuccess(c.model.provider, c.model.id);
        const cost = costOf(c.model, resp.usage);
        this.deps.ledger.record({ provider: c.model.provider, model: c.model.id, category, inputTokens: resp.usage.inputTokens, outputTokens: resp.usage.outputTokens, costUsd: cost });
        return { resp, model: c.model, cost };
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err;
        if (err.kind === 'aborted') throw err;
        this.deps.router.reportFailure(c.model.id, err);
        // Credits/auth/outage hit the whole provider — don't burn time on its other models.
        if (err.kind !== 'bad_request') deadProviders.add(c.model.provider);
        errors.push(`${c.model.label}: ${err.kind} — ${err.message}`);
        onEvent?.({ type: 'fallback', from: c.model.label, error: `${err.kind}: ${err.message}` });
      }
    }
    throw new Error(errors.length ? `Every model failed:\n${errors.join('\n')}` : 'No AI provider is set up. Add at least one API key in Settings.');
  }

  /** The shared tool-calling loop. Mutates `messages` in place. */
  private async loop(o: LoopOptions): Promise<AgentReply> {
    const route = this.deps.router.route(o.cls, { needsVision: o.messages.some((m) => m.role === 'user' && m.images?.length) });
    if (!route.candidates.length) {
      const why = route.skipped.length ? [...new Set(route.skipped.map((s) => s.why))].join('; ') : 'no models configured';
      throw new Error(`No model available right now (${why}). Check Settings → API keys & budgets.`);
    }
    const specs = specsOf(o.tools);
    let order = route.candidates;
    let totalCost = 0;
    let announced = '';
    for (let step = 1; step <= o.maxSteps; step++) {
      if (o.signal?.aborted) throw new ProviderError(order[0].model.provider, 'aborted', 'Cancelled');
      const { resp, model, cost } = await this.callWithFallback(
        order,
        (m) => ({ model: m.id, system: o.system(m), messages: o.messages, tools: specs.length ? specs : undefined, signal: o.signal, maxTokens: o.cls.category === 'coding' || o.cls.category === 'research' ? 8192 : 4096 }),
        o.cls.category,
        o.onEvent,
      );
      totalCost += cost;
      if (announced !== model.id) {
        announced = model.id;
        const reason = order.find((c) => c.model.id === model.id)?.reason ?? '';
        o.onEvent?.({ type: 'route', model: model.id, label: model.label, provider: model.provider, category: o.cls.category, reason });
      }
      // Stay on the model that worked for the rest of this run.
      order = [order.find((c) => c.model.id === model.id)!, ...order.filter((c) => c.model.id !== model.id)];

      o.messages.push({ role: 'assistant', content: resp.text, toolCalls: resp.toolCalls.length ? resp.toolCalls : undefined });
      if (!resp.toolCalls.length) {
        return { text: resp.text, model: model.id, label: model.label, provider: model.provider, category: o.cls.category, costUsd: totalCost, steps: step };
      }
      for (const call of resp.toolCalls) {
        o.onEvent?.({ type: 'tool', name: call.name, args: call.args });
        const output = await this.runTool(o.tools, call.name, call.args, o.ctx);
        o.onEvent?.({ type: 'tool_done', name: call.name, preview: output.slice(0, 160) });
        o.messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: output.slice(0, MAX_TOOL_OUTPUT) });
      }
    }
    const last = order[0].model;
    return { text: 'I hit my step limit for this request. Tell me how you\'d like to continue.', model: last.id, label: last.label, provider: last.provider, category: o.cls.category, costUsd: totalCost, steps: o.maxSteps };
  }

  async ask(text: string, opts: { images?: ImagePart[]; onEvent?: (e: AgentEvent) => void; signal?: AbortSignal; voiceProfile?: number[]; fromPhone?: boolean } = {}): Promise<AgentReply & { guest: boolean }> {
    const cls = classify(text, { hasImages: !!opts.images?.length, historyTokens: this.historyTokens() });
    const guest = !this.ctx.guardian.verify(opts.voiceProfile, text).owner;
    const req: RequestInfo = { guest, voiceProfile: opts.voiceProfile, fromPhone: opts.fromPhone };
    this.ctx.request = req;
    const tools = guest ? this.allTools().filter((t) => !GUEST_BLOCKED.has(t.name)) : this.allTools();
    const snapshot = this.history.length;
    this.history.push({ role: 'user', content: text, images: opts.images });
    try {
      const reply = await this.loop({
        messages: this.history, system: (m) => this.systemPrompt(m, req), tools, cls,
        maxSteps: MAX_STEPS, signal: opts.signal, onEvent: opts.onEvent, ctx: this.ctx,
      });
      this.trimHistory();
      return { ...reply, guest };
    } catch (err) {
      this.history.length = snapshot; // leave history consistent for the next turn
      throw err;
    }
  }

  /** A stateless sub-agent run (background jobs). Has its own message list, prompt and tool set. */
  async runTask(prompt: string, opts: TaskOptions): Promise<AgentReply> {
    const cls: Classification = { ...classify(prompt), category: opts.category };
    return this.loop({
      messages: [{ role: 'user', content: prompt }],
      system: (m) => `${opts.system}\nYou are running as ${m.label}. Current local time: ${new Date().toLocaleString('en-IN')}.`,
      tools: opts.tools, cls, maxSteps: opts.maxSteps ?? 25, signal: opts.signal, onEvent: opts.onEvent, ctx: this.ctx,
    });
  }

  private async runTool(tools: Tool[], name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const tool = tools.find((t) => t.name === name);
    if (!tool) return `Unknown tool "${name}".`;
    try {
      if (tool.dangerous) {
        const msg = tool.confirmText?.(args as Record<string, any>) ?? `BlueRed wants to run "${name}" with ${JSON.stringify(args)}.\n\nAllow?`;
        if (!(await ctx.host.confirm(msg))) return 'The user declined this action.';
      }
      const out = (await tool.run(args as Record<string, any>, ctx)) || 'Done.';
      ctx.macros?.capture(name, args);
      return out;
    } catch (e: any) {
      return `Tool error: ${e?.message ?? e}`;
    }
  }

  /** Stand-alone vision call (used by look_at_screen). Routed like any other vision task. */
  async askVision(question: string, image: ImagePart, more: ImagePart[] = []): Promise<string> {
    const cls = classify(question, { hasImages: true });
    const { candidates } = this.deps.router.route(cls, { needsVision: true });
    if (!candidates.length) return 'No vision-capable model is available.';
    const { resp } = await this.callWithFallback(
      candidates,
      (m) => ({ model: m.id, system: 'Answer the question about the screenshot concisely and precisely. Quote visible text exactly when relevant.', messages: [{ role: 'user', content: question, images: [image, ...more] }], maxTokens: 1024 }),
      'vision',
    );
    return resp.text || 'I could not make out anything useful.';
  }
}
