// Minimal Chrome DevTools Protocol client for card 86akke62k.
//
// Every request carries a hard timeout on purpose. Acceptance for this card
// recorded "the renderer failed to answer Runtime/Page/Performance CDP
// commands within 15 seconds" — an unresponsive renderer is EVIDENCE of the
// defect, so this client must record the timeout and carry on rather than
// hang the run.

const DEFAULT_TIMEOUT_MS = 15_000;

export class CdpTimeout extends Error {
  constructor(method, timeoutMs) {
    super(`CDP ${method} did not answer within ${timeoutMs} ms`);
    this.name = "CdpTimeout";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

export class CdpFailure extends Error {
  constructor(method, detail) {
    super(`CDP ${method} failed: ${detail}`);
    this.name = "CdpFailure";
    this.method = method;
  }
}

export async function httpJson(url, timeoutMs = 5_000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export class Cdp {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #listeners = new Map();
  /** Every command that timed out, so the report can name them. */
  timeouts = [];

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => this.#onMessage(String(event.data)));
    ws.addEventListener("close", () => {
      for (const [, entry] of this.#pending) entry.reject(new Error("CDP socket closed"));
      this.#pending.clear();
    });
  }

  static async connect(wsUrl, timeoutMs = 10_000) {
    const ws = new WebSocket(wsUrl, { maxPayload: 512 * 1024 * 1024 });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`WebSocket to ${wsUrl} did not open`)), timeoutMs);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener("error", (e) => { clearTimeout(timer); reject(new Error(`WebSocket error: ${e?.message ?? "unknown"}`)); }, { once: true });
    });
    return new Cdp(ws);
  }

  #onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.id !== undefined) {
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      this.#pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new CdpFailure(entry.method, msg.error.message ?? JSON.stringify(msg.error)));
      else entry.resolve(msg.result ?? {});
      return;
    }
    if (!msg.method) return;
    for (const handler of this.#listeners.get(msg.method) ?? []) {
      try { handler(msg.params ?? {}, msg.sessionId); } catch { /* a listener must not kill the run */ }
    }
  }

  on(method, handler) {
    const list = this.#listeners.get(method) ?? [];
    list.push(handler);
    this.#listeners.set(method, list);
  }

  send(method, params = {}, { sessionId, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const id = this.#nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        const err = new CdpTimeout(method, timeoutMs);
        this.timeouts.push({ method, timeoutMs, at: new Date().toISOString() });
        reject(err);
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer, method });
      try { this.#ws.send(JSON.stringify(payload)); }
      catch (err) { clearTimeout(timer); this.#pending.delete(id); reject(err); }
    });
  }

  /** Send and swallow: returns {ok,value} or {ok:false,error} so a timeout is data. */
  async trySend(method, params, opts) {
    try { return { ok: true, value: await this.send(method, params, opts) }; }
    catch (err) { return { ok: false, error: String(err?.message ?? err), timedOut: err instanceof CdpTimeout }; }
  }

  close() { try { this.#ws.close(); } catch { /* already gone */ } }
}
