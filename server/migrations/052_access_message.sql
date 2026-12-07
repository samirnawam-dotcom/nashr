-- The landing page's "Let's talk" form (owner, 7 Dec): name, email, company and a message; the phone is optional now.
alter table access_requests alter column phone drop not null;
alter table access_requests add column message text;
