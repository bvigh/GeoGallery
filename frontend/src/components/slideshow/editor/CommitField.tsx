import { useId, useLayoutEffect, useState, type KeyboardEvent } from "react";
import { cn } from "@/lib/utils";

interface CommitFieldProps {
  label: string;
  // The value as stored, in the field's words. A new value (another entry, an undo) replaces what
  // was typed.
  value: string;
  // The entries the field sets differ (value is then ""): an empty field is a value of its own,
  // the default for all of them, and counts as a change once the author typed in the field or
  // pressed Enter.
  mixed?: boolean;
  // A new resetKey starts the field afresh as a new value does, the focus staying in it: the host
  // says by it that what was typed is not for what the field sets now.
  resetKey?: string | number;
  placeholder?: string;
  // A line under the field, such as what an empty field means.
  hint?: string;
  // Takes the typed text: null when it was stored, else why it was refused, which the field says
  // while it keeps the text.
  onCommit: (text: string) => string | null;
  className?: string;
  inputClassName?: string;
}

// A text field that changes the slideshow only when the author is done typing: on Enter or when it
// loses the focus, and only when the text differs from the stored value, so tabbing through a field
// changes nothing. Escape puts the stored value back. Numbers are typed as text: "2,5" and "1:05"
// are read too (parseSeconds), and inputmode brings up a number pad on a phone. On a mixed field
// the empty text the field starts with is a value too: emptied after typing, or with Enter, it is
// committed, while tabbing through still changes nothing.
export function CommitField({ label, value, mixed = false, resetKey, placeholder, hint, onCommit, className, inputClassName }: CommitFieldProps) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  const [problem, setProblem] = useState<string | null>(null);
  // The author typed since the field last showed the stored value.
  const [typed, setTyped] = useState(false);

  // Before the paint, so a stored change never shows the old text for a frame.
  useLayoutEffect(() => {
    setDraft(value);
    setProblem(null);
    setTyped(false);
  }, [value, mixed, resetKey]);

  // byEnter: the author asked for it, unlike a blur, which tabbing through the field also gives.
  function commit(byEnter: boolean) {
    if (draft === value && !(mixed && (typed || byEnter))) {
      setProblem(null);
      return;
    }
    const refused = onCommit(draft);
    setProblem(refused);
    // Stored: the field shows the value as stored ("5" for "5.0"); a new value comes with the next
    // render and replaces this.
    if (refused === null) {
      setDraft(value);
      setTyped(false);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      commit(true);
    } else if (e.key === "Escape" && (draft !== value || problem !== null || typed)) {
      // The typing is undone; an Escape with nothing typed is left alone.
      e.preventDefault();
      setDraft(value);
      setProblem(null);
      setTyped(false);
    }
  }

  const described = [problem && `${id}-problem`, hint && `${id}-hint`].filter(Boolean).join(" ") || undefined;
  return (
    <div className={cn("space-y-1", className)}>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={draft}
        placeholder={placeholder}
        aria-invalid={problem !== null || undefined}
        aria-describedby={described}
        onChange={(e) => {
          setDraft(e.target.value);
          setTyped(true);
        }}
        onBlur={() => commit(false)}
        onKeyDown={onKeyDown}
        className={cn(
          "w-full rounded-md border bg-background px-2 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary aria-[invalid=true]:border-destructive touch:min-h-11",
          inputClassName,
        )}
      />
      {problem && (
        <p id={`${id}-problem`} className="text-xs text-destructive">
          {problem}
        </p>
      )}
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  );
}
