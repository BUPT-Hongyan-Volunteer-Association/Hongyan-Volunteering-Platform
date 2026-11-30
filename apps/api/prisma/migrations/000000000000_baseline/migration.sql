-- 鸿雁志愿服务平台数据库基线。历史开发库的切换步骤见 README。

BEGIN;

SET LOCAL default_table_access_method = heap;

-- 枚举

CREATE TYPE "AttendanceStatus" AS ENUM (
    'late',
    'absent',
    'excused',
    'other',
    'unregistered_participation'
);

CREATE TYPE "MemberRole" AS ENUM (
    'owner',
    'collaborator'
);

CREATE TYPE "Role" AS ENUM (
    'student',
    'organizer',
    'reviewer',
    'tech_admin'
);

-- 触发器函数

CREATE FUNCTION close_recruitment_requests() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    WITH cancelled AS (
        UPDATE exit_request q SET status = 'cancelled', version = q.version + 1,
            updated_at = CURRENT_TIMESTAMP
        FROM registration r WHERE r.id = q.registration_id AND r.activity_id = NEW.id AND q.status = 'pending'
        RETURNING q.id, q.kind, r.student_id
    )
    INSERT INTO notification_event(id,event_type,event_key,activity_id,resource_id,payload,updated_at)
        SELECT gen_random_uuid(),'request_decided','request_cancelled:' || id,NEW.id,id,
            jsonb_build_object('student_id',student_id,'kind',kind,'status','cancelled'),CURRENT_TIMESTAMP
        FROM cancelled;
    RETURN NEW;
END $$;

CREATE FUNCTION close_terminal_gathering_receipts() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    UPDATE notice_receipt r SET follow_up_closed = true
    FROM notice n WHERE n.id = r.notice_id AND n.activity_id = NEW.id
      AND n.notice_kind = 'gathering' AND n.is_current AND NOT r.follow_up_closed;
    RETURN NEW;
END $$;

CREATE FUNCTION retire_gathering_supplements() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    UPDATE notice SET is_current=false, version=version+1, updated_at=CURRENT_TIMESTAMP
    WHERE source_notice_id=NEW.id AND is_current;
    RETURN NEW;
END $$;

-- 业务表

CREATE TABLE account (
    id uuid NOT NULL,
    username text NOT NULL,
    display_name text NOT NULL,
    password_hash text,
    must_change_password boolean DEFAULT true NOT NULL,
    active boolean DEFAULT true NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    roles_version integer DEFAULT 1 NOT NULL
);

CREATE TABLE activity (
    id uuid NOT NULL,
    activity_code text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    team_version integer DEFAULT 1 NOT NULL,
    working_revision integer NOT NULL,
    published_revision integer,
    deleted_at timestamp(3) with time zone
);

CREATE TABLE activity_change_event (
    review_id uuid NOT NULL,
    activity_id uuid NOT NULL,
    student_id uuid NOT NULL,
    revision integer NOT NULL,
    changed_fields text[],
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

-- 活动编号序列

CREATE SEQUENCE activity_code_seq
    START WITH 10001
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- 业务表

CREATE TABLE activity_group_image (
    id uuid NOT NULL,
    activity_id uuid NOT NULL,
    media_type text NOT NULL,
    contents bytea NOT NULL
);

CREATE TABLE activity_member (
    activity_id uuid NOT NULL,
    account_id uuid NOT NULL,
    member_role "MemberRole" NOT NULL
);

CREATE TABLE activity_review (
    id uuid NOT NULL,
    activity_id uuid NOT NULL,
    revision integer NOT NULL,
    previous_revision integer,
    version integer DEFAULT 1 NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    submitted_by uuid NOT NULL,
    reviewed_by uuid,
    reason text,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    reviewed_at timestamp(3) with time zone
);

CREATE TABLE activity_revision (
    activity_id uuid NOT NULL,
    revision integer NOT NULL,
    revision_state text NOT NULL,
    content jsonb NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    approved_at timestamp(3) with time zone
);

CREATE TABLE attendance_record (
    id uuid NOT NULL,
    activity_id uuid NOT NULL,
    student_id uuid NOT NULL,
    service_date date NOT NULL,
    status "AttendanceStatus" NOT NULL,
    reason text,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    cleared_at timestamp(3) with time zone
);

CREATE TABLE audit_event (
    id uuid NOT NULL,
    actor_id uuid NOT NULL,
    action text NOT NULL,
    resource_type text NOT NULL,
    resource_id uuid NOT NULL,
    reason text,
    before jsonb,
    after jsonb,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE command_receipt (
    account_id uuid NOT NULL,
    method text NOT NULL,
    path text NOT NULL,
    key text NOT NULL,
    digest text NOT NULL,
    response jsonb NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE evidence_file (
    id uuid NOT NULL,
    purpose text NOT NULL,
    name text NOT NULL,
    size integer NOT NULL,
    content_type text NOT NULL,
    contents bytea NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    uploaded_by uuid NOT NULL,
    activity_id uuid NOT NULL,
    target_id uuid,
    source_file_id uuid,
    batch_id uuid,
    appeal_id uuid,
    incident_id uuid
);

CREATE TABLE exit_request (
    id uuid NOT NULL,
    registration_id uuid NOT NULL,
    reason text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    decision_reason text,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    kind text DEFAULT 'exit'::text NOT NULL,
    CONSTRAINT exit_request_kind_check CHECK ((kind = ANY (ARRAY['exit'::text, 'restoration'::text]))),
    CONSTRAINT exit_request_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'withdrawn'::text, 'cancelled'::text])))
);

CREATE TABLE export_job (
    id uuid NOT NULL,
    actor_id uuid NOT NULL,
    type text NOT NULL,
    scope jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    file_name text,
    content_type text,
    size integer,
    contents bytea,
    error_message text,
    expires_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL
);

CREATE TABLE hour_appeal (
    id uuid NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    student_id uuid NOT NULL,
    activity_id uuid NOT NULL,
    target_type text NOT NULL,
    target_id uuid,
    service_date date NOT NULL,
    requested_hours numeric(4,1),
    description text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    resolution text,
    correction_batch_id uuid,
    correction_group_id uuid,
    result_hour_record_ids uuid[] DEFAULT ARRAY[]::uuid[],
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL
);

CREATE TABLE hour_correction_group (
    id uuid NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    status text DEFAULT 'pending_review'::text NOT NULL,
    reason text NOT NULL,
    submitted_by uuid NOT NULL,
    reviewed_by uuid,
    reviewed_at timestamp(3) with time zone,
    decision_reason text,
    appeal_id uuid,
    items jsonb NOT NULL,
    source_record_ids uuid[],
    warnings jsonb NOT NULL,
    warning_snapshot_hash text NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE hour_correction_group_activity (
    group_id uuid NOT NULL,
    activity_id uuid NOT NULL
);

CREATE TABLE hour_fact_review (
    id uuid NOT NULL,
    activity_id uuid NOT NULL,
    student_id uuid NOT NULL,
    service_date date NOT NULL,
    fact text NOT NULL,
    result jsonb NOT NULL,
    incident_id uuid,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE hour_import_batch (
    id uuid NOT NULL,
    activity_id uuid NOT NULL,
    source_file_id uuid,
    report_file_id uuid,
    submitted_by uuid NOT NULL,
    validation_by uuid NOT NULL,
    mode text NOT NULL,
    status text DEFAULT 'validating'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    retry_count integer DEFAULT 0 NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    metadata jsonb NOT NULL,
    summary jsonb NOT NULL,
    decision_reason text,
    reviewed_at timestamp(3) with time zone,
    reviewed_by uuid,
    submitted_at timestamp(3) with time zone,
    void_record_id uuid
);

CREATE TABLE hour_import_file (
    id uuid NOT NULL,
    activity_id uuid NOT NULL,
    name text NOT NULL,
    purpose text NOT NULL,
    size integer NOT NULL,
    contents bytea NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE hour_import_row (
    batch_id uuid NOT NULL,
    row_number integer NOT NULL,
    action text NOT NULL,
    needs_review boolean NOT NULL,
    detail jsonb NOT NULL
);

CREATE TABLE hour_ledger_lock (
    key text NOT NULL
);

CREATE TABLE hour_record (
    id uuid NOT NULL,
    student_id uuid NOT NULL,
    activity_id uuid NOT NULL,
    service_date date NOT NULL,
    version integer NOT NULL,
    status text NOT NULL,
    hours numeric(4,1) NOT NULL,
    origin_schedule_revision integer NOT NULL,
    misconduct_reported text NOT NULL,
    misconduct_version integer NOT NULL,
    misconduct_fact text,
    batch_id uuid,
    correction_group_id uuid,
    created_at timestamp(3) with time zone,
    remark text,
    reviewed_at timestamp(3) with time zone,
    supersedes_record_id uuid,
    updated_at timestamp(3) with time zone,
    voided_by_batch_id uuid,
    voided_by_group_id uuid,
    CONSTRAINT hour_record_single_origin CHECK ((num_nonnulls(batch_id, correction_group_id) <= 1)),
    CONSTRAINT hour_record_valid_values CHECK (((status = ANY (ARRAY['current'::text, 'superseded'::text, 'voided'::text])) AND (hours > (0)::numeric) AND (version >= 1) AND (origin_schedule_revision >= 1) AND (misconduct_version >= 0) AND (misconduct_reported = ANY (ARRAY['none'::text, 'reported'::text, 'not_provided'::text]))))
);

CREATE TABLE http_session (
    id_hash character(64) NOT NULL,
    csrf_token text NOT NULL,
    expires_at timestamp(3) with time zone NOT NULL,
    account_id uuid
);

CREATE TABLE incident (
    id uuid NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    activity_id uuid NOT NULL,
    student_id uuid NOT NULL,
    service_date date NOT NULL,
    occurred_at timestamp(3) with time zone,
    facts text NOT NULL,
    status text NOT NULL,
    source_type text NOT NULL,
    source_batch_id uuid,
    source_row_number integer,
    submitted_by uuid NOT NULL,
    reviewed_by uuid,
    review_reason text,
    revoked_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL,
    student_evidence_note text,
    student_visible_file_ids uuid[] DEFAULT ARRAY[]::uuid[],
    student_summary text
);

CREATE TABLE login_window (
    key text NOT NULL,
    attempts integer NOT NULL,
    expires_at timestamp(3) with time zone NOT NULL
);

CREATE TABLE notice (
    id uuid NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    activity_id uuid NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    requires_ack boolean DEFAULT true NOT NULL,
    notice_kind text NOT NULL,
    information_version integer DEFAULT 1 NOT NULL,
    source_notice_id uuid,
    supersedes_id uuid,
    is_current boolean DEFAULT true NOT NULL,
    published_by uuid,
    source_event_id uuid,
    base_revision integer,
    source_revision integer,
    published_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL
);

CREATE TABLE notice_receipt (
    notice_id uuid NOT NULL,
    student_id uuid NOT NULL,
    read_at timestamp(3) with time zone,
    acknowledged_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    follow_up_closed boolean DEFAULT false NOT NULL
);

CREATE TABLE notification_event (
    id uuid NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    event_type text NOT NULL,
    event_key text NOT NULL,
    activity_id uuid,
    resource_id uuid NOT NULL,
    source_revision integer,
    payload jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    last_error text,
    last_retry_reason text,
    next_retry_at timestamp(3) with time zone,
    delivered_at timestamp(3) with time zone,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone NOT NULL
);

CREATE TABLE questionnaire_answer (
    response_id uuid NOT NULL,
    question_id uuid NOT NULL,
    "position" integer NOT NULL,
    title text NOT NULL,
    type text NOT NULL,
    text text,
    option_ids uuid[] NOT NULL,
    labels text[] NOT NULL
);

CREATE TABLE questionnaire_response (
    id uuid NOT NULL,
    activity_id uuid NOT NULL,
    student_id uuid NOT NULL,
    questionnaire_version text NOT NULL,
    questions jsonb NOT NULL
);

CREATE TABLE registration (
    id uuid NOT NULL,
    student_id uuid NOT NULL,
    activity_id uuid NOT NULL,
    status text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    submitted_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    decision_reason text,
    item_id uuid DEFAULT '00000000-0000-0000-0000-000000000000'::uuid NOT NULL,
    item_label text,
    response_id uuid
);

CREATE TABLE registration_history (
    registration_id uuid NOT NULL,
    version integer NOT NULL,
    status text NOT NULL,
    submitted_at timestamp(3) with time zone NOT NULL,
    decision_reason text,
    changed_at timestamp(3) with time zone,
    actor_id uuid,
    response_id uuid
);

CREATE TABLE role_grant (
    account_id uuid NOT NULL,
    role "Role" NOT NULL,
    expires_at timestamp(3) with time zone
);

CREATE TABLE student (
    id uuid NOT NULL,
    account_id uuid NOT NULL,
    student_no character(10) NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    grade text,
    class_name text,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    college text
);

CREATE TABLE student_import_batch (
    id uuid NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    status text DEFAULT 'validating'::text NOT NULL,
    source_hash text NOT NULL,
    source_name text NOT NULL,
    source_data bytea NOT NULL,
    row_count integer DEFAULT 0 NOT NULL,
    created_count integer DEFAULT 0 NOT NULL,
    skipped_count integer DEFAULT 0 NOT NULL,
    error_count integer DEFAULT 0 NOT NULL,
    error_message text,
    created_by uuid NOT NULL,
    created_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(3) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE student_import_row (
    batch_id uuid NOT NULL,
    row_number integer NOT NULL,
    action text NOT NULL,
    student_no text,
    name text,
    grade text,
    class_name text,
    raw_values jsonb NOT NULL,
    errors jsonb NOT NULL,
    resulting_account_status text,
    college text
);

-- 主键、唯一约束和检查约束

ALTER TABLE ONLY account
    ADD CONSTRAINT account_pkey PRIMARY KEY (id);

ALTER TABLE ONLY activity_change_event
    ADD CONSTRAINT activity_change_event_pkey PRIMARY KEY (review_id, student_id);

ALTER TABLE ONLY activity_group_image
    ADD CONSTRAINT activity_group_image_pkey PRIMARY KEY (id);

ALTER TABLE ONLY activity_member
    ADD CONSTRAINT activity_member_pkey PRIMARY KEY (activity_id, account_id);

ALTER TABLE ONLY activity
    ADD CONSTRAINT activity_pkey PRIMARY KEY (id);

ALTER TABLE ONLY activity_review
    ADD CONSTRAINT activity_review_pkey PRIMARY KEY (id);

ALTER TABLE ONLY activity_revision
    ADD CONSTRAINT activity_revision_pkey PRIMARY KEY (activity_id, revision);

ALTER TABLE ONLY attendance_record
    ADD CONSTRAINT attendance_record_pkey PRIMARY KEY (id);

ALTER TABLE ONLY audit_event
    ADD CONSTRAINT audit_event_pkey PRIMARY KEY (id);

ALTER TABLE ONLY command_receipt
    ADD CONSTRAINT command_receipt_pkey PRIMARY KEY (account_id, method, path, key);

ALTER TABLE ONLY evidence_file
    ADD CONSTRAINT evidence_file_pkey PRIMARY KEY (id);

ALTER TABLE ONLY exit_request
    ADD CONSTRAINT exit_request_pkey PRIMARY KEY (id);

ALTER TABLE ONLY export_job
    ADD CONSTRAINT export_job_pkey PRIMARY KEY (id);

ALTER TABLE ONLY hour_appeal
    ADD CONSTRAINT hour_appeal_pkey PRIMARY KEY (id);

ALTER TABLE ONLY hour_correction_group_activity
    ADD CONSTRAINT hour_correction_group_activity_pkey PRIMARY KEY (group_id, activity_id);

ALTER TABLE ONLY hour_correction_group
    ADD CONSTRAINT hour_correction_group_pkey PRIMARY KEY (id);

ALTER TABLE ONLY hour_fact_review
    ADD CONSTRAINT hour_fact_review_pkey PRIMARY KEY (id);

ALTER TABLE ONLY hour_import_batch
    ADD CONSTRAINT hour_import_batch_pkey PRIMARY KEY (id);

ALTER TABLE ONLY hour_import_file
    ADD CONSTRAINT hour_import_file_pkey PRIMARY KEY (id);

ALTER TABLE ONLY hour_import_row
    ADD CONSTRAINT hour_import_row_pkey PRIMARY KEY (batch_id, row_number);

ALTER TABLE ONLY hour_ledger_lock
    ADD CONSTRAINT hour_ledger_lock_pkey PRIMARY KEY (key);

ALTER TABLE ONLY hour_record
    ADD CONSTRAINT hour_record_pkey PRIMARY KEY (id);

-- 检查约束

ALTER TABLE hour_record
    ADD CONSTRAINT hour_record_requires_origin CHECK ((num_nonnulls(batch_id, correction_group_id) = 1)) NOT VALID;

-- 主键、唯一约束和检查约束

ALTER TABLE ONLY http_session
    ADD CONSTRAINT http_session_pkey PRIMARY KEY (id_hash);

ALTER TABLE ONLY incident
    ADD CONSTRAINT incident_pkey PRIMARY KEY (id);

ALTER TABLE ONLY login_window
    ADD CONSTRAINT login_window_pkey PRIMARY KEY (key);

ALTER TABLE ONLY notice
    ADD CONSTRAINT notice_pkey PRIMARY KEY (id);

ALTER TABLE ONLY notice_receipt
    ADD CONSTRAINT notice_receipt_pkey PRIMARY KEY (notice_id, student_id);

ALTER TABLE ONLY notification_event
    ADD CONSTRAINT notification_event_pkey PRIMARY KEY (id);

ALTER TABLE ONLY questionnaire_answer
    ADD CONSTRAINT questionnaire_answer_pkey PRIMARY KEY (response_id, question_id);

ALTER TABLE ONLY questionnaire_response
    ADD CONSTRAINT questionnaire_response_activity_id_student_id_questionnaire_key UNIQUE (activity_id, student_id, questionnaire_version);

ALTER TABLE ONLY questionnaire_response
    ADD CONSTRAINT questionnaire_response_pkey PRIMARY KEY (id);

ALTER TABLE ONLY registration_history
    ADD CONSTRAINT registration_history_pkey PRIMARY KEY (registration_id, version);

ALTER TABLE ONLY registration
    ADD CONSTRAINT registration_pkey PRIMARY KEY (id);

ALTER TABLE ONLY role_grant
    ADD CONSTRAINT role_grant_pkey PRIMARY KEY (account_id, role);

ALTER TABLE ONLY student_import_batch
    ADD CONSTRAINT student_import_batch_pkey PRIMARY KEY (id);

ALTER TABLE ONLY student_import_row
    ADD CONSTRAINT student_import_row_pkey PRIMARY KEY (batch_id, row_number);

ALTER TABLE ONLY student
    ADD CONSTRAINT student_pkey PRIMARY KEY (id);

-- 索引

CREATE UNIQUE INDEX account_username_key ON account USING btree (username);

CREATE UNIQUE INDEX activity_activity_code_key ON activity USING btree (activity_code);

CREATE INDEX activity_change_event_activity_id_revision_idx ON activity_change_event USING btree (activity_id, revision);

CREATE INDEX activity_group_image_activity_id_idx ON activity_group_image USING btree (activity_id);

CREATE INDEX activity_member_account_id_idx ON activity_member USING btree (account_id);

CREATE UNIQUE INDEX activity_one_owner ON activity_member USING btree (activity_id) WHERE (member_role = 'owner'::"MemberRole");

CREATE UNIQUE INDEX activity_review_activity_id_revision_key ON activity_review USING btree (activity_id, revision);

CREATE INDEX activity_review_status_created_at_idx ON activity_review USING btree (status, created_at);

CREATE INDEX attendance_record_activity_id_cleared_at_service_date_idx ON attendance_record USING btree (activity_id, cleared_at, service_date);

CREATE UNIQUE INDEX attendance_record_activity_id_student_id_service_date_key ON attendance_record USING btree (activity_id, student_id, service_date);

CREATE INDEX audit_event_actor_id_created_at_idx ON audit_event USING btree (actor_id, created_at);

CREATE INDEX audit_event_created_at_idx ON audit_event USING btree (created_at);

CREATE INDEX audit_event_resource_id_created_at_idx ON audit_event USING btree (resource_id, created_at);

CREATE INDEX evidence_file_appeal_id_idx ON evidence_file USING btree (appeal_id);

CREATE INDEX evidence_file_batch_id_idx ON evidence_file USING btree (batch_id);

CREATE INDEX evidence_file_incident_id_idx ON evidence_file USING btree (incident_id);

CREATE UNIQUE INDEX exit_request_one_pending ON exit_request USING btree (registration_id) WHERE (status = 'pending'::text);

CREATE INDEX exit_request_registration_id_idx ON exit_request USING btree (registration_id);

CREATE INDEX export_job_actor_id_created_at_idx ON export_job USING btree (actor_id, created_at);

CREATE INDEX export_job_status_expires_at_idx ON export_job USING btree (status, expires_at);

CREATE INDEX hour_appeal_activity_id_status_created_at_idx ON hour_appeal USING btree (activity_id, status, created_at);

CREATE UNIQUE INDEX hour_appeal_open_missing ON hour_appeal USING btree (student_id, activity_id, service_date) WHERE ((status = ANY (ARRAY['pending'::text, 'in_review'::text])) AND (target_type = 'missing_hours'::text));

CREATE UNIQUE INDEX hour_appeal_open_record ON hour_appeal USING btree (student_id, target_type, target_id) WHERE ((status = ANY (ARRAY['pending'::text, 'in_review'::text])) AND (target_id IS NOT NULL));

CREATE INDEX hour_appeal_status_created_at_idx ON hour_appeal USING btree (status, created_at);

CREATE INDEX hour_appeal_student_id_created_at_idx ON hour_appeal USING btree (student_id, created_at);

CREATE INDEX hour_correction_group_activity_activity_id_idx ON hour_correction_group_activity USING btree (activity_id);

CREATE INDEX hour_correction_group_source_record_ids_idx ON hour_correction_group USING gin (source_record_ids);

CREATE INDEX hour_correction_group_status_created_at_idx ON hour_correction_group USING btree (status, created_at);

CREATE INDEX hour_fact_review_student_id_service_date_activity_id_idx ON hour_fact_review USING btree (student_id, service_date, activity_id);

CREATE INDEX hour_import_batch_activity_id_created_at_id_idx ON hour_import_batch USING btree (activity_id, created_at, id);

CREATE UNIQUE INDEX hour_import_batch_pending_void ON hour_import_batch USING btree (void_record_id) WHERE ((mode = 'void'::text) AND (status = 'pending_review'::text));

CREATE INDEX hour_import_batch_status_created_at_idx ON hour_import_batch USING btree (status, created_at);

CREATE INDEX hour_record_activity_id_service_date_idx ON hour_record USING btree (activity_id, service_date);

CREATE UNIQUE INDEX hour_record_current_key ON hour_record USING btree (student_id, service_date, activity_id) WHERE ((status = 'current'::text) AND ((batch_id IS NOT NULL) OR (correction_group_id IS NOT NULL)));

CREATE INDEX hour_record_student_id_service_date_activity_id_idx ON hour_record USING btree (student_id, service_date, activity_id);

CREATE INDEX http_session_account_id_idx ON http_session USING btree (account_id);

CREATE INDEX http_session_expires_at_idx ON http_session USING btree (expires_at);

CREATE INDEX incident_activity_id_student_id_service_date_idx ON incident USING btree (activity_id, student_id, service_date);

CREATE INDEX incident_student_id_status_created_at_idx ON incident USING btree (student_id, status, created_at);

CREATE INDEX login_window_expires_at_idx ON login_window USING btree (expires_at);

CREATE INDEX notice_activity_id_notice_kind_is_current_idx ON notice USING btree (activity_id, notice_kind, is_current);

CREATE INDEX notice_current_supplement_source ON notice USING btree (source_notice_id) WHERE ((source_notice_id IS NOT NULL) AND is_current);

CREATE INDEX notice_receipt_student_id_idx ON notice_receipt USING btree (student_id);

CREATE UNIQUE INDEX notice_source_event_id_key ON notice USING btree (source_event_id);

CREATE UNIQUE INDEX notice_source_version ON notice USING btree (activity_id, notice_kind, information_version) WHERE (source_notice_id IS NULL);

CREATE UNIQUE INDEX notification_decision_version ON notification_event USING btree (resource_id, ((payload ->> 'registration_version'::text))) WHERE (event_type = 'registration_decided'::text);

CREATE INDEX notification_event_activity_id_event_type_source_revision_idx ON notification_event USING btree (activity_id, event_type, source_revision);

CREATE UNIQUE INDEX notification_event_event_key_key ON notification_event USING btree (event_key);

CREATE INDEX notification_event_status_next_retry_at_idx ON notification_event USING btree (status, next_retry_at);

CREATE INDEX notification_registration_decision_resource ON notification_event USING btree (resource_id) WHERE (event_type = 'registration_decided'::text);

CREATE UNIQUE INDEX one_pending_review ON activity_review USING btree (activity_id) WHERE (status = 'pending'::text);

CREATE INDEX registration_activity_id_item_id_status_idx ON registration USING btree (activity_id, item_id, status);

CREATE UNIQUE INDEX registration_activity_id_student_id_item_id_key ON registration USING btree (activity_id, student_id, item_id);

CREATE INDEX registration_response_id_idx ON registration USING btree (response_id);

CREATE INDEX registration_student_id_idx ON registration USING btree (student_id);

CREATE UNIQUE INDEX student_account_id_key ON student USING btree (account_id);

CREATE INDEX student_import_batch_creator_time_idx ON student_import_batch USING btree (created_by, created_at);

CREATE UNIQUE INDEX student_student_no_key ON student USING btree (student_no);

-- 业务触发器

CREATE TRIGGER activity_close_gathering AFTER UPDATE OF status ON activity FOR EACH ROW WHEN (((new.status = ANY (ARRAY['cancelled'::text, 'completed'::text])) AND (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION close_terminal_gathering_receipts();

CREATE TRIGGER activity_close_recruitment AFTER UPDATE OF status ON activity FOR EACH ROW WHEN (((new.status = ANY (ARRAY['completed'::text, 'cancelled'::text])) AND (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION close_recruitment_requests();

CREATE TRIGGER retire_gathering AFTER UPDATE OF is_current ON notice FOR EACH ROW WHEN ((old.is_current AND (NOT new.is_current) AND (new.notice_kind = 'gathering'::text) AND (new.source_notice_id IS NULL))) EXECUTE FUNCTION retire_gathering_supplements();

-- 外键

ALTER TABLE ONLY activity_group_image
    ADD CONSTRAINT activity_group_image_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON DELETE CASCADE;

ALTER TABLE ONLY activity_member
    ADD CONSTRAINT activity_member_account_id_fkey FOREIGN KEY (account_id) REFERENCES account(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY activity_member
    ADD CONSTRAINT activity_member_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY activity_review
    ADD CONSTRAINT activity_review_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY activity_revision
    ADD CONSTRAINT activity_revision_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY attendance_record
    ADD CONSTRAINT attendance_record_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY attendance_record
    ADD CONSTRAINT attendance_record_student_id_fkey FOREIGN KEY (student_id) REFERENCES student(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY evidence_file
    ADD CONSTRAINT evidence_file_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY evidence_file
    ADD CONSTRAINT evidence_file_appeal_id_fkey FOREIGN KEY (appeal_id) REFERENCES hour_appeal(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY evidence_file
    ADD CONSTRAINT evidence_file_batch_id_fkey FOREIGN KEY (batch_id) REFERENCES hour_import_batch(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY evidence_file
    ADD CONSTRAINT evidence_file_incident_id_fkey FOREIGN KEY (incident_id) REFERENCES incident(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY evidence_file
    ADD CONSTRAINT evidence_file_source_file_id_fkey FOREIGN KEY (source_file_id) REFERENCES evidence_file(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY evidence_file
    ADD CONSTRAINT evidence_file_uploaded_by_fkey FOREIGN KEY (uploaded_by) REFERENCES account(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY exit_request
    ADD CONSTRAINT exit_request_registration_id_fkey FOREIGN KEY (registration_id) REFERENCES registration(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY hour_appeal
    ADD CONSTRAINT hour_appeal_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY hour_appeal
    ADD CONSTRAINT hour_appeal_student_id_fkey FOREIGN KEY (student_id) REFERENCES student(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY hour_correction_group_activity
    ADD CONSTRAINT hour_correction_group_activity_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY hour_correction_group_activity
    ADD CONSTRAINT hour_correction_group_activity_group_id_fkey FOREIGN KEY (group_id) REFERENCES hour_correction_group(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY hour_fact_review
    ADD CONSTRAINT hour_fact_review_incident_id_fkey FOREIGN KEY (incident_id) REFERENCES incident(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY hour_import_batch
    ADD CONSTRAINT hour_import_batch_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY hour_import_batch
    ADD CONSTRAINT hour_import_batch_report_file_id_fkey FOREIGN KEY (report_file_id) REFERENCES hour_import_file(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY hour_import_batch
    ADD CONSTRAINT hour_import_batch_source_file_id_fkey FOREIGN KEY (source_file_id) REFERENCES hour_import_file(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY hour_import_file
    ADD CONSTRAINT hour_import_file_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY hour_import_row
    ADD CONSTRAINT hour_import_row_batch_id_fkey FOREIGN KEY (batch_id) REFERENCES hour_import_batch(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY hour_record
    ADD CONSTRAINT hour_record_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY hour_record
    ADD CONSTRAINT hour_record_batch_id_fkey FOREIGN KEY (batch_id) REFERENCES hour_import_batch(id) ON UPDATE CASCADE ON DELETE RESTRICT NOT VALID;

ALTER TABLE ONLY hour_record
    ADD CONSTRAINT hour_record_correction_group_id_fkey FOREIGN KEY (correction_group_id) REFERENCES hour_correction_group(id) ON UPDATE CASCADE ON DELETE RESTRICT NOT VALID;

ALTER TABLE ONLY hour_record
    ADD CONSTRAINT hour_record_student_id_fkey FOREIGN KEY (student_id) REFERENCES student(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY http_session
    ADD CONSTRAINT http_session_account_id_fkey FOREIGN KEY (account_id) REFERENCES account(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY notice
    ADD CONSTRAINT notice_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY notice_receipt
    ADD CONSTRAINT notice_receipt_notice_id_fkey FOREIGN KEY (notice_id) REFERENCES notice(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY notice_receipt
    ADD CONSTRAINT notice_receipt_student_id_fkey FOREIGN KEY (student_id) REFERENCES student(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY activity_review
    ADD CONSTRAINT previous_snapshot FOREIGN KEY (activity_id, previous_revision) REFERENCES activity_revision(activity_id, revision);

ALTER TABLE ONLY questionnaire_answer
    ADD CONSTRAINT questionnaire_answer_response_id_fkey FOREIGN KEY (response_id) REFERENCES questionnaire_response(id) ON DELETE CASCADE;

ALTER TABLE ONLY questionnaire_response
    ADD CONSTRAINT questionnaire_response_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id);

ALTER TABLE ONLY questionnaire_response
    ADD CONSTRAINT questionnaire_response_student_id_fkey FOREIGN KEY (student_id) REFERENCES student(id);

ALTER TABLE ONLY registration
    ADD CONSTRAINT registration_activity_id_fkey FOREIGN KEY (activity_id) REFERENCES activity(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY registration_history
    ADD CONSTRAINT registration_history_registration_id_fkey FOREIGN KEY (registration_id) REFERENCES registration(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY registration_history
    ADD CONSTRAINT registration_history_response_id_fkey FOREIGN KEY (response_id) REFERENCES questionnaire_response(id);

ALTER TABLE ONLY registration
    ADD CONSTRAINT registration_response_id_fkey FOREIGN KEY (response_id) REFERENCES questionnaire_response(id);

ALTER TABLE ONLY registration
    ADD CONSTRAINT registration_student_id_fkey FOREIGN KEY (student_id) REFERENCES student(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY activity_review
    ADD CONSTRAINT reviewed_snapshot FOREIGN KEY (activity_id, revision) REFERENCES activity_revision(activity_id, revision);

ALTER TABLE ONLY role_grant
    ADD CONSTRAINT role_grant_account_id_fkey FOREIGN KEY (account_id) REFERENCES account(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY student
    ADD CONSTRAINT student_account_id_fkey FOREIGN KEY (account_id) REFERENCES account(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY student_import_row
    ADD CONSTRAINT student_import_row_batch_id_fkey FOREIGN KEY (batch_id) REFERENCES student_import_batch(id) ON UPDATE CASCADE ON DELETE CASCADE;

COMMIT;
