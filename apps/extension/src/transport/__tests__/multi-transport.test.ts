import { describe, expect, it } from "vitest";
import { linkOfSession, MultiTransport } from "../multi-transport";
import type { ConnectionStateHandler, Disposable, FrameHandler, Transport } from "../transport";
import type { ConnectionState, ProtocolFrame } from "../types";

class FakeLink implements Transport {
  state: ConnectionState = "disconnected";
  sent: ProtocolFrame[] = [];
  private frames = new Set<FrameHandler>();
  private states = new Set<ConnectionStateHandler>();
  async connect(): Promise<void> {
    this.setState("connected");
  }
  async disconnect(): Promise<void> {
    this.setState("disconnected");
  }
  send(msg: ProtocolFrame): void {
    if (this.state === "disconnected") throw new Error("not connected");
    this.sent.push(msg);
  }
  onMessage(handler: FrameHandler): Disposable {
    this.frames.add(handler);
    return { dispose: () => this.frames.delete(handler) };
  }
  onConnectionStateChange(handler: ConnectionStateHandler): Disposable {
    this.states.add(handler);
    return { dispose: () => this.states.delete(handler) };
  }
  receive(frame: ProtocolFrame): void {
    for (const handler of this.frames) handler(frame);
  }
  setState(next: ConnectionState): void {
    this.state = next;
    for (const handler of this.states) handler(next);
  }
}

function setup() {
  const local = new FakeLink();
  const remote = new FakeLink();
  const mux = new MultiTransport();
  mux.addLink("L", local);
  mux.addLink("R", remote);
  const received: ProtocolFrame[] = [];
  mux.onMessage((frame) => received.push(frame));
  local.setState("connected");
  remote.setState("connected");
  return { local, remote, mux, received };
}

describe("MultiTransport", () => {
  it("keeps the same daemon session id from two daemons apart", () => {
    const { local, remote, mux, received } = setup();
    local.receive({ id: "1", method: "tool.click", params: { session_id: "abcd", ref: "@e1" } });
    remote.receive({ id: "1", method: "tool.click", params: { session_id: "abcd", ref: "@e2" } });

    const [fromLocal, fromRemote] = received as Array<{
      id: string;
      params: { session_id: string };
    }>;
    expect(fromLocal.params.session_id).not.toBe(fromRemote.params.session_id);
    expect(fromLocal.id).not.toBe(fromRemote.id);
    expect(linkOfSession(fromLocal.params.session_id)).toBe("L");
    expect(linkOfSession(fromRemote.params.session_id)).toBe("R");

    mux.send({ id: fromRemote.id, result: { session_id: fromRemote.params.session_id, ok: true } });
    expect(remote.sent).toEqual([{ id: "1", result: { session_id: "abcd", ok: true } }]);
    expect(local.sent).toEqual([]);
  });

  it("tags nested session ids and session id lists", () => {
    const { remote, received } = setup();
    remote.receive({
      id: "7",
      method: "tool.session_stop",
      params: { items: [{ session_id: "s1" }], session_ids: ["s1", "s2"] },
    });
    expect((received[0] as { params: unknown }).params).toEqual({
      items: [{ session_id: "R~s1" }],
      session_ids: ["R~s1", "R~s2"],
    });
  });

  it("shows each daemon only its own sessions in listings", () => {
    const { local, remote, mux, received } = setup();
    remote.receive({ id: "9", method: "tool.status" });
    const request = received[0] as { id: string };
    mux.send({
      id: request.id,
      result: {
        sessions: [{ session_id: "L~mine" }, { session_id: "R~theirs" }],
        session_ids: ["L~mine", "R~theirs"],
        session_count: 2,
      },
    });
    expect(remote.sent).toEqual([
      {
        id: "9",
        result: { sessions: [{ session_id: "theirs" }], session_ids: ["theirs"], session_count: 2 },
      },
    ]);
    expect(local.sent).toEqual([]);
  });

  it("routes session events to their daemon and broadcasts browser events", () => {
    const { local, remote, mux } = setup();
    mux.send({
      event: "session.ended",
      payload: { session_id: "L~x", reason: "user_moved_tab", tab_id: 4 },
    });
    mux.send({ event: "system.heartbeat", payload: { at: 1 } });
    expect(local.sent).toEqual([
      { event: "session.ended", payload: { session_id: "x", reason: "user_moved_tab", tab_id: 4 } },
      { event: "system.heartbeat", payload: { at: 1 } },
    ]);
    expect(remote.sent).toEqual([{ event: "system.heartbeat", payload: { at: 1 } }]);
  });

  it("routes audit context to the daemon that issued the audited request", () => {
    const { local, remote, mux } = setup();
    remote.receive({
      id: "3",
      method: "tool.click",
      params: { session_id: "a" },
      audit_id: "au-1",
    });
    mux.send({ event: "audit.context", payload: { operation_id: "au-1", url: "https://x" } });
    expect(remote.sent).toEqual([
      { event: "audit.context", payload: { operation_id: "au-1", url: "https://x" } },
    ]);
    expect(local.sent).toEqual([]);
  });

  it("sends extension requests to the local daemon first and returns its reply", () => {
    const { local, remote, mux, received } = setup();
    mux.send({ id: "audit-1", method: "audit.request", params: {} });
    expect(local.sent).toEqual([{ id: "audit-1", method: "audit.request", params: {} }]);
    expect(remote.sent).toEqual([]);
    local.receive({ id: "audit-1", result: { entries: [] } });
    expect(received).toEqual([{ id: "audit-1", result: { entries: [] } }]);
  });

  it("drops replies for requests from a connection that dropped meanwhile", () => {
    const { remote, mux, received } = setup();
    remote.receive({ id: "5", method: "tool.click", params: { session_id: "a" } });
    const request = received[0] as { id: string };
    remote.setState("disconnected");
    remote.setState("connected");
    mux.send({ id: request.id, result: {} });
    expect(remote.sent).toEqual([]);
  });

  it("stays connected while any daemon is connected", () => {
    const { local, remote, mux } = setup();
    const states: ConnectionState[] = [];
    mux.onConnectionStateChange((state) => states.push(state));
    remote.setState("disconnected");
    expect(mux.state).toBe("connected");
    local.setState("disconnected");
    expect(mux.state).toBe("disconnected");
    expect(states).toEqual(["disconnected"]);
  });
});
