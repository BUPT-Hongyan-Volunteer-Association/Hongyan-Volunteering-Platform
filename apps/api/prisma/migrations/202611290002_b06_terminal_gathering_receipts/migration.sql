BEGIN;

-- 活动收尾时停止集合催办。最后一版源、接收快照及读过和确认过的时间仍可查询。
CREATE FUNCTION close_terminal_gathering_receipts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE notice_receipt r SET follow_up_closed = true
    FROM notice n WHERE n.id = r.notice_id AND n.activity_id = NEW.id
      AND n.notice_kind = 'gathering' AND n.is_current AND NOT r.follow_up_closed;
    RETURN NEW;
END $$;

CREATE TRIGGER activity_close_gathering AFTER UPDATE OF status ON activity
    FOR EACH ROW WHEN (NEW.status IN ('cancelled', 'completed') AND OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION close_terminal_gathering_receipts();

UPDATE notice_receipt r SET follow_up_closed = true
FROM notice n JOIN activity a ON a.id = n.activity_id
WHERE n.id = r.notice_id AND n.notice_kind = 'gathering' AND n.is_current
  AND a.status IN ('cancelled', 'completed') AND NOT r.follow_up_closed;

COMMIT;
