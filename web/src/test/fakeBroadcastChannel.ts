/**
 * A BroadcastChannel for tests: the instances made with one name hear each other (never themselves), as the tabs of one
 * browser do. A test plays another tab with `new BroadcastChannel(name)` of its own. `FakeBroadcastChannel.sent` lists
 * everything posted by any instance, in order.
 */
export class FakeBroadcastChannel {
  static all: FakeBroadcastChannel[] = [];
  static sent: { name: string; data: unknown }[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;

  constructor(readonly name: string) {
    FakeBroadcastChannel.all.push(this);
  }

  postMessage(data: unknown) {
    data = structuredClone(data); // what a receiver gets is a copy, as in a browser
    FakeBroadcastChannel.sent.push({ name: this.name, data });
    const copy = data;
    for (const other of FakeBroadcastChannel.all) {
      if (other === this || other.closed || other.name !== this.name) continue;
      void Promise.resolve().then(() =>
        other.onmessage?.(new MessageEvent("message", { data: structuredClone(copy) })),
      );
    }
  }

  close() {
    this.closed = true;
  }

  static reset() {
    FakeBroadcastChannel.all = [];
    FakeBroadcastChannel.sent = [];
  }
}
