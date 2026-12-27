import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function cnPart<S>(
  base: ClassValue,
  className?: string | ((state: S) => string | undefined),
): string | ((state: S) => string | undefined) {
  if (typeof className === 'function') {
    return (state: S) => twMerge(clsx(base), className(state));
  }
  return twMerge(clsx(base), className);
}
