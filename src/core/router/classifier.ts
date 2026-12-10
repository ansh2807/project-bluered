import type { ProviderId, TaskCategory } from '../types.ts';

export type Language = 'en' | 'hi' | 'hinglish';

export interface Classification {
  category: TaskCategory;
  /** Rough prompt size, used for context-window filtering and cost estimates. */
  estTokens: number;
  /** Set when the user explicitly asks for a provider ("ask claude…", "use gpt", "gemini se poocho"). */
  preferProvider?: ProviderId;
  /** Set when the user wants the strongest model ("think hard", "best model", "dhyan se socho"). */
  wantsPremium: boolean;
  /** Set when the user wants a quick answer ("quickly", "jaldi", "one line") — latency matters more. */
  wantsFast?: boolean;
  /** Detected language of the request. */
  language?: Language;
  /** 0–1: how clearly the winning category beat the others. */
  confidence?: number;
  /** Raw per-category scores (for debugging / the "why this model" explanation). */
  scores?: Partial<Record<TaskCategory, number>>;
  signals: string[];
}

type Rule = [RegExp, number];

const HINGLISH_ACTION = /\b(khol(o|\s*do|na)|band kar(o|\s*do)|chala(o|do)|baja(o|do)|gaana|awaaz|aawaz|volume (badha|kam)|yaad dila(na|o|\s*dena)|alarm laga(o|do)|timer laga(o|do)|screenshot (lo|le lo)|kitne baje|time kya hai)\b/i;

/**
 * Weighted keyword rules. English + Hinglish (romanised Hindi) + Devanagari.
 * Devanagari patterns avoid \b because JS word boundaries only understand ASCII letters.
 * Weights: 3 = nearly decisive, 2 = strong hint, 1 = weak hint.
 */
const RULES: Record<Exclude<TaskCategory, 'long_context' | 'chat'>, Rule[]> = {
  vision: [
    [/\b(my screen|on (the )?screen|this (image|photo|picture|screenshot|pic)|look at (this|my|the screen)|what do you see|read (the |my )?screen|screen (pe|par|mein) (kya|dekho))\b/i, 4],
    [/\b(dekh(o|kar|ke) (batao|bolo)|photo (mein|me) kya)\b/i, 3],
    [/स्क्रीन|तस्वीर|फ़ोटो में/, 3],
  ],
  coding: [
    [/\b(code|coding|debug|refactor|compile|stack ?trace|exception|traceback|segfault|unit tests?|regex|repo|pull request|git (commit|push|pull|merge|rebase)|npm|pip install|dockerfile|api endpoint)\b/i, 3],
    [/\b(python|javascript|typescript|java|c\+\+|c#|golang|rust|kotlin|swift|html|css|sql|react|flask|django|node(\.js)?|bash script|powershell script)\b/i, 2],
    [/\b(bug|function|script|variable|syntax|api|json|error in my|null pointer|keyerror|typeerror)\b/i, 1.5],
    [/\b(code likh(o|do)|bug (theek|fix) kar(o|do))\b/i, 3],
  ],
  research: [
    [/\b(research|deep dive|investigate|market (size|analysis|research)|literature review|pros and cons|comparison|competitor)\b/i, 3],
    [/\b(compare|analy[sz]e|analysis|report on|trends?|statistics|which is better|vs\.?|versus)\b/i, 2],
    [/\b(tulna|research kar(o|ke)|vishleshan|jaankari (do|chahiye)|kaun(sa)? (behtar|better) hai)\b/i, 3],
    [/तुलना|शोध|विश्लेषण|कौन सा बेहतर/, 3],
  ],
  reasoning: [
    [/\b(prove|solve|calculate|equation|derivative|integral|probability|puzzle|riddle|optimi[sz]e|step[- ]by[- ]step|logic(al)?|math(s|ematics)?)\b/i, 3],
    [/\b(why|plan|strategy|decide|should i|trade-?offs?|estimate|how many|how much (will|would|does))\b/i, 1.5],
    [/\b(kyun|kyon|hisaab|hisab|calculate kar(o|ke)|plan bana(o|do)|kya karna chahiye|sochke batao|samjha(o|ke) kyun)\b/i, 2.5],
    [/क्यों|हिसाब|योजना|गणना|हल करो/, 2.5],
    [/\d+\s*[-+*/^×÷%]\s*\d+/, 2],
  ],
  creative: [
    [/\b(poem|story|lyrics|caption|tagline|slogan|jingle|haiku|limerick|blog post|tweet|instagram post|linkedin post|cover letter|speech|toast|bio)\b/i, 3],
    [/\b(write|draft|compose|rewrite|rephrase|reword|email|letter|make it (sound|more))\b/i, 2],
    [/\b(likh(o|do|na)|kavita|kahani|shayari|message bana(o|do)|caption do)\b/i, 3],
    [/लिखो|कविता|कहानी|शायरी|पत्र/, 3],
  ],
  translation: [
    [/\b(translate|translation|translator|how do (you|i) say|what('s| is) .{1,30} in (hindi|english|tamil|telugu|marathi|bengali|gujarati|punjabi|kannada|malayalam|urdu|french|spanish|german|japanese))\b/i, 4],
    [/\b(in|into|to) (hindi|english|tamil|telugu|marathi|bengali|gujarati|punjabi|kannada|malayalam|urdu|french|spanish|german|japanese|chinese|arabic)\b/i, 1],
    [/\b(anuvad|anuvaad|translate kar(o|do)|(hindi|english|angrezi) (mein|me) (bolo|batao|likho|kya kehte)|iska (matlab|meaning)|ka (matlab|meaning) kya)\b/i, 4],
    [/अनुवाद|हिंदी में|अंग्रेज़ी में|अंग्रेजी में|का मतलब/, 4],
  ],
  summarize: [
    [/\b(summari[sz]e|summary|tl;?dr|gist|key (points|takeaways)|in a nutshell|condense|recap|boil (it|this) down)\b/i, 3.5],
    [/\b(short(ly)? (mein|me) (batao|bolo|samjhao)|saar|saransh|sankshep|mukhya baatein)\b/i, 3.5],
    [/सारांश|संक्षेप|मुख्य बातें/, 3.5],
  ],
  quick_action: [
    [/\b(open|launch|start|close|quit|play|pause|resume|skip|next song|previous|volume|mute|unmute|brightness|remind( me)?|reminder|alarm|timer|lock|shutdown|shut down|restart|reboot|sleep|copy|paste|clipboard|screenshot|find (my|the) file|search for|google|youtube|what time|date today|battery|wifi|bluetooth|turn (on|off)|set (a|an|the)? ?(timer|alarm|reminder))\b/i, 2.5],
    [/\b(send (a |an )?(whatsapp|message|text|sms|email|mail)|whatsapp|read my (email|mail|messages)|check my (email|mail|inbox|calendar|messages)|call (mom|dad|my \w+))\b/i, 3],
    [HINGLISH_ACTION, 3],
    [/खोल(?:ो|\s+दो)|बंद कर(?:ो|\s+दो)|चलाओ|बजाओ|आवाज़|आवाज|याद दिला|अलार्म|कितने बजे/, 3],
  ],
};

/** Order used to break ties — more specific needs first. */
const PRIORITY: TaskCategory[] = ['vision', 'coding', 'translation', 'summarize', 'research', 'reasoning', 'creative', 'quick_action', 'chat'];

/** Text that looks like source code rather than prose about code. */
const CODE_SHAPE = /```|\b(def|function|fn|func)\s+\w+\s*\(|\bclass\s+[A-Z]\w*\s*[:({]|\b(const|let|var)\s+\w+\s*=|^\s*(import|from)\s+[\w{*@.]+|=>|;\s*$|\w+\([^)]*\)\s*\{/m;

const QUESTION = /^(how|why|what|when|where|who|which|should|is|are|does|can you explain)\b/i;

const PROVIDER_HINTS: [ProviderId, RegExp][] = [
  ['anthropic', /\b((use|ask|with|via|using) claude|claude se (poocho|pucho|karwao|batao))\b/i],
  ['openai', /\b((use|ask|with|via|using) (gpt|chatgpt|openai)|(gpt|chatgpt) se (poocho|pucho|karwao|batao))\b/i],
  ['gemini', /\b((use|ask|with|via|using) gemini|gemini se (poocho|pucho|karwao|batao))\b/i],
];

const PREMIUM = /\b(think (hard|deeply|carefully)|best model|most powerful|be thorough|in depth|in-depth|detailed analysis|dhyan se soch(o|na)|achhe se soch(o|na)|gehraai se)\b|ध्यान से सोचो/i;
const FAST = /\b(quick(ly)?|fast|asap|right now|in one line|one[- ]liner|briefly|short answer|jaldi|fatafat|turant|ek line (mein|me))\b|जल्दी|तुरंत/i;

/** Common romanised-Hindi function words; two or more distinct hits ⇒ Hinglish. */
const HINGLISH_WORDS = new Set(['hai', 'hain', 'kya', 'karo', 'kar', 'mein', 'nahi', 'nahin', 'mujhe', 'mera', 'meri', 'kaise', 'kaisa', 'kyun', 'kyon', 'bhai', 'yaar', 'batao', 'bata', 'acha', 'accha', 'theek', 'thik', 'aur', 'abhi', 'kab', 'kahan', 'kitna', 'kitne', 'chahiye', 'wala', 'wali', 'hoga', 'tha', 'thi', 'ko', 'ka', 'ki', 'ke', 'se', 'bhi', 'kuch', 'sab', 'apna', 'do', 'lo', 'bolo', 'liye', 'ek', 'raha', 'rahi', 'gaya', 'karna', 'aap', 'tum', 'yeh', 'ye', 'kyu', 'kholo', 'bajao', 'chalao', 'likho']);
/** Words that are also ordinary English and shouldn't count on their own. */
const AMBIGUOUS = new Set(['do', 'ko', 'ka', 'ki', 'ke', 'se', 'lo', 'tha', 'kar']);

export function detectLanguage(text: string): Language {
  if (/[ऀ-ॿ]/.test(text)) return 'hi';
  if (HINGLISH_ACTION.test(text)) return 'hinglish';
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  const hits = new Set(words.filter((w) => HINGLISH_WORDS.has(w)));
  const strong = [...hits].filter((w) => !AMBIGUOUS.has(w)).length;
  return strong >= 2 || (strong >= 1 && hits.size >= 3) ? 'hinglish' : 'en';
}

/** ~4 chars/token for Latin text; Devanagari tokenises far less efficiently (~1.5 chars/token). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const devanagari = (text.match(/[ऀ-ॿ]/g) ?? []).length;
  return Math.ceil((text.length - devanagari) / 4 + devanagari / 1.5);
}

export function classify(text: string, opts: { hasImages?: boolean; historyTokens?: number } = {}): Classification {
  const signals: string[] = [];
  const estTokens = estimateTokens(text) + (opts.historyTokens ?? 0);
  const language = detectLanguage(text);
  if (language !== 'en') signals.push(language === 'hi' ? 'Hindi' : 'Hinglish');
  let preferProvider: ProviderId | undefined;
  for (const [p, re] of PROVIDER_HINTS) if (re.test(text)) { preferProvider = p; signals.push(`asked for ${p}`); }
  const wantsPremium = PREMIUM.test(text);
  if (wantsPremium) signals.push('premium requested');
  const wantsFast = FAST.test(text) && !wantsPremium;
  if (wantsFast) signals.push('speed requested');

  const base = { estTokens, preferProvider, wantsPremium, wantsFast, language };
  const done = (category: TaskCategory, why: string, confidence: number, scores?: Partial<Record<TaskCategory, number>>): Classification => {
    signals.push(why);
    return { ...base, category, confidence, scores, signals };
  };

  if (opts.hasImages) return done('vision', 'image attached', 1);
  if (estTokens > 60_000) return done('long_context', `~${estTokens} tokens`, 1);

  const scores: Partial<Record<TaskCategory, number>> = {};
  const hits: Partial<Record<TaskCategory, string>> = {};
  const hitAt: Partial<Record<TaskCategory, number>> = {};
  for (const [cat, rules] of Object.entries(RULES) as [TaskCategory, Rule[]][]) {
    for (const [re, w] of rules) {
      const m = text.match(re);
      if (m) {
        scores[cat] = (scores[cat] ?? 0) + w;
        if (hits[cat] === undefined) { hits[cat] = m[0].trim(); hitAt[cat] = m.index ?? 0; }
      }
    }
  }

  // Structural heuristics.
  if (CODE_SHAPE.test(text)) {
    scores.coding = (scores.coding ?? 0) + 5;
    hits.coding ??= 'code in message';
  }
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  // Short commands are almost always actions — a verb-first imperative is a strong signal.
  // English puts the verb first ("open chrome"); Hindi puts it last ("chrome kholo").
  // "how do I start a business" is a question, not a command.
  if (scores.quick_action && QUESTION.test(text) && (hitAt.quick_action ?? 0) > 0) scores.quick_action -= 1.5;
  else if (scores.quick_action && words <= 12 && (words <= 4 || (hitAt.quick_action ?? 99) < 20 || language !== 'en')) scores.quick_action += 2;
  if (words > 80 && !scores.summarize && /\b(this|above|below|following)\b/i.test(text)) {
    // A big pasted text with a request about "this" is usually summarise/analyse.
    scores.summarize = (scores.summarize ?? 0) + 1;
  }
  // Coding words beat a short-command reading ("open the python file and fix the bug").
  if (scores.coding && scores.quick_action && scores.coding >= 3) scores.quick_action -= 2;

  let best: TaskCategory = 'chat';
  let bestScore = 0;
  for (const cat of PRIORITY) {
    const s = scores[cat] ?? 0;
    if (s > bestScore) { best = cat; bestScore = s; }
  }
  if (bestScore < 1.5) return done('chat', words <= 20 ? 'short message' : 'general', bestScore ? 0.4 : 0.6, scores);
  const total = Object.values(scores).reduce((a, b) => a + Math.max(0, b ?? 0), 0);
  const confidence = Math.round((bestScore / Math.max(total, 1)) * 100) / 100;
  const why = hits[best] === 'code in message' ? 'code in message' : best === 'quick_action' && words <= 12 ? `short command "${hits[best]}"` : `keyword "${hits[best]}"`;
  return done(best, why, confidence, scores);
}

/** One-line, human-readable summary of a classification (shown in the HUD's "why this model"). */
export function describeClassification(c: Classification): string {
  const bits = [`${c.category.replace('_', ' ')}`];
  if (c.confidence !== undefined && c.confidence < 0.6) bits.push('low confidence');
  bits.push(...c.signals.filter((s) => s !== 'premium requested' && s !== 'speed requested'));
  if (c.wantsPremium) bits.push('you asked for depth');
  if (c.wantsFast) bits.push('you asked for speed');
  return bits.join(', ');
}
