import { useRef, type ReactNode } from "react";
import { Button, Checkbox, DeleteIcon, InlineFlag, SelectField as SharedSelectField, TextField as SharedTextField, type SelectFieldProps, type TextFieldProps } from "barefoot-design";
import type { Meters } from "../domain/types";
import { NumberInput } from "../ui";
import { depthInputStep, depthInputValue, resolveDepthEntry, type DepthEntryBound, type UnitPreferences } from "./helpers";

export function ActionButton({
  children,
  onClick,
  quiet = false,
  danger = false,
  small = false,
  disabled = false,
  type = "button",
}: {
  readonly children: ReactNode;
  readonly onClick?: () => void;
  readonly quiet?: boolean;
  readonly danger?: boolean;
  readonly small?: boolean;
  readonly disabled?: boolean;
  readonly type?: "button" | "submit";
}) {
  return <Button
    className={small ? "bf-button--compact" : undefined}
    disabled={disabled}
    icon={danger ? <DeleteIcon /> : undefined}
    onClick={onClick}
    type={type}
    variant={danger ? "destructive" : quiet ? "secondary" : "primary"}
  >{children}</Button>;
}

export function NumberField({
  label,
  value,
  onChange,
  step = 1,
  min,
  max,
  hint,
  error,
  disabled,
  onBlur,
}: {
  readonly label: string;
  readonly value: number;
  readonly onChange: (value: number) => void;
  readonly step?: number;
  readonly min?: number;
  readonly max?: number;
  readonly hint?: string;
  readonly error?: string;
  readonly disabled?: boolean;
  readonly onBlur?: () => void;
}) {
  return <NumberInput
    error={error}
    hint={hint}
    label={label}
    disabled={disabled}
    max={max}
    min={min}
    onBlur={onBlur}
    onChange={(event) => onChange(Number(event.currentTarget.value))}
    step={step}
    value={Number.isFinite(value) ? value : ""}
  />;
}

/**
 * A depth or distance field in the display unit (whole feet, or metres to one decimal).
 *
 * The stored metres are captured when the field takes focus. The field reports every keystroke,
 * so without this, retyping the displayed value would compare against the partial entry instead
 * (typing "20" passes through "2"). Retyping the value shown on focus keeps the stored depth exactly.
 */
export function DepthField({
  label,
  valueM,
  units,
  onChange,
  bound = "free",
  gridM,
  min,
  hint,
  error,
  disabled,
}: {
  readonly label: string;
  readonly valueM: number;
  readonly units: UnitPreferences["depth"];
  readonly onChange: (value: Meters) => void;
  readonly bound?: DepthEntryBound;
  /** Stop grid for switch-depth aliasing; the plan's stop increment. */
  readonly gridM?: number;
  readonly min?: number;
  readonly hint?: string;
  readonly error?: string;
  readonly disabled?: boolean;
}) {
  const focusM = useRef<number | undefined>(undefined);
  return <NumberInput
    error={error}
    hint={hint}
    label={label}
    disabled={disabled}
    min={min}
    onBlur={() => { focusM.current = undefined; }}
    onChange={(event) => onChange(resolveDepthEntry(Number(event.currentTarget.value), units, {
      focusM: focusM.current ?? valueM,
      gridM,
      bound,
    }))}
    onFocus={() => { focusM.current = valueM; }}
    step={depthInputStep(units)}
    value={Number.isFinite(valueM) ? depthInputValue(valueM, units) : ""}
  />;
}

/** Depth field that may be blank; blank reports `undefined` rather than 0. Reuses `resolveDepthEntry`. */
export function OptionalDepthField({
  label,
  valueM,
  units,
  onChange,
  bound = "free",
  gridM,
  min,
  hint,
  error,
  disabled,
}: {
  readonly label: string;
  readonly valueM: number | undefined;
  readonly units: UnitPreferences["depth"];
  readonly onChange: (value: Meters | undefined) => void;
  readonly bound?: DepthEntryBound;
  readonly gridM?: number;
  readonly min?: number;
  readonly hint?: string;
  readonly error?: string;
  readonly disabled?: boolean;
}) {
  const focusM = useRef<number | undefined>(undefined);
  return <NumberInput
    error={error}
    hint={hint}
    label={label}
    disabled={disabled}
    min={min}
    onBlur={() => { focusM.current = undefined; }}
    onChange={(event) => {
      const text = event.currentTarget.value.trim();
      if (text === "") {
        onChange(undefined);
        return;
      }
      onChange(resolveDepthEntry(Number(event.currentTarget.value), units, {
        focusM: focusM.current ?? valueM,
        gridM,
        bound,
      }));
    }}
    onFocus={() => { focusM.current = valueM; }}
    step={depthInputStep(units)}
    value={valueM !== undefined && Number.isFinite(valueM) ? depthInputValue(valueM, units) : ""}
  />;
}

/** A number field that stays blank until a value is entered; blank reports undefined, never 0. */
export function OptionalNumberField({
  label,
  value,
  onChange,
  step = 1,
  min,
  hint,
  error,
}: {
  readonly label: string;
  readonly value: number | undefined;
  readonly onChange: (value: number | undefined) => void;
  readonly step?: number;
  readonly min?: number;
  readonly hint?: string;
  readonly error?: string;
}) {
  return <NumberInput
    error={error}
    hint={hint}
    label={label}
    min={min}
    onChange={(event) => {
      const text = event.currentTarget.value.trim();
      onChange(text === "" ? undefined : Number(text));
    }}
    step={step}
    value={value !== undefined && Number.isFinite(value) ? value : ""}
  />;
}

export function TextField({ error, ...props }: Pick<TextFieldProps, "label" | "value" | "placeholder" | "spokenLabel" | "type"> & {
  readonly onChange: (value: string) => void;
  readonly error?: string;
}) {
  return <SharedTextField {...props} error={error && <InlineFlag tone="alert">{error}</InlineFlag>} />;
}

export function SelectField<T extends string>({ onChange, error, ...props }: Pick<SelectFieldProps, "label" | "hint" | "ref" | "spokenLabel"> & {
  readonly value: T;
  readonly options: readonly { readonly value: T; readonly label: string; readonly disabled?: boolean }[];
  readonly onChange: (value: T) => void;
  readonly error?: string;
}) {
  return <SharedSelectField {...props} error={error && <InlineFlag tone="alert">{error}</InlineFlag>} onChange={(value) => onChange(value as T)} />;
}

export function ToggleField({ hint, ...props }: {
  readonly label: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly hint?: string;
}) {
  return <div className="bf-toggle-field"><Checkbox {...props} description={hint} /></div>;
}
