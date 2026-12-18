-- A product's own item set aside when its ad slots or programmes took over kept its dates on sale, so the calendar showed them
-- beside the other products (Omar, 18 Dec: "Duplicates still there"). Those dates nobody bid on come off sale, as when a product is deleted.
update slots s set status = 'blocked' from placements p
  where p.id = s.placement_id and p.archived and s.status = 'open'
    and not exists (select 1 from bids b where b.slot_id = s.id and b.status in ('active', 'selected'));
