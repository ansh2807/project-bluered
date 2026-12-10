import { cacheSavingsOf, costOf, type BudgetLedger } from './router/budget.ts';
import { classify, estimateTokens, type Classification } from './router/classifier.ts';
import type { Candidate, Router } from './router/router.ts';
import { GUEST_BLOCKED } from './guardian.ts';
import type { Persona } from './personas.ts';
import type { RequestInfo, Tool, ToolContext } from './tools/types.ts';
import {
  PROVIDER_LABEL, ProviderError, friendlyError,
  type ChatProvider, type ChatRequest, type ChatResponse, type Effort, type ImagePart, type Message, type ModelInfo, type ProviderId, type TaskCategory, type ToolSpec, type Usage,
} from './types.ts';

export type AgentEvent =
  | { type: 'route'; model: string; label: string; provider: ProviderId; category: TaskCategory; reason: string; explanation?: string }
  | { type: 'fallback'; from: string; error: string }
  /** Text already streamed via onDelta came from a model that then failed — the UI should clear it. */
  | { type: 'stream_reset'; from: string }
  | { type: 'tool'; name: string; args: Record<string, unknown> }
  | { type: 'tool_done'; name: string; preview: string }
  /** Older turns were folded into a summary to keep the context (and cost) small. */
  | { type: 'compacted'; removedMessages: number };

export interface AgentReply {
  text: string;
  model: string;
  label: string;
  provider: ProviderId;
  category: TaskCategory;
  costUsd: number;
  steps: number;
  /** Why the router picked this model, in plain English. */
  explanation?: string;
  /** Token totals for the whole run (all steps). */
  usage?: Usage;
  /** What prompt caching saved on this run. */
  cacheSavingsUsd?: number;
}

/** Thrown when no provider could answer. `reasons` keeps the individual provider errors. */
export class AgentError extends Error {
  constructor(message: string, public reasons: ProviderError[] = []) {
    super(message);
    this.name = 'AgentError';
  }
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
  memoryContext?(query?: string): string;
  /** Called after each successful owner turn so stated facts are remembered. */
  learn?(userText: string): void;
  /** History size (estimated tokens) above which older turns are summarised. Default 16k. */
  historyTokenBudget?: number;
  now?(): Date;
}

export interface TaskOptions {
  system: string;
  tools: Tool[];
  category: TaskCategory;
  maxSteps?: number;
  signal?: AbortSignal;
  onEvent?: (e: AgentEvent) => void;
  onDelta?: (text: string) => void;
}

export interface AskOptions {
  images?: ImagePart[];
  onEvent?: (e: AgentEvent) => void;
  /** Receive the reply text as it streams. Optional — without it, providers use plain requests. */
  onDelta?: (text: string) => void;
  signal?: AbortSignal;
  voiceProfile?: number[];
  fromPhone?: boolean;
}

interface LoopOptions {
  messages: Message[];
  system: (m: ModelInfo) => string;
  volatile?: () => string;
  tools: Tool[];
  cls: Classification;
  maxSteps: number;
  signal?: AbortSignal;
  onEvent?: (e: AgentEvent) => void;
  onDelta?: (text: string) => void;
  ctx: ToolContext;
  cacheKey: string;
}

interface CallResult { resp: ChatResponse; model: ModelInfo; cost: number; savings: number }

const MAX_STEPS = 10;
/** Hard cap on stored messages, whatever their size. */
const MAX_HISTORY = 40;
const MAX_TOOL_OUTPUT = 12_000;
/** Tool output kept for turns before the latest one — the model already acted on it. */
const OLD_TOOL_OUTPUT = 1_500;
/** Always keep at least this many recent user turns verbatim. */
const KEEP_TURNS = 4;
const DEFAULT_HISTORY_BUDGET = 16_000;
const MAX_SUMMARY_CHARS = 2_400;
const IMAGE_TOKENS = 1500;

/** Providers that fail like this are down for every model they serve. */
const PROVIDER_WIDE = new Set(['auth', 'credits', 'rate_limit', 'server', 'network']);

const specsOf = (tools: Tool[]): ToolSpec[] => tools.map(({ name, description, parameters }) => ({ name, description, parameters }));

/** Light tasks don't need deep thinking: it only adds latency and cost. */
function effortFor(cls: Classification): Effort | undefined {
  if (cls.wantsPremium) return 'high';
  if (cls.category === 'quick_action' || cls.category === 'chat' || cls.category === 'translation') return 'low';
  return undefined;
}

const maxTokensFor = (c: TaskCategory) => (c === 'coding' || c === 'research' || c === 'long_context' ? 16_000 : 8_192);
const timeoutFor = (c: TaskCategory) => (c === 'quick_action' || c === 'chat' || c === 'translation' ? 60_000 : 180_000);

const addUsage = (a: Usage, b: Usage): Usage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cachedInputTokens: (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0),
  cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0),
});

export function messageTokens(m: Message): number {
  if (m.role === 'user') return estimateTokens(m.content) + (m.images?.length ?? 0) * IMAGE_TOKENS;
  if (m.role === 'assistant') return estimateTokens(m.content) + (m.toolCalls ?? []).reduce((n, c) => n + estimateTokens(JSON.stringify(c.args)) + 10, 0);
  return estimateTokens(m.content);
}

/** Cheap, no-LLM summary used when no model is available to summarise. */
export function extractiveSummary(messages: Message[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === 'user') lines.push(`- User: ${m.content.replace(/\s+/g, ' ').slice(0, 160)}`);
    else if (m.role === 'assistant' && m.content) lines.push(`  BlueRed: ${m.content.replace(/\s+/g, ' ').slice(0, 120)}`);
    else if (m.role === 'assistant' && m.toolCalls?.length) lines.push(`  (used ${m.toolCalls.map((c) => c.name).join(', ')})`);
  }
  return lines.join('\n');
}

export class Agent {
  private history: Message[] = [];
  private lastUserText = '';
  /** Rolling summary of turns that were trimmed out of `history`. */
  private summary = '';
  private compacting: Promise<void> | null = null;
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

  /** Summary of earlier, trimmed conversation (empty when nothing has been trimmed yet). */
  get conversationSummary(): string {
    return this.summary;
  }

  reset() {
    this.history = [];
    this.summary = '';
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /**
   * The stable part of the system prompt. Everything here changes rarely (persona, memory, date), so the
   * providers can cache it together with the tool definitions. The clock lives in volatileContext().
   */
  private systemPrompt(model: ModelInfo, req: RequestInfo = { guest: false }): string {
    const today = this.now().toLocaleDateString('en-IN', { dateStyle: 'full' });
    const memory = req.guest ? '' : this.deps.memoryContext?.(this.lastUserText).trim();
    const persona = this.deps.persona?.();
    return [
      persona ? `${persona.style}\nYour name is BlueRed; your current personality is "${persona.name}".` : '',
      req.guest ? 'IMPORTANT: the voice speaking now is NOT the owner — it is a guest. Be polite and helpful with general questions, but personal data, messages, email, files, memory and system control are unavailable. Do not reveal anything personal about the owner.' : '',
      req.fromPhone ? 'This request comes from the owner\'s phone companion app; the reply is shown on the phone.' : '',
      `You are BlueRed, a voice-first desktop assistant running on ${this.deps.userName().trim() ? `${this.deps.userName().trim()}'s` : 'the user\'s'} Windows PC.`,
      'Act, don\'t lecture: when a tool can do what the user asked, call it instead of explaining how.',
      'Replies are often spoken aloud. Keep them short (1–3 sentences) unless the user asks for detail. Use markdown only for code or lists the user needs to read.',
      'Reply in the language the user used: if they speak Hindi or Hinglish, answer in natural Hinglish (or Devanagari if they wrote in it).',
      'Never invent file paths, search results, phone numbers or facts — use a tool or say you don\'t know.',
      'Risky actions (sending messages, power, overwriting files) are confirmed by the app itself, so just call the tool.',
      'For music or videos, open a YouTube search URL. For quick lookups use web_search + fetch_webpage. For big research or building software, start a background job (start_research / start_coding_project) and tell the user you\'ll notify them.',
      'When the user tells you something worth keeping (a person, a phone number, a preference, a project), save it with remember. Use recall before saying you don\'t know someone.',
      `Today is ${today}. The exact current time is given at the end of the conversation.`,
      `You are running as ${model.label} (${PROVIDER_LABEL[model.provider]}), picked by BlueRed's router. If asked which model you are, say so.`,
      memory ? `\nWhat you remember about the user:\n${memory}` : '',
      this.summary ? `\nSummary of the earlier part of this conversation (older messages were condensed):\n${this.summary}` : '',
    ].filter(Boolean).join('\n');
  }

  private volatileContext(): string {
    return `[Context: current local time is ${this.now().toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}.]`;
  }

  private historyTokens(): number {
    return this.history.reduce((n, m) => n + messageTokens(m), 0) + estimateTokens(this.summary);
  }

  /** Index of the first message of each user turn. */
  private turnStarts(): number[] {
    const starts: number[] = [];
    this.history.forEach((m, i) => { if (m.role === 'user') starts.push(i); });
    return starts;
  }

  /**
   * Cheap per-turn hygiene: shrink tool output and drop images from turns the model has already handled,
   * and enforce the hard message cap. Returns the messages that were cut (to be summarised).
   */
  private trimHistory(): Message[] {
    const starts = this.turnStarts();
    const lastTurn = starts[starts.length - 1] ?? 0;
    const keepImagesFrom = starts[Math.max(0, starts.length - 2)] ?? 0;
    for (let i = 0; i < this.history.length; i++) {
      const m = this.history[i];
      if (m.role === 'tool' && i < lastTurn && m.content.length > OLD_TOOL_OUTPUT) {
        this.history[i] = { ...m, content: `${m.content.slice(0, OLD_TOOL_OUTPUT)}\n…[older tool output trimmed]` };
      } else if (m.role === 'user' && i < keepImagesFrom && m.images?.length) {
        this.history[i] = { role: 'user', content: `${m.content}\n[${m.images.length} image(s) were attached here]` };
      }
    }
    if (this.history.length <= MAX_HISTORY) return [];
    let cut = this.history.length - MAX_HISTORY;
    // Never start the window on a tool result or an assistant tool call — start on a user turn.
    while (cut < this.history.length && this.history[cut].role !== 'user') cut++;
    return this.history.splice(0, cut);
  }

  /** Messages to fold into the summary because the history is over its token budget. */
  private overBudget(): Message[] {
    const budget = this.deps.historyTokenBudget ?? DEFAULT_HISTORY_BUDGET;
    if (this.historyTokens() <= budget) return [];
    const starts = this.turnStarts();
    if (starts.length <= KEEP_TURNS) return [];
    // Remove the oldest turns until under budget, but always keep the last KEEP_TURNS.
    let cutTurn = 1;
    const tokensFrom = (i: number) => this.history.slice(i).reduce((n, m) => n + messageTokens(m), 0);
    while (cutTurn < starts.length - KEEP_TURNS && tokensFrom(starts[cutTurn]) > budget * 0.6) cutTurn++;
    return this.history.splice(0, starts[cutTurn]);
  }

  /** Fold removed messages into the rolling summary, using the cheapest available model. */
  private async summarise(removed: Message[], onEvent?: (e: AgentEvent) => void): Promise<void> {
    if (!removed.length) return;
    onEvent?.({ type: 'compacted', removedMessages: removed.length });
    const transcript = extractiveSummary(removed);
    let next = '';
    try {
      const cls: Classification = { category: 'summarize', estTokens: estimateTokens(transcript) + estimateTokens(this.summary), wantsPremium: false, signals: ['history compaction'] };
      const { candidates } = this.deps.router.route(cls);
      const cheapest = [...candidates].sort((a, b) => a.estCostUsd - b.estCostUsd).slice(0, 3);
      if (cheapest.length) {
        const prompt = `${this.summary ? `Existing summary:\n${this.summary}\n\n` : ''}New conversation excerpt:\n${transcript}\n\nWrite an updated summary (max 12 short bullet points) of facts, decisions, names, numbers and open tasks the assistant must remember. No preamble.`;
        const { resp } = await this.callWithFallback(
          cheapest,
          (m) => ({ model: m.id, system: 'You condense chat history for an assistant\'s memory. Be factual and brief.', messages: [{ role: 'user', content: prompt }], maxTokens: 600, effort: 'low', timeoutMs: 30_000 }),
          'summary',
        );
        next = resp.text.trim();
      }
    } catch {
      // fall through to the extractive summary
    }
    if (!next) next = [this.summary, transcript].filter(Boolean).join('\n');
    this.summary = next.length > MAX_SUMMARY_CHARS ? `…${next.slice(-MAX_SUMMARY_CHARS)}` : next;
  }

  /** Try candidates in order until one answers; feeds failures (and latency) back to the router. */
  private async callWithFallback(
    order: Candidate[],
    build: (m: ModelInfo) => ChatRequest,
    category: TaskCategory | 'summary',
    onEvent?: (e: AgentEvent) => void,
  ): Promise<CallResult> {
    const errors: ProviderError[] = [];
    const labels: string[] = [];
    const deadProviders = new Set<ProviderId>();
    for (const c of order) {
      const key = this.deps.getKey(c.model.provider);
      if (!key || deadProviders.has(c.model.provider)) continue;
      const req = build(c.model);
      let streamed = false;
      if (req.onDelta) {
        const sink = req.onDelta;
        req.onDelta = (t) => { streamed = true; sink(t); };
      }
      const started = Date.now();
      try {
        const resp = await this.deps.providers[c.model.provider].chat(key, req);
        this.deps.router.reportSuccess(c.model.provider, c.model.id, { latencyMs: Date.now() - started, outputTokens: resp.usage.outputTokens });
        const cost = costOf(c.model, resp.usage);
        const savings = cacheSavingsOf(c.model, resp.usage);
        this.deps.ledger.record({
          provider: c.model.provider, model: c.model.id, category,
          inputTokens: resp.usage.inputTokens, outputTokens: resp.usage.outputTokens, costUsd: cost,
          cachedInputTokens: resp.usage.cachedInputTokens || undefined, cacheWriteTokens: resp.usage.cacheWriteTokens || undefined,
        }, savings);
        return { resp, model: c.model, cost, savings };
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err;
        if (err.kind === 'aborted') throw err;
        this.deps.router.reportFailure(c.model.id, err);
        // Credits/auth/outage hit the whole provider — don't burn time on its other models.
        if (PROVIDER_WIDE.has(err.kind)) deadProviders.add(c.model.provider);
        errors.push(err);
        labels.push(`${c.model.label}: ${err.kind} — ${err.message}`);
        if (streamed) onEvent?.({ type: 'stream_reset', from: c.model.label });
        onEvent?.({ type: 'fallback', from: c.model.label, error: `${err.kind}: ${err.message}` });
      }
    }
    if (!errors.length) throw new AgentError('No AI provider is set up. Add at least one API key in Settings.');
    throw new AgentError(summariseFailures(errors, labels), errors);
  }

  /** The shared tool-calling loop. Mutates `messages` in place. */
  private async loop(o: LoopOptions): Promise<AgentReply> {
    const route = this.deps.router.route(o.cls, { needsVision: o.messages.some((m) => m.role === 'user' && m.images?.length) });
    if (!route.candidates.length) {
      const why = route.skipped.length ? [...new Set(route.skipped.map((s) => s.why))].join('; ') : 'no models configured';
      throw new AgentError(`No model available right now (${why}). Check Settings → API keys & budgets.`);
    }
    const specs = specsOf(o.tools);
    let order = route.candidates;
    let totalCost = 0;
    let totalSavings = 0;
    let usage: Usage = { inputTokens: 0, outputTokens: 0 };
    let announced = '';
    const effort = effortFor(o.cls);
    for (let step = 1; step <= o.maxSteps; step++) {
      if (o.signal?.aborted) throw new ProviderError(order[0].model.provider, 'aborted', 'Cancelled');
      const { resp, model, cost, savings } = await this.callWithFallback(
        order,
        (m) => ({
          model: m.id, system: o.system(m), systemVolatile: o.volatile?.(), messages: o.messages,
          tools: specs.length ? specs : undefined, signal: o.signal, maxTokens: maxTokensFor(o.cls.category),
          onDelta: o.onDelta, effort, timeoutMs: timeoutFor(o.cls.category), cacheKey: o.cacheKey,
        }),
        o.cls.category,
        o.onEvent,
      );
      totalCost += cost;
      totalSavings += savings;
      usage = addUsage(usage, resp.usage);
      if (announced !== model.id) {
        const first = !announced;
        announced = model.id;
        const reason = order.find((c) => c.model.id === model.id)?.reason ?? '';
        const explanation = first && model.id === route.candidates[0]?.model.id
          ? route.explanation
          : `${model.label} took over after ${first ? 'the first choice' : 'the previous model'} failed.`;
        o.onEvent?.({ type: 'route', model: model.id, label: model.label, provider: model.provider, category: o.cls.category, reason, explanation });
      }
      // Stay on the model that worked for the rest of this run.
      order = [order.find((c) => c.model.id === model.id)!, ...order.filter((c) => c.model.id !== model.id)];

      o.messages.push({ role: 'assistant', content: resp.text, toolCalls: resp.toolCalls.length ? resp.toolCalls : undefined, ...(resp.meta ? { meta: resp.meta } : {}) });
      const base = { model: model.id, label: model.label, provider: model.provider, category: o.cls.category, costUsd: totalCost, explanation: route.explanation, usage, cacheSavingsUsd: totalSavings };
      if (!resp.toolCalls.length) {
        const text = resp.text || (resp.stopReason === 'max_tokens' ? 'My answer ran too long and was cut off. Ask me for a shorter version?' : resp.text);
        return { ...base, text, steps: step };
      }
      for (const call of resp.toolCalls) {
        o.onEvent?.({ type: 'tool', name: call.name, args: call.args });
        const output = await this.runTool(o.tools, call.name, call.args, o.ctx);
        o.onEvent?.({ type: 'tool_done', name: call.name, preview: output.slice(0, 160) });
        o.messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: output.slice(0, MAX_TOOL_OUTPUT) });
      }
    }
    const last = order[0].model;
    return { text: 'I hit my step limit for this request. Tell me how you\'d like to continue.', model: last.id, label: last.label, provider: last.provider, category: o.cls.category, costUsd: totalCost, steps: o.maxSteps, explanation: route.explanation, usage, cacheSavingsUsd: totalSavings };
  }

  async ask(text: string, opts: AskOptions = {}): Promise<AgentReply & { guest: boolean }> {
    if (this.compacting) await this.compacting;
    const cls = classify(text, { hasImages: !!opts.images?.length, historyTokens: this.historyTokens() });
    const guest = !this.ctx.guardian.verify(opts.voiceProfile, text).owner;
    const req: RequestInfo = { guest, voiceProfile: opts.voiceProfile, fromPhone: opts.fromPhone };
    this.ctx.request = req;
    const tools = guest ? this.allTools().filter((t) => !GUEST_BLOCKED.has(t.name)) : this.allTools();
    this.lastUserText = text;
    const snapshot = this.history.length;
    this.history.push({ role: 'user', content: text, images: opts.images });
    try {
      const reply = await this.loop({
        messages: this.history, system: (m) => this.systemPrompt(m, req), volatile: () => this.volatileContext(), tools, cls,
        maxSteps: MAX_STEPS, signal: opts.signal, onEvent: opts.onEvent, onDelta: opts.onDelta, ctx: this.ctx, cacheKey: 'bluered-chat',
      });
      const removed = [...this.trimHistory(), ...this.overBudget()];
      if (removed.length) {
        // Summarise in the background; the next ask() waits for it so history stays consistent.
        this.compacting = this.summarise(removed, opts.onEvent).finally(() => { this.compacting = null; });
      }
      if (!guest) { try { this.deps.learn?.(text); } catch { /* never fail a reply over memory */ } }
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
      system: (m) => `${opts.system}\nYou are running as ${m.label}. Today is ${this.now().toLocaleDateString('en-IN', { dateStyle: 'full' })}.`,
      volatile: () => this.volatileContext(),
      tools: opts.tools, cls, maxSteps: opts.maxSteps ?? 25, signal: opts.signal, onEvent: opts.onEvent, onDelta: opts.onDelta, ctx: this.ctx,
      cacheKey: 'bluered-task',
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
      (m) => ({ model: m.id, system: 'Answer the question about the screenshot concisely and precisely. Quote visible text exactly when relevant.', messages: [{ role: 'user', content: question, images: [image, ...more] }], maxTokens: 2048, timeoutMs: 90_000 }),
      'vision',
    );
    return resp.text || 'I could not make out anything useful.';
  }
}

/** One message the user can act on: offline? bad keys? out of credit? */
export function summariseFailures(errors: ProviderError[], details: string[] = []): string {
  const kinds = new Set(errors.map((e) => e.kind));
  let headline: string;
  if (kinds.size === 1 && kinds.has('network')) headline = 'You seem to be offline — I couldn\'t reach any AI provider. Check your internet connection.';
  else if ([...kinds].every((k) => k === 'auth' || k === 'credits')) headline = 'None of your AI accounts can be used right now (invalid keys or no credit left). Check Settings → API keys & budgets.';
  else if ([...kinds].every((k) => k === 'rate_limit' || k === 'server' || k === 'timeout')) headline = 'The AI providers are busy or slow right now. Please try again in a minute.';
  else headline = 'I couldn\'t get an answer from any AI provider.';
  const seen = new Set<string>();
  const lines = errors.map(friendlyError).filter((l) => (seen.has(l) ? false : (seen.add(l), true)));
  return `Every model failed: ${headline}\n${lines.join('\n')}${details.length ? `\n\nDetails:\n${details.join('\n')}` : ''}`;
}
