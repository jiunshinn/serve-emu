type FieldProps = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  inputMode?: "decimal";
};

/** A labelled text input shared by the tool panels. */
export function Field({ label, value, onChange, placeholder, className, inputMode }: FieldProps) {
  return (
    <label className={className}>
      {label}
      <input
        inputMode={inputMode}
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder={placeholder}
        value={value}
      />
    </label>
  );
}
