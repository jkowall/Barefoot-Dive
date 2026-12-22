import { type ComponentPropsWithRef, type InputHTMLAttributes, type ReactNode, type Ref, type SelectHTMLAttributes, useId } from "react";
import { CheckIcon, ChevronRightIcon, InlineFlag, SegmentedChoice } from "barefoot-design";
import { MixedIcon } from "./icons";

/*
 * Planner's fields in the shared package's frames and classes. Each one here needs something the
 * package's own component does not take yet: a number input with a step and limits, a select with
 * an error or a ref, a checkbox that is partly set, or an accessible name longer than its label.
 */

/** `errorId` identifies the error text so the control inside can reference it with `aria-describedby`. */
export function FieldGroup({ label, hint, error, errorId, children }: { readonly label: string; readonly hint?: string; readonly error?: string; readonly errorId?: string; readonly children: ReactNode }) {
  const id = useId();
  return <div aria-labelledby={id} className="bf-field" data-invalid={error ? "alert" : undefined} role="group">
    <span className="bf-field__label" id={id}>{label}</span>
    {children}
    {error ? <InlineFlag id={errorId} tone="alert">{error}</InlineFlag> : hint && <p className="bf-field__hint">{hint}</p>}
  </div>;
}

export function TextInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, "className">) {
  return <input {...props} className="bf-text-input" />;
}

export function SelectInput({ children, ...props }: Omit<SelectHTMLAttributes<HTMLSelectElement>, "className"> & { readonly ref?: Ref<HTMLSelectElement> }) {
  return <div className="bf-select">
    <select {...props} className="bf-text-input">{children}</select>
    <ChevronRightIcon className="bf-icon bf-select__chevron" />
  </div>;
}

const LABEL_UNIT = /^(.+) \((ft|m|min|%|psi|bar|L|ft³|L\/min|ft³\/min|°C)\)$/i;

/**
 * A number in the package's reading box, with the unit moved from the end of the label to the end
 * of the value. The input stays `type="number"`: how text becomes a number, the arrow-key step, and
 * the limits are the browser's, so the value a calculation receives does not depend on the styling.
 */
export function NumberInput({ label, hint, error, disabled, ...input }: Omit<InputHTMLAttributes<HTMLInputElement>, "className" | "id" | "type" | "aria-label"> & {
  readonly label: string;
  readonly hint?: string;
  readonly error?: string;
}) {
  const id = useId();
  const [, name = label, unit] = LABEL_UNIT.exec(label) ?? [];
  const aboutId = error || hint ? `${id}-about` : undefined;
  return <div className="bf-field bf-field--number" data-flagged={error ? "alert" : undefined}>
    <div className="bf-number" data-disabled={disabled ? "" : undefined}>
      <label className="bf-field__label" htmlFor={id}><span>{name}</span></label>
      <div className="bf-number__entry">
        <input {...input} aria-describedby={aboutId} aria-label={label} className="bf-number__input" disabled={disabled} id={id} type="number" />
        {unit && <span aria-hidden="true" className="bf-number__unit">{unit}</span>}
      </div>
    </div>
    {error ? <InlineFlag id={aboutId} tone="alert">{error}</InlineFlag> : hint && <p className="bf-field__hint" id={aboutId}>{hint}</p>}
  </div>;
}

/** A checkbox with an optional fuller accessible name, and a third, partly set state. */
export function CheckInput({ label, mixed = false, checked, disabled, onChange, ...input }: Omit<ComponentPropsWithRef<"input">, "className" | "type" | "onChange" | "ref"> & {
  readonly label: string;
  readonly mixed?: boolean;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  return <label className="bf-check" data-disabled={disabled ? "" : undefined}>
    <input
      {...input}
      checked={checked}
      className="bf-choice__input"
      disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.checked)}
      ref={(element) => { if (element) element.indeterminate = mixed; }}
      type="checkbox"
    />
    <span aria-hidden="true" className="bf-check__box" data-on={checked || mixed ? "" : undefined}>{mixed ? <MixedIcon /> : checked && <CheckIcon />}</span>
    <span>{label}</span>
  </label>;
}

/** Two or three options share one joined row; more stand as separate buttons. The label is always shown unless `hideLabel`. */
export function SegmentedControl<T extends string>({ label, value, options, onChange, hint, hideLabel = false }: { readonly label: string; readonly value: T; readonly options: readonly { readonly value: T; readonly label: string; readonly disabled?: boolean }[]; readonly onChange?: (value: T) => void; readonly hint?: string; readonly hideLabel?: boolean }) {
  if (options.length > 3) return <SegmentedChoice hint={hint} label={label} onChange={onChange} options={options} value={value} />;
  // A joined choice keeps its label and hint for screen readers, so the visible ones are hidden from them.
  const choice = <SegmentedChoice hint={hint} joined label={label} onChange={onChange} options={options} value={value} />;
  if (hideLabel) return choice;
  return <div className="bf-field">
    <span aria-hidden="true" className="bf-field__label">{label}</span>
    {choice}
    {hint && <p aria-hidden="true" className="bf-field__hint">{hint}</p>}
  </div>;
}
