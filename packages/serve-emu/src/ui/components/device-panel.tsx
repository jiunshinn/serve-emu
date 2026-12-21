import { memo, useCallback, useMemo, useState } from "react";
import type {
  GridDevice,
  SessionStatus,
} from "../../shared/api-contracts";
import { apiErrorMessage, apiRequest } from "../lib/api-client";
import { DEVICE_SETTINGS, useDeviceSetting, type DeviceSettingSpec } from "../lib/device-setting";
import { deviceSessionStore } from "../lib/device-session-store";
import { useDevicePoll } from "../lib/use-poll";
import { AddEmulator } from "./add-emulator";
import { PanelHeading } from "./panel-fields";

type BusyAction = "select" | "start" | "stop";
const FONT_SCALE_PRESETS = [0.85, 1, 1.15, 1.3, 1.5] as const;

export function DevicePanel() {
  const [devices, setDevices] = useState<GridDevice[]>([]);
  const [status, setStatus] = useState("Loading...");
  const [sessionStatus, setSessionStatus] = useState<SessionStatus>("streaming");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<Record<string, BusyAction | undefined>>({});

  const { refresh: refreshDevices } = useDevicePoll({
    task: ({ signal }) => apiRequest("/api/device-grid", { method: "GET", cache: "no-store", signal }),
    onResult: ({ devices, sessionStatus }) => {
      setDevices(devices);
      setSessionStatus(sessionStatus);
      let running = 0;
      for (const device of devices) {
        if (device.serial && device.state === "device") running++;
      }
      setStatus(`${running}/${devices.length} ready`);
    },
    onError: (error) => {
      setDevices([]);
      setStatus(apiErrorMessage(error));
    },
  });

  const runDeviceAction = useCallback(
    async (device: GridDevice, action: BusyAction) => {
      setBusy((current) => ({ ...current, [device.id]: action }));
      setStatus(action === "select" ? "Switching..." : action === "start" ? "Starting..." : "Stopping...");
      const changesSession = action === "select" || action === "start" || device.current;
      if (changesSession) {
        deviceSessionStore.beginTransition(action === "start" ? null : device.serial);
      }
      let nextSession: { serial?: string | null; generation?: number | null } | null = null;
      try {
        const result =
          action === "select"
            ? await apiRequest("/api/devices/select", {
                method: "POST",
                body: { serial: device.serial ?? "" },
              })
            : action === "start"
              ? await apiRequest("/api/avds/start", {
                  method: "POST",
                  body: { avd: device.avd ?? device.name },
                })
              : await apiRequest("/api/avds/stop", {
                  method: "POST",
                  body: { serial: device.serial ?? undefined, avd: device.avd ?? undefined },
                });
        if (changesSession) nextSession = result;
      } catch (err) {
        setStatus(apiErrorMessage(err));
      } finally {
        if (changesSession) {
          deviceSessionStore.endTransition();
          if (nextSession) deviceSessionStore.applyHealth(nextSession);
        }
        refreshDevices();
        setBusy((current) => {
          const next = { ...current };
          delete next[device.id];
          return next;
        });
      }
    },
    [refreshDevices],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().replace(/^\/+/, "").toLowerCase();
    if (!needle) return devices;
    return devices.filter((device) =>
      [device.name, device.serial ?? "", device.avd ?? "", device.kind, device.state]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [devices, query]);

  return (
    <section className="device-panel">
      <PanelHeading title="Devices">{status}</PanelHeading>

      <div className="device-search">
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search devices and AVDs"
        />
        {query ? <button onClick={() => setQuery("")}>Clear</button> : null}
      </div>

      <div className="device-list android-grid-list">
        {filtered.length === 0 ? (
          <div className="device-empty">{query ? "No matching Android targets." : "No Android targets found."}</div>
        ) : (
          filtered.map((device) => (
            <DeviceRow
              key={device.id}
              device={device}
              sessionStatus={sessionStatus}
              busy={busy[device.id]}
              onAction={runDeviceAction}
            />
          ))
        )}
      </div>

      <AddEmulator onCreated={() => { setQuery(""); refreshDevices(); }} />
      <button onClick={refreshDevices}>Refresh Devices</button>
    </section>
  );
}

type SettingOption<Next> = { value: Next; label: string };

/** A device setting's heading, status line, and one button per option. */
function createSettingPanel<Value, Next extends Value>({
  title,
  className,
  rowClassName = "segmented-row",
  setting,
  options,
  isSelected = (value, option) => value === option,
}: {
  title: string;
  className: string;
  rowClassName?: string;
  setting: DeviceSettingSpec<Value, Next>;
  options: readonly SettingOption<Next>[];
  isSelected?: (value: Value, option: Next) => boolean;
}) {
  return function SettingPanel() {
    const { status, value, apply } = useDeviceSetting(setting);
    return (
      <section className={`tool-panel ${className}`}>
        <PanelHeading title={title}>{status}</PanelHeading>
        <div className={rowClassName}>
          {options.map((option) => (
            <button
              key={String(option.value)}
              className={isSelected(value, option.value) ? "selected" : ""}
              onClick={() => void apply(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </section>
    );
  };
}

export const OrientationPanel = createSettingPanel({
  title: "Orientation",
  className: "orientation-panel",
  setting: DEVICE_SETTINGS.orientation,
  options: [
    { value: "portrait", label: "Portrait" },
    { value: "landscape", label: "Landscape" },
    { value: "auto", label: "Auto" },
  ],
});

export const NightModePanel = createSettingPanel({
  title: "Theme",
  className: "night-mode-panel",
  setting: DEVICE_SETTINGS.nightMode,
  options: [
    { value: "dark", label: "Dark" },
    { value: "light", label: "Light" },
    { value: "auto", label: "Auto" },
  ],
});

export const FontScalePanel = createSettingPanel({
  title: "Font Size",
  className: "font-scale-panel",
  rowClassName: "font-scale-row",
  setting: DEVICE_SETTINGS.fontScale,
  options: FONT_SCALE_PRESETS.map((value) => ({ value, label: `${Math.round(value * 100)}%` })),
  isSelected: (value, option) => value !== null && Math.abs(value - option) < 0.01,
});

export const NetworkPanel = createSettingPanel({
  title: "Network",
  className: "network-panel",
  rowClassName: "segmented-row network-row",
  setting: DEVICE_SETTINGS.network,
  options: [
    { value: true, label: "On" },
    { value: false, label: "Off" },
  ],
});

const DeviceRow = memo(function DeviceRow({
  device,
  sessionStatus,
  busy,
  onAction,
}: {
  device: GridDevice;
  sessionStatus: SessionStatus;
  busy: BusyAction | undefined;
  onAction: (device: GridDevice, action: BusyAction) => void;
}) {
  const isLiveCurrent = device.current && sessionStatus === "streaming";
  const status = device.current ? sessionStatus : device.state;
  const title = device.kind === "avd" ? "AVD" : device.kind === "emulator" ? "EMU" : "USB";

  return (
    <div className={device.current ? "device-row grid-device-row current" : "device-row grid-device-row"}>
      <button
        type="button"
        className="device-row-main"
        disabled={!device.canSelect || Boolean(busy) || isLiveCurrent}
        onClick={() => onAction(device, "select")}
      >
        <span className="device-kind" title={device.kind}>{title}</span>
        <span className="device-name">{device.name}</span>
        <span className="device-subtitle">{device.serial ?? device.avd ?? "not running"}</span>
      </button>
      <div className="device-row-actions">
        <code>{busy ?? status}</code>
        {device.canStart ? (
          <button disabled={Boolean(busy)} onClick={() => onAction(device, "start")}>
            Start
          </button>
        ) : null}
        {device.canStop ? (
          <button disabled={Boolean(busy)} onClick={() => onAction(device, "stop")}>
            Stop
          </button>
        ) : null}
      </div>
    </div>
  );
});
