/**
 * Voice Guardian. BlueRed learns your voiceprint from a few spoken samples.
 * When armed, anyone whose voice doesn't match gets guest mode: a restricted
 * toolset (no messages, email, files, power, memory, agents or code). It also
 * logs what guests said while you were away.
 *
 * The voiceprint itself (a normalised spectral profile) is computed from the
 * recording in the HUD; this module only stores, compares and enforces.
 */

export interface GuardianState {
  armed: boolean;
  /** Averaged, L2-normalised spectral profile of the owner's voice. */
  voiceprint: number[] | null;
  samples: number;
  threshold: number;
  log: { at: number; text: string; score: number }[];
}

export interface GuardianPersistence { load(): GuardianState | null; save(s: GuardianState): void }

/** Tools a guest may never use. */
export const GUEST_BLOCKED = new Set([
  'write_text_file', 'power_action', 'send_whatsapp', 'whatsapp_send_file', 'read_whatsapp_chats', 'send_email', 'reply_email', 'check_email', 'read_email',
  'remember', 'recall', 'forget', 'start_coding_project', 'start_research', 'delegate_parallel', 'clipboard_read', 'clipboard_history', 'copy_from_clipboard_history',
  'delete_file', 'move_file', 'rename_file', 'copy_file', 'batch_rename', 'sort_folder_by_type', 'clean_temp_files', 'undo_file_operation', 'unzip_archive', 'zip_folder',
  'run_python_script', 'close_app', 'type_text', 'press_keys', 'mouse_click', 'run_macro', 'schedule_action', 'schedule_macro', 'compile_skill', 'run_skill', 'correct_skill',
  'run_plugin', 'introduce_person', 'forget_person', 'enroll_voiceprint', 'arm_voice_guardian', 'forget_voiceprint', 'upload_to_youtube', 'scan_expense_mails',
  'total_spending', 'list_transactions', 'top_merchants', 'spending_by_category', 'send_to_phone', 'ring_phone', 'set_wallpaper', 'add_task', 'complete_task', 'delete_task',
  'start_screen_recording', 'look_through_camera', 'who_is_this', 'install_update',
]);

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const normalise = (v: number[]) => {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
};

export class Guardian {
  private s: GuardianState;

  constructor(private store: GuardianPersistence, private now: () => number = Date.now) {
    this.s = store.load() ?? { armed: false, voiceprint: null, samples: 0, threshold: 0.9, log: [] };
  }

  private save() { this.store.save(this.s); }

  get state(): Readonly<GuardianState> { return this.s; }

  /** Add one sample to the running average. */
  enroll(profile: number[]): number {
    const p = normalise(profile);
    if (!this.s.voiceprint || this.s.voiceprint.length !== p.length) {
      this.s.voiceprint = p;
      this.s.samples = 1;
    } else {
      const k = this.s.samples;
      this.s.voiceprint = normalise(this.s.voiceprint.map((x, i) => (x * k + p[i]) / (k + 1)));
      this.s.samples++;
    }
    this.save();
    return this.s.samples;
  }

  forget() {
    this.s.voiceprint = null;
    this.s.samples = 0;
    this.s.armed = false;
    this.save();
  }

  arm(on: boolean) {
    if (on && (!this.s.voiceprint || this.s.samples < 3)) throw new Error('Enroll at least 3 voice samples first (say "learn my voice" three times).');
    this.s.armed = on;
    this.save();
  }

  /** Returns whether the speaker counts as the owner. Unarmed → always owner. */
  verify(profile: number[] | null | undefined, text: string): { owner: boolean; score: number } {
    if (!this.s.armed || !this.s.voiceprint) return { owner: true, score: 1 };
    if (!profile) return { owner: true, score: 1 }; // typed input comes from the keyboard at the PC
    const score = cosine(normalise(profile), this.s.voiceprint);
    const owner = score >= this.s.threshold;
    if (!owner) {
      this.s.log.unshift({ at: this.now(), text: text.slice(0, 200), score: Math.round(score * 100) / 100 });
      this.s.log.length = Math.min(this.s.log.length, 100);
      this.save();
    }
    return { owner, score };
  }

  guestLog(sinceMs = 0) {
    return this.s.log.filter((l) => l.at >= sinceMs);
  }
}
