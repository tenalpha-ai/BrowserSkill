import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readRemoteConnection } from "@/transport/remote-storage";
import { watchDaemonConnection } from "../daemon-connection-preference";

vi.mock("../instance-id", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../instance-id")>()),
  getOrCreateInstanceId: async () => "test-browser",
  getLabel: async () => "test-label",
}));

vi.mock("@/transport/remote-storage", () => ({
  initializeRemoteStorage: async () => {},
  readRemoteConnection: vi.fn(),
  REMOTE_CONNECTION_REVISION: "revision",
  REMOTE_CONNECTION_MODE: "mode",
}));
let changed: (values: unknown, area: string) => void;
let stored: Record<string, unknown>;
beforeEach(() => {
  stored = { bsk_daemon_port: 1234, bsk_local_connection: true };
  vi.mocked(readRemoteConnection).mockReset();
  vi.stubGlobal("chrome", {
    storage: {
      local: { get: async () => ({ ...stored }) },
      onChanged: {
        addListener: (fn: typeof changed) => {
          changed = fn;
        },
        removeListener: vi.fn(),
      },
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("a late startup read cannot overwrite newer credentials", async () => {
  let finish!: (value: null) => void;
  vi.mocked(readRemoteConnection).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const callback = vi.fn();
  const watch = watchDaemonConnection(callback);
  await vi.waitFor(() => expect(readRemoteConnection).toHaveBeenCalledOnce());
  const remote = { url: "wss://example.com/bsk", token: "a".repeat(43) };
  vi.mocked(readRemoteConnection).mockResolvedValueOnce(remote);
  changed({ revision: {} }, "local");
  await vi.waitFor(() => expect(callback).toHaveBeenCalledWith("ws://127.0.0.1:1234", remote));
  finish(null);
  await watch.ready;
  expect(callback).toHaveBeenCalledTimes(1);
  watch.dispose();
});
it("disposal prevents pending reads from configuring a connection", async () => {
  vi.mocked(readRemoteConnection).mockResolvedValue(null);
  const callback = vi.fn();
  const watch = watchDaemonConnection(callback);
  watch.dispose();
  await Promise.resolve();
  expect(callback).not.toHaveBeenCalled();
});
it("corrupt remote storage blocks only the remote connection", async () => {
  vi.mocked(readRemoteConnection).mockRejectedValue(new Error("invalid storage"));
  const callback = vi.fn();
  const error = vi.fn();
  const watch = watchDaemonConnection(callback, error);
  await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
  await watch.ready;
  expect(callback).toHaveBeenCalledExactlyOnceWith("ws://127.0.0.1:1234", null);
  watch.dispose();
});

it("retries a failed remote read and then reports the grant", async () => {
  vi.useFakeTimers();
  vi.mocked(readRemoteConnection).mockRejectedValueOnce(new Error("invalid storage"));
  const callback = vi.fn();
  const error = vi.fn();
  const watch = watchDaemonConnection(callback, error);
  await watch.ready;
  expect(callback).toHaveBeenLastCalledWith("ws://127.0.0.1:1234", null);
  const remote = { url: "wss://example.com/bsk", token: "a".repeat(43) };
  vi.mocked(readRemoteConnection).mockResolvedValue(remote);
  // Periodic storage recovery must also work without a settings-change event.
  await vi.advanceTimersByTimeAsync(30_000);
  expect(callback).toHaveBeenLastCalledWith("ws://127.0.0.1:1234", remote);
  expect(error).toHaveBeenCalledOnce();
  watch.dispose();
});

it("the local connection stays off until the person switches it on", async () => {
  vi.mocked(readRemoteConnection).mockResolvedValue(null);
  stored = { bsk_daemon_port: 1234 };
  const callback = vi.fn();
  const watch = watchDaemonConnection(callback);
  await watch.ready;
  expect(callback).toHaveBeenLastCalledWith(null, null);
  stored.bsk_local_connection = true;
  changed({ bsk_local_connection: { newValue: true } }, "local");
  await vi.waitFor(() => expect(callback).toHaveBeenLastCalledWith("ws://127.0.0.1:1234", null));
  watch.dispose();
});
