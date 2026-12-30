-- Authoring-harness fixture: the semantic benchmark warehouse plus a shipment table
-- with two date columns so an `expression` metric (`date_diff`) can be authored.
create table customers as
select
  i as customer_id,
  (['smb', 'enterprise', 'consumer'])[1 + (i % 3)] as segment,
  (['north', 'south', 'east', 'west'])[1 + (i % 4)] as region,
  'user' || i || '@example.com' as email
from range(1, 11) t(i);

create table orders as
select
  i as order_id,
  1 + (i % 10) as customer_id,
  DATE '2026-01-01' + CAST(i * 3 AS INTEGER) as order_date,
  (['north', 'south', 'east', 'west'])[1 + (i % 4)] as region,
  (['web', 'store'])[1 + (i % 2)] as channel,
  CAST((10 + ((i * 17) % 200)) / 10.0 AS DECIMAL(10, 2)) as amount,
  CAST((10 + ((i * 17) % 200)) / 100.0 AS DECIMAL(10, 2)) as tax,
  (['completed', 'completed', 'completed', 'refunded'])[1 + (i % 4)] as status
from range(1, 41) t(i);

create table order_items as
select
  i * 10 + j as item_id,
  i as order_id,
  1 + (j % 3) as quantity,
  CAST(5 + (i % 7) AS DECIMAL(10, 2)) as price
from range(1, 41) t(i), range(1, 4) t2(j);

create table regions as
select distinct
  region as region_name,
  case when region in ('north', 'east') then 'zone_1' else 'zone_2' end as zone
from orders;

create table balances as
select
  a as account_id,
  DATE '2026-01-01' + CAST(d AS INTEGER) as snapshot_date,
  CAST(100 * a + d AS DECIMAL(10, 2)) as balance,
  (['north', 'south', 'east'])[a] as region
from range(1, 4) t(a), range(0, 40) t2(d);

create table shipments as
select
  order_id,
  order_date,
  order_date + CAST(1 + (order_id % 4) AS INTEGER) as ship_date
from orders;
