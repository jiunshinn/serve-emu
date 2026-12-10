import { Schema } from "effect";
import { createSignal, onMount, Show } from "solid-js";
import {
  Command,
  Ipc,
  MenuItem,
  Panel,
  Plugin,
  Style,
  usePanel,
  type PanelTab,
} from "@opencode/plugin/gui";
import type { Embed, MainContext } from "@opencode/plugin/gui/main";
import type { WebContentsView } from "electron";

declare function require(id: string): unknown;

const DEFAULT_BASE_URL = "http://127.0.0.1:3300";

const PHONE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="1.5" width="8" height="13" rx="1.75"/><line x1="7" y1="12" x2="9" y2="12"/></svg>`;

const PANEL_CSS = `
.serve-emu-pane {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--background-base, #0b0b0e);
}
.serve-emu-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border-weak-base, rgba(128, 128, 128, 0.2));
  flex-shrink: 0;
}
.serve-emu-device-select {
  flex: 1 1 auto;
  min-width: 0;
}
.serve-emu-stage {
  position: relative;
  flex: 1 1 auto;
  width: 100%;
  min-height: 0;
  display: flex;
  background: #000;
}
.serve-emu-embed {
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  min-height: 0;
}
.serve-emu-controls {
  display: flex;
  align-items: center;
  justify-content: space-evenly;
  gap: 4px;
  padding: 5px 8px;
  border-top: 1px solid var(--border-weak-base, rgba(128, 128, 128, 0.2));
  flex-shrink: 0;
}
.serve-emu-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  width: 100%;
  height: 100%;
  padding: 24px;
  text-align: center;
  font-size: 12px;
  color: var(--text-weak, rgba(255, 255, 255, 0.7));
}
.serve-emu-overlay {
  position: absolute;
  inset: 0;
  z-index: 1;
  background: var(--background-base, #0b0b0e);
}
.serve-emu-empty code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 4px;
  background: rgba(128, 128, 128, 0.16);
}
`;

const DeviceInfo = Schema.Struct({
  serial: Schema.String,
  label: Schema.String,
  state: Schema.String,
});

const WindowState = Schema.Struct({
  embedId: Schema.NullOr(Schema.String),
  baseUrl: Schema.String,
  activeUrl: Schema.String,
  selectedSerial: Schema.NullOr(Schema.String),
  viewMode: Schema.Literals(["device", "grid", "dashboard"]),
  devices: Schema.Array(DeviceInfo),
  synced: Schema.Boolean,
  loading: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

const SelectDeviceInput = Schema.Struct({
  serial: Schema.String,
});

const ViewModeInput = Schema.Struct({
  mode: Schema.Literals(["device", "grid", "dashboard"]),
});

const HardwareKeyInput = Schema.Struct({
  key: Schema.Literals(["back", "home", "recents", "power"]),
});

const ServeEmuIpc = Ipc.define({
  id: "serve-emu",
  state: WindowState,
  methods: {
    connect: {},
    refreshDevices: {},
    selectDevice: { input: SelectDeviceInput },
    setViewMode: { input: ViewModeInput },
    sendKey: { input: HardwareKeyInput },
    reload: {},
    dispose: {},
  },
});

function normalizeBaseUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return DEFAULT_BASE_URL;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

type DeviceItem = {
  readonly serial: string;
  readonly label: string;
  readonly state: string;
};

type ViewMode = "device" | "grid" | "dashboard";

type EmbedEntry = {
  view: WebContentsView;
  embed: Embed;
  baseUrl: string;
  activeUrl: string;
  selectedSerial: string | null;
  viewMode: ViewMode;
  devices: DeviceItem[];
  synced: boolean;
  loading: boolean;
  error: string | null;
  poll: ReturnType<typeof setInterval>;
};

const DEVICE_POLL_MS = 3000;

type RawDevicesResponse = {
  currentSerial?: string;
  devices?: Array<{
    serial?: string;
    state?: string;
    model?: string;
    avd?: string;
  }>;
};

function buildViewUrl(baseUrl: string, mode: ViewMode, serial: string | null): string {
  if (mode === "grid") return `${baseUrl}/grid`;
  if (mode === "dashboard") return serial ? `${baseUrl}/d/${encodeURIComponent(serial)}/` : `${baseUrl}/`;
  if (serial) return `${baseUrl}/d/${encodeURIComponent(serial)}/?tile=1`;
  return `${baseUrl}/?tile=1`;
}

async function fetchDevices(baseUrl: string): Promise<{
  currentSerial: string | null;
  devices: DeviceItem[];
}> {
  const res = await fetch(`${baseUrl}/api/devices`);
  if (!res.ok) {
    throw new Error(`serve-emu returned HTTP ${res.status}`);
  }
  const data = (await res.json()) as RawDevicesResponse;
  const devices: DeviceItem[] = (data.devices ?? [])
    .filter(
      (d): d is { serial: string; state?: string; model?: string; avd?: string } =>
        typeof d.serial === "string" && (d.state ?? "device") === "device",
    )
    .map((d) => {
      const name = d.avd || d.model;
      const label = name ? `${name} (${d.serial})` : d.serial;
      return {
        serial: d.serial,
        label,
        state: d.state ?? "device",
      };
    });
  const current = devices.find((d) => d.serial === data.currentSerial)?.serial;
  return {
    currentSerial: current ?? devices[0]?.serial ?? null,
    devices,
  };
}

function setupMain(ctx: MainContext) {
  const entries = new Map<number, EmbedEntry>();
  const baseUrl = normalizeBaseUrl(ctx.options.url);

  const disposeWindow = (windowId: number) => {
    const entry = entries.get(windowId);
    if (!entry) return;
    entries.delete(windowId);
    clearInterval(entry.poll);
    try {
      entry.embed.dispose();
    } catch {
      // ignore teardown errors
    }
    try {
      if (!entry.view.webContents.isDestroyed()) {
        entry.view.webContents.close?.();
      }
    } catch {
      // ignore teardown errors
    }
  };

  const loadEntryUrl = (windowId: number, entry: EmbedEntry, url: string) => {
    entry.activeUrl = url;
    entry.error = null;
    entry.loading = true;
    provider.changed(windowId);
    void entry.view.webContents.loadURL(url).catch((err) => {
      ctx.log.write("warn", "serve-emu embed loadURL failed", {
        url,
        error: String(err),
      });
    });
  };

  const syncDevices = async (windowId: number, entry: EmbedEntry, autoNavigate: boolean) => {
    try {
      const { currentSerial, devices } = await fetchDevices(entry.baseUrl);
      const cameOnline = entry.devices.length === 0 && devices.length > 0;
      entry.devices = devices;
      entry.synced = true;
      const validSelection =
        entry.selectedSerial && devices.some((d) => d.serial === entry.selectedSerial)
          ? entry.selectedSerial
          : currentSerial;
      const nextSerial = validSelection ?? null;
      const nextUrl = buildViewUrl(entry.baseUrl, entry.viewMode, nextSerial);
      const changed = entry.selectedSerial !== nextSerial || entry.activeUrl !== nextUrl;
      const recovered = entry.error !== null;
      entry.selectedSerial = nextSerial;
      entry.error = null;
      provider.changed(windowId);
      if (autoNavigate || changed || cameOnline || recovered) {
        loadEntryUrl(windowId, entry, nextUrl);
      }
    } catch (err) {
      entry.loading = false;
      entry.error = err instanceof Error ? err.message : String(err);
      provider.changed(windowId);
    }
  };

  const provider = ctx.provide(ServeEmuIpc, {
    state(windowId: number) {
      const entry = entries.get(windowId);
      return {
        embedId: entry?.embed.id ?? null,
        baseUrl: entry?.baseUrl ?? baseUrl,
        activeUrl: entry?.activeUrl ?? `${baseUrl}/`,
        selectedSerial: entry?.selectedSerial ?? null,
        viewMode: entry?.viewMode ?? "device",
        devices: entry?.devices ?? [],
        synced: entry?.synced ?? false,
        loading: entry?.loading ?? false,
        error: entry?.error ?? null,
      };
    },

    async connect(_input, caller) {
      let entry = entries.get(caller.window);
      if (!entry) {
        const win = ctx.windows.get(caller.window);
        if (!win) throw new Error(`Window ${caller.window} not found`);

        const { WebContentsView } = require("electron") as typeof import("electron");
        const view = new WebContentsView({
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false,
          },
        });
        const embed = ctx.embeds.create(view, win);
        const windowId = caller.window;
        const created: EmbedEntry = {
          view,
          embed,
          baseUrl,
          activeUrl: `${baseUrl}/`,
          selectedSerial: null,
          viewMode: "device",
          devices: [],
          synced: false,
          loading: true,
          error: null,
          poll: setInterval(() => {
            if (entries.get(windowId) === created) void syncDevices(windowId, created, false);
          }, DEVICE_POLL_MS),
        };
        entry = created;
        entries.set(windowId, entry);

        view.webContents.on("did-start-loading", () => {
          if (!entry) return;
          entry.loading = true;
          entry.error = null;
          provider.changed(caller.window);
        });

        view.webContents.on("did-finish-load", () => {
          if (!entry) return;
          entry.loading = false;
          provider.changed(caller.window);
        });

        view.webContents.on(
          "did-fail-load",
          (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
            if (!entry || !isMainFrame || errorCode === -3) return;
            entry.loading = false;
            entry.error = `${errorDescription} (${errorCode})`;
            provider.changed(caller.window);
          },
        );

        embed.show(true);
        provider.changed(caller.window);
      } else {
        entry.embed.show(true);
      }

      await syncDevices(caller.window, entry, true);
    },

    async refreshDevices(_input, caller) {
      const entry = entries.get(caller.window);
      if (!entry) return;
      await syncDevices(caller.window, entry, false);
    },

    async selectDevice(input, caller) {
      const entry = entries.get(caller.window);
      if (!entry) return;
      entry.selectedSerial = input.serial;
      entry.viewMode = "device";
      const nextUrl = buildViewUrl(entry.baseUrl, "device", input.serial);
      loadEntryUrl(caller.window, entry, nextUrl);
    },

    async setViewMode(input, caller) {
      const entry = entries.get(caller.window);
      if (!entry) return;
      entry.viewMode = input.mode;
      const nextUrl = buildViewUrl(entry.baseUrl, input.mode, entry.selectedSerial);
      loadEntryUrl(caller.window, entry, nextUrl);
    },

    async sendKey(input, caller) {
      const entry = entries.get(caller.window);
      if (!entry) return;
      const prefix = entry.selectedSerial
        ? `${entry.baseUrl}/d/${encodeURIComponent(entry.selectedSerial)}`
        : entry.baseUrl;
      await fetch(`${prefix}/api/key`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: input.key }),
      });
    },

    async reload(_input, caller) {
      const entry = entries.get(caller.window);
      if (!entry) return;
      await syncDevices(caller.window, entry, true);
    },

    dispose(_input, caller) {
      disposeWindow(caller.window);
      provider.changed(caller.window);
    },
  });

  ctx.windows.on("close", (win) => {
    disposeWindow(win.id);
  });

  ctx.onCleanup(() => {
    for (const windowId of [...entries.keys()]) {
      disposeWindow(windowId);
    }
  });
}

export default Plugin.define({
  icons: {
    phone: PHONE_ICON,
  },
  i18n: {
    en: {
      "panel.title": "Android Emulator",
      "command.toggle": "Toggle Android Emulator",
      "device.select": "Select Android device",
      "device.empty": "No devices found",
      "action.reload": "Reload device stream",
      "action.more": "Emulator options",
      "action.view.device": "Device only (compact)",
      "action.view.grid": "Multi-device grid",
      "action.view.dashboard": "Full serve-emu tools",
      "action.openBrowser": "Open full dashboard in browser",
      "key.back": "Back",
      "key.home": "Home",
      "key.recents": "Recents",
      "key.power": "Power",
    },
  },
  main: setupMain,
  setup(ctx) {
    ctx.add(Style, PANEL_CSS);

    const ipc = ctx.main(ServeEmuIpc);
    const panelKey = () => `${ctx.id}:emulator`;

    const tab: PanelTab = {
      id: "emulator",
      title: ctx.t("panel.title"),
      closable: "hover",
    };

    function EmulatorPane() {
      const panel = usePanel();
      const [sendingKey, setSendingKey] = createSignal(false);

      onMount(() => {
        void ipc.connect({ signal: ctx.signal }).catch(() => {});
      });

      const state = () => ipc.state();
      const deviceOptions = () =>
        (state()?.devices ?? []).map((d) => ({
          value: d.serial,
          label: d.label,
        }));

      const pressKey = (key: "back" | "home" | "recents" | "power") => {
        if (sendingKey()) return;
        setSendingKey(true);
        void ipc
          .sendKey({ key }, { signal: ctx.signal })
          .catch(() => {})
          .finally(() => setSendingKey(false));
      };

      const retry = () => {
        void ipc.connect({ signal: ctx.signal }).catch(() => {});
      };

      const noDevice = () =>
        !state()?.error &&
        state()?.viewMode === "device" &&
        state()?.synced === true &&
        deviceOptions().length === 0;

      return (
        <div class="serve-emu-pane">
          <div class="serve-emu-header">
            <ctx.ui.Select
              class="serve-emu-device-select"
              label={ctx.t("device.select")}
              placeholder={ctx.t("device.empty")}
              options={deviceOptions()}
              value={state()?.selectedSerial ?? undefined}
              disabled={deviceOptions().length === 0}
              onChange={(serial) => {
                void ipc.selectDevice({ serial }, { signal: ctx.signal });
              }}
            />
            <ctx.ui.Tooltip value={ctx.t("action.reload")}>
              <ctx.ui.IconButton
                icon="outline-rotate-clockwise"
                label={ctx.t("action.reload")}
                busy={state()?.loading}
                onClick={() => void ipc.reload({ signal: ctx.signal })}
              />
            </ctx.ui.Tooltip>
            <ctx.ui.Menu
              label={ctx.t("action.more")}
              items={[
                {
                  type: "group",
                  label: "View",
                  items: [
                    {
                      label: ctx.t("action.view.device"),
                      icon: ctx.icons.phone,
                      onSelect: () =>
                        void ipc.setViewMode({ mode: "device" }, { signal: ctx.signal }),
                    },
                    {
                      label: ctx.t("action.view.grid"),
                      icon: "dot-grid",
                      onSelect: () =>
                        void ipc.setViewMode({ mode: "grid" }, { signal: ctx.signal }),
                    },
                    {
                      label: ctx.t("action.view.dashboard"),
                      icon: "sliders",
                      onSelect: () =>
                        void ipc.setViewMode({ mode: "dashboard" }, { signal: ctx.signal }),
                    },
                  ],
                },
                { type: "separator" },
                {
                  label: ctx.t("action.openBrowser"),
                  icon: "square-arrow-top-right",
                  onSelect: () =>
                    ctx.system.openExternal(state()?.baseUrl ?? DEFAULT_BASE_URL),
                },
              ]}
            />
          </div>

          <div class="serve-emu-stage">
            <Show
              when={!state()?.error}
              fallback={
                <div class="serve-emu-empty">
                  <div>Could not reach serve-emu ({state()?.baseUrl ?? DEFAULT_BASE_URL})</div>
                  <div>
                    <code>bun run packages/serve-emu/src/cli.ts</code>
                  </div>
                  <ctx.ui.Button variant="neutral" size="small" onClick={retry}>
                    Retry
                  </ctx.ui.Button>
                </div>
              }
            >
              <Show when={noDevice()}>
                <div class="serve-emu-empty serve-emu-overlay">
                  <div>No Android device is online</div>
                  <div>
                    Boot an emulator, for example <code>emulator -avd &lt;name&gt;</code>
                  </div>
                  <div>The stream starts again when a device connects.</div>
                  <ctx.ui.Button
                    variant="neutral"
                    size="small"
                    onClick={() =>
                      void ipc.setViewMode({ mode: "dashboard" }, { signal: ctx.signal })
                    }
                  >
                    {ctx.t("action.view.dashboard")}
                  </ctx.ui.Button>
                </div>
              </Show>
              <ctx.embeds.View
                id={state()?.embedId ?? undefined}
                visible={panel.visible() && !noDevice()}
                page={state()?.activeUrl}
                class="serve-emu-embed"
              />
            </Show>
          </div>

          <Show when={state()?.viewMode === "device" && !state()?.error && !noDevice()}>
            <div class="serve-emu-controls">
              <ctx.ui.Button
                variant="ghost"
                size="small"
                icon="chevron-left"
                onClick={() => pressKey("back")}
              >
                {ctx.t("key.back")}
              </ctx.ui.Button>
              <ctx.ui.Button
                variant="ghost"
                size="small"
                icon="circle-check"
                onClick={() => pressKey("home")}
              >
                {ctx.t("key.home")}
              </ctx.ui.Button>
              <ctx.ui.Button
                variant="ghost"
                size="small"
                icon="sessions-stack"
                onClick={() => pressKey("recents")}
              >
                {ctx.t("key.recents")}
              </ctx.ui.Button>
              <ctx.ui.Button
                variant="ghost"
                size="small"
                icon="stop"
                onClick={() => pressKey("power")}
              >
                {ctx.t("key.power")}
              </ctx.ui.Button>
            </div>
          </Show>
        </div>
      );
    }

    ctx.add(Panel, {
      id: "emulator",
      region: "side",
      width: 420,
      list: (input) => (input.open.includes("emulator") ? [tab] : []),
      render: () => <EmulatorPane />,
      close: () => {
        void ipc.dispose().catch(() => {});
      },
    });

    ctx.add(MenuItem, () => {
      const session = ctx.sessions.current();
      return {
        menu: "session.panel" as const,
        id: "emulator",
        title: ctx.t("panel.title"),
        icon: ctx.icons.phone,
        keybind: `${ctx.id}.toggle`,
        opened: session ? ctx.layout.state(panelKey(), session) !== "closed" : false,
        run: () => {
          const current = ctx.sessions.current();
          if (current) ctx.layout.open(panelKey(), current, { tab: "select" });
        },
      };
    });

    ctx.add(Command, () => ({
      id: "toggle",
      title: ctx.t("command.toggle"),
      keywords: "android emulator scrcpy serve-emu device",
      bind: "mod+shift+e",
      run: () => {
        const session = ctx.sessions.current();
        if (session) ctx.layout.toggle(panelKey(), session);
      },
    }));
  },
});
