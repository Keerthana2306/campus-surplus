CREATE TABLE public.donation_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL REFERENCES public.food_listings(id) ON DELETE RESTRICT,
  coordinator_profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  portions_offered integer NOT NULL CHECK (portions_offered > 0),
  measured_grams integer NOT NULL CHECK (measured_grams > 0),
  status text NOT NULL DEFAULT 'offered'
    CHECK (status IN ('offered', 'accepted', 'resolved')),
  accepted_centre_id uuid REFERENCES public.centres(id) ON DELETE RESTRICT,
  offered_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  resolved_at timestamptz,
  CHECK ((accepted_centre_id IS NOT NULL) = (accepted_at IS NOT NULL)),
  CHECK ((status = 'resolved') = (resolved_at IS NOT NULL))
);

CREATE UNIQUE INDEX donation_one_open_offer_per_listing
ON public.donation_offers (listing_id)
WHERE status IN ('offered', 'accepted');

CREATE INDEX donation_offers_open
ON public.donation_offers (status, offered_at);

CREATE TABLE public.donation_responses (
  offer_id uuid NOT NULL REFERENCES public.donation_offers(id) ON DELETE RESTRICT,
  centre_id uuid NOT NULL REFERENCES public.centres(id) ON DELETE RESTRICT,
  profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  decision text NOT NULL CHECK (decision IN ('accepted', 'declined')),
  responded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (offer_id, centre_id)
);

CREATE UNIQUE INDEX donation_response_one_accept
ON public.donation_responses (offer_id)
WHERE decision = 'accepted';

CREATE TABLE public.donation_dispositions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_id uuid NOT NULL REFERENCES public.donation_offers(id) ON DELETE RESTRICT,
  actor_profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  centre_id uuid REFERENCES public.centres(id) ON DELETE RESTRICT,
  outcome text NOT NULL CHECK (outcome IN ('handed_over', 'discarded')),
  quantity_grams integer NOT NULL CHECK (quantity_grams > 0),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((outcome = 'handed_over') = (centre_id IS NOT NULL))
);

CREATE INDEX donation_dispositions_offer
ON public.donation_dispositions (offer_id, outcome);

ALTER TABLE public.donation_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.donation_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.donation_dispositions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.donation_offers, public.donation_responses, public.donation_dispositions
FROM anon, authenticated;
