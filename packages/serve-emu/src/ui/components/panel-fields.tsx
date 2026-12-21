import { memo, type ReactNode } from "react";

type HeadingProps = { title: string; children: ReactNode; live?: boolean };

export const PanelHeading = memo(function PanelHeading({ title, children, live }: HeadingProps) {
  return (
    <div className="panel-heading">
      <h2>{title}</h2>
      <div className="location-status" role={live ? "status" : undefined}>{children}</div>
    </div>
  );
});

type TextFieldProps = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  inputMode?: "decimal";
  stacked?: boolean;
};

export const TextField = memo(function TextField({
  label, value, onChange, placeholder, inputMode, stacked,
}: TextFieldProps) {
  return (
    <label className={stacked ? "stacked-field" : undefined}>
      {label}
      <input
        inputMode={inputMode}
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder={placeholder}
        value={value}
      />
    </label>
  );
});
