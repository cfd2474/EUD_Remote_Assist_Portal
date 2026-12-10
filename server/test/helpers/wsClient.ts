/** A test WebSocket client that records every JSON message it receives. */
import { WebSocket } from "ws";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Client {
  readonly messages: Record<string, unknown>[] = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (raw) => this.messages.push(JSON.parse(raw.toString())));
  }
  static async open(url: string): Promise<Client> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new Client(ws);
  }
  send(message: Record<string, unknown>) {
    this.ws.send(JSON.stringify(message));
  }
  /** A relayed WebRTC description of this kind (not merely the word in a status message). */
  gotSdp(kind: "offer" | "answer") {
    return this.messages.some((m) => (m.sdp as { type?: string } | undefined)?.type === kind);
  }
  gotEvent(event: string) {
    return this.messages.some((m) => m.event === event);
  }
  async waitFor(predicate: (m: Record<string, unknown>) => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = this.messages.find(predicate);
      if (hit) return hit;
      await sleep(25);
    }
    throw new Error(`no matching message; got ${JSON.stringify(this.messages).slice(0, 300)}`);
  }
}
