import { type InputHTMLAttributes, type ReactNode, useId } from "react";
import { InlineFlag, SegmentedChoice } from "barefoot-design";


/** `errorId` identifies the error text so the control inside can reference it with `aria-describedby`. */
export function FieldGroup({ label, hint, error, errorId, children }: { readonly label: string; readonly hint?: string; readonly error?: string; readonly errorId?: string; readonly children: ReactNode }) {
  const id = useId();
  return <div aria-labelledby={id} className="bf-field" data-invalid={error ? "alert" : undefined} role="group">
    <span className="bf-field__label" id={id}>{label}</span>
    {children}
    {error ? <InlineFlag id={errorId} tone="alert">{error}</InlineFlag> : hint && <p className="bf-field__hint">{hint}</p>}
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

/** Two or three options share one joined row; more stand as separate buttons. The label is always shown unless `hideLabel`. */
export function SegmentedControl<T extends string>({ options, hideLabel = false, ...props }: { readonly label: string; readonly value: T; readonly options: readonly { readonly value: T; readonly label: string; readonly disabled?: boolean }[]; readonly onChange?: (value: T) => void; readonly hint?: string; readonly hideLabel?: boolean }) {
  return <SegmentedChoice {...props} joined={options.length <= 3} labelShown={!hideLabel} options={options} />;
}
