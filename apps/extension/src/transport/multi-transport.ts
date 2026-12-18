import type { ConnectionStateHandler, Disposable, FrameHandler, Transport } from "./transport";
import {
  type ConnectionState,
  isEventFrame,
  isRequestFrame,
  isResponseFrame,
  type ProtocolFrame,
} from "./types";

/**
 * Presents several daemon connections (one local, N remote) as one Transport.
 *
 * Invariant: everything above this layer sees session ids as `<link>~<daemon id>`,
 * so two daemons that both pick session "abcd" never share tabs, cleanup or
 * events. Ids are tagged on the way in and untagged on the way out; listings
 * sent back to a daemon only contain that daemon's own sessions.
 */
const SEP = "~";

export function linkOfSession(sessionId: string): string | undefined {
  const at = sessionId.indexOf(SEP);
  return at > 0 ? sessionId.slice(0, at) : undefined;
}

interface Link {
  transport: Transport;
  subscriptions: Disposable[];
}

interface PendingRequest {
  link: string;
  daemonId: string;
}

export class MultiTransport implements Transport {
  private readonly links = new Map<string, Link>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly auditLinks = new Map<string, string>();
  private readonly frameHandlers = new Set<FrameHandler>();
  private readonly stateHandlers = new Set<ConnectionStateHandler>();
  private seq = 0;
  private lastState: ConnectionState = "disconnected";

  addLink(name: string, transport: Transport): void {
    if (!name || name.includes(SEP)) throw new Error(`invalid link name: ${name}`);
    if (this.links.has(name)) throw new Error(`duplicate link: ${name}`);
    const subscriptions = [
      transport.onMessage((frame) => this.receive(name, frame)),
      transport.onConnectionStateChange((state) => {
        if (state !== "connected") this.forgetLink(name);
        this.publishState();
      }),
    ];
    this.links.set(name, { transport, subscriptions });
    this.publishState();
  }

  async removeLink(name: string): Promise<void> {
    const link = this.links.get(name);
    if (!link) return;
    this.links.delete(name);
    for (const sub of link.subscriptions) sub.dispose();
    this.forgetLink(name);
    await link.transport.disconnect();
    this.publishState();
  }

  linkNames(): string[] {
    return [...this.links.keys()];
  }

  linkState(name: string): ConnectionState | undefined {
    return this.links.get(name)?.transport.state;
  }

  get state(): ConnectionState {
    const states = [...this.links.values()].map((l) => l.transport.state);
    if (states.includes("connected")) return "connected";
    if (states.includes("connecting")) return "connecting";
    if (states.includes("version_skew")) return "version_skew";
    return "disconnected";
  }

  async connect(): Promise<void> {
    await Promise.all([...this.links.values()].map((l) => l.transport.connect()));
  }

  async disconnect(): Promise<void> {
    await Promise.all([...this.links.values()].map((l) => l.transport.disconnect()));
  }

  resetAuthenticationBackoff(): void {
    for (const link of this.links.values()) link.transport.resetAuthenticationBackoff?.();
  }

  onMessage(handler: FrameHandler): Disposable {
    this.frameHandlers.add(handler);
    return { dispose: () => this.frameHandlers.delete(handler) };
  }

  onConnectionStateChange(handler: ConnectionStateHandler): Disposable {
    this.stateHandlers.add(handler);
    return { dispose: () => this.stateHandlers.delete(handler) };
  }

  send(msg: ProtocolFrame): void {
    if (isResponseFrame(msg)) return this.sendResponse(msg);
    if (isEventFrame(msg)) return this.sendEvent(msg);
    if (isRequestFrame(msg)) return this.sendRequest(msg);
  }

  private receive(link: string, frame: ProtocolFrame): void {
    let out: ProtocolFrame = tag(link, frame) as ProtocolFrame;
    if (isRequestFrame(frame)) {
      const muxId = `${link}${SEP}${++this.seq}`;
      this.pending.set(muxId, { link, daemonId: frame.id });
      if (frame.audit_id) this.auditLinks.set(frame.audit_id, link);
      out = { ...out, id: muxId } as ProtocolFrame;
    }
    for (const handler of this.frameHandlers) handler(out);
  }

  private sendResponse(msg: ProtocolFrame & { id: string }): void {
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    this.pending.delete(msg.id);
    const link = this.links.get(pending.link);
    if (!link || link.transport.state !== "connected") return;
    link.transport.send({
      ...(untag(pending.link, msg) as object),
      id: pending.daemonId,
    } as ProtocolFrame);
  }

  private sendEvent(msg: ProtocolFrame & { event: string; payload?: unknown }): void {
    const payload = isObject(msg.payload) ? msg.payload : undefined;
    let target: string | undefined;
    if (typeof payload?.session_id === "string") target = linkOfSession(payload.session_id);
    // audit.context carries the originating request's audit_id as `operation_id`.
    else if (msg.event === "audit.context" && typeof payload?.operation_id === "string") {
      target = this.auditLinks.get(payload.operation_id);
      this.auditLinks.delete(payload.operation_id);
    }
    if (target !== undefined) {
      const link = this.links.get(target);
      if (link?.transport.state === "connected")
        link.transport.send(untag(target, msg) as ProtocolFrame);
      return;
    }
    for (const [name, link] of this.links) {
      if (link.transport.state === "connected")
        link.transport.send(untag(name, msg) as ProtocolFrame);
    }
  }

  /** Extension-originated requests go to the first connected link (local is added first). */
  private sendRequest(msg: ProtocolFrame): void {
    for (const [name, link] of this.links) {
      if (link.transport.state === "connected")
        return link.transport.send(untag(name, msg) as ProtocolFrame);
    }
    throw new Error("no daemon connected");
  }

  private forgetLink(name: string): void {
    for (const [id, p] of this.pending) if (p.link === name) this.pending.delete(id);
    for (const [id, l] of this.auditLinks) if (l === name) this.auditLinks.delete(id);
  }

  private publishState(): void {
    const next = this.state;
    if (next === this.lastState) return;
    this.lastState = next;
    for (const handler of this.stateHandlers) handler(next);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tag(link: string, value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => tag(link, v));
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === "session_id" && typeof v === "string") out[key] = `${link}${SEP}${v}`;
    else if (key === "session_ids" && Array.isArray(v))
      out[key] = v.map((s) => (typeof s === "string" ? `${link}${SEP}${s}` : s));
    else out[key] = tag(link, v);
  }
  return out;
}

/** Strips this link's tag; drops list entries that belong to another link. */
function untag(link: string, value: unknown): unknown {
  const own = `${link}${SEP}`;
  const foreign = (sid: unknown) =>
    typeof sid === "string" && linkOfSession(sid) !== undefined && !sid.startsWith(own);
  const strip = (sid: string) => (sid.startsWith(own) ? sid.slice(own.length) : sid);
  if (Array.isArray(value)) {
    return value.filter((v) => !(isObject(v) && foreign(v.session_id))).map((v) => untag(link, v));
  }
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === "session_id" && typeof v === "string") out[key] = strip(v);
    else if (key === "session_ids" && Array.isArray(v))
      out[key] = v.filter((s) => !foreign(s)).map((s) => (typeof s === "string" ? strip(s) : s));
    else out[key] = untag(link, v);
  }
  return out;
}
