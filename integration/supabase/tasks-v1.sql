-- Run as migration owner on OpenCode Worker Tasks. All changes roll back.
begin;
set local statement_timeout = '6s';
do $check$
declare
    p constant text := 'fs-check-standalone';
    c jsonb;
    item jsonb;
    job jsonb;
    admission jsonb;
    finish jsonb;
    body jsonb;
begin
    if has_schema_privilege('anon','forge_tasks','usage') or has_schema_privilege('authenticated','forge_tasks','usage')
    then raise exception 'unexpected access'; end if;
    if exists(select from forge_tasks.projects where id=p) then raise exception 'test project exists'; end if;
    perform forge_tasks.write('register','panel','fs-register',jsonb_build_object('project',p,'root','fixture'));
    c:=jsonb_build_object('project',p,'rev',0,'fields','{"Title":"Fixture","Description":"","Criteria":[],"DependsOn":[]}'::jsonb);
    item:=forge_tasks.write('create','panel','fs-create',c);
    job:=jsonb_build_object('project',p,'task',item->>'TaskID','rev',1);
    item:=forge_tasks.write('queue','panel','fs-queue',job);
    if item is distinct from forge_tasks.write('queue','panel','fs-queue',job) or item->>'Generation'<>'1'
    then raise exception 'bad replay';end if;
    begin
        perform forge_tasks.write('queue','panel','fs-queue',job||'{"rev":2}');
        raise exception 'mutable receipt';
    exception when sqlstate 'P1005' then null; end;
    body:=job||jsonb_build_object('rev',2,'claim',jsonb_build_object('ProjectID',p,'TaskID',item->>'TaskID','WorkerID','home','AttemptID','fs-a1','ExpectedRevision',2,'Generation',1));
    admission:=forge_tasks.write('acquire','home','fs-start',body);
    finish:=job||jsonb_build_object('claim',admission,'outcome','{"Status":"done","ReportID":"report1"}'::jsonb);
    begin
        perform forge_tasks.write('finish','home','fs-invalid',jsonb_set(finish,'{claim,Fence}','"stale"'));
        raise exception 'stale grant accepted';
    exception when sqlstate 'P1004' then null; end;
    item:=forge_tasks.write('finish','home','fs-end',finish);
    if item->>'Status' is distinct from 'done' or item is distinct from forge_tasks.write('finish','home','fs-end',finish)
    then raise exception 'bad finish replay';end if;
    if forge_tasks.read('lookup',job||'{"attempt":"fs-a1","generation":1}') ->> 'Status' is distinct from 'finished'
    then raise exception 'bad lookup';end if;
end;
$check$;
rollback;
