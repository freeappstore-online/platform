-- #1062: human audio publishes after technical/licence checks, without owner pre-review.
-- Activate still-valid legacy pending work, retaining the one-current-recording contract.
-- Newest created_at/id wins deterministically; withdrawn/rejected/expired versions stay out.
UPDATE human_readings AS r SET status='withdrawn'
WHERE r.status IN ('pending','approved')
  AND EXISTS (
    SELECT 1 FROM human_readings newer
    JOIN human_reading_items i ON i.app_id=newer.app_id AND i.key=newer.item_key
      AND i.text_hash=newer.text_hash AND i.active=1
    JOIN apps a ON a.id=newer.app_id AND (a.store IS NULL OR a.store='apps')
    JOIN users u ON u.id=newer.user_id
    WHERE newer.app_id=r.app_id AND newer.item_key=r.item_key
      AND newer.status IN ('pending','approved')
      AND (newer.status='approved' OR newer.created_at > (unixepoch()*1000 - 2592000000))
      AND (NOT EXISTS(SELECT 1 FROM human_reading_items old_i
        WHERE old_i.app_id=r.app_id AND old_i.key=r.item_key AND old_i.text_hash=r.text_hash AND old_i.active=1)
        OR newer.created_at > r.created_at OR (newer.created_at=r.created_at AND newer.id > r.id))
  );
UPDATE human_readings AS r SET status='approved'
WHERE r.status='pending' AND r.created_at > (unixepoch()*1000 - 2592000000)
  AND EXISTS (SELECT 1 FROM human_reading_items i WHERE i.app_id=r.app_id AND i.key=r.item_key
    AND i.text_hash=r.text_hash AND i.active=1)
  AND EXISTS (SELECT 1 FROM users u WHERE u.id=r.user_id)
  AND EXISTS (SELECT 1 FROM apps a WHERE a.id=r.app_id AND (a.store IS NULL OR a.store='apps'));
