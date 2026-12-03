import type { ProviderId, TaskCategory } from '../types.ts';

export interface Classification {
  category: TaskCategory;
  /** Rough prompt size, used for context-window filtering and cost estimates. */
  estTokens: number;
  /** Set when the user explicitly asks for a provider ("ask claude…", "use gpt"). */
  preferProvider?: ProviderId;
  /** Set when the user wants the strongest model ("think hard", "best model"). */
  wantsPremium: boolean;
  signals: string[];
}

const RULES: [TaskCategory, RegExp][] = [
  ['vision', /\b(my screen|on screen|this (image|photo|picture|screenshot)|look at|what do you see|read (the )?screen)\b/i],
  ['coding', /\b(code|coding|bug|debug|function|script|python|javascript|typescript|java|c\+\+|html|css|sql|regex|api|compile|stack ?trace|exception|refactor|repo|git|npm|react|flask|node)\b/i],
  ['research', /\b(research|compare|comparison|analy[sz]e|analysis|report|pros and cons|deep dive|investigate|summari[sz]e (this|the) (article|page|paper)|market|trend)\b/i],
  ['reasoning', /\b(why|prove|solve|calculate|equation|math|plan|strategy|step[- ]by[- ]step|logic|puzzle|optimi[sz]e|decide|should i)\b/i],
  ['creative', /\b(write|poem|story|caption|tagline|slogan|email|letter|post|blog|script for|lyrics|rewrite|rephrase|tweet|bio)\b/i],
  ['quick_action', /\b(open|launch|start|close|play|pause|resume|next|previous|skip|volume|mute|brightness|remind|reminder|timer|lock|shutdown|shut down|restart|sleep|copy|paste|clipboard|find (my|the) file|search for|google|youtube|what time|date today|battery)\b/i],
];

const PROVIDER_HINTS: [ProviderId, RegExp][] = [
  ['anthropic', /\b(use|ask|with|via|using) claude\b/i],
  ['openai', /\b(use|ask|with|via|using) (gpt|chatgpt|openai)\b/i],
  ['gemini', /\b(use|ask|with|via|using) gemini\b/i],
];

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function classify(text: string, opts: { hasImages?: boolean; historyTokens?: number } = {}): Classification {
  const signals: string[] = [];
  const estTokens = estimateTokens(text) + (opts.historyTokens ?? 0);
  let preferProvider: ProviderId | undefined;
  for (const [p, re] of PROVIDER_HINTS) if (re.test(text)) { preferProvider = p; signals.push(`asked for ${p}`); }
  const wantsPremium = /\b(think (hard|deeply|carefully)|best model|most powerful|be thorough|in depth|detailed analysis)\b/i.test(text);
  if (wantsPremium) signals.push('premium requested');

  const done = (category: TaskCategory, why: string): Classification => {
    signals.push(why);
    return { category, estTokens, preferProvider, wantsPremium, signals };
  };

  if (opts.hasImages) return done('vision', 'image attached');
  if (estTokens > 60_000) return done('long_context', `~${estTokens} tokens`);
  if (/```|\b(def|class|const|let|function|import|return)\s+\w/.test(text)) return done('coding', 'code in message');

  // Short commands are almost always actions — check those before broader categories.
  const words = text.trim().split(/\s+/).length;
  const action = RULES.find(([c]) => c === 'quick_action')![1];
  if (words <= 12 && action.test(text) && !RULES.find(([c]) => c === 'coding')![1].test(text)) return done('quick_action', 'short command');

  for (const [cat, re] of RULES) {
    const m = text.match(re);
    if (m) return done(cat, `keyword "${m[0]}"`);
  }
  return done('chat', words <= 20 ? 'short message' : 'general');
}
