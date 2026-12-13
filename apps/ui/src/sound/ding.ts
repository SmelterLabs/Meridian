/**
 * The "Needs you" ding: its on/off preference and the sound itself.
 *
 * The sound is two short sine tones made with the Web Audio API, so there is no audio file to ship or fetch.
 * Browsers refuse audio until the user has clicked or typed on the page, and a context created before that
 * logs a console warning. So the audio context is only ever created inside a user gesture
 * (`installDingUnlock`, or the Settings controls); a ding that falls due earlier is skipped without a trace,
 * never queued for later.
 */

export const DING_ENABLED_KEY = "meridian.needsYouSound";

/** Peak loudness on a 0 to 1 scale, and the length of the whole sound. */
const DING_PEAK_GAIN = 0.07;
const DING_SECONDS = 0.28;
/** A ding that cannot start this soon after it fell due is dropped: a late ding points at nothing. */
const DING_LATE_MS = 1000;

const subscribers = new Set<() => void>();
let enabled: boolean | null = null;
let storageListenerInstalled = false;

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function parseEnabled(value: string | null | undefined): boolean {
  return value !== "0";
}

/** On unless the user switched it off in this browser. */
export function getDingEnabled(): boolean {
  if (enabled === null) {
    try {
      enabled = parseEnabled(storage()?.getItem(DING_ENABLED_KEY));
    } catch {
      enabled = true;
    }
  }
  return enabled;
}

export function setDingEnabled(next: boolean): void {
  try {
    storage()?.setItem(DING_ENABLED_KEY, next ? "1" : "0");
  } catch {
    // The switch still works for this page when storage is unavailable.
  }
  publish(next);
}

function publish(next: boolean): void {
  const changed = next !== getDingEnabled();
  enabled = next;
  if (changed) subscribers.forEach((subscriber) => subscriber());
}

export function subscribeDingEnabled(subscriber: () => void): () => void {
  subscribers.add(subscriber);
  // Another Meridian tab changing the switch changes it here too.
  if (!storageListenerInstalled && typeof window !== "undefined") {
    storageListenerInstalled = true;
    try {
      window.addEventListener("storage", (event) => {
        if (event.key === DING_ENABLED_KEY) publish(parseEnabled(event.newValue));
      });
    } catch {
      // Cross-tab sync is optional.
    }
  }
  return () => { subscribers.delete(subscriber); };
}

type AudioContextCtor = new () => AudioContext;

function audioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const host = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return host.AudioContext ?? host.webkitAudioContext ?? null;
}

let context: AudioContext | null = null;

/** Creates and starts the audio context. Call only from a user gesture's handler. */
function unlockAudio(): AudioContext | null {
  try {
    if (!context) {
      const Ctor = audioContextCtor();
      if (!Ctor) return null;
      context = new Ctor();
    }
    if (context.state !== "running") void context.resume().catch(() => undefined);
    return context;
  } catch {
    return null;
  }
}

function schedule(ctx: AudioContext): void {
  const start = ctx.currentTime + 0.01;
  const end = start + DING_SECONDS;
  const master = ctx.createGain();
  master.gain.setValueAtTime(0.0001, start);
  master.gain.exponentialRampToValueAtTime(DING_PEAK_GAIN, start + 0.012);
  master.gain.exponentialRampToValueAtTime(0.0001, end);
  master.connect(ctx.destination);
  // A fundamental and a quieter fifth above it: a small bell, not a beep.
  for (const [frequency, level] of [[880, 1], [1320, 0.35]] as const) {
    const tone = ctx.createOscillator();
    const toneGain = ctx.createGain();
    tone.type = "sine";
    tone.frequency.setValueAtTime(frequency, start);
    toneGain.gain.setValueAtTime(level, start);
    tone.connect(toneGain);
    toneGain.connect(master);
    tone.start(start);
    tone.stop(end + 0.02);
  }
  setTimeout(() => { try { master.disconnect(); } catch { /* already gone */ } }, (DING_SECONDS + 0.2) * 1000);
}

/**
 * Plays the ding if the page is allowed to make sound; otherwise does nothing, quietly. Safe to call from a
 * background tab. `fromGesture` is for a click handler (the Settings button), which may also unlock audio.
 */
export function playDing(options?: { fromGesture?: boolean }): void {
  try {
    const ctx = options?.fromGesture ? unlockAudio() : context;
    if (!ctx) return;
    if (ctx.state === "running") {
      schedule(ctx);
      return;
    }
    // The browser paused an unlocked context (the computer slept, the device changed): wake it, and play only
    // if that is prompt.
    const dueAt = Date.now();
    void ctx.resume().then(() => {
      if (ctx.state === "running" && Date.now() - dueAt < DING_LATE_MS) schedule(ctx);
    }).catch(() => undefined);
  } catch {
    // Sound is a courtesy; it never breaks the page.
  }
}

let unlockInstalled = false;

/** Unlocks audio on the user's first click, tap or key press while the sound is on. Call once at startup. */
export function installDingUnlock(): void {
  if (unlockInstalled || typeof window === "undefined") return;
  unlockInstalled = true;
  const events = ["pointerdown", "keydown"] as const;
  const onGesture = () => {
    if (!getDingEnabled()) return;
    if (!unlockAudio()) return;
    for (const name of events) window.removeEventListener(name, onGesture, true);
  };
  try {
    for (const name of events) window.addEventListener(name, onGesture, { capture: true, passive: true });
  } catch {
    // No events, no sound.
  }
}

/** Test seam: forget the preference, the audio context and the listeners. */
export const dingForTests = {
  reset(): void {
    enabled = null;
    context = null;
    unlockInstalled = false;
    storageListenerInstalled = false;
    subscribers.clear();
  },
};
