import {
  getFontScale,
  getNetworkStatus,
  getNightMode,
  getUserRotation,
  listScrcpySockets,
  screencapPng,
  setFontScale,
  setNetworkEnabled,
  setNightMode,
  setUserRotation,
} from "./adb.ts";
import { getForegroundApp } from "./app-info.ts";
import {
  clearAppData,
  forceStopApp,
  grantPermission,
  launchApp,
  openDeepLink,
} from "./app-management.ts";
import type { AdbDeps } from "./adb-command.ts";
import { getFoldableState, setFoldPosture } from "./foldable.ts";

/**
 * The device commands the API routes run. Every call takes the signal of the
 * request's device session, so a device switch (or a client disconnect) kills
 * the adb process instead of letting it run to its timeout.
 */
export type DeviceService = ReturnType<typeof createDeviceService>;

export type DeviceServiceRunners = Pick<AdbDeps, "execText" | "execBuffer">;

export function createDeviceService(runners: DeviceServiceRunners = {}) {
  // Every command a call runs is cancelled by that call's signal.
  const deps = (signal: AbortSignal): AdbDeps => ({ ...runners, signal });
  const read = <T>(command: (serial: string, deps: AdbDeps) => Promise<T>) =>
    (serial: string, signal: AbortSignal) => command(serial, deps(signal));

  const write = <Value, T>(command: (serial: string, value: Value, deps: AdbDeps) => Promise<T>) =>
    (serial: string, value: Value, signal: AbortSignal) => command(serial, value, deps(signal));

  return {
    screenshot: read(screencapPng),
    foregroundApp: read(getForegroundApp),
    orientation: read(getUserRotation),
    setOrientation: write(setUserRotation),
    nightMode: read(getNightMode),
    setNightMode: write(setNightMode),
    fontScale: read(getFontScale),
    setFontScale: write(setFontScale),
    network: read(getNetworkStatus),
    setNetwork: write(setNetworkEnabled),
    launchApp(serial: string, packageName: string, activity: string | undefined, signal: AbortSignal) {
      return launchApp(serial, packageName, activity, deps(signal));
    },
    openDeepLink(serial: string, url: string, packageName: string | undefined, signal: AbortSignal) {
      return openDeepLink(serial, url, packageName, deps(signal));
    },
    clearAppData: write(clearAppData),
    forceStopApp: write(forceStopApp),
    grantPermission(serial: string, packageName: string, permission: string, signal: AbortSignal) {
      return grantPermission(serial, packageName, permission, deps(signal));
    },
    foldable: read(getFoldableState),
    setFoldPosture: write(setFoldPosture),
    /** Abstract socket names of all scrcpy sessions, including this server's. */
    scrcpySockets: read(listScrcpySockets),
  };
}
