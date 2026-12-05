CREATE TABLE public.auth_provisioning (
  email text PRIMARY KEY CHECK (email = lower(btrim(email))),
  provisioning_nonce text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('staff', 'first_admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CHECK (expires_at > created_at)
);

CREATE UNIQUE INDEX auth_provisioning_single_first_admin
ON public.auth_provisioning (purpose)
WHERE purpose = 'first_admin';

ALTER TABLE public.auth_provisioning ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.auth_provisioning FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.enforce_auth_email_domain()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  normalized_email text;
  request_nonce text;
  matched_records integer;
BEGIN
  normalized_email := lower(btrim(COALESCE(NEW.email, '')));
  request_nonce := COALESCE(NEW.raw_user_meta_data ->> 'provisioning_nonce', '');

  UPDATE public.auth_provisioning
  SET consumed_at = now()
  WHERE email = normalized_email
    AND provisioning_nonce = request_nonce
    AND purpose IN ('staff', 'first_admin')
    AND consumed_at IS NULL
    AND expires_at > now();
  GET DIAGNOSTICS matched_records = ROW_COUNT;

  IF normalized_email !~ '@bmsit\.in$'
     AND COALESCE(NEW.raw_app_meta_data ->> 'provisioned', 'false') <> 'true'
     AND matched_records <> 1 THEN
    RAISE EXCEPTION 'Email domain is not eligible for self-registration'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
