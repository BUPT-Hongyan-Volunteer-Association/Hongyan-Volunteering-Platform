BEGIN;

ALTER TABLE registration ADD COLUMN reapplication_used boolean NOT NULL DEFAULT false;

-- A submission following a withdrawal on the same registration is a completed reapplication.
UPDATE registration
SET reapplication_used = true
WHERE id IN (
  SELECT registration_id
  FROM registration_history
  WHERE status IN ('withdrawn', 'submitted')
  GROUP BY registration_id
  HAVING min(version) FILTER (WHERE status = 'withdrawn') < max(version) FILTER (WHERE status = 'submitted')
);

COMMIT;
