-- Run as the dedicated migration owner, never as an app login.
BEGIN;
CREATE SCHEMA IF NOT EXISTS forge_tasks;
REVOKE ALL ON SCHEMA forge_tasks FROM PUBLIC;
SET LOCAL search_path = pg_catalog, forge_tasks, pg_temp;

CREATE TABLE IF NOT EXISTS forge_tasks.dataset (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 authority uuid NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO forge_tasks.dataset DEFAULT VALUES ON CONFLICT DO NOTHING;

-- One login has one role per project. NULL worker_id means panel editor.
-- Membership is provisioned by the owner, independently of registration.
CREATE TABLE IF NOT EXISTS forge_tasks.bindings (
 login name NOT NULL, project text NOT NULL,
 worker_id text CHECK (worker_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
 PRIMARY KEY(login,project)
);
CREATE TABLE IF NOT EXISTS forge_tasks.projects (
 id text PRIMARY KEY, root text NOT NULL, seq bigint NOT NULL DEFAULT 0,
 cards jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS forge_tasks.changes (
 project text REFERENCES forge_tasks.projects, seq bigint, event jsonb NOT NULL,
 PRIMARY KEY(project,seq)
);
CREATE TABLE IF NOT EXISTS forge_tasks.intents (
 login name, actor text, key text, request jsonb NOT NULL, result jsonb NOT NULL,
 PRIMARY KEY(login,actor,key)
);
CREATE TABLE IF NOT EXISTS forge_tasks.attempts (
 id text PRIMARY KEY, project text NOT NULL, task text NOT NULL,
 generation bigint NOT NULL, admission jsonb NOT NULL, outcome jsonb,
 UNIQUE(project,task,generation)
);

-- No direct app access, even if a table grant is added accidentally.
ALTER TABLE forge_tasks.dataset ENABLE ROW LEVEL SECURITY;
ALTER TABLE forge_tasks.bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE forge_tasks.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE forge_tasks.changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE forge_tasks.intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE forge_tasks.attempts ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION forge_tasks.read(op text, arg jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, forge_tasks, pg_temp AS $$
DECLARE
 p text := arg->>'project'; k text := arg->>'task';
 machine text; proj projects; a attempts; result jsonb;
BEGIN
 IF arg ? 'authority' AND arg->>'authority' IS DISTINCT FROM (SELECT authority::text FROM dataset)
 THEN RAISE SQLSTATE 'P1008'; END IF;
 IF op='authority' THEN
   RETURN (SELECT to_jsonb(authority) FROM dataset);
 ELSIF op='projects' THEN
   RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('ProjectID',id,'Name',id) ORDER BY id COLLATE "C"),'[]')
     FROM projects WHERE session_user=current_user OR EXISTS
      (SELECT FROM bindings WHERE login=session_user AND project=id));
 END IF;
 SELECT worker_id INTO machine FROM bindings WHERE login=session_user AND project=p;
 IF NOT FOUND AND session_user<>current_user THEN RAISE SQLSTATE 'P1001'; END IF;
 SELECT * INTO proj FROM projects WHERE id=p;
 IF NOT FOUND THEN RAISE SQLSTATE 'P1001'; END IF;
 CASE op
 WHEN 'get' THEN
   IF NOT (proj.cards ? k) THEN RAISE SQLSTATE 'P1001'; END IF;
   RETURN proj.cards->k;
 WHEN 'list' THEN
   RETURN jsonb_build_object('Seq',proj.seq,'Cards',proj.cards);
 WHEN 'watch' THEN
   IF (arg->>'after')::bigint NOT BETWEEN 0 AND proj.seq THEN RAISE SQLSTATE 'P1002'; END IF;
   RETURN (SELECT event FROM changes WHERE project=p AND seq=(arg->>'after')::bigint+1);
 WHEN 'interrupted-outcome' THEN
   SELECT * INTO a FROM attempts WHERE id=arg->'claim'->>'AttemptID' AND project=p AND task=k;
   IF NOT FOUND OR (session_user<>current_user AND machine IS DISTINCT FROM a.admission->>'WorkerID') OR
      a.admission-'ValidUntil'-'Fence' IS DISTINCT FROM arg->'claim' OR
      coalesce(a.admission->>'Fence','')='' OR a.admission->>'Fence' IS DISTINCT FROM arg->>'fence' OR
      (a.admission->>'ValidUntil')::timestamptz IS NULL OR
      NOT isfinite((a.admission->>'ValidUntil')::timestamptz) OR
      (a.admission->>'ValidUntil')::timestamptz='0001-01-01 00:00:00+00' OR
      (a.admission->>'ValidUntil')::timestamptz>clock_timestamp() OR
      NOT EXISTS (SELECT FROM intents i WHERE i.login=session_user AND i.actor=a.admission->>'WorkerID'
                  AND i.request->>0='acquire' AND i.result-'ValidUntil'=a.admission-'ValidUntil')
   THEN RAISE SQLSTATE 'P1004'; END IF;
   RETURN coalesce(a.outcome,'null'::jsonb);
 WHEN 'lookup' THEN
   SELECT * INTO a FROM attempts WHERE id=arg->>'attempt' AND project=p
    AND task=k AND generation=(arg->>'generation')::bigint;
   IF NOT FOUND THEN RETURN '{"Status":"absent"}'; END IF;
   IF a.outcome IS NOT NULL THEN RETURN jsonb_build_object('Status','finished','Outcome',a.outcome); END IF;
   IF (a.admission->>'ValidUntil')::timestamptz<=clock_timestamp() THEN RETURN '{"Status":"unknown"}'; END IF;
   result := '{"Status":"active"}';
   IF arg->>'owner'=a.admission->>'WorkerID' AND
      (session_user=current_user OR machine=a.admission->>'WorkerID') THEN
     result := result || jsonb_build_object('Grant',a.admission);
   END IF;
   RETURN result;
 ELSE RAISE SQLSTATE 'P1003';
 END CASE;
END $$;

CREATE OR REPLACE FUNCTION forge_tasks.ready(cards jsonb, fields jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
 SELECT NOT EXISTS (SELECT FROM jsonb_array_elements_text(fields->'DependsOn') AS dep(id)
                    WHERE cards->id->>'Status' IS DISTINCT FROM 'done')
$$;

-- Caller holds the project row lock. The counter, event, receipt and card
-- commit together, including each child made ready by the same Finish.
CREATE OR REPLACE FUNCTION forge_tasks.persist(p text, card jsonb, deleted boolean) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, forge_tasks, pg_temp AS $$
DECLARE k text := card->>'TaskID'; n bigint;
BEGIN
 UPDATE projects SET seq=seq+1,
  cards=CASE WHEN deleted THEN cards-k ELSE jsonb_set(cards,ARRAY[k],card) END
  WHERE id=p RETURNING seq INTO n;
 INSERT INTO changes VALUES (p,n,jsonb_build_object('ProjectID',p,'TaskID',k,
   'Revision',card->'Revision','Deleted',deleted));
END $$;

CREATE OR REPLACE FUNCTION forge_tasks.write(op text, actor_id text, intent_key text, arg jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, forge_tasks, pg_temp SET timezone='UTC' AS $$
DECLARE
 p text := arg->>'project'; k text := arg->>'task';
 fields jsonb := arg->'fields'; claim jsonb := arg->'claim'; receipt intents;
 request_body jsonb := jsonb_build_array(op,arg);
 machine text; proj projects; card jsonb; child jsonb; result jsonb;
 rev bigint; gen bigint; phase text; a attempts; admission jsonb; expiry timestamptz;
 execution boolean := op IN ('acquire','renew','finish','fail-unstarted','fail-interrupted');
 pattern constant text := '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$';
BEGIN
 IF arg ? 'authority' AND arg->>'authority' IS DISTINCT FROM (SELECT authority::text FROM dataset)
 THEN RAISE SQLSTATE 'P1008'; END IF;
 IF coalesce(actor_id,'')='' OR coalesce(intent_key,'')='' OR coalesce(p,'') !~ pattern
    OR op IS NULL OR (NOT execution AND op NOT IN ('register','create','replace','delete','queue'))
 THEN RAISE SQLSTATE 'P1003'; END IF;
 -- Serialize revocation with writes, including reads of prior receipts.
 SELECT worker_id INTO machine FROM bindings WHERE login=session_user AND project=p FOR SHARE;
 IF NOT FOUND AND session_user<>current_user THEN RAISE SQLSTATE 'P1001'; END IF;
 IF execution THEN
   IF actor_id IS DISTINCT FROM claim->>'WorkerID' OR actor_id !~ pattern OR
      coalesce(claim->>'AttemptID','') !~ pattern OR claim->>'ProjectID' IS DISTINCT FROM p OR
      claim->>'TaskID' IS DISTINCT FROM k OR
      (session_user<>current_user AND machine IS DISTINCT FROM actor_id)
   THEN RAISE SQLSTATE 'P1004'; END IF;
 ELSIF machine IS NOT NULL AND session_user<>current_user THEN RAISE SQLSTATE 'P1004';
 END IF;

 -- Serialize identical keys even if a conflicting request names another project.
 PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(session_user,actor_id,intent_key)::text,0));
 SELECT * INTO receipt FROM intents WHERE login=session_user AND actor=actor_id AND key=intent_key;
 IF FOUND THEN
   IF receipt.request<>request_body THEN RAISE SQLSTATE 'P1005'; END IF;
   RETURN receipt.result;
 END IF;
 IF op='register' THEN
   INSERT INTO projects(id,root) VALUES(p,arg->>'root') ON CONFLICT DO NOTHING;
   IF (SELECT root FROM projects WHERE id=p) IS DISTINCT FROM arg->>'root' THEN RAISE SQLSTATE 'P1004'; END IF;
   result := jsonb_build_object('ProjectID',p,'Name',p);
 ELSE
   SELECT * INTO proj FROM projects WHERE id=p FOR UPDATE;
   IF NOT FOUND THEN RAISE SQLSTATE 'P1001'; END IF;
   IF op='create' THEN
     k := 't'||gen_random_uuid()::text;
     card := jsonb_build_object('ProjectID',p,'TaskID',k,'Revision',0,'Generation',0,'Status','pending');
   ELSE
     card := proj.cards->k;
     IF card IS NULL THEN RAISE SQLSTATE 'P1001'; END IF;
   END IF;
   phase := card->>'Status'; rev := (card->>'Revision')::bigint; gen := (card->>'Generation')::bigint;
   IF (NOT execution OR op='acquire') AND rev IS DISTINCT FROM (arg->>'rev')::bigint THEN
     RAISE SQLSTATE 'P1006';
   END IF;
   IF (NOT execution AND phase='running') OR (op='replace' AND phase='done')
   THEN RAISE SQLSTATE 'P1004'; END IF;

   CASE
   WHEN op IN ('create','replace') THEN
     IF jsonb_typeof(fields->'Title') IS DISTINCT FROM 'string' OR
        btrim(fields->>'Title')='' OR length(fields->>'Title')>512 OR
        jsonb_typeof(fields->'Description') IS DISTINCT FROM 'string' OR length(fields->>'Description')>16384 OR
        jsonb_typeof(fields->'Criteria') IS DISTINCT FROM 'array' OR
        jsonb_typeof(fields->'DependsOn') IS DISTINCT FROM 'array' OR
        EXISTS(SELECT FROM jsonb_array_elements(fields->'Criteria') AS c(v)
               WHERE jsonb_typeof(v)<>'string' OR btrim(v#>>'{}')='' OR length(v#>>'{}')>1024)
     THEN RAISE SQLSTATE 'P1003'; END IF;
     IF EXISTS (SELECT FROM jsonb_array_elements(fields->'DependsOn') AS dep(v)
                WHERE jsonb_typeof(v)<>'string') OR EXISTS (
       WITH RECURSIVE deps(id) AS (
         SELECT jsonb_array_elements_text(fields->'DependsOn')
         UNION SELECT jsonb_array_elements_text(proj.cards->deps.id->'Fields'->'DependsOn') FROM deps
       ) SELECT FROM deps WHERE id IS NULL OR id=k OR NOT (proj.cards ? id)
     ) THEN RAISE SQLSTATE 'P1007'; END IF;
     card := card || jsonb_build_object('Fields',fields);
     IF phase='queued' AND NOT ready(proj.cards,fields) THEN phase := 'blocked';
     ELSIF phase='blocked' AND ready(proj.cards,fields) THEN phase := 'pending'; END IF;
   WHEN op='delete' THEN
     IF EXISTS (SELECT FROM jsonb_each(proj.cards) WHERE value->'Fields'->'DependsOn' ? k)
     THEN RAISE SQLSTATE 'P1007'; END IF;
   WHEN op='queue' THEN
     IF phase NOT IN ('pending','failed') THEN RAISE SQLSTATE 'P1004'; END IF;
     gen := gen+1;
     phase := CASE WHEN ready(proj.cards,card->'Fields') THEN 'queued' ELSE 'blocked' END;
   WHEN op='acquire' THEN
     IF phase<>'queued' OR (claim->>'ExpectedRevision')::bigint IS DISTINCT FROM rev OR
        (claim->>'Generation')::bigint IS DISTINCT FROM gen OR NOT ready(proj.cards,card->'Fields')
     THEN RAISE SQLSTATE 'P1004'; END IF;
     admission := claim || jsonb_build_object('Fence',gen_random_uuid(),'ValidUntil',clock_timestamp()+interval '60 seconds');
     INSERT INTO attempts VALUES(claim->>'AttemptID',p,k,gen,admission,NULL) ON CONFLICT DO NOTHING;
     IF NOT FOUND THEN RAISE SQLSTATE 'P1004'; END IF;
     result := admission; phase := 'running';
   WHEN op IN ('renew','finish','fail-unstarted','fail-interrupted') THEN
     SELECT * INTO a FROM attempts WHERE id=claim->>'AttemptID' AND project=p AND task=k FOR UPDATE;
     IF NOT FOUND OR a.outcome IS NOT NULL OR phase<>'running' OR gen<>a.generation OR
        rev IS DISTINCT FROM (claim->>'ExpectedRevision')::bigint+1
     THEN RAISE SQLSTATE 'P1004'; END IF;
     expiry := (a.admission->>'ValidUntil')::timestamptz;
     IF expiry IS NULL OR NOT isfinite(expiry) OR expiry='0001-01-01 00:00:00+00' OR coalesce(a.admission->>'Fence','')=''
     THEN RAISE SQLSTATE 'P1004'; END IF;
     IF op IN ('fail-unstarted','fail-interrupted') THEN
       -- This recovery path has no live grant. Require the exact claim and
       -- the acquiring login's receipt, even after a Worker ID is reassigned.
       IF (op='fail-interrupted' AND (a.admission->>'Fence' IS DISTINCT FROM arg->>'fence' OR intent_key !~ pattern)) OR
          expiry>clock_timestamp() OR a.admission-'ValidUntil'-'Fence' IS DISTINCT FROM claim OR
          NOT EXISTS (SELECT FROM intents AS i WHERE i.login=session_user AND i.actor=actor_id AND
                      i.request->>0='acquire' AND i.result-'ValidUntil'=a.admission-'ValidUntil')
       THEN RAISE SQLSTATE 'P1004'; END IF;
       phase := 'failed';
       UPDATE attempts SET outcome=jsonb_build_object('Status',phase,'ReportID',
           CASE WHEN op='fail-interrupted' THEN intent_key ELSE 'r'||a.id END) WHERE id=a.id;
     ELSIF a.admission-'ValidUntil' IS DISTINCT FROM claim-'ValidUntil' OR
           (claim->>'ValidUntil')::timestamptz IS DISTINCT FROM expiry OR expiry<=clock_timestamp()
     THEN RAISE SQLSTATE 'P1004';
     ELSIF op='renew' THEN
       result := a.admission || jsonb_build_object('ValidUntil',greatest(expiry+interval '1 microsecond',clock_timestamp()+interval '60 seconds'));
       UPDATE attempts SET admission=result WHERE id=a.id;
     ELSE
       phase := arg->'outcome'->>'Status';
       IF phase IS NULL OR phase NOT IN ('done','review','failed','cancelled') THEN RAISE SQLSTATE 'P1004'; END IF;
       IF coalesce(arg->'outcome'->>'ReportID','') !~ pattern THEN RAISE SQLSTATE 'P1003'; END IF;
       UPDATE attempts SET outcome=arg->'outcome' WHERE id=a.id;
     END IF;
   END CASE;
   IF op<>'renew' THEN
     card := card || jsonb_build_object('Revision',rev+1,'Generation',gen,'Status',phase);
     PERFORM persist(p,card,op='delete');
     IF op<>'acquire' THEN result := card; END IF;
     IF op='finish' AND phase='done' THEN
       proj.cards := jsonb_set(proj.cards,ARRAY[k],card);
       FOR child IN SELECT value FROM jsonb_each(proj.cards) WHERE value->>'Status'='blocked' ORDER BY key LOOP
         IF ready(proj.cards,child->'Fields') THEN
           PERFORM persist(p,child || jsonb_build_object('Status','queued','Revision',(child->>'Revision')::bigint+1),false);
         END IF;
       END LOOP;
     END IF;
   END IF;
 END IF;
 INSERT INTO intents VALUES(session_user,actor_id,intent_key,request_body,result);
 RETURN result;
END $$;

REVOKE ALL ON ALL TABLES IN SCHEMA forge_tasks FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA forge_tasks FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
 FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
   EXECUTE format('REVOKE ALL ON SCHEMA forge_tasks FROM %I',role_name);
   EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA forge_tasks FROM %I',role_name);
   EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA forge_tasks FROM %I',role_name);
 END LOOP;
END $$;
COMMIT;
