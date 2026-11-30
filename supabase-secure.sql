-- Kirenga Blog: secure setup. Run ONCE in Supabase > SQL Editor, after schema.sql.
-- WARNING: deletes the demo accounts in public.users (they stored plain-text passwords).
begin;

-- 1. Remove every old "public access" rule
do $$ declare p record; begin
  for p in select policyname, tablename from pg_policies
    where schemaname = 'public' and tablename in
    ('posts','users','reactions','comments','media','newsletter','contact_messages','feedback','sponsorships')
  loop execute format('drop policy %I on public.%I', p.policyname, p.tablename); end loop;
end $$;

-- 2. Clean up demo data
delete from public.users where id not in (select id from auth.users);
alter table public.users drop column if exists password;
update public.comments  set author_email = '', liked_by = '{}';
update public.reactions set user_email = coalesce(user_id::text, id::text);

-- 3. Admins (only you can add rows, from this SQL Editor)
create table if not exists public.admins (user_id uuid primary key references auth.users(id) on delete cascade);
alter table public.admins enable row level security;
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as
$$ select exists (select 1 from public.admins where user_id = auth.uid()) $$;

-- 4. Create a profile for each registered user
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare uname text;
begin
  uname := coalesce(nullif(new.raw_user_meta_data->>'username',''), split_part(new.email,'@',1), 'user');
  if exists (select 1 from public.users where username = uname) then
    uname := uname || '_' || substr(new.id::text, 1, 8);
  end if;
  insert into public.users (id, name, username, email)
  values (new.id, coalesce(nullif(new.raw_user_meta_data->>'name',''), uname), uname, coalesce(new.email, new.id::text))
  on conflict do nothing;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();
do $$ declare u record; uname text; begin
  for u in select * from auth.users where id not in (select id from public.users) loop
    uname := split_part(coalesce(u.email,'user'),'@',1) || '_' || substr(u.id::text,1,8);
    insert into public.users (id,name,username,email)
    values (u.id, coalesce(u.raw_user_meta_data->>'name', uname), uname, coalesce(u.email,u.id::text)) on conflict do nothing;
  end loop;
end $$;

-- 5. Posts need approval; block characters that could inject code
alter table public.posts add column if not exists status text not null default 'pending'
  check (status in ('pending','approved','rejected'));

create or replace function public.clean_post() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.title := translate(new.title, '''<>\', '’‹›');
  new.tags  := array(select translate(t, '''<>\"', '’‹›') from unnest(new.tags) t);
  if tg_op = 'INSERT' and auth.uid() is not null then
    new.author_id := auth.uid();
    select name into new.author_name from public.users where id = auth.uid();
    new.views := 0;
  end if;
  return new;
end $$;
drop trigger if exists clean_post on public.posts;
create trigger clean_post before insert or update on public.posts
  for each row execute function public.clean_post();
update public.posts set title = title;
update public.posts set image = null
  where image !~ '^data:image/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$';
alter table public.posts drop constraint if exists posts_image_safe;
alter table public.posts add constraint posts_image_safe
  check (image ~ '^data:image/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$');

create or replace function public.increment_views(pid uuid) returns void
language sql security definer set search_path = public as
$$ update public.posts set views = coalesce(views,0) + 1 where id = pid and status = 'approved' $$;

-- 6. Stop users faking who wrote a comment or reaction
create or replace function public.stamp_comment() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null then
    new.author_id := auth.uid();
    select name into new.author_name from public.users where id = auth.uid();
    new.author_email := ''; new.likes := 0; new.liked_by := '{}';
  end if;
  return new;
end $$;
drop trigger if exists stamp_comment on public.comments;
create trigger stamp_comment before insert on public.comments
  for each row execute function public.stamp_comment();

create or replace function public.stamp_reaction() returns trigger
language plpgsql set search_path = public as $$
begin
  if auth.uid() is not null then new.user_id := auth.uid(); new.user_email := auth.uid()::text; end if;
  return new;
end $$;
drop trigger if exists stamp_reaction on public.reactions;
create trigger stamp_reaction before insert on public.reactions
  for each row execute function public.stamp_reaction();

-- 7. Adverts also need your approval
alter table public.sponsorships alter column status set default 'pending';
update public.sponsorships set status = 'pending';
create or replace function public.pending_ad() returns trigger language plpgsql as
$$ begin if auth.role() is distinct from 'service_role' then new.status := 'pending'; end if; return new; end $$;
drop trigger if exists pending_ad on public.sponsorships;
create trigger pending_ad before insert on public.sponsorships
  for each row execute function public.pending_ad();

-- 8. New access rules
alter table public.posts enable row level security;
alter table public.users enable row level security;
alter table public.reactions enable row level security;
alter table public.comments enable row level security;
alter table public.media enable row level security;
alter table public.newsletter enable row level security;
alter table public.contact_messages enable row level security;
alter table public.feedback enable row level security;
alter table public.sponsorships enable row level security;

create policy posts_read   on public.posts for select using (status = 'approved' or author_id = auth.uid() or public.is_admin());
create policy posts_add    on public.posts for insert to authenticated with check (author_id = auth.uid() and status = 'pending');
create policy posts_edit   on public.posts for update to authenticated
  using (author_id = auth.uid() or public.is_admin())
  with check (public.is_admin() or (author_id = auth.uid() and status = 'pending'));
create policy posts_remove on public.posts for delete to authenticated using (author_id = auth.uid() or public.is_admin());

create policy users_read on public.users for select to authenticated using (id = auth.uid() or public.is_admin());
create policy users_edit on public.users for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

create policy comments_read   on public.comments for select using (true);
create policy comments_add    on public.comments for insert to authenticated with check (author_id = auth.uid());
create policy comments_remove on public.comments for delete to authenticated using (author_id = auth.uid() or public.is_admin());

create policy reactions_read   on public.reactions for select using (true);
create policy reactions_add    on public.reactions for insert to authenticated with check (user_id = auth.uid());
create policy reactions_remove on public.reactions for delete to authenticated using (user_id = auth.uid());

create policy media_own on public.media for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

create policy newsletter_add on public.newsletter for insert with check (true);
create policy contact_add    on public.contact_messages for insert with check (true);
create policy feedback_add   on public.feedback for insert with check (true);
create policy ads_read on public.sponsorships for select using (status = 'approved' or public.is_admin());
create policy ads_add  on public.sponsorships for insert with check (status = 'pending');

-- 9. Rebuild the view so it obeys the rules above
drop view if exists public.posts_with_reactions;
create view public.posts_with_reactions with (security_invoker = true) as
  select p.*, coalesce((select json_object_agg(x.emoji_key, x.cnt) from
    (select emoji_key, count(*) cnt from public.reactions r where r.post_id = p.id group by emoji_key) x), '{}'::json) as reaction_counts
  from public.posts p;
grant select on public.posts_with_reactions to anon, authenticated;

commit;
