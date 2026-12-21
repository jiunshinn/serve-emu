import { describe, expect, test } from "bun:test";
import type { AccessibilitySnapshot } from "../src/accessibility.ts";
import {
  ActiveDeviceSession,
  DeviceSessionManager,
  SessionChangedError,
  type DisposeDeviceSessionOpts,
  type ManagedDeviceSession,
  type SessionClient,
} from "../src/device-session-context.ts";
import type { GeoFix } from "../src/location.ts";
import type { ScrcpySession } from "../src/scrcpy.ts";
import { deferred, type Deferred } from "./helpers/deferred.ts";
import { fakeScrcpy, type FakeScrcpy } from "./helpers/server-harness.ts";
import { withConsoleSpy } from "./helpers/console.ts";

function snapshot(capturedAt: string): AccessibilitySnapshot {
  return { ok: true, capturedAt, nodes: [] };
}

/**
 * The shared fake's close() only counts calls. Disposal tests also need a
 * close that signals, rejects, or throws, so this runs `close` after it.
 */
function closingWith(
  session: FakeScrcpy,
  close: () => Promise<void> | void,
): ScrcpySession {
  return {
    ...session,
    close: () => {
      session.close();
      return close();
    },
  } as ScrcpySession;
}

function activeSession(
  serial: string,
  generation: number,
  scrcpy: ScrcpySession = fakeScrcpy(serial),
  opts: {
    applyLocation?: (serial: string, fix: GeoFix, signal: AbortSignal) => Promise<void>;
    closeClient?: (client: SessionClient, code: number, reason: string) => void;
  } = {},
): ActiveDeviceSession {
  return new ActiveDeviceSession({
    serial,
    generation,
    scrcpy,
    applyLocation: opts.applyLocation ?? (async () => {}),
    closeClient: opts.closeClient,
  });
}

type TestManagedSession = ManagedDeviceSession & {
  disposeCalls: Array<{ reason: string; opts?: DisposeDeviceSessionOpts }>;
};

function managedSession(
  serial: string,
  generation: number,
  disposeGate?: Deferred<void>,
): TestManagedSession {
  const controller = new AbortController();
  const disposeCalls: TestManagedSession["disposeCalls"] = [];
  let disposeTask: Promise<void> | null = null;

  return {
    serial,
    generation,
    signal: controller.signal,
    disposeCalls,
    dispose(reason, opts) {
      disposeCalls.push({ reason, opts });
      if (disposeTask) return disposeTask;
      controller.abort();
      disposeTask = disposeGate?.promise ?? Promise.resolve();
      return disposeTask;
    },
  };
}

describe("ActiveDeviceSession accessibility ownership", () => {
  test("readers after a tap share one fresh dump when the old dump is still running", async () => {
    const session = activeSession("device-a", 1);
    const pending = deferred<AccessibilitySnapshot>();
    const before = session.readAccessibilitySnapshot(() => pending.promise);
    session.invalidateAccessibilitySnapshot();
    const fresh = snapshot("after tap");
    let loads = 0;
    const read = () => session.readAccessibilitySnapshot(async () => {
      loads++;
      return fresh;
    });
    const first = read();
    const second = read();
    expect(loads).toBe(0);
    const stale = snapshot("before tap");
    pending.resolve(stale);
    await expect(before).resolves.toBe(stale);
    await expect(first).resolves.toBe(fresh);
    await expect(second).resolves.toBe(fresh);
    await expect(read()).resolves.toBe(fresh);
    expect(loads).toBe(1);
    await session.dispose("test complete");
  });

  test("a failed dump before the tap does not fail a later reader", async () => {
    const session = activeSession("device-a", 1);
    const pending = deferred<AccessibilitySnapshot>();
    const before = session.readAccessibilitySnapshot(() => pending.promise);
    session.invalidateAccessibilitySnapshot();
    const fresh = snapshot("after tap");
    const after = session.readAccessibilitySnapshot(async () => fresh);
    pending.reject(new Error("old dump failed"));
    await expect(before).rejects.toThrow("old dump failed");
    await expect(after).resolves.toBe(fresh);
    await session.dispose("test complete");
  });

  test("a stale generation cannot cache over the active generation", async () => {
    const staleLoad = deferred<AccessibilitySnapshot>();
    const activeLoad = deferred<AccessibilitySnapshot>();
    const stale = activeSession("device-a", 1);
    const active = activeSession("device-b", 2);
    const loadCalls: Array<{ serial: string; signal: AbortSignal }> = [];

    const staleRequest = stale.readAccessibilitySnapshot((serial, signal) => {
      loadCalls.push({ serial, signal });
      return staleLoad.promise;
    });
    const activeRequest = active.readAccessibilitySnapshot((serial, signal) => {
      loadCalls.push({ serial, signal });
      return activeLoad.promise;
    });

    const staleDispose = stale.dispose("device switched");
    expect(loadCalls.map(({ serial }) => serial)).toEqual(["device-a", "device-b"]);
    expect(loadCalls[0]?.signal.aborted).toBe(true);
    expect(loadCalls[1]?.signal.aborted).toBe(false);

    const activeSnapshot = snapshot("active");
    activeLoad.resolve(activeSnapshot);
    await expect(activeRequest).resolves.toBe(activeSnapshot);

    staleLoad.resolve(snapshot("stale"));
    await expect(staleRequest).rejects.toBeInstanceOf(SessionChangedError);
    await staleDispose;
    expect(stale.accessibilitySnapshotInFlight).toBe(false);

    let unexpectedReloads = 0;
    await expect(
      active.readAccessibilitySnapshot(async () => {
        unexpectedReloads += 1;
        return snapshot("unexpected");
      }),
    ).resolves.toBe(activeSnapshot);
    expect(unexpectedReloads).toBe(0);

    await active.dispose("test complete");
  });
});

describe("ActiveDeviceSession disposal", () => {
  test("returns one promise, runs cleanup once, and waits for tracked drains", async () => {
    const cleanupGate = deferred<void>();
    const drainGate = deferred<void>();
    const scrcpyClosed = deferred<void>();
    const scrcpy = fakeScrcpy("device-a");
    let cleanupCalls = 0;
    let clientCloseCalls = 0;
    const context = activeSession("device-a", 7, closingWith(scrcpy, () => scrcpyClosed.resolve()), {
      closeClient: () => {
        clientCloseCalls += 1;
      },
    });
    context.clients.add({ ws: { close: () => {} } });
    context.registerCleanup(async () => {
      cleanupCalls += 1;
      await cleanupGate.promise;
    });
    context.trackDrain(drainGate.promise);

    const first = context.dispose("server stopped");
    const second = context.dispose("ignored second reason");

    expect(second).toBe(first);
    expect(context.signal.aborted).toBe(true);
    expect(context.disposed).toBe(true);
    expect(context.status).toBe("stopped");
    expect(context.lastError).toBe("server stopped");
    expect(clientCloseCalls).toBe(1);
    expect(context.clients.size).toBe(0);

    cleanupGate.resolve();
    await scrcpyClosed.promise;
    expect(cleanupCalls).toBe(1);
    expect(scrcpy.closeCalls).toBe(1);

    const outcomeBeforeDrain = await Promise.race([
      first.then(() => "disposed" as const),
      Promise.resolve("pending" as const),
    ]);
    expect(outcomeBeforeDrain).toBe("pending");

    drainGate.resolve();
    await first;
    expect(context.dispose("ignored third reason")).toBe(first);
    expect(cleanupCalls).toBe(1);
    expect(scrcpy.closeCalls).toBe(1);
    expect(clientCloseCalls).toBe(1);
  });

  test("logs a failed scrcpy cleanup and resolves only after it settles", async () => {
    const closeGate = deferred<void>();
    const cleanupError = new AggregateError(
      [new Error("adb: device unauthorized")],
      "scrcpy cleanup failed",
    );
    const context = activeSession(
      "device-a",
      9,
      closingWith(fakeScrcpy("device-a"), () => closeGate.promise),
    );
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await withConsoleSpy("error", async (errorLog) => {
        const disposed = context.dispose("device switched");
        const beforeCleanup = await Promise.race([
          disposed.then(() => "disposed" as const),
          Bun.sleep(10).then(() => "pending" as const),
        ]);
        expect(beforeCleanup).toBe("pending");

        closeGate.reject(cleanupError);
        await disposed;
        await Bun.sleep(0);
        expect(unhandled).toEqual([]);
        expect(errorLog).toHaveBeenCalledTimes(1);
        expect(errorLog).toHaveBeenCalledWith(
          "[scrcpy] cleanup failed for device-a:",
          cleanupError,
        );
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("survives a scrcpy session whose close throws synchronously", async () => {
    await withConsoleSpy("error", async (errorLog) => {
      const context = activeSession(
        "device-a",
        10,
        closingWith(fakeScrcpy("device-a"), () => {
          throw new Error("socket already destroyed");
        }),
      );
      await context.dispose("server stopped");
      expect(errorLog).toHaveBeenCalledTimes(1);
    });
  });

  test("publishes its dispose promise before abort listeners can re-enter", async () => {
    const scrcpy = fakeScrcpy("device-a");
    const context = activeSession("device-a", 8, scrcpy);
    let nested = null as Promise<void> | null;
    context.signal.addEventListener("abort", () => {
      nested = context.dispose("abort listener");
    });

    const first = context.dispose("terminal failure");
    expect(nested).toBe(first);
    await first;
    expect(scrcpy.closeCalls).toBe(1);
  });
});

describe("ActiveDeviceSession route playback", () => {
  test("binds its serial and cannot publish a location after the session ends", async () => {
    const applying = deferred<void>();
    const applied: string[] = [];
    const session = activeSession("emulator-5554", 3, fakeScrcpy("emulator-5554"), {
      applyLocation: async (serial) => {
        applied.push(serial);
        await applying.promise;
      },
    });

    const starting = session.route.start({
      waypoints: [
        { latitude: 51.5, longitude: -0.12 },
        { latitude: 51.51, longitude: -0.11 },
      ],
      speedKph: 30,
      multiplier: 1,
      intervalMs: 250,
    });
    await Promise.resolve();
    expect(applied).toEqual(["emulator-5554"]);

    // The device switches away while the first fix is still being applied.
    const disposing = session.dispose("device switched");
    applying.resolve();
    await expect(starting).rejects.toThrow("route playback start was cancelled");
    await disposing;
    expect(session.lastLocation).toBeNull();
    expect(session.route.snapshot().status).toBe("closed");
  });
});

describe("DeviceSessionManager", () => {
  test("serializes concurrent switches and publishes only complete contexts", async () => {
    const initialDisposeGate = deferred<void>();
    const initial = managedSession("device-a", 1, initialDisposeGate);
    const manager = new DeviceSessionManager(initial);
    const bCandidate = managedSession("device-b", 2);
    const cCandidate = managedSession("device-c", 3);
    const bPrepareGate = deferred<TestManagedSession>();
    const cPrepareGate = deferred<TestManagedSession>();
    const bPrepareStarted = deferred<void>();
    const cPrepareStarted = deferred<void>();
    const preparations: Array<{ serial: string; generation: number }> = [];

    const switchToB = manager.switch("device-b", async (serial, generation) => {
      preparations.push({ serial, generation });
      bPrepareStarted.resolve();
      return bPrepareGate.promise;
    });
    const switchToC = manager.switch("device-c", async (serial, generation) => {
      preparations.push({ serial, generation });
      cPrepareStarted.resolve();
      return cPrepareGate.promise;
    });

    await bPrepareStarted.promise;
    expect(preparations).toEqual([{ serial: "device-b", generation: 2 }]);
    expect(manager.current).toBe(initial);

    bPrepareGate.resolve(bCandidate);
    while (initial.disposeCalls.length === 0) await Promise.resolve();
    expect(manager.current).toBe(bCandidate);
    expect(preparations).toHaveLength(1);

    initialDisposeGate.resolve();
    await expect(switchToB).resolves.toBe(bCandidate);
    await cPrepareStarted.promise;
    expect(preparations).toEqual([
      { serial: "device-b", generation: 2 },
      { serial: "device-c", generation: 3 },
    ]);
    expect(manager.current).toBe(bCandidate);

    cPrepareGate.resolve(cCandidate);
    await expect(switchToC).resolves.toBe(cCandidate);
    expect(manager.current).toBe(cCandidate);
    expect(initial.disposeCalls).toEqual([
      { reason: "device switched", opts: { clientCode: 1012 } },
    ]);
    expect(bCandidate.disposeCalls).toEqual([
      { reason: "device switched", opts: { clientCode: 1012 } },
    ]);
    expect(cCandidate.disposeCalls).toEqual([]);
  });

  test("keeps the current context after preparation fails and continues the queue", async () => {
    const initial = managedSession("device-a", 4);
    const manager = new DeviceSessionManager(initial);

    await expect(
      manager.switch("broken-device", async (_serial, generation) => {
        expect(generation).toBe(5);
        throw new Error("prepare failed");
      }),
    ).rejects.toThrow("prepare failed");
    expect(manager.current).toBe(initial);
    expect(initial.signal.aborted).toBe(false);
    expect(initial.disposeCalls).toEqual([]);

    // The failed attempt used generation 5, so the next one gets 6.
    const recovered = managedSession("device-b", 6);
    await expect(
      manager.switch("device-b", async (serial, generation) => {
        expect({ serial, generation }).toEqual({ serial: "device-b", generation: 6 });
        return recovered;
      }),
    ).resolves.toBe(recovered);
    expect(manager.current).toBe(recovered);
    expect(initial.disposeCalls).toHaveLength(1);
  });

  test("shutdown aborts an in-flight preparation and never publishes its candidate", async () => {
    const initial = managedSession("device-a", 1);
    const manager = new DeviceSessionManager(initial);
    const prepareGate = deferred<TestManagedSession>();
    const prepareStarted = deferred<AbortSignal>();
    const candidate = managedSession("device-b", 2);

    const switching = manager.switch(
      "device-b",
      async (_serial, _generation, signal) => {
        prepareStarted.resolve(signal);
        return prepareGate.promise;
      },
    );
    const signal = await prepareStarted.promise;
    const closing = manager.close("server stopping");
    expect(signal.aborted).toBe(true);
    expect(manager.current).toBe(initial);

    prepareGate.resolve(candidate);
    await expect(switching).rejects.toThrow("manager is closed");
    await closing;
    expect(manager.current).toBe(initial);
    expect(candidate.disposeCalls).toEqual([
      { reason: "server stopped during device switch", opts: undefined },
    ]);
    expect(initial.disposeCalls).toEqual([
      { reason: "server stopping", opts: { clientCode: 1001 } },
    ]);
  });

  test("a queued stop cannot dispose the generation installed ahead of it", async () => {
    const initial = managedSession("device-a", 1);
    const manager = new DeviceSessionManager(initial);
    const prepareGate = deferred<TestManagedSession>();
    const prepareStarted = deferred<void>();
    const next = managedSession("device-b", 2);

    const switching = manager.switch("device-b", async () => {
      prepareStarted.resolve();
      return prepareGate.promise;
    });
    await prepareStarted.promise;
    const stoppingOld = manager.stop(initial, "old emulator stopped");
    prepareGate.resolve(next);

    await expect(switching).resolves.toBe(next);
    await expect(stoppingOld).rejects.toBeInstanceOf(SessionChangedError);
    expect(manager.current).toBe(next);
    expect(next.disposeCalls).toEqual([]);
  });

  test("shutdown disposes the published session while an older drain is pending", async () => {
    const oldDrain = deferred<void>();
    const initial = managedSession("device-a", 1, oldDrain);
    const manager = new DeviceSessionManager(initial);
    const next = managedSession("device-b", 2);
    const switching = manager.switch("device-b", async () => next);

    while (manager.current !== next) await Promise.resolve();
    const closing = manager.close("server stopping");
    expect(next.signal.aborted).toBe(true);
    expect(next.disposeCalls).toEqual([
      { reason: "server stopping", opts: { clientCode: 1001 } },
    ]);

    oldDrain.resolve();
    await switching;
    await closing;
  });

  test("rolls back a candidate whose activation fails", async () => {
    const initial = managedSession("device-a", 1);
    const candidate = managedSession("device-b", 2);
    const manager = new DeviceSessionManager(initial);

    await expect(
      manager.switch(
        "device-b",
        async () => candidate,
        () => {
          throw new Error("activation failed");
        },
      ),
    ).rejects.toThrow("activation failed");
    expect(manager.current).toBe(initial);
    expect(initial.disposeCalls).toEqual([]);
    expect(candidate.disposeCalls).toEqual([
      { reason: "device session activation failed", opts: undefined },
    ]);
  });

  test("never hands out a generation again after its candidate was disposed (#167)", async () => {
    const manager = new DeviceSessionManager(managedSession("device-a", 1));
    const generations: number[] = [];
    await expect(
      manager.switch(
        "device-b",
        async (serial, generation) => {
          generations.push(generation);
          return managedSession(serial, generation);
        },
        () => {
          throw new Error("activation failed");
        },
      ),
    ).rejects.toThrow("activation failed");
    const next = await manager.switch("device-b", async (serial, generation) => {
      generations.push(generation);
      return managedSession(serial, generation);
    });
    expect(generations).toEqual([2, 3]);
    expect(next.generation).toBe(3);
  });
});
