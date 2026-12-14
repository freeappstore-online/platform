/** Latest known app change, using the same history as the detail-page changelog. */
function lastUpdated(history) {
  const candidates = [
    history?.commits?.[0]?.commit?.author?.date,
    history?.meta?.pushed_at,
    history?.meta?.created_at,
  ];
  for (const value of candidates) {
    if (!value) continue;
    const timestamp = Date.parse(value);
    if (Number.isFinite(timestamp)) return new Date(timestamp).toISOString();
  }
  return null;
}

module.exports = { lastUpdated };
