import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { DEFAULT_MODELS } from '../core/router/catalog.ts';
import { mailDefaults, type MailConfig } from './mail.ts';
import type { ProviderSettings, RouterConfig, RoutingMode } from '../core/router/router.ts';
import { PROVIDERS, type ModelInfo, type ProviderId } from '../core/types.ts';

interface StoredProvider { key?: string; monthlyBudgetUsd: number; freeTier: boolean }

export interface StoredSettings {
  userName: string;
  routingMode: RoutingMode;
  voiceReplies: boolean;
  pinnedModel?: string;
  wakeWord: boolean;
  startWithWindows: boolean;
  email?: { address: string; password?: string; imapHost: string; imapPort: number; smtpHost: string; smtpPort: number };
  persona: string;
  phoneEnabled: boolean;
  youtube?: { clientId: string; clientSecret?: string; refreshToken?: string };
  /** Small free-form preferences tools can read/write (city, etc.). */
  prefs: Record<string, string>;
  providers: Record<ProviderId, StoredProvider>;
  /** Overrides the built-in catalog when present (edited in Settings → Models). */
  models?: ModelInfo[];
}

/** What the renderer is allowed to see — never the raw keys. */
export interface PublicSettings extends Omit<StoredSettings, 'providers' | 'models' | 'email' | 'youtube'> {
  youtube: { clientId: string; hasSecret: boolean; linked: boolean } | null;
  email: { address: string; hasPassword: boolean; imapHost: string; smtpHost: string } | null;
  providers: Record<ProviderId, { hasKey: boolean; keyHint: string; fromEnv: boolean; monthlyBudgetUsd: number; freeTier: boolean }>;
  models: ModelInfo[];
}

export interface SettingsPatch {
  userName?: string;
  routingMode?: RoutingMode;
  voiceReplies?: boolean;
  pinnedModel?: string | null;
  wakeWord?: boolean;
  startWithWindows?: boolean;
  email?: { address?: string; password?: string; imapHost?: string; smtpHost?: string } | null;
  persona?: string;
  phoneEnabled?: boolean;
  youtube?: { clientId?: string; clientSecret?: string; unlink?: boolean } | null;
  prefs?: Record<string, string>;
  providers?: Partial<Record<ProviderId, { key?: string; monthlyBudgetUsd?: number; freeTier?: boolean }>>;
  models?: ModelInfo[] | null;
}

const ENV_KEYS: Record<ProviderId, string> = { openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY', anthropic: 'ANTHROPIC_API_KEY' };

const defaults = (): StoredSettings => ({
  userName: '',
  routingMode: 'balanced',
  voiceReplies: true,
  wakeWord: false,
  startWithWindows: true,
  persona: 'blue',
  phoneEnabled: false,
  prefs: {},
  providers: {
    openai: { monthlyBudgetUsd: 5, freeTier: false },
    gemini: { monthlyBudgetUsd: 5, freeTier: false },
    anthropic: { monthlyBudgetUsd: 5, freeTier: false },
  },
});

/** Minimal .env reader so keys can live next to the app during development. */
export function loadDotEnv(file: string) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && m[2] && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

export class SettingsStore {
  private data: StoredSettings;
  private file: string;

  constructor(dir: string) {
    this.file = path.join(dir, 'settings.json');
    this.data = defaults();
    let text: string | null = null;
    try { text = fs.readFileSync(this.file, 'utf8'); } catch { /* first run */ }
    if (text !== null) {
      try {
        const raw = JSON.parse(text);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
        this.data = { ...this.data, ...raw, providers: { ...this.data.providers, ...(raw.providers ?? {}) } };
      } catch {
        // Keep the damaged file instead of silently overwriting the user's keys on the next save.
        try { fs.copyFileSync(this.file, `${this.file}.corrupt-${Date.now()}`); } catch { /* best effort */ }
      }
    }
    this.migrateSecrets();
  }

  /** Secrets saved as raw: (encryption was unavailable then) are re-saved encrypted once it is available. */
  private migrateSecrets() {
    try {
      if (!safeStorage?.isEncryptionAvailable()) return;
    } catch { return; }
    let changed = false;
    const fix = (v: string | undefined) => {
      if (!v?.startsWith('raw:')) return v;
      changed = true;
      return this.encrypt(v.slice(4));
    };
    for (const p of PROVIDERS) if (this.data.providers[p]) this.data.providers[p].key = fix(this.data.providers[p].key);
    if (this.data.email) this.data.email.password = fix(this.data.email.password);
    if (this.data.youtube) {
      this.data.youtube.clientSecret = fix(this.data.youtube.clientSecret);
      this.data.youtube.refreshToken = fix(this.data.youtube.refreshToken);
    }
    if (changed) { try { this.persist(); } catch { /* retried on next save */ } }
  }

  /** Atomic write: a crash mid-save can never leave a half-written settings.json. */
  private persist() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** True when at least one AI provider has a key (stored or from the environment). */
  hasAnyKey(): boolean {
    return PROVIDERS.some((p) => !!this.getKey(p));
  }

  private encrypt(key: string): string {
    return safeStorage.isEncryptionAvailable() ? 'enc:' + safeStorage.encryptString(key).toString('base64') : 'raw:' + key;
  }

  private decrypt(v: string | undefined): string | undefined {
    if (!v) return undefined;
    if (v.startsWith('raw:')) return v.slice(4);
    if (v.startsWith('enc:')) {
      try { return safeStorage.decryptString(Buffer.from(v.slice(4), 'base64')); } catch { return undefined; }
    }
    return undefined;
  }

  getKey(p: ProviderId): string | undefined {
    return this.decrypt(this.data.providers[p]?.key) || process.env[ENV_KEYS[p]] || undefined;
  }

  get(): StoredSettings {
    return this.data;
  }

  models(): ModelInfo[] {
    return this.data.models?.length ? this.data.models : DEFAULT_MODELS;
  }

  youtubeCreds() {
    const y = this.data.youtube;
    const clientSecret = this.decrypt(y?.clientSecret);
    return y?.clientId && clientSecret ? { clientId: y.clientId, clientSecret, refreshToken: this.decrypt(y.refreshToken) } : null;
  }

  saveYoutubeRefresh(token: string) {
    if (!this.data.youtube) return;
    this.data.youtube.refreshToken = this.encrypt(token);
    this.persist();
  }

  pref(key: string): string | undefined {
    return this.data.prefs?.[key];
  }

  setPref(key: string, value: string) {
    this.data.prefs = { ...this.data.prefs, [key]: value };
    this.persist();
  }

  mailConfig(): MailConfig | null {
    const e = this.data.email;
    const password = this.decrypt(e?.password);
    return e && password ? { address: e.address, password, imapHost: e.imapHost, imapPort: e.imapPort, smtpHost: e.smtpHost, smtpPort: e.smtpPort } : null;
  }

  routerConfig(): RouterConfig {
    const providers = Object.fromEntries(
      PROVIDERS.map((p): [ProviderId, ProviderSettings] => [p, { enabled: !!this.getKey(p), monthlyBudgetUsd: this.data.providers[p].monthlyBudgetUsd, freeTier: this.data.providers[p].freeTier }]),
    ) as Record<ProviderId, ProviderSettings>;
    return { models: this.models(), providers, mode: this.data.routingMode, pinnedModel: this.data.pinnedModel };
  }

  public(): PublicSettings {
    const { providers, models: _m, email, youtube, ...rest } = this.data;
    return {
      ...rest,
      youtube: youtube ? { clientId: youtube.clientId, hasSecret: !!this.decrypt(youtube.clientSecret), linked: !!this.decrypt(youtube.refreshToken) } : null,
      email: email ? { address: email.address, hasPassword: !!this.decrypt(email.password), imapHost: email.imapHost, smtpHost: email.smtpHost } : null,
      models: this.models(),
      providers: Object.fromEntries(
        PROVIDERS.map((p) => {
          const stored = this.decrypt(providers[p].key);
          const key = this.getKey(p);
          return [p, { hasKey: !!key, keyHint: key ? `…${key.slice(-4)}` : '', fromEnv: !stored && !!key, monthlyBudgetUsd: providers[p].monthlyBudgetUsd, freeTier: providers[p].freeTier }];
        }),
      ) as PublicSettings['providers'],
    };
  }

  update(patch: SettingsPatch) {
    if (patch.userName !== undefined) this.data.userName = patch.userName.trim();
    if (patch.routingMode) this.data.routingMode = patch.routingMode;
    if (patch.voiceReplies !== undefined) this.data.voiceReplies = patch.voiceReplies;
    if (patch.pinnedModel !== undefined) this.data.pinnedModel = patch.pinnedModel || undefined;
    if (patch.models !== undefined) this.data.models = patch.models ?? undefined;
    if (patch.wakeWord !== undefined) this.data.wakeWord = patch.wakeWord;
    if (patch.persona) this.data.persona = patch.persona;
    if (patch.phoneEnabled !== undefined) this.data.phoneEnabled = patch.phoneEnabled;
    if (patch.prefs) this.data.prefs = { ...this.data.prefs, ...patch.prefs };
    if (patch.youtube === null || patch.youtube?.unlink) { if (this.data.youtube) this.data.youtube.refreshToken = undefined; }
    if (patch.youtube?.clientId !== undefined || patch.youtube?.clientSecret) {
      const cur = this.data.youtube ?? { clientId: '' };
      this.data.youtube = {
        ...cur,
        clientId: patch.youtube.clientId?.trim() ?? cur.clientId,
        clientSecret: patch.youtube.clientSecret?.trim() ? this.encrypt(patch.youtube.clientSecret.trim()) : cur.clientSecret,
      };
    }
    if (patch.startWithWindows !== undefined) this.data.startWithWindows = patch.startWithWindows;
    if (patch.email === null) this.data.email = undefined;
    else if (patch.email) {
      const address = (patch.email.address ?? this.data.email?.address ?? '').trim();
      if (address) {
        const d = mailDefaults(address);
        const prev = this.data.email?.address === address ? this.data.email : undefined;
        this.data.email = {
          ...d,
          address,
          password: patch.email.password?.trim() ? this.encrypt(patch.email.password.replace(/\s+/g, '')) : prev?.password,
          imapHost: patch.email.imapHost?.trim() || prev?.imapHost || d.imapHost,
          smtpHost: patch.email.smtpHost?.trim() || prev?.smtpHost || d.smtpHost,
        };
      }
    }
    for (const p of PROVIDERS) {
      const pp = patch.providers?.[p];
      if (!pp) continue;
      const cur = this.data.providers[p];
      if (pp.key !== undefined) cur.key = pp.key.trim() ? this.encrypt(pp.key.trim()) : undefined;
      if (pp.monthlyBudgetUsd !== undefined && Number.isFinite(pp.monthlyBudgetUsd)) cur.monthlyBudgetUsd = Math.max(0, pp.monthlyBudgetUsd);
      if (pp.freeTier !== undefined) cur.freeTier = pp.freeTier;
    }
    this.persist();
  }
}
