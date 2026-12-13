-- Staff contacts can be tagged with the intake role.
alter table public.contacts
  drop constraint if exists contacts_role_check;

alter table public.contacts
  add constraint contacts_role_check
  check (role in ('attorney', 'paralegal', 'legal_assistant', 'intake', 'other'));
