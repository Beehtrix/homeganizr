/**
 * A WebSocket for tests. A new one stays connecting until the test says what happens: `open()`, `receive(message)`,
 * `drop()` (the connection ends after it was open) or `refuse()` (the handshake failed: it closes without ever opening).
 * Every one made is in `FakeWebSocket.all`, in order.
 */
export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: FakeWebSocket[] = [];

  readyState: number = FakeWebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  /** True when the app closed it. */
  closedByApp = false;

  constructor(readonly url: string) {
    FakeWebSocket.all.push(this);
  }

  /** The ones still in use: not closed. */
  static get live() {
    return FakeWebSocket.all.filter((socket) => socket.readyState !== FakeWebSocket.CLOSED);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  /** `message` is sent as JSON, unless it is a string, which is sent as it is. */
  receive(message: unknown) {
    this.onmessage?.(
      new MessageEvent("message", { data: typeof message === "string" ? message : JSON.stringify(message) }),
    );
  }

  drop() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.(new CloseEvent("close"));
  }

  refuse() {
    this.drop();
  }

  close() {
    this.closedByApp = true;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.(new CloseEvent("close"));
  }
}
