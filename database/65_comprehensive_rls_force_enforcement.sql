-- Migration 65: Comprehensive RLS and Force RLS Enforcement across all Tenant Tables
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN (
        SELECT c.relname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'company_id' AND NOT a.attisdropped
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)
    ) LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', r.relname);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', r.relname);

        IF NOT EXISTS (
            SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = r.relname
        ) THEN
            EXECUTE format('
                CREATE POLICY tenant_isolation_policy ON public.%I
                FOR ALL
                TO PUBLIC
                USING (company_id = (NULLIF(current_setting(''app.current_company_id'', true), ''''))::uuid)
                WITH CHECK (company_id = (NULLIF(current_setting(''app.current_company_id'', true), ''''))::uuid);
            ', r.relname);
        END IF;
    END LOOP;
END $$;
