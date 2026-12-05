CREATE TABLE public.menu_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES public.outlets(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (name = btrim(name) AND name <> ''),
  normal_price_paise integer NOT NULL CHECK (normal_price_paise > 0),
  food_use_by_time time NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (outlet_id, id)
);

CREATE UNIQUE INDEX menu_items_outlet_name
ON public.menu_items (outlet_id, lower(name));

CREATE TRIGGER menu_items_set_updated_at
BEFORE UPDATE ON public.menu_items
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.food_listings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES public.outlets(id) ON DELETE RESTRICT,
  menu_item_id uuid NOT NULL,
  coordinator_profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  service_date date NOT NULL,
  item_name text NOT NULL,
  normal_price_paise integer NOT NULL CHECK (normal_price_paise > 0),
  markdown_price_paise integer CHECK (
    markdown_price_paise IS NULL OR
    (markdown_price_paise >= 0 AND markdown_price_paise < normal_price_paise)
  ),
  initial_quantity integer NOT NULL CHECK (initial_quantity > 0),
  available_quantity integer NOT NULL CHECK (
    available_quantity >= 0 AND available_quantity <= initial_quantity
  ),
  reservation_cutoff_at timestamptz NOT NULL,
  collect_by timestamptz NOT NULL,
  food_use_by_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (outlet_id, menu_item_id)
    REFERENCES public.menu_items(outlet_id, id) ON DELETE RESTRICT,
  UNIQUE (outlet_id, menu_item_id, service_date),
  CHECK (reservation_cutoff_at < collect_by AND collect_by <= food_use_by_at)
);

CREATE INDEX food_listings_student_menu
ON public.food_listings (service_date, reservation_cutoff_at, outlet_id);

CREATE TABLE public.reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL REFERENCES public.food_listings(id) ON DELETE RESTRICT,
  student_profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price_paise integer NOT NULL CHECK (unit_price_paise >= 0),
  pickup_code_hash text NOT NULL UNIQUE CHECK (pickup_code_hash ~ '^[0-9a-f]{64}$'),
  pickup_deadline timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'confirmed'
    CHECK (status IN ('confirmed', 'collected', 'cancelled', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  pickup_verified_at timestamptz,
  CHECK ((status = 'collected') = (pickup_verified_at IS NOT NULL))
);

CREATE INDEX reservations_listing_status
ON public.reservations (listing_id, status, pickup_deadline);

ALTER TABLE public.menu_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.food_listings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reservations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.menu_items, public.food_listings, public.reservations
FROM anon, authenticated;
