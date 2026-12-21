import type { ReactNode } from "react";

/** A panel title with its status line, shared by the tool panels. */
export function PanelHeading({ title, status }: { title: string; status: ReactNode }) {
  return (
    <div className="panel-heading">
      <h2>{title}</h2>
      <div className="location-status">{status}</div>
    </div>
  );
}
