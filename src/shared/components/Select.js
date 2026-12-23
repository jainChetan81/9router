"use client";

import { useId } from "react";
import { cn } from "@/shared/utils/cn";

const SIZES = { sm: "h-9 py-1", md: "py-2.5", lg: "py-3" };

export default function Select({
  label,
  options = [],
  value,
  onChange,
  placeholder = "Select an option",
  error,
  hint,
  disabled = false,
  required = false,
  className,
  selectClassName,
  size = "md",
  ...props
}) {
  const generatedId = useId();
  const { id: providedId, ...selectProps } = props;
  const selectId = providedId || generatedId;
  const errorId = `${selectId}-error`;
  const hintId = `${selectId}-hint`;
  const describedBy = [
    error ? errorId : null,
    hint && !error ? hintId : null,
    selectProps["aria-describedby"],
  ].filter(Boolean).join(" ") || undefined;

  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {label && (
        <label htmlFor={selectId} className="text-sm font-medium text-text-main">
          {label}
          {required && <span className="text-red-500 ml-1">*</span>}
        </label>
      )}
      <div className="relative">
        <select
          {...selectProps}
          id={selectId}
          value={value}
          onChange={onChange}
          disabled={disabled}
          required={required}
          aria-required={required || undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          aria-errormessage={error ? errorId : undefined}
          className={cn(
            "w-full px-3.5 pr-10 text-text-main",
            SIZES[size] || SIZES.md,
            "lg-inset rounded-[14px] appearance-none",
            "focus:outline-none focus:ring-2 focus:ring-brand-500/25 focus:border-brand-500/40 focus:bg-white/55 dark:focus:bg-white/8",
            "transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed",
            "text-[16px] sm:text-sm",
            error && "ring-1 ring-red-500 focus:ring-2 focus:ring-red-500/40 border-red-500/40",
            selectClassName
          )}
        >
          <option value="" disabled>
            {placeholder}
          </option>
          {/* Options with a `group` render inside <optgroup label={groupLabel}>, in first-seen order. */}
          {options.map((option, i) => {
            if (!option.group) return <option key={option.value} value={option.value}>{option.label}</option>;
            if (options.findIndex(o => o.group === option.group) !== i) return null;
            return (
              <optgroup key={`g:${option.group}`} label={option.groupLabel || option.group}>
                {options.filter(o => o.group === option.group).map(o => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </optgroup>
            );
          })}
        </select>
      </div>
      {error && (
        <p id={errorId} role="alert" className="text-xs text-red-500 flex items-center gap-1">
          <span aria-hidden="true" className="material-symbols-outlined text-[14px]">error</span>
          {error}
        </p>
      )}
      {hint && !error && (
        <p id={hintId} className="text-xs text-text-muted">{hint}</p>
      )}
    </div>
  );
}
