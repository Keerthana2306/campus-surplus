CREATE TABLE public.outlets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.outlet_settings (
  outlet_id uuid PRIMARY KEY REFERENCES public.outlets(id) ON DELETE CASCADE,
  posting_start time NOT NULL DEFAULT '16:00',
  reservation_cutoff time NOT NULL DEFAULT '17:00',
  latest_pickup time NOT NULL DEFAULT '18:00',
  closing_time time NOT NULL DEFAULT '19:00',
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (posting_start < reservation_cutoff AND reservation_cutoff < latest_pickup AND latest_pickup <= closing_time)
);

CREATE TRIGGER outlet_settings_set_updated_at
BEFORE UPDATE ON public.outlet_settings
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.outlet_date_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES public.outlets(id) ON DELETE CASCADE,
  service_date date NOT NULL,
  closed boolean NOT NULL DEFAULT false,
  posting_start time,
  reservation_cutoff time,
  latest_pickup time,
  closing_time time,
  UNIQUE (outlet_id, service_date),
  CHECK (closed OR (
    posting_start IS NOT NULL AND reservation_cutoff IS NOT NULL AND latest_pickup IS NOT NULL AND closing_time IS NOT NULL
    AND posting_start < reservation_cutoff AND reservation_cutoff < latest_pickup AND latest_pickup <= closing_time
  ))
);

CREATE TABLE public.coordinator_outlets (
  profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL REFERENCES public.outlets(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (profile_id, outlet_id)
);
