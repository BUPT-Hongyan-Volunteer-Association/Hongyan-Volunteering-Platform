ALTER TABLE student_import_batch ADD COLUMN validation_lease_until timestamptz(3);
ALTER TABLE hour_import_batch ADD COLUMN validation_lease_until timestamptz(3);
CREATE INDEX student_import_validation_queue ON student_import_batch (created_at, id) WHERE status = 'validating';
CREATE INDEX hour_import_validation_queue ON hour_import_batch (created_at, id) WHERE status = 'validating';
