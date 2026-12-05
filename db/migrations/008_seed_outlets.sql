INSERT INTO public.outlets (name)
VALUES ('Food Court'), ('Bake and Bite'), ('Kuteera')
ON CONFLICT (name) DO NOTHING;

INSERT INTO public.outlet_settings (outlet_id)
SELECT id FROM public.outlets
ON CONFLICT (outlet_id) DO NOTHING;
