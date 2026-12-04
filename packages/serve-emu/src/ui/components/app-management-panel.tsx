import { useRef, useState, type DragEvent } from "react";
import type { AppActionResponse, ForegroundApp } from "../../shared/api-contracts";
import { apiErrorMessage, apiRequest } from "../lib/api-client";
import { useDeviceSessionSnapshot } from "../lib/device-session-store";
import { usePoll } from "../lib/use-poll";
import { Field } from "./field";
import { PanelHeading } from "./panel-heading";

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
  const deviceSession = useDeviceSessionSnapshot();

  const { refresh: refreshForeground } = usePoll({
    poll: ({ signal }) =>
      apiRequest("/api/foreground", { method: "GET", cache: "no-store", signal }),
    onResult: ({ app }) => {
      setForeground(app);
      setForegroundError(null);
    },
    onError: (error) => {
      setForeground(null);
      setForegroundError(apiErrorMessage(error));
    },
    intervalMs: null,
    pollKey: deviceSession.revision,
    enabled: !deviceSession.transitioning,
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

  const onDrop = async (event: DragEvent) => {
    event.preventDefault();
    setDragOver(false);
    // Snapshot the live FileList before awaiting; browsers clear dataTransfer after drop returns.
    const files = Array.from(event.dataTransfer.files);
    for (const file of files) await uploadFile(file);
  };

  const packageBody = () => ({ packageName: packageName.trim() });
  const appActions = [
    { label: "Launch", pending: "Launching", path: "/api/apps/launch", body: () => ({ ...packageBody(), activity: activity.trim() || undefined }) },
    { label: "Clear", pending: "Clearing", path: "/api/apps/clear", body: packageBody },
    { label: "Stop", pending: "Stopping", path: "/api/apps/force-stop", body: packageBody },
  ] as const;
  const details: [string, string | number][] = foreground?.packageName
    ? [
        ["Package", foreground.packageName],
        ["Activity", foreground.activity || "—"],
        ["Version", `${foreground.versionName || "—"}${foreground.versionCode ? ` (${foreground.versionCode})` : ""}`],
        ["PID", foreground.pid ?? "—"],
        ["Debuggable", foreground.debuggable == null ? "—" : foreground.debuggable ? "yes" : "no"],
      ]
    : [];

  return (
    <section className="tool-panel app-management-panel">
      <PanelHeading title="Apps" status={status} />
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
        {details.length ? (
          <dl>
            {details.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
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
        onDrop={(event) => void onDrop(event)}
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
      <Field className="stacked-field" label="Package" onChange={setPackageName} placeholder="com.example.app" value={packageName} />
      <Field className="stacked-field" label="Activity" onChange={setActivity} placeholder=".MainActivity" value={activity} />
      <div className="panel-actions app-actions">
        {appActions.map(({ label, pending, path, body }) => (
          <button
            key={label}
            onClick={() => void run(pending, () => apiRequest(path, { method: "POST", body: body() }))}
          >
            {label}
          </button>
        ))}
      </div>
      <Field className="stacked-field" label="Permission" onChange={setPermission} placeholder="android.permission.POST_NOTIFICATIONS" value={permission} />
      <button
        onClick={() =>
          void run("Granting", () =>
            apiRequest("/api/apps/grant", {
              method: "POST",
              body: { ...packageBody(), permission: permission.trim() },
            }),
          )
        }
      >
        Grant Permission
      </button>
    </section>
  );
}
