-- Both safety limits and funded usage reserve in one transaction.
-- A rejected wallet reservation raises, rolling back the legacy daily reservation.
create function public.reserve_funded_ai_usage(p_id uuid,p_brand text,p_channel text,
 p_model text,p_max_tokens integer,p_global_daily_max integer,p_rate bigint)
returns text language plpgsql security definer set search_path=public as $$
declare safety text; wallet text;
begin
 safety:=public.reserve_ai_usage(p_id,p_brand,p_channel,p_model,p_max_tokens,p_global_daily_max);
 if safety<>'allowed' then return safety; end if;
 wallet:=public.reserve_wallet_usage(p_id,p_brand,p_channel,p_model,p_max_tokens,p_rate);
 if wallet<>'allowed' then
   raise exception 'Funded AI reservation rejected: %',wallet using errcode='P0001';
 end if;
 return 'allowed';
end $$;

create function public.settle_funded_ai_usage(p_id uuid,p_prompt integer,p_completion integer,p_total integer)
returns text language plpgsql security definer set search_path=public as $$
begin
 if p_total is not null and (p_prompt is null or p_completion is null or
   p_prompt<0 or p_completion<0 or p_prompt+p_completion<>p_total) then
   raise exception 'Invalid provider usage';
 end if;
 perform public.finish_ai_usage(p_id,p_prompt,p_completion,p_total);
 return public.settle_wallet_usage(p_id,p_total);
end $$;
revoke all on function public.reserve_funded_ai_usage(uuid,text,text,text,integer,integer,bigint),
 public.settle_funded_ai_usage(uuid,integer,integer,integer) from public,anon,authenticated;
grant execute on function public.reserve_funded_ai_usage(uuid,text,text,text,integer,integer,bigint),
 public.settle_funded_ai_usage(uuid,integer,integer,integer) to service_role;
