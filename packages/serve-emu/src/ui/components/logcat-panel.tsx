import { useEffect, useRef, useState } from "react";
import { settledSessionKey, useDeviceSessionSnapshot } from "../lib/device-session-store";
import {
  LogcatBatchPublisher,
  LogcatRingBuffer,
  type LogcatEntry,
} from "../lib/logcat-buffer";
import { PanelHeading, TextField } from "./panel-fields";

type LogcatBatch = {
  lines?: unknown;
  totalDropped?: unknown;
  sourceDropped?: unknown;
};

function nonNegativeInteger(value: unknown): number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : 0;
}

function parseLine(value: unknown): LogcatEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.line !== "string") return null;
  return {
    line: record.line,
    at: typeof record.at === "string" ? record.at : "",
  };
}

export function LogcatPanel() {
  const [buffer] = useState(() => new LogcatRingBuffer());
  const [view, setView] = useState(() => buffer.snapshot());
  const [publisher] = useState(() => new LogcatBatchPublisher(buffer, setView));

  const eventSourceRef = useRef<EventSource | null>(null);
  const [packageName, setPackageName] = useState("");
  const [search, setSearch] = useState("");
  const [paused, setPaused] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [status, setStatus] = useState("Off");
  const [serverDrops, setServerDrops] = useState({ queue: 0, source: 0 });

  const closeSource = () => {
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
  };

  const connect = () => {
    closeSource();
    const params = new URLSearchParams();
    if (packageName.trim()) params.set("package", packageName.trim());
    if (search.trim()) params.set("search", search.trim());
    const source = new EventSource(`/api/logcat?${params}`);
    eventSourceRef.current = source;
    setEnabled(true);
    setPaused(false);
    setStatus("Connecting");
    setServerDrops({ queue: 0, source: 0 });

    const isCurrent = () => eventSourceRef.current === source;
    source.addEventListener("ready", () => {
      if (isCurrent()) setStatus("Streaming");
    });
    source.addEventListener("logs", (event) => {
      if (!isCurrent()) return;
      try {
        const data = JSON.parse((event as MessageEvent).data) as LogcatBatch;
        if (Array.isArray(data.lines)) {
          const lines: LogcatEntry[] = [];
          for (const value of data.lines) {
            const line = parseLine(value);
            if (line) lines.push(line);
          }
          if (lines.length) publisher.append(lines);
        }
        const nextDrops = {
          queue: nonNegativeInteger(data.totalDropped),
          source: nonNegativeInteger(data.sourceDropped),
        };
        setServerDrops((current) =>
          current.queue === nextDrops.queue &&
          current.source === nextDrops.source
            ? current
            : nextDrops,
        );
      } catch {}
    });
    // Keep compatibility with older servers while clients roll forward.
    source.addEventListener("log", (event) => {
      if (!isCurrent()) return;
      try {
        const line = parseLine(JSON.parse((event as MessageEvent).data));
        if (line) publisher.append([line]);
      } catch {}
    });
    source.addEventListener("close", () => {
      if (isCurrent()) setStatus("Reconnecting");
    });
    source.addEventListener("error", (event) => {
      if (!isCurrent()) return;
      if (event instanceof MessageEvent && event.data) {
        setStatus("Logcat error");
      } else {
        setStatus("Reconnecting");
      }
    });
  };

  const disconnect = () => {
    closeSource();
    setEnabled(false);
    setPaused(false);
    setStatus("Off");
  };

  const togglePause = () => {
    if (!enabled) return;
    if (paused) {
      connect();
      return;
    }
    closeSource();
    setPaused(true);
    setStatus("Paused");
  };

  useEffect(() => {
    return () => {
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      publisher.dispose();
    };
  }, [publisher]);

  // The panel stays mounted across device switches, so drop the previous
  // device's lines and resubscribe once a different session is settled.
  // Transitional snapshots (no generation yet) are ignored.
  const deviceSession = useDeviceSessionSnapshot();
  const settledSession = settledSessionKey(deviceSession);
  const lastSessionRef = useRef<string | null>(null);
  const connectRef = useRef(connect);
  connectRef.current = connect;
  useEffect(() => {
    if (settledSession === null) return;
    const previous = lastSessionRef.current;
    lastSessionRef.current = settledSession;
    if (previous === null || previous === settledSession) return;
    publisher.clear();
    if (eventSourceRef.current) connectRef.current();
  }, [publisher, settledSession]);

  const copyLogs = async () => {
    try {
      await navigator.clipboard.writeText(view.text);
      setStatus("Copied");
    } catch {
      setStatus("Copy failed");
    }
  };

  const totalDropped =
    serverDrops.queue + serverDrops.source + view.dropped;
  const dropStatus =
    totalDropped > 0
      ? ` • dropped ${totalDropped} (server ${serverDrops.queue + serverDrops.source}, view ${view.dropped})`
      : "";

  return (
    <section className="tool-panel logcat-panel">
      <PanelHeading title="Logcat">{status} • {view.count}{dropStatus}</PanelHeading>
      <div className="coordinate-grid">
        <TextField
          label="Package"
          placeholder="com.example.app"
          value={packageName}
          onChange={setPackageName}
        />
        <TextField label="Search" placeholder="error" value={search} onChange={setSearch} />
      </div>
      <div className="panel-actions">
        <button onClick={connect}>{enabled ? "Apply" : "Start"}</button>
        <button onClick={disconnect} disabled={!enabled}>Stop</button>
        <button onClick={togglePause} disabled={!enabled}>
          {paused ? "Resume" : "Pause"}
        </button>
        <button onClick={() => publisher.clear()}>Clear</button>
        <button onClick={() => void copyLogs()}>Copy</button>
      </div>
      <pre className="logcat-output">
        {view.count > 0
          ? view.text
          : paused
            ? "Logcat is paused."
            : enabled
              ? "Waiting for logcat..."
              : "Logcat is off."}
      </pre>
    </section>
  );
}
