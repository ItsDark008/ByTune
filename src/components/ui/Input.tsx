import { forwardRef, type InputHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { Search, X } from "lucide-react";

const INPUT_BASE =
  "w-full bg-[var(--bg-input)] border border-[var(--border-default)] text-ink placeholder:text-ink-ghost outline-none transition-colors focus:border-[var(--border-focus)] focus:bg-ink-hi/[0.075] disabled:opacity-45 disabled:pointer-events-none";

const INPUT_SIZES = {
  sm: "h-8 px-3 text-[12.5px] rounded-[10px]",
  md: "h-10 px-3.5 text-[13.5px] rounded-xl",
  lg: "h-11 px-4 text-[14px] rounded-xl",
} as const;

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  size?: keyof typeof INPUT_SIZES;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { size = "md", className = "", ...rest },
  ref
) {
  return <input ref={ref} className={`${INPUT_BASE} ${INPUT_SIZES[size]} ${className}`} {...rest} />;
});

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { className = "", ...rest },
  ref
) {
  return (
    <textarea
      ref={ref}
      className={`${INPUT_BASE} px-3.5 py-2.5 text-[13.5px] rounded-xl resize-none leading-relaxed ${className}`}
      {...rest}
    />
  );
});

export interface SearchFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size" | "value" | "onChange"> {
  value: string;
  onChange: (value: string) => void;
  size?: "sm" | "md" | "lg";
  pill?: boolean;
  containerClassName?: string;
}

/**
 * Unified search input with leading Search icon, clear button, and Escape-to-clear.
 */
export const SearchField = forwardRef<HTMLInputElement, SearchFieldProps>(function SearchField(
  { value, onChange, size = "md", pill = true, containerClassName = "", className = "", onKeyDown, ...rest },
  ref
) {
  const heightCls = size === "sm" ? "h-8 text-[12.5px]" : size === "lg" ? "h-12 text-[15px]" : "h-10 text-[13.5px]";
  const radiusCls = pill ? "rounded-full" : "rounded-xl";
  const padLeft = size === "lg" ? "pl-11" : "pl-9";
  const padRight = value ? "pr-8" : "pr-3.5";
  const iconPos = size === "lg" ? "left-4 w-4 h-4" : "left-3 w-3.5 h-3.5";

  return (
    <div className={`relative flex items-center ${containerClassName}`}>
      <Search className={`pointer-events-none absolute text-ink-faint ${iconPos}`} aria-hidden />
      <input
        ref={ref}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.preventDefault();
            e.stopPropagation();
            onChange("");
          }
          onKeyDown?.(e);
        }}
        className={`${INPUT_BASE} ${heightCls} ${radiusCls} ${padLeft} ${padRight} ${className}`}
        {...rest}
      />
      {value && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => onChange("")}
          className="absolute right-2 grid place-items-center w-6 h-6 rounded-full text-ink-faint hover:text-ink-hi hover:bg-ink-hi/[0.08] transition-colors"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
});
