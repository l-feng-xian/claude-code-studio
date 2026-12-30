import type { PermissionMode, Provider } from "./types";

export interface BoolSettingKey {
  systemNotifications: boolean;
  focusView: boolean;
  pinPrompt: boolean;
  showTimestamps: boolean;
}

export const BOOL_SETTING_DEFAULTS: BoolSettingKey = {
  systemNotifications: true,
  focusView: false,
  pinPrompt: true,
  showTimestamps: true,
};

const VALID_PERMISSION_MODES: PermissionMode[] = ["auto", "default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"];

function keyOf(key: string): string {
  return `ccs.setting.${key}`;
}

export const providerLabel = (provider = getProvider()) => provider === "codex" ? "Codex" : "Claude Code";

export function getProvider(): Provider {
  try {
    return localStorage.getItem(keyOf("provider")) === "codex" ? "codex" : "claude";
  } catch { return "claude"; }
}

export function setProvider(value: Provider): void {
  localStorage.setItem(keyOf("provider"), value);
}

export function getBoolSetting(key: keyof BoolSettingKey): boolean {
  try {
    const raw = localStorage.getItem(keyOf(key));
    if (raw === null) return BOOL_SETTING_DEFAULTS[key];
    return raw === "1";
  } catch {
    return BOOL_SETTING_DEFAULTS[key];
  }
}

export function setBoolSetting(key: keyof BoolSettingKey, value: boolean): void {
  try {
    localStorage.setItem(keyOf(key), value ? "1" : "0");
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new CustomEvent("ccs-setting-changed", { detail: { key, value } }));
}

export function getInitialPermissionMode(): PermissionMode {
  try {
    const raw = localStorage.getItem(keyOf("initialPermissionMode"));
    if (raw && (VALID_PERMISSION_MODES as string[]).includes(raw)) return raw as PermissionMode;
  } catch {
    /* ignore */
  }
  return "default";
}

export function setInitialPermissionMode(mode: PermissionMode): void {
  const value = (VALID_PERMISSION_MODES as string[]).includes(mode) ? mode : "default";
  try {
    localStorage.setItem(keyOf("initialPermissionMode"), value);
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new CustomEvent("ccs-setting-changed", { detail: { key: "initialPermissionMode", value } }));
}

/** Below this share of the context window the usage ring stays hidden (0 = always show), as in the plugin. */
const CONTEXT_THRESHOLDS = [0, 30, 50, 70];
export const CONTEXT_THRESHOLD_DEFAULT = 50;

export function getContextUsageThreshold(): number {
  try {
    const raw = localStorage.getItem(keyOf("contextUsageThreshold"));
    if (raw !== null) {
      const n = Number(raw);
      if (CONTEXT_THRESHOLDS.includes(n)) return n;
    }
  } catch {
    /* ignore */
  }
  return CONTEXT_THRESHOLD_DEFAULT;
}

export function setContextUsageThreshold(value: number): void {
  const v = CONTEXT_THRESHOLDS.includes(value) ? value : CONTEXT_THRESHOLD_DEFAULT;
  try {
    localStorage.setItem(keyOf("contextUsageThreshold"), String(v));
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new CustomEvent("ccs-setting-changed", { detail: { key: "contextUsageThreshold", value: v } }));
}

export { CONTEXT_THRESHOLDS };

/* ------------------------------- HUD ------------------------------- */
/* What the floating status panel shows (the claude-hud integration). */

export interface HudSettings {
  /** Show the HUD at all. */
  enabled: boolean;
  /** Collapsed to the small capsule in the corner; click it to open the panel. */
  minimized: boolean;
  /** Session folder and its git branch. */
  git: boolean;
  /** Plan rate limits (5-hour / weekly), when a data source provides them. */
  usage: boolean;
  /** Flag a rate-limit window that is being used faster than it renews. */
  usagePace: boolean;
  /** JSON file in claude-hud's external-usage format, e.g. written by a relay or proxy. */
  usageFile: string;
  /** Elapsed time of the running task, then the last task's duration. */
  runTime: boolean;
  cost: boolean;
  dailyCost: boolean;
  /** Output tokens per second of the latest task. Off by default, as in claude-hud. */
  speed: boolean;
  /** Session token total. */
  tokens: boolean;
  /** Loaded CLAUDE.md / rules / hooks / MCP servers / skills / agents. */
  env: boolean;
  tools: boolean;
  agents: boolean;
  todos: boolean;
}

export type HudSettingKey = keyof HudSettings;

export const HUD_SETTING_DEFAULTS: HudSettings = {
  enabled: true,
  minimized: false,
  git: true,
  usage: true,
  usagePace: false,
  usageFile: "",
  runTime: true,
  cost: true,
  dailyCost: false,
  speed: false,
  tokens: false,
  env: false,
  tools: true,
  agents: true,
  todos: true,
};

function hudKey(key: string): string {
  return `ccs.hud.${key}`;
}

export function getHudSettings(): HudSettings {
  const out: HudSettings = { ...HUD_SETTING_DEFAULTS };
  try {
    for (const key of Object.keys(HUD_SETTING_DEFAULTS) as HudSettingKey[]) {
      const raw = localStorage.getItem(hudKey(key));
      if (raw === null) continue;
      if (key === "usageFile") {
        out.usageFile = raw.slice(0, 500);
      } else if (typeof HUD_SETTING_DEFAULTS[key] === "boolean") {
        (out as any)[key] = raw === "1";
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

export function setHudSetting(key: HudSettingKey, value: boolean | string): void {
  try {
    localStorage.setItem(hudKey(key), typeof value === "boolean" ? (value ? "1" : "0") : String(value).slice(0, 500));
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new CustomEvent("ccs-setting-changed", { detail: { key: `hud.${key}`, value } }));
}
