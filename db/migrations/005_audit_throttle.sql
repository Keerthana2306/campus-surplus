CREATE TABLE public.audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_profile_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  action text NOT NULL,
  subject_type text,
  subject_id text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.auth_throttle (
  throttle_key text PRIMARY KEY,
  failure_count integer NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  window_started_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.throttle_hit(p_key text, p_max integer, p_window_seconds integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  current_record public.auth_throttle%ROWTYPE;
BEGIN
  INSERT INTO public.auth_throttle (throttle_key)
  VALUES (p_key)
  ON CONFLICT (throttle_key) DO NOTHING;

  SELECT * INTO current_record
  FROM public.auth_throttle
  WHERE throttle_key = p_key
  FOR UPDATE;

  IF current_record.locked_until IS NOT NULL AND current_record.locked_until > now() THEN
    RETURN false;
  END IF;

  IF current_record.window_started_at <= now() - make_interval(secs => p_window_seconds)
     OR (current_record.locked_until IS NOT NULL AND current_record.locked_until <= now()) THEN
    UPDATE public.auth_throttle
    SET failure_count = 1, window_started_at = now(), locked_until = NULL, updated_at = now()
    WHERE throttle_key = p_key;
    RETURN true;
  END IF;

  UPDATE public.auth_throttle
  SET failure_count = failure_count + 1,
      locked_until = CASE WHEN failure_count + 1 >= p_max THEN now() + make_interval(secs => p_window_seconds) ELSE NULL END,
      updated_at = now()
  WHERE throttle_key = p_key
  RETURNING * INTO current_record;
  RETURN current_record.locked_until IS NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.throttle_locked(p_key text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.auth_throttle
    WHERE throttle_key = p_key AND locked_until > now()
  );
$$;
