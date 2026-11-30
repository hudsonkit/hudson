import type { KeyboardEvent } from 'react';

/**
 * Arrow-key movement for a roving-tabindex group whose items are siblings.
 * Focuses the next item and returns its index, or null when the key isn't ours.
 */
export function rove(e: KeyboardEvent<HTMLElement>, index: number, count: number, axis: 'both' | 'vertical' = 'both'): number | null {
  if (e.altKey || e.ctrlKey || e.metaKey) return null;
  const sideways = axis === 'both';
  let next: number;
  if (e.key === 'ArrowDown' || (sideways && e.key === 'ArrowRight')) next = (index + 1) % count;
  else if (e.key === 'ArrowUp' || (sideways && e.key === 'ArrowLeft')) next = (index - 1 + count) % count;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = count - 1;
  else return null;
  e.preventDefault();
  (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  return next;
}
