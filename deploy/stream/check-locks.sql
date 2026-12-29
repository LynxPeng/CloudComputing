-- Run as the application database owner with the relay running and registration idle.
BEGIN;
DO $$
BEGIN
    IF pg_try_advisory_xact_lock(804196343, 1) THEN
        RAISE EXCEPTION 'Relay lock is missing';
    END IF;
    IF NOT pg_try_advisory_xact_lock(804196343) THEN
        RAISE EXCEPTION 'Account creation lock unavailable';
    END IF;
    IF NOT pg_try_advisory_xact_lock(804196342) THEN
        RAISE EXCEPTION 'Schema initialization lock unavailable';
    END IF;
END $$;
ROLLBACK;
