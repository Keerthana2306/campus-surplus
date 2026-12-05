# Manual Supabase SQL fallback

Migration `006_auth_domain_guard.sql` installs this trigger on `auth.users`. Normally `npm run migrate` applies it using `DIRECT_DATABASE_URL`. If the migration role cannot create a trigger in the `auth` schema, run the following in the **Supabase SQL Editor** for the relevant project:

```sql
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

DROP TRIGGER IF EXISTS auth_users_domain_guard ON auth.users;
CREATE TRIGGER auth_users_domain_guard
BEFORE INSERT ON auth.users
FOR EACH ROW EXECUTE FUNCTION public.enforce_auth_email_domain();
```

The trigger is dropped and recreated to make this fallback safe to rerun.
