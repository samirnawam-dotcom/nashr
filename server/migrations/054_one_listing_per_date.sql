-- One listing per product (or ad slot) per date (owner's final touches, 17 Dec).
-- Duplicates made by a double click are removed when nobody bid on them or booked them (any campaign line on one moves to the one kept);
-- a duplicate someone did bid on stays, numbered, so its history is kept. From now on the database refuses a second one.
alter table slots add column if not exists dup_n integer not null default 0;

with ranked as (
  select s.id, s.placement_id, s.air_date, s.kind, s.label,
    exists (select 1 from bids b where b.slot_id = s.id) or exists (select 1 from deals d where d.slot_id = s.id) used,
    row_number() over (partition by s.placement_id, s.air_date, s.kind, (case when s.kind = 'single' and jsonb_array_length(coalesce(p.breaks, '[]'::jsonb)) = 0 then '' else s.label end)
      order by (exists (select 1 from bids b where b.slot_id = s.id) or exists (select 1 from deals d where d.slot_id = s.id)) desc, s.listed_at nulls last, s.id) n
  , (case when s.kind = 'single' and jsonb_array_length(coalesce(p.breaks, '[]'::jsonb)) = 0 then '' else s.label end) k from slots s join placements p on p.id = s.placement_id
), keep as (select * from ranked where n = 1), extra as (select r.*, k.id keep_id from ranked r join keep k on k.placement_id = r.placement_id and k.air_date = r.air_date and k.kind = r.kind and k.k = r.k where r.n > 1 and not r.used)
update campaign_lines l set slot_id = e.keep_id from extra e where l.slot_id = e.id
  and not exists (select 1 from campaign_lines x where x.campaign_id = l.campaign_id and x.slot_id = e.keep_id);

delete from slots s using (
  select id from (select s.id, exists (select 1 from bids b where b.slot_id = s.id) or exists (select 1 from deals d where d.slot_id = s.id) used,
    row_number() over (partition by s.placement_id, s.air_date, s.kind, (case when s.kind = 'single' and jsonb_array_length(coalesce(p.breaks, '[]'::jsonb)) = 0 then '' else s.label end)
      order by (exists (select 1 from bids b where b.slot_id = s.id) or exists (select 1 from deals d where d.slot_id = s.id)) desc, s.listed_at nulls last, s.id) n
    from slots s join placements p on p.id = s.placement_id) r
  where r.n > 1 and not r.used) d where s.id = d.id;

update slots s set dup_n = r.n - 1 from (select id, row_number() over (partition by placement_id, air_date, kind, label order by listed_at nulls last, id) n from slots) r
  where s.id = r.id and r.n > 1;

-- a product without breaks has one listing a date whatever its label; with breaks, one per break
create unique index if not exists slots_one_per_date on slots (placement_id, air_date, kind, label, dup_n);
