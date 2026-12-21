import { useRef, useState, type DragEvent } from "react";
import type { AppActionResponse, ForegroundApp } from "../../shared/api-contracts";
import { apiErrorMessage, apiRequest } from "../lib/api-client";
import { useDevicePoll } from "../lib/use-poll";
import { PanelHeading, TextField } from "./panel-fields";

function isApk(file: File): boolean {
  return file.name.toLowerCase().endsWith(".apk") || file.type === "application/vnd.android.package-archive";
}

export function AppManagementPanel() {
  const apkRef = useRef<HTMLInputElement>(null);
  const [packageName, setPackageName] = useState("");
  const [activity, setActivity] = useState("");
  const [permission, setPermission] = useState("android.permission.POST_NOTIFICATIONS");
  const [status, setStatus] = useState("Ready");
  const [dragOver, setDragOver] = useState(false);
  const [foreground, setForeground] = useState<ForegroundApp | null>(null);
  const [foregroundError, setForegroundError] = useState<string | null>(null);

  const { refresh: refreshForeground } = useDevicePoll({
    task: ({ signal }) =>
      apiRequest("/api/foreground", { method: "GET", cache: "no-store", signal }),
    onResult: ({ app }) => {
      setForeground(app);
      setForegroundError(null);
    },
    onError: (error) => {
      setForeground(null);
      setForegroundError(apiErrorMessage(error));
    },
  });

  const run = async (label: string, request: () => Promise<AppActionResponse>) => {
    setStatus(`${label}...`);
    try {
      const result = await request();
      setStatus(result.output || "OK");
      refreshForeground();
    } catch (err) {
      setStatus(apiErrorMessage(err));
    }
  };

  const uploadFile = async (file: File) => {
    const apk = isApk(file);
    await run(apk ? "Installing" : "Importing", async () => {
      const form = new FormData();
      form.set(apk ? "apk" : "file", file);
      return apk
        ? apiRequest("/api/apps/install", { method: "POST", body: form })
        : apiRequest("/api/files/import", { method: "POST", body: form });
    });
  };

  const install = async () => {
    const file = apkRef.current?.files?.[0];
    if (!file) {
      setStatus("Choose an APK, image, or video first");
      return;
    }
    await uploadFile(file);
    if (apkRef.current) apkRef.current.value = "";
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragOver(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    void (async () => {
      for (const file of files) {
        await uploadFile(file);
      }
    })();
  };

  const packageBody = () => ({ packageName: packageName.trim() });
  const launch = () => run("Launching", () => apiRequest("/api/apps/launch", {
    method: "POST",
    body: { ...packageBody(), activity: activity.trim() || undefined },
  }));
  const clear = () => run("Clearing", () =>
    apiRequest("/api/apps/clear", { method: "POST", body: packageBody() }),
  );
  const stop = () => run("Stopping", () =>
    apiRequest("/api/apps/force-stop", { method: "POST", body: packageBody() }),
  );
  const grant = () => run("Granting", () => apiRequest("/api/apps/grant", {
    method: "POST",
    body: { ...packageBody(), permission: permission.trim() },
  }));

  return (
    <section className="tool-panel app-management-panel">
      <PanelHeading title="Apps">{status}</PanelHeading>
      <div className="foreground-card">
        <div className="foreground-title">
          <span>{foreground?.label || foreground?.packageName || "No foreground app"}</span>
          {foreground?.packageName && (
            <button
              type="button"
              onClick={() => {
                setPackageName(foreground.packageName || "");
                setActivity(foreground.activity || "");
              }}
            >
              Use
            </button>
          )}
        </div>
        {foreground?.packageName ? (
          <dl>
            <div>
              <dt>Package</dt>
              <dd>{foreground.packageName}</dd>
            </div>
            <div>
              <dt>Activity</dt>
              <dd>{foreground.activity || "—"}</dd>
            </div>
            <div>
              <dt>Version</dt>
              <dd>
                {foreground.versionName || "—"}
                {foreground.versionCode ? ` (${foreground.versionCode})` : ""}
              </dd>
            </div>
            <div>
              <dt>PID</dt>
              <dd>{foreground.pid ?? "—"}</dd>
            </div>
            <div>
              <dt>Debuggable</dt>
              <dd>{foreground.debuggable == null ? "—" : foreground.debuggable ? "yes" : "no"}</dd>
            </div>
          </dl>
        ) : (
          <div className="foreground-empty">{foregroundError || "Waiting for app focus..."}</div>
        )}
      </div>
      <div
        className={dragOver ? "file-drop active" : "file-drop"}
        onDragEnter={(event) => {
          event.preventDefault();
          setDragOver(true);
        }}
        onDragOver={(event) => {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={(event) => {
          event.preventDefault();
          setDragOver(false);
        }}
        onDrop={onDrop}
      >
        <span>Drop APK, image, or video</span>
        <small>APK installs; media is pushed to device storage.</small>
      </div>
      <input
        ref={apkRef}
        type="file"
        accept=".apk,application/vnd.android.package-archive,image/*,video/*"
      />
      <button className="primary-action" onClick={() => void install()}>
        Upload Selected File
      </button>
      <TextField
        stacked
        label="Package"
        placeholder="com.example.app"
        value={packageName}
        onChange={setPackageName}
      />
      <TextField
        stacked
        label="Activity"
        placeholder=".MainActivity"
        value={activity}
        onChange={setActivity}
      />
      <div className="panel-actions app-actions">
        <button onClick={launch}>Launch</button>
        <button onClick={clear}>Clear</button>
        <button onClick={stop}>Stop</button>
      </div>
      <TextField
        stacked
        label="Permission"
        placeholder="android.permission.POST_NOTIFICATIONS"
        value={permission}
        onChange={setPermission}
      />
      <button onClick={grant}>Grant Permission</button>
    </section>
  );
}
