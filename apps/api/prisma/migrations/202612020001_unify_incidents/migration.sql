BEGIN;
ALTER TABLE incident ADD COLUMN kind text CHECK (kind IN ('late','absent','unregistered_participation','other'));
ALTER TABLE incident ADD CONSTRAINT incident_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE incident ADD CONSTRAINT incident_student_id_fkey FOREIGN KEY (student_id) REFERENCES student(id) ON DELETE RESTRICT ON UPDATE CASCADE;
DROP TABLE attendance_record;
DROP TYPE "AttendanceStatus";
COMMIT;
