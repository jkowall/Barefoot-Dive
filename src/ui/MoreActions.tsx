import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { MoreIcon } from "./icons";

/** A record's less common actions, behind one button. A press on any of them closes the group and gives the focus back to the button. */
export function MoreActions({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const groupId = useId();

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  return <div
    className="bf-more"
    onBlur={(event) => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={(event) => {
      if (event.key !== "Escape" || !open) return;
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    }}
    ref={rootRef}
  >
    <button
      aria-controls={open ? groupId : undefined}
      aria-expanded={open}
      aria-label={label}
      className="bf-icon-button"
      onClick={() => setOpen(!open)}
      ref={buttonRef}
      type="button"
    ><MoreIcon /></button>
    {open && <div
      aria-label={label}
      className="bf-more__group"
      id={groupId}
      onClick={() => setOpen(false)}
      // Before the action runs, so that a dialog it opens gives the focus back to this button.
      onClickCapture={() => buttonRef.current?.focus()}
      role="group"
    >{children}</div>}
  </div>;
}
