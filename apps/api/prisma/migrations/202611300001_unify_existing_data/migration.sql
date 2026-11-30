BEGIN;

-- Keep the retirement checks and the identity lookup valid until commit.
LOCK TABLE registration, registration_history, hour_record, account, student,
           hour_import_batch, hour_import_row IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
    affected text;
BEGIN
    SELECT string_agg(record_key, ', ' ORDER BY record_key) INTO affected FROM (
        SELECT 'registration.statement ' || id AS record_key
        FROM registration WHERE statement IS NOT NULL
        UNION ALL
        SELECT format('registration_history.statement %s v%s', registration_id, version)
        FROM registration_history WHERE statement IS NOT NULL
        UNION ALL
        SELECT 'hour_record.reusable_facts ' || id
        FROM hour_record WHERE cardinality(reusable_facts) > 0
    ) AS retained_values;
    IF affected IS NOT NULL THEN
        RAISE EXCEPTION '待退役字段仍有数据，请核对记录：%', affected;
    END IF;
END $$;

CREATE TEMP TABLE preview_student_ids ON COMMIT DROP AS
SELECT r.batch_id, r.row_number, (
    SELECT s.id FROM student s JOIN account a ON a.id = s.account_id
    WHERE r.detail->'student_no' = to_jsonb(s.student_no::text)
      AND r.detail->'student_name' = to_jsonb(a.display_name)
) AS student_id
FROM hour_import_row r JOIN hour_import_batch b ON b.id = r.batch_id
WHERE b.status IN ('ready', 'pending_review') AND r.action IN ('add', 'correct', 'review_only', 'void')
  AND NULLIF(r.detail->>'student_id', '') IS NULL;

DO $$
DECLARE
    unmatched text;
BEGIN
    SELECT string_agg(format('%s 第 %s 行', batch_id, row_number), ', ' ORDER BY batch_id, row_number)
      INTO unmatched FROM preview_student_ids WHERE student_id IS NULL;
    IF unmatched IS NOT NULL THEN
        RAISE EXCEPTION '预览行与学生档案不匹配，请核对批次：%', unmatched;
    END IF;
END $$;

UPDATE hour_import_row r SET detail = jsonb_set(r.detail, '{student_id}', to_jsonb(p.student_id))
FROM preview_student_ids p WHERE r.batch_id = p.batch_id AND r.row_number = p.row_number;

ALTER TABLE registration DROP COLUMN statement;
ALTER TABLE registration_history DROP COLUMN statement;
ALTER TABLE hour_record DROP COLUMN reusable_facts;

COMMIT;
