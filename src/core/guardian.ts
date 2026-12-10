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

/**
 * Tools a guest may use: harmless lookups, maths, media and the HUD. Guest mode is an
 * ALLOWLIST — anything not named here (including learned skills, plugins and any tool
 * added later) is blocked, so a new feature can never silently leak to guests.
 */
export const GUEST_ALLOWED = new Set([
  'get_datetime', 'get_weather', 'search_ticker', 'get_stock_quote', 'get_price_history', 'web_search', 'fetch_webpage', 'open_url',
  'media_control', 'set_volume', 'set_brightness', 'system_status', 'hardware_info', 'network_info', 'open_app', 'browser_action', 'mouse_scroll',
  'calculate', 'convert_units', 'convert_currency', 'translate_text', 'start_timer', 'list_timers', 'cancel_timer', 'stopwatch',
  'explain_with_whiteboard', 'draw_on_whiteboard', 'clear_whiteboard', 'close_whiteboard', 'get_persona', 'recording_status', 'check_for_updates',
  'move_hud', 'list_known_people',
]);

/** Tools a guest may never use (explicit list, kept for documentation and the UI; see GUEST_ALLOWED). */
const GUEST_BLOCKED_NAMES = [
  'write_text_file', 'power_action', 'send_whatsapp', 'whatsapp_send_file', 'read_whatsapp_chats', 'send_email', 'reply_email', 'check_email', 'read_email',
  'remember', 'recall', 'forget', 'start_coding_project', 'start_research', 'delegate_parallel', 'clipboard_read', 'clipboard_history', 'copy_from_clipboard_history',
  'delete_file', 'move_file', 'rename_file', 'copy_file', 'batch_rename', 'sort_folder_by_type', 'clean_temp_files', 'undo_file_operation', 'unzip_archive', 'zip_folder',
  'run_python_script', 'close_app', 'type_text', 'press_keys', 'mouse_click', 'run_macro', 'schedule_action', 'schedule_macro', 'compile_skill', 'run_skill', 'correct_skill',
  'run_plugin', 'introduce_person', 'forget_person', 'enroll_voiceprint', 'arm_voice_guardian', 'forget_voiceprint', 'upload_to_youtube', 'scan_expense_mails',
  'total_spending', 'list_transactions', 'top_merchants', 'spending_by_category', 'send_to_phone', 'ring_phone', 'set_wallpaper', 'add_task', 'complete_task', 'delete_task',
  'start_screen_recording', 'look_through_camera', 'who_is_this', 'install_update',
  // previously open to guests — personal data or changes to the owner's PC
  'read_text_file', 'list_folder', 'search_files', 'open_path', 'fuzzy_find_and_open', 'file_info', 'folder_size', 'find_duplicates', 'reveal_in_explorer',
  'list_contacts', 'add_contact', 'clear_junk_folder', 'whatsapp_call', 'list_tasks', 'list_scheduled', 'list_reminders', 'cancel_scheduled', 'set_reminder',
  'delete_macro', 'edit_macro_step', 'import_macro', 'export_macro', 'delete_skill', 'rollback_skill', 'inspect_skill', 'cancel_job', 'list_jobs',
  'switch_persona', 'set_autostart', 'set_home_city', 'who_spoke_recently', 'look_at_screen', 'read_screen_text', 'watch_screen', 'analyze_diagram',
  'excel_read', 'excel_add_row', 'excel_set_cell', 'index_folder', 'ask_documents', 'daily_briefing', 'youtube_channel_stats', 'youtube_recent_uploads',
  'take_note', 'read_notes', 'delete_note', 'set_radio', 'open_settings_page', 'snap_window', 'window_action', 'list_windows', 'take_screenshot', 'click_on_screen',
];

class GuestBlockList extends Set<string> {
  /** Blocked = explicitly listed, or simply not on the guest allowlist. */
  override has(name: string): boolean { return super.has(name) || !GUEST_ALLOWED.has(name); }
}

export const GUEST_BLOCKED: ReadonlySet<string> = new GuestBlockList(GUEST_BLOCKED_NAMES);
export const isGuestAllowed = (name: string) => !GUEST_BLOCKED.has(name);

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
