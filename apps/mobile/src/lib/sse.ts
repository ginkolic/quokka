// React Native SSE client implementing @quokka/client-core's EventSourceLike interface.
// Supports Authorization Bearer headers, Last-Event-ID resumption, named `draft` and `reset`
// events, multi-byte UTF-8 chunks, and a 45s heartbeat watchdog to recover from silent NAT/VPN
// drops on mobile networks (daemon heartbeats every 25s).
import type { EventSourceLike } from '@quokka/client-core';

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

/** Daemon sends `: keep-alive` every 25s; 45s of silence means the mobile socket is dead. */
export const DEFAULT_WATCHDOG_MS = 45_000;

export interface ParsedSseEvent {
  type: string;
  data: string;
  id?: string;
}

/** Incremental Server-Sent Events parser safe across arbitrary UTF-8 chunk boundaries. */
export class SseParser {
  private buffer = '';
  private eventType = 'message';
  private dataLines: string[] = [];
  private lastEventId: string | undefined;
  private readonly onEvent: (event: ParsedSseEvent) => void;

  constructor(onEvent: (event: ParsedSseEvent) => void) {
    this.onEvent = onEvent;
  }

  get lastId(): string | undefined {
    return this.lastEventId;
  }

  feed(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      let line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.processLine(line);
      index = this.buffer.indexOf('\n');
    }
  }

  private processLine(line: string): void {
    if (line === '') {
      this.dispatch();
      return;
    }
    // Comment line (such as `: keep-alive`): ignored after resetting watchdog.
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.eventType = value || 'message';
    else if (field === 'data') this.dataLines.push(value);
    else if (field === 'id' && !value.includes('\0')) this.lastEventId = value;
  }

  private dispatch(): void {
    if (this.dataLines.length === 0) {
      this.eventType = 'message';
      return;
    }
    const event: ParsedSseEvent = {
      type: this.eventType,
      data: this.dataLines.join('\n'),
      ...(this.lastEventId === undefined ? {} : { id: this.lastEventId }),
    };
    this.eventType = 'message';
    this.dataLines = [];
    this.onEvent(event);
  }
}

export interface MobileEventSourceOptions {
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
  watchdogMs?: number;
}

export class MobileEventSource implements EventSourceLike {
  readyState: number = CONNECTING;
  onopen: EventSourceLike['onopen'] = null;
  onmessage: EventSourceLike['onmessage'] = null;
  onerror: EventSourceLike['onerror'] = null;

  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly watchdogMs: number;
  private readonly listeners = new Map<string, Set<(ev: { data: string }) => void>>();
  private readonly controller = new AbortController();
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(url: string, init: MobileEventSourceOptions = {}) {
    this.url = url;
    this.headers = init.headers ?? {};
    this.fetchFn = init.fetch ?? globalThis.fetch;
    this.watchdogMs = init.watchdogMs ?? DEFAULT_WATCHDOG_MS;
    void this.connect();
  }

  addEventListener(type: string, listener: (ev: { data: string }) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = CLOSED;
    this.clearWatchdog();
    this.controller.abort();
  }

  private resetWatchdog(): void {
    this.clearWatchdog();
    if (this.closed) return;
    this.watchdog = setTimeout(() => {
      if (this.closed) return;
      this.fail();
    }, this.watchdogMs);
  }

  private clearWatchdog(): void {
    if (this.watchdog !== undefined) {
      clearTimeout(this.watchdog);
      this.watchdog = undefined;
    }
  }

  private fail(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = CLOSED;
    this.clearWatchdog();
    this.controller.abort();
    (this.onerror as ((ev: unknown) => unknown) | null)?.({});
  }

  private emit(event: ParsedSseEvent): void {
    if (this.closed) return;
    if (event.type === 'message') {
      (this.onmessage as ((ev: { data: string }) => unknown) | null)?.({ data: event.data });
      return;
    }
    const handlers = this.listeners.get(event.type);
    if (!handlers) return;
    for (const listener of handlers) listener({ data: event.data });
  }

  private async connect(): Promise<void> {
    this.resetWatchdog();
    try {
      const response = await this.fetchFn(this.url, {
        method: 'GET',
        headers: {
          ...this.headers,
          accept: 'text/event-stream',
          'cache-control': 'no-cache',
        },
        signal: this.controller.signal,
      });
      if (this.closed) return;
      if (!response.ok || !response.body) {
        this.fail();
        return;
      }
      this.readyState = OPEN;
      this.resetWatchdog();
      (this.onopen as ((ev: unknown) => unknown) | null)?.({});

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      const parser = new SseParser((event) => this.emit(event));
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        this.resetWatchdog();
        parser.feed(decoder.decode(value, { stream: true }));
      }
      if (!this.closed) this.fail();
    } catch {
      if (!this.closed) this.fail();
    }
  }
}
