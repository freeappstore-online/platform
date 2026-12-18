/** Imported by generated workers, including updates accepted by legacy SDK clients. */
export const pwaWorkerLifecycleSource = `self.addEventListener('message', (event) => {
  if (!event.data || event.data.type !== 'SKIP_WAITING') return;
  // Workbox's default message handler does not extend the event lifetime. A
  // stopped/suspended worker must stay alive until this accepted request settles.
  event.stopImmediatePropagation();
  event.waitUntil(self.skipWaiting());
});
`;
