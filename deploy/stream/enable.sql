-- Install only on deployments running the stream processor.
CREATE OR REPLACE FUNCTION capture_run_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status = 'draft' THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = NEW.status AND OLD.attempt = NEW.attempt THEN
        RETURN NEW;
    END IF;
    INSERT INTO stream_cursor(run_id,attempt) VALUES (NEW.id,NEW.attempt)
        ON CONFLICT (run_id,attempt) DO UPDATE SET done=false;
    INSERT INTO stream_outbox(run_id,attempt,kind,payload)
        VALUES (NEW.id,NEW.attempt,'status',jsonb_build_object('status',NEW.status,'stage',NEW.stage));
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER stream_status AFTER INSERT OR UPDATE OF status,attempt ON run
    FOR EACH ROW EXECUTE FUNCTION capture_run_status();
INSERT INTO stream_cursor(run_id,attempt)
    SELECT id,attempt FROM run WHERE status IN ('waiting','submitted','pending','running','canceling')
    ON CONFLICT DO NOTHING;
GRANT SELECT,UPDATE(published) ON stream_outbox TO tc_stream;
GRANT INSERT,SELECT(id) ON stream_result TO tc_stream;
GRANT SELECT ON stream_gate TO tc_stream;
