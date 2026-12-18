import { useSyncExternalStore } from 'react';
import { getPwaUpdateAvailable, subscribePwaUpdates } from '../pwa.js';
/** Place in a relatively positioned Settings/Profile icon. */
export function PwaUpdateIndicator() {
  const available = useSyncExternalStore(subscribePwaUpdates, getPwaUpdateAvailable, () => false);
  return available ? (
    <span
      role="status"
      aria-label="Update available"
      className="absolute right-[6px] top-[6px] h-[8px] w-[8px] rounded-full bg-danger"
    />
  ) : null;
}
