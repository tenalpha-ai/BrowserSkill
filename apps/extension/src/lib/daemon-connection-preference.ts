import { normalizeDaemonPort, resolveDaemonWsUrl } from "@/transport/daemon-endpoint";
import type { RemoteEndpoint } from "@/transport/remote-endpoint";
import { REMOTE_CONNECTION_REVISION, readRemoteConnections } from "@/transport/remote-storage";
import { STORAGE_KEYS } from "./instance-id";

/**
 * Report the local daemon URL (null while the local connection is switched off)
 * and every remote grant; all of them run side by side.
 */
export function watchDaemonConnection(
  onChange: (localUrl: string | null, remotes: RemoteEndpoint[]) => void,
  onError: () => void = () => console.error("[connection] invalid connection preference"),
) {
  let disposed = false;
  let revision = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let resolveReady!: () => void;
  // Settle after the first current read, including failure, so the controller
  // can report a blocked connection. Only onChange may enable socket creation.
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const read = async () => {
    clearTimeout(retry);
    const current = ++revision;
    try {
      const values = await chrome.storage.local.get([
        STORAGE_KEYS.DAEMON_PORT,
        STORAGE_KEYS.LOCAL_CONNECTION,
      ]);
      if (disposed || revision !== current) return;
      const localUrl =
        values[STORAGE_KEYS.LOCAL_CONNECTION] === true
          ? resolveDaemonWsUrl(normalizeDaemonPort(values[STORAGE_KEYS.DAEMON_PORT]))
          : null;
      // Unreadable remote state closes every remote connection and never touches the local one.
      const remote = await readRemoteConnections().then(
        (endpoints) => ({ endpoints, ok: true }),
        () => ({ endpoints: [] as RemoteEndpoint[], ok: false }),
      );
      if (disposed || revision !== current) return;
      onChange(localUrl, remote.endpoints);
      if (!remote.ok) {
        onError();
        retry = setTimeout(() => void read(), 30_000);
      }
      resolveReady();
    } catch {
      if (!disposed && revision === current) {
        onError();
        retry = setTimeout(() => void read(), 30_000);
        resolveReady();
      }
    }
  };
  const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (
      area === "local" &&
      (changes[STORAGE_KEYS.DAEMON_PORT] ||
        changes[STORAGE_KEYS.LOCAL_CONNECTION] ||
        changes[REMOTE_CONNECTION_REVISION])
    ) {
      // Invalid writes are not supported; do not redirect the active connection to localhost.
      void read();
    }
  };
  chrome.storage.onChanged.addListener(changed);
  void read();
  return {
    ready,
    dispose: () => {
      disposed = true;
      clearTimeout(retry);
      chrome.storage.onChanged.removeListener(changed);
    },
  };
}
