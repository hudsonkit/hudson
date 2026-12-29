/** A visible split can keep drawing without being the keyboard target. */
export function terminalFocusAction({
  visible, active, ownsFocus, requestFocus,
}: {
  visible: boolean;
  active: boolean;
  ownsFocus: boolean;
  /** Explicit selection or initial readiness with no competing responder. */
  requestFocus: boolean;
}): 'release' | 'focus' | 'preserve' {
  if (!visible || !active) return ownsFocus ? 'release' : 'preserve';
  return requestFocus && !ownsFocus ? 'focus' : 'preserve';
}
