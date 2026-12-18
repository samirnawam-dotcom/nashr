-- A product's name everywhere (owner's final touches, 17 Dec): "Name buyers see - Format", for example "Full Episode - Sponsorship / Partnership".
-- A product's own placement is named by its format; an ad slot or programme by its own name: "Full Episode - Pre-roll".
create or replace function product_name(o outlets, p placements) returns text language sql stable as $$
  select case when nullif(trim(p.name), '') is null or lower(trim(p.name)) = lower(trim(o.name)) then o.name
              when p.name like o.name || ' - %' then p.name
              else o.name || ' - ' || p.name end
$$;

-- a date with no breaks is labelled with the product's name (a break keeps "Break 1" and so on)
update slots s set label = product_name(o, p) from placements p, outlets o
  where p.id = s.placement_id and o.id = p.outlet_id and s.kind = 'single' and jsonb_array_length(coalesce(p.breaks, '[]'::jsonb)) = 0
    and s.label is distinct from product_name(o, p);

-- an outlet and its product on one line: "No2ta 3al Satter · Full Episode - Sponsorship / Partnership", the outlet said once
create or replace function outlet_and_product(o outlets, p placements) returns text language sql stable as $$
  select case when product_name(o, p) = brand_name(o) then brand_name(o) when product_name(o, p) like brand_name(o) || ' - %' then product_name(o, p)
              else brand_name(o) || ' · ' || product_name(o, p) end
$$;
