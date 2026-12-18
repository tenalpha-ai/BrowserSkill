import { useTranslation } from "@browser-skill/i18n/react";
import { Button, Input, Label } from "@browser-skill/ui";
import { RiAlertLine } from "@remixicon/react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  getLocalConnectionEnabled,
  STORAGE_KEYS,
  setLocalConnectionEnabled,
} from "@/lib/instance-id";
import type { PopupSnapshotInfo } from "@/lib/popup-bridge";
import { DEFAULT_DAEMON_PORT, resolveDaemonWsUrl } from "@/transport/daemon-endpoint";
import { DEFAULT_DAEMON_WS_URL } from "@/transport/generated/methods";
import type { LocalAuthStatus } from "@/transport/local-auth";
import { parseLocalPairing } from "@/transport/local-credentials";
import { parseRemoteEndpoint, remoteAuthorizationStatus } from "@/transport/remote-endpoint";
import { REMOTE_CONNECTION_REVISION, readRemoteConnections } from "@/transport/remote-storage";
import {
  type LocalPairingInfo,
  LocalPairingNotice,
  LocalVerificationControls,
  localPairingRequest,
  readLocalPairingInfo,
} from "./local-pairing";
import { SettingInfo } from "./setting-info";
import { Switch } from "./switch";
import { useDaemonPort } from "./use-daemon-port";

type Mode = "local" | "remote";
type Connection = {
  url: string;
  expiresAt?: string;
  status: ReturnType<typeof remoteAuthorizationStatus>;
};
const REMOTE_STATUS = {
  active: null,
  renewing: "remoteRenewing",
  unavailable: "remoteRenewalFailed",
  rejected: "remoteRejected",
  expired: "remoteExpired",
  unconfirmed: "remoteUnconfirmed",
} as const;
function parseLink(input: string) {
  try {
    const local = parseLocalPairing(input);
    return { mode: "local" as const, local, url: local.endpoint };
  } catch {
    return { mode: "remote" as const, url: parseRemoteEndpoint(input).url };
  }
}
export function ConnectionSettings({
  connectionEnabled,
  disconnected = false,
  localAuth: primaryLocalAuth,
  links,
  instanceId = "",
}: {
  connectionEnabled: boolean;
  disconnected?: boolean;
  localAuth?: LocalAuthStatus | null;
  /** Per-connection status; local and every remote run side by side and each tab shows its own. */
  links?: PopupSnapshotInfo["links"];
  instanceId?: string;
}) {
  const { t } = useTranslation("extension");
  const port = useDaemonPort();
  const [remoteList, setRemoteList] = useState<Connection[]>([]);
  const [local, setLocal] = useState<LocalPairingInfo | null>(null);
  const [localOn, setLocalOn] = useState(false);
  const [ready, setReady] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [selection, setSelection] = useState<Mode | null>(null);
  const [draft, setDraft] = useState("");
  const [newLink, setNewLink] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [restored, setRestored] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rejection, setRejection] = useState<LocalAuthStatus | null>(null);
  const [success, setSuccess] = useState<"pairing" | "disconnected" | "port" | null>(null);
  const localAuth = links ? links.local.localAuth : primaryLocalAuth;
  const saving = useRef(false);
  const mounted = useRef(false);
  const revision = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const read = useCallback(async () => {
    const current = ++revision.current;
    clearTimeout(timer.current);
    const [remote, info, localSwitch] = await Promise.allSettled([
      readRemoteConnections(),
      readLocalPairingInfo(),
      getLocalConnectionEnabled(),
    ]);
    if (!mounted.current || current !== revision.current) return;
    setStorageError(remote.status === "rejected");
    if (remote.status === "fulfilled")
      setRemoteList(
        remote.value.map((endpoint) => ({
          url: endpoint.url,
          expiresAt: endpoint.expiresAt,
          status: remoteAuthorizationStatus(endpoint),
        })),
      );
    if (info.status === "fulfilled") setLocal(info.value);
    if (localSwitch.status === "fulfilled") setLocalOn(localSwitch.value);
    setReady(true);
    timer.current = setTimeout(() => void read(), 30_000);
  }, []);
  useEffect(() => {
    mounted.current = true;
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (
        area === "local" &&
        (changes[REMOTE_CONNECTION_REVISION] || changes[STORAGE_KEYS.LOCAL_CONNECTION])
      ) {
        setSuccess(null);
        void read();
      }
    };
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      chrome.storage.onChanged.addListener(changed);
      void read();
    }
    return () => {
      mounted.current = false;
      revision.current += 1;
      clearTimeout(timer.current);
      if (typeof chrome !== "undefined") chrome.storage?.onChanged.removeListener(changed);
    };
  }, [read]);
  useEffect(() => {
    if (localAuth?.state === "pairing_required") {
      setSelection("local");
      setNewLink(true);
    }
    if (mounted.current && localAuth?.state === "verified") void read();
  }, [localAuth?.state, read]);
  // The tabs only choose which connection to view; neither turns the other off.
  const mode: Mode =
    selection ?? (remoteList.length > 0 || storageError || !localOn ? "remote" : "local");
  const paired = local?.devices.find(
    (device) =>
      device.daemonId === localAuth?.daemonId ||
      Number(new URL(device.endpoint).port || "80") === port.savedPort,
  );
  const skip = local?.policy.skip ?? localAuth?.reason === "skip";
  let parsed: ReturnType<typeof parseLink> | null = null;
  try {
    if (draft.trim()) parsed = parseLink(draft);
  } catch {
    /* Validate when submitted. */
  }
  const dirty = port.dirty || !!draft.trim();
  const localDown =
    localOn &&
    (links ? links.local.state === "disconnected" : disconnected && remoteList.length === 0);
  const showInput = mode === "remote" || (localOn && (newLink || !paired));
  const needsAttention =
    storageError ||
    error ||
    rejection ||
    remoteList.some((remote) => REMOTE_STATUS[remote.status]) ||
    skip ||
    ["pairing_required", "server_unverified", "daemon_too_old"].includes(localAuth?.state ?? "");
  const address = !ready
    ? t("popup.connectionLoading")
    : mode === "remote"
      ? storageError && t("popup.remoteUnknown")
      : localOn &&
        port.savedPort !== null &&
        t("popup.connectionCurrent", {
          mode: t("popup.connectionLocal"),
          address: resolveDaemonWsUrl(port.savedPort),
        });
  const activeLinks = [
    localOn && t("popup.connectionLocal") + (paired ? ` · ${t("popup.localAuth.paired")}` : ""),
    remoteList.length > 0 &&
      t("popup.connectionRemote") + (remoteList.length > 1 ? ` ×${remoteList.length}` : ""),
  ].filter(Boolean);
  const saveDisabled =
    !ready || busy || (!draft.trim() && (mode === "remote" || !port.loaded || !port.dirty));

  async function save(confirmed = false) {
    if (!ready || saving.current) return;
    setError(null);
    setRejection(null);
    setSuccess(null);
    if ((draft.trim() && !parsed) || (mode === "remote" && !parsed)) {
      setError("format");
      return;
    }
    if (
      parsed?.mode === "local" &&
      local?.devices.some((d) => d.daemonId === parsed.local.daemonId) &&
      !confirmed
    ) {
      setConfirm(true);
      return;
    }
    saving.current = true;
    setBusy(true);
    try {
      if (parsed?.mode === "local") {
        await localPairingRequest({ action: "pair", link: draft });
      } else if (mode === "remote") {
        const reply = await chrome.runtime.sendMessage({
          kind: "bsk-remote-authorization",
          pairing: draft,
        });
        if (!reply || reply.error) throw new Error("pairing");
      } else if (!(await port.commit())) return;
      await read();
      if (!mounted.current) return;
      setDraft("");
      setConfirm(false);
      setNewLink(false);
      setSuccess(parsed ? "pairing" : "port");
    } catch (cause) {
      if (!mounted.current) return;
      if (cause instanceof Error && ["already_paired", "replace_mismatch"].includes(cause.message))
        setRejection({
          state: cause.message as "already_paired" | "replace_mismatch",
          browserId: (cause as Error & { browserId?: string }).browserId,
        });
      else setError(parsed || mode === "remote" ? "pairing" : "local");
      setConfirm(false);
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  /** One server by URL, or every remote grant (`null`) when storage is unreadable. */
  async function disconnectRemote(url: string | null) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const reply = await chrome.runtime.sendMessage({
        kind: "bsk-remote-authorization",
        remove: url,
      });
      if (!reply || reply.error) throw new Error("disconnect");
      await read();
      if (mounted.current) setSuccess("disconnected");
    } catch {
      if (mounted.current) setError("disconnect");
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function changeSkip(value: boolean) {
    await localPairingRequest({ action: "skip", value });
    await read();
    setRestored(!value);
  }
  async function retry() {
    try {
      await localPairingRequest({ action: "retry" });
    } catch {
      setError("local");
    }
  }
  function edit(value: string) {
    setDraft(value);
    setError(null);
    setRejection(null);
    setSuccess(null);
    setConfirm(false);
    try {
      setSelection(parseLink(value).mode);
    } catch {
      /* Keep current tab while typing. */
    }
  }
  const notice =
    rejection ??
    (skip && localOn ? { state: "unverified_local" as const, reason: "skip" as const } : localAuth);
  // The optional-pairing advice stays behind its icon. Skipped verification and every
  // state that blocks the connection are always shown.
  const advisory = notice?.state === "unverified_local" && notice.reason !== "skip";
  return (
    <>
      {localDown && !notice && (
        <p className="mt-2 text-xs text-muted-foreground" data-slot="popup-daemon-unreachable">
          {t("popup.daemonUnreachable")}
        </p>
      )}
      {storageError && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {t("popup.remoteStorageError")}
        </p>
      )}
      <section
        className="mt-3 border-t border-border/70 pt-2.5"
        data-slot="popup-connection-settings"
      >
        <div className="flex items-center text-xs text-muted-foreground">
          <span>{t("popup.connectionSettings")}</span>
          {ready && !storageError && activeLinks.length > 0 && (
            <span className="ml-2">· {activeLinks.join(" · ")}</span>
          )}
          {advisory && (
            <button
              type="button"
              aria-expanded={noticeOpen}
              aria-label={t("popup.localAuth.unpaired")}
              title={t("popup.localAuth.unpaired")}
              data-slot="local-pairing-toggle"
              onClick={() => setNoticeOpen((value) => !value)}
              className="ml-1.5 flex size-5 items-center justify-center rounded-sm text-amber-600 focus-visible:outline-2 focus-visible:outline-ring dark:text-amber-400"
            >
              <RiAlertLine className="size-4" aria-hidden />
            </button>
          )}
          {needsAttention && (
            <span className="ml-2 text-destructive">{t("popup.remoteNeedsAttention")}</span>
          )}
        </div>
        {(!advisory || noticeOpen) && (
          <LocalPairingNotice
            status={notice}
            instanceId={instanceId}
            onPair={() => {
              setSelection("local");
              setNewLink(true);
              document.getElementById("remote-pairing")?.focus();
            }}
            onRetry={() => void retry()}
            onRestore={() => void changeSkip(false).catch(() => setError("local"))}
          />
        )}
        {restored && (
          <p role="status" className="mt-2 text-xs text-muted-foreground">
            {t("popup.localAuth.restoreHint")}
          </p>
        )}
        <div className="mt-3 space-y-3">
          <div
            role="group"
            aria-label={t("popup.connectionMode")}
            className="flex rounded-lg bg-muted/60 p-1"
          >
            {(["local", "remote"] as const).map((value) => (
              <Button
                key={value}
                type="button"
                size="sm"
                variant="ghost"
                aria-pressed={mode === value}
                disabled={!ready || busy}
                onClick={() => {
                  setSelection(value);
                  setDraft("");
                  setConfirm(false);
                  setError(null);
                  setSuccess(null);
                }}
                className={`h-8 min-w-0 flex-1 rounded-md text-xs ${mode === value ? "bg-background shadow-sm" : "text-muted-foreground"}`}
              >
                {t(value === "local" ? "popup.connectionLocal" : "popup.connectionRemote")}
              </Button>
            ))}
          </div>
          {address && (
            <p
              className="break-all text-xs text-muted-foreground"
              data-slot="popup-current-connection"
            >
              {address}
            </p>
          )}
          {mode === "remote" && ready && !storageError && (
            <ul className="space-y-2" data-slot="popup-remote-list">
              {remoteList.length === 0 && (
                <li className="text-xs text-muted-foreground">{t("popup.remoteNone")}</li>
              )}
              {remoteList.map((remote) => {
                const live = links?.remotes.find((link) => link.url === remote.url);
                const statusKey = REMOTE_STATUS[remote.status];
                const down = live ? live.state === "disconnected" : disconnected;
                return (
                  <li
                    key={remote.url}
                    className="rounded-lg bg-muted/50 p-2 text-xs"
                    data-slot="popup-remote-item"
                  >
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate" title={remote.url}>
                        {new URL(remote.url).host}
                      </span>
                      {live && (
                        <span className="shrink-0 text-muted-foreground">
                          {t(`popup.stateLabel.${live.enabled ? live.state : "disabled"}`)}
                        </span>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        className="h-7 shrink-0 px-2.5 text-xs"
                        title={t("popup.remoteDisconnectWarning")}
                        aria-label={`${t("popup.remoteDisconnect")} ${new URL(remote.url).host}`}
                        onClick={() => void disconnectRemote(remote.url)}
                      >
                        {t("popup.remoteDisconnect")}
                      </Button>
                    </div>
                    {statusKey && (
                      <p role="status" className="mt-1 text-muted-foreground">
                        {t(`popup.${statusKey}`)}
                      </p>
                    )}
                    {!statusKey && down && (
                      <p
                        className="mt-1 text-muted-foreground"
                        data-slot="popup-remote-unreachable"
                      >
                        {t("popup.remoteUnreachable")}
                      </p>
                    )}
                    {remote.expiresAt && (
                      <p className="mt-1 text-muted-foreground">
                        {t("popup.remoteExpires", {
                          date: new Date(remote.expiresAt).toLocaleString(),
                        })}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!saveDisabled && !confirm) void save();
            }}
            className="space-y-2"
            aria-busy={busy}
          >
            {mode === "local" && (
              <div className="space-y-1" data-slot="popup-local-connection">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs">{t("popup.localConnectionLabel")}</span>
                  <Switch
                    aria-label={t("popup.localConnectionLabel")}
                    checked={localOn}
                    disabled={!ready || busy}
                    onCheckedChange={(next) => {
                      setLocalOn(next);
                      void setLocalConnectionEnabled(next).catch(() => {
                        setLocalOn(!next);
                        setError("local");
                      });
                    }}
                  />
                </div>
                <p className="text-xs text-muted-foreground">{t("popup.localConnectionHint")}</p>
              </div>
            )}
            {mode === "local" && localOn && (
              <>
                {paired && (
                  <div data-slot="local-paired-info" className="rounded-lg bg-muted/50 p-2 text-xs">
                    <p>
                      {t("popup.localAuth.pairedInfo", {
                        daemon: paired.daemonId.slice(0, 8),
                        device: paired.deviceId.slice(0, 8),
                      })}
                    </p>
                    {!newLink && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="mt-2 h-7 px-2.5 text-xs"
                        onClick={() => setNewLink(true)}
                      >
                        {t("popup.localAuth.newLink")}
                      </Button>
                    )}
                  </div>
                )}
                <div className="relative flex items-center gap-1">
                  <Label htmlFor="bh-daemon-port" className="shrink-0">
                    {t("popup.daemonPortLabel")}
                  </Label>
                  <SettingInfo
                    label={t("popup.daemonPortInfoLabel")}
                    data-slot="popup-daemon-port-info"
                  >
                    {t("popup.daemonPortHint")}
                  </SettingInfo>
                  <Input
                    id="bh-daemon-port"
                    inputMode="numeric"
                    value={port.draft}
                    placeholder={String(DEFAULT_DAEMON_PORT)}
                    disabled={!port.loaded || busy}
                    onChange={(event) => {
                      port.setDraft(event.target.value);
                      setError(null);
                      setSuccess(null);
                    }}
                    aria-invalid={port.invalid || undefined}
                    className="ml-auto h-8 w-24 shrink-0 text-center"
                    data-slot="popup-daemon-port-input"
                  />
                </div>
                <p className="text-xs text-muted-foreground">
                  {t("popup.connectionPortHint", { port: DEFAULT_DAEMON_PORT })}
                </p>
                {port.error && (
                  <p role="alert" className="text-xs text-destructive">
                    {t(
                      port.error === "read"
                        ? "popup.daemonPortReadFailed"
                        : "popup.daemonPortWriteFailed",
                    )}
                  </p>
                )}
                {port.invalid && (
                  <p
                    role="alert"
                    className="text-xs text-destructive"
                    data-slot="popup-daemon-port-error"
                  >
                    {t("popup.daemonPortInvalid")}
                  </p>
                )}
              </>
            )}
            {showInput && (
              <>
                <div className="relative flex items-center gap-1">
                  <Label htmlFor="remote-pairing">{t("popup.remotePairing")}</Label>
                  {mode === "remote" ? (
                    <SettingInfo label={t("popup.remotePermissionsInfo")}>
                      {t("popup.remotePermissionsHint")}
                    </SettingInfo>
                  ) : (
                    <SettingInfo
                      label={t("popup.localAuth.pairInfoLabel")}
                      data-slot="popup-pairing-info"
                    >
                      <span className="whitespace-pre-line">{t("popup.localAuth.pairHint")}</span>
                    </SettingInfo>
                  )}
                </div>
                <Input
                  id="remote-pairing"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={
                    mode === "local" ? `${DEFAULT_DAEMON_WS_URL}/#…` : "wss://…/extension#…"
                  }
                  value={draft}
                  disabled={!ready || busy}
                  aria-invalid={error === "format" || undefined}
                  onChange={(event) => edit(event.target.value)}
                />
                {mode === "remote" && (
                  <p className="text-xs text-muted-foreground">{t("popup.remoteHint")}</p>
                )}
                {parsed && (
                  <p
                    className="break-all text-xs text-muted-foreground"
                    data-slot="popup-pending-connection"
                  >
                    {t("popup.connectionDestination", { address: parsed.url })}
                  </p>
                )}
              </>
            )}
            {!saveDisabled && !port.invalid && (
              <p className="text-xs text-muted-foreground" data-slot="popup-save-warning">
                {t(
                  mode === "local" && showInput && !port.dirty
                    ? "popup.localAuth.pairPreserves"
                    : "popup.connectionSaveWarning",
                )}
              </p>
            )}
            {confirm && (
              <div
                role="alertdialog"
                aria-label={t("popup.localAuth.replaceTitle")}
                className="space-y-2 rounded-lg border border-amber-400/40 p-2 text-xs"
              >
                <p>{t("popup.localAuth.replaceConfirm")}</p>
                <Button type="button" size="sm" disabled={busy} onClick={() => void save(true)}>
                  {t("popup.localAuth.confirmReplace")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirm(false)}
                >
                  {t("popup.connectionCancel")}
                </Button>
              </div>
            )}
            {!confirm && (mode === "remote" || localOn) && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button type="submit" size="sm" disabled={saveDisabled}>
                  {t(
                    busy
                      ? draft.trim()
                        ? "popup.remoteSaving"
                        : "popup.daemonPortSaving"
                      : draft.trim() || mode === "remote" || (showInput && !port.dirty)
                        ? "popup.remoteSave"
                        : "popup.daemonPortSave",
                  )}
                </Button>
                {mode === "remote" && storageError && !draft.trim() && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void disconnectRemote(null)}
                  >
                    {t("popup.remoteClearAll")}
                  </Button>
                )}
                {dirty && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setDraft("");
                      setConfirm(false);
                      if (port.savedPort !== null) port.setDraft(String(port.savedPort));
                      setError(null);
                      setSuccess(null);
                    }}
                  >
                    {t("popup.connectionCancel")}
                  </Button>
                )}
              </div>
            )}
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {t(
                  error === "format"
                    ? "popup.remoteFormatError"
                    : error === "local"
                      ? "popup.localSettingError"
                      : error === "disconnect"
                        ? "popup.remoteDisconnectError"
                        : "popup.remoteError",
                )}
              </p>
            )}
            {success && (
              <p role="status" className="text-xs text-muted-foreground">
                {t(
                  success === "pairing"
                    ? connectionEnabled
                      ? "popup.remoteSaved"
                      : "popup.remoteSavedDisabled"
                    : success === "disconnected"
                      ? "popup.remoteDisconnected"
                      : "popup.connectionPortSaved",
                )}
              </p>
            )}
          </form>
          {mode === "local" && localOn && (
            <LocalVerificationControls
              skip={skip}
              disabled={!local || busy}
              onChange={changeSkip}
            />
          )}
        </div>
      </section>
    </>
  );
}
