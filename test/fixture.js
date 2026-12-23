// A small made-up booking app for salons, with holes put there on purpose. Runs on PGlite, a Postgres inside Node.
import { PGlite } from '@electric-sql/pglite';

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const ids = { lua: id(1), sol: id(2), ana: id(11), rui: id(12), bea: id(13) };

export const sql = (extra = '', { rows = true } = {}) => `
    create role anon; create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
    grant usage on schema auth, public to anon, authenticated;
    grant execute on function auth.uid() to anon, authenticated;

    create table companies (id uuid primary key default gen_random_uuid(), name text not null);
    create table company_members (company_id uuid references companies(id), user_id uuid references auth.users(id), role text default 'staff', primary key (company_id, user_id));
    create function my_companies() returns setof uuid language sql stable security definer set search_path = '' as $$ select company_id from public.company_members where user_id = (select auth.uid()) $$;

    create table services (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), name text not null, price int);
    create table clients (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), name text, phone text);
    create table bookings (id bigint generated always as identity primary key, company_id uuid not null references companies(id), client_id uuid references clients(id), manage_token text unique, starts_at timestamptz default now());
    create table booking_notes (id serial primary key, booking_id bigint not null references bookings(id), body text);
    create table invoices (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), number int not null, amount numeric, unique (company_id, number));
    create table staff_messages (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), body text);
    create table push_subscriptions (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), endpoint text unique);
    create table waitlist (id uuid primary key default gen_random_uuid(), company_id uuid not null references companies(id), phone text);
    create table countries (code text primary key, name text);
    create view client_list as select id, company_id, name, phone from clients;

    ${!rows ? "" : `insert into auth.users (id) values ('${ids.ana}'), ('${ids.rui}'), ('${ids.bea}');
    insert into companies values ('${ids.lua}', 'Salão Lua'), ('${ids.sol}', 'Barbearia Sol');
    insert into company_members values ('${ids.lua}', '${ids.ana}', 'owner'), ('${ids.lua}', '${ids.bea}', 'staff'), ('${ids.sol}', '${ids.rui}', 'owner');
    insert into services (company_id, name, price) select id, 'Corte', 300 from companies;
    insert into clients (company_id, name, phone) select id, 'Cliente', '840000000' from companies;
    insert into bookings (company_id, client_id, manage_token) select company_id, id, md5(id::text) from clients;
    insert into booking_notes (booking_id, body) select id, 'Traz a filha' from bookings;
    insert into invoices (company_id, number, amount) select id, 1, 300 from companies;
    insert into staff_messages (company_id, body) select id, 'Fechamos às 18h' from companies;
    insert into push_subscriptions (company_id, endpoint) select id, 'https://push.example/' || id from companies;
    insert into countries values ('MZ', 'Moçambique');`}

    grant select, insert, update, delete on all tables in schema public to anon, authenticated;
    grant usage on all sequences in schema public to anon, authenticated;

    -- closed properly
    alter table companies enable row level security;           create policy m on companies for all to authenticated using (id in (select my_companies())) with check (id in (select my_companies()));
    alter table company_members enable row level security;      create policy m on company_members for select to authenticated using (company_id in (select my_companies()));
    alter table clients enable row level security;              create policy m on clients for all to authenticated using (company_id in (select my_companies())) with check (company_id in (select my_companies()));
    alter table bookings enable row level security;             create policy m on bookings for all to authenticated using (company_id in (select my_companies())) with check (company_id in (select my_companies()));
    alter table push_subscriptions enable row level security;   create policy m on push_subscriptions for all to authenticated using (company_id in (select my_companies())) with check (company_id in (select my_companies()));
    alter table waitlist enable row level security;
    alter table countries enable row level security;            create policy r on countries for select using (true);
    -- meant to be public: anyone may read the price list
    alter table services enable row level security;             create policy r on services for select using (true);
    create policy m on services for all to authenticated using (company_id in (select my_companies())) with check (company_id in (select my_companies()));

    -- HOLES
    -- invoices: row level security was never turned on
    -- booking_notes: "signed in" is not the same as "a member"
    alter table booking_notes enable row level security;        create policy signed_in on booking_notes for select to authenticated using (auth.uid() is not null);
    -- staff_messages: reading is right, but anyone signed in can post into any company
    alter table staff_messages enable row level security;       create policy r on staff_messages for select to authenticated using (company_id in (select my_companies()));
    create policy w on staff_messages for insert to authenticated with check (true);
    -- client_list: a view runs with its owner's rights, so the rules on clients don't apply
    -- remove_push_endpoint: runs with its owner's rights and never checks who is asking
    create function remove_push_endpoint(target_endpoint text) returns void language sql security definer set search_path = '' as $$ delete from public.push_subscriptions where endpoint = target_endpoint $$;

    -- functions that are fine
    create function booking_by_token(p_token text) returns jsonb language sql stable security definer set search_path = '' as $$ select to_jsonb(b) from public.bookings b where manage_token = p_token $$;
    create function rename_company(target_company_id uuid, new_label text default 'x') returns void language plpgsql security definer set search_path = '' as $$ begin
      if target_company_id not in (select public.my_companies()) then raise exception 'not a member' using errcode = '42501'; end if;
      update public.companies set name = new_label where id = target_company_id; end $$;
    create function call_webhook(target_company_id uuid) returns void language plpgsql security definer as $$ begin perform http_get('https://example.com'); end $$;
    ${extra}
`;

export async function database(extra, options) {
  const db = new PGlite();
  await db.exec(sql(extra, options));
  return db;
}
