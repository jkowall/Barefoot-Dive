import { useCallback, useMemo, useState } from "react";

/** Which folded rows are open, by a key of the caller's. A row that was never touched has no entry. */
export type Folds = {
  readonly isOpen: (key: string, byDefault?: boolean) => boolean;
  readonly set: (key: string, open: boolean) => void;
  /** Keeps a row as it was when what it is keyed by gets a new name. */
  readonly rename: (from: string, to: string) => void;
};

/** Held by a page, so that rows stay open while it switches between Setup and Review. */
export function useFolds(): Folds {
  const [open, setOpen] = useState<Readonly<Record<string, boolean>>>({});
  const set = useCallback((key: string, next: boolean) => setOpen((current) => current[key] === next ? current : { ...current, [key]: next }), []);
  const rename = useCallback((from: string, to: string) => setOpen((current) => {
    if (from === to || current[from] === undefined) return current;
    const { [from]: kept, ...others } = current;
    return { ...others, [to]: kept };
  }), []);
  return useMemo(() => ({ isOpen: (key, byDefault = false) => open[key] ?? byDefault, set, rename }), [open, rename, set]);
}
