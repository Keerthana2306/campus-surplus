CREATE OR REPLACE FUNCTION public.enforce_auth_email_domain()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF lower(btrim(COALESCE(NEW.email, ''))) !~ '@bmsit\.in$'
     AND COALESCE(NEW.raw_app_meta_data ->> 'provisioned', 'false') <> 'true' THEN
    RAISE EXCEPTION 'Email domain is not eligible for self-registration'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'auth_users_domain_guard'
      AND tgrelid = 'auth.users'::regclass
      AND NOT tgisinternal
  ) THEN
    EXECUTE 'CREATE TRIGGER auth_users_domain_guard
      BEFORE INSERT ON auth.users
      FOR EACH ROW EXECUTE FUNCTION public.enforce_auth_email_domain()';
  END IF;
END;
$$;
