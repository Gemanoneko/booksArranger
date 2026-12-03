"""Priority re-admission for M4B Retry and Repair: "queued after the book that is running".

A click is accepted at any time and stored durably in click order. Between books, the audio
worker asks next_job(): the request at the head is admitted through the existing proof route
(plan() proof, frozen-review compare-and-swap, one child per failed parent, the per-book
working-file gate) and its child job runs next, before the normal queue. Several clicks run in
click order. A refused admission is recorded for that book only, with a typed cause (retry_refusal),
and the next request proceeds. Nothing here proves media, opens sources or changes a job row; it only
orders and records.
"""
import json

import retry_refusal

FRESH_CONVERSION='fresh_conversion'
KINDS=('retry','repair',FRESH_CONVERSION)
SCHEMA=('CREATE TABLE IF NOT EXISTS m4b_readmissions(parent_job_id TEXT PRIMARY KEY,kind TEXT NOT NULL,'
        'seq INTEGER NOT NULL UNIQUE,state TEXT NOT NULL,child_job_id TEXT UNIQUE,detail TEXT NOT NULL DEFAULT \'\','
        'requested TEXT NOT NULL,updated TEXT NOT NULL)')
# Priority order: requests not yet admitted, and admitted children that have not started yet.
_ORDER=("SELECT r.parent_job_id,r.kind,r.state,r.child_job_id,r.seq FROM m4b_readmissions r "
        "LEFT JOIN audio_jobs c ON c.job_id=r.child_job_id "
        "WHERE r.state='queued' OR r.state='admitted' AND c.state='pending' ORDER BY r.seq")

def ensure(db):db.execute(SCHEMA)

def _stamp(now):
    import datetime
    return datetime.datetime.fromtimestamp(now,datetime.timezone.utc).isoformat()

def _exists(db):
    return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='m4b_readmissions'").fetchone() is not None

def _order(db):
    """Read-only: no table yet means nothing is queued."""
    return [tuple(row) for row in db.execute(_ORDER)] if _exists(db) else []

def request(db,parent_job_id,kind,now,origin=None,*,revision=None,retained=False):
    """Accept a Retry/Repair click (idempotent while queued). Caller checks static eligibility. origin 'automatic': the
    automatic pass queued it, so the row says nothing is needed (0.21.1)."""
    if kind not in KINDS:raise ValueError('Unknown re-admission kind')
    if kind==FRESH_CONVERSION and type(revision) is not int:raise ValueError('Fresh conversion needs the current review revision')
    ensure(db)
    if not db.in_transaction:db.execute('BEGIN IMMEDIATE')
    row=db.execute('SELECT state FROM m4b_readmissions WHERE parent_job_id=?',(parent_job_id,)).fetchone()
    if not row or row[0] in ('refused','withdrawn'):  # 0.30.0: a withdrawn request may be pressed again
        seq=db.execute('SELECT COALESCE(MAX(seq),0)+1 FROM m4b_readmissions').fetchone()[0]
        detail={'revision':revision,'retained':retained} if kind==FRESH_CONVERSION else {'origin':origin} if origin else {}
        db.execute('INSERT OR REPLACE INTO m4b_readmissions VALUES(?,?,?,?,?,?,?,?)',(parent_job_id,kind,seq,'queued',None,json.dumps(detail) if detail else '',_stamp(now),_stamp(now)))
    return describe(db,parent_job_id)

def fresh_request(db,parent_job_id):
    """Exact saved request to compare again in the child insertion transaction."""
    row=db.execute("SELECT seq,detail FROM m4b_readmissions WHERE parent_job_id=? AND kind=? AND state='queued'",
                   (parent_job_id,FRESH_CONVERSION)).fetchone() if _exists(db) else None
    if not row:return None
    detail=json.loads(row[1])
    return row[0],detail['revision'],detail['retained']

def commit_fresh_request(db,parent_job_id,child_job_id,expected,now):
    if expected!=fresh_request(db,parent_job_id):raise ValueError('The saved new conversion request changed')
    db.execute("UPDATE m4b_readmissions SET state='admitted',child_job_id=?,detail='',updated=? WHERE parent_job_id=?",
               (child_job_id,now,parent_job_id))

def describe(db,job_id):
    """{'queued_next':True,'position':n,...} while waiting; refusal or admission facts after. Read-only."""
    if not _exists(db):return None
    order=_order(db)
    for position,(parent,kind,state,child,_) in enumerate(order,1):
        if job_id in (parent,child):
            saved=db.execute('SELECT detail FROM m4b_readmissions WHERE parent_job_id=?',(parent,)).fetchone()
            detail=json.loads(saved[0] or '{}') if saved else {}
            return {'accepted':True,'queued_next':True,'position':position,'kind':kind,'state':state,'parent_job_id':parent,'child_job_id':child,'waiting_reason':detail.get('waiting_reason',''),**({'origin':detail['origin']} if state=='queued' and detail.get('origin') else {})}
    row=db.execute('SELECT parent_job_id,kind,state,child_job_id,detail,updated FROM m4b_readmissions WHERE parent_job_id=? OR child_job_id=?',(job_id,job_id)).fetchone()
    if not row or row[2]=='withdrawn':return None  # 0.30.0: a withdrawn request reads as never pressed
    parent,kind,state,child,detail,updated=tuple(row)
    value={'queued_next':False,'kind':kind,'state':state,'parent_job_id':parent,'child_job_id':child}
    if state=='refused':
        # Typed refusal: cause and fix decide what the row offers; reason is the raw text for Technical detail.
        refusal=retry_refusal.parse(detail,updated)
        value.update(accepted=False,reason=refusal['reason'],cause=refusal['cause'],fix=refusal['fix'],app_version=refusal['app_version'],
                     key=refusal['key'],at=refusal['at'],stale=retry_refusal.stale(refusal))
    return value

def status(db,job_ids):
    """Per job id (failed parent or its child): describe(), for the row/panel. Read-only, one pass."""
    if not _exists(db):return {}
    return {job_id:value for job_id in job_ids if (value:=describe(db,job_id))}

def next_job(db_factory,admit,now,report=None):
    """Worker hook between books. Admits queued requests at the head in click order and returns the
    child job id that must run next, or None (normal queue order).

    admit(parent_job_id, kind) runs the existing proof route and returns {'requeued': True,
    'job_id': child}, {'requeued': False, 'reason': ..., 'cause': ...} (refused for that book only; cause is
    a retry_refusal.FIXES key, 'unknown' when absent), or
    {'defer': True} (not now, e.g. a library scan; the request keeps its place and the normal
    queue runs one book). InterruptedError leaves the request queued for the next resume.
    """
    while True:
        with db_factory() as db:order=_order(db)
        if not order:
            if report:report({'state':'idle','reason':'','job_id':None})
            return None
        parent,kind,state,child,seq=order[0]
        if state=='admitted':
            # 0.30.0: its check is over (the child converts now); 'checking' stayed reported for the parent until the next
            # retry request, so the jobs panel would name a retry check that no longer runs.
            if report:report({'state':'idle','reason':'','job_id':None})
            return child
        if report:report({'state':'checking','job_id':parent,'reason':''})
        try:result=admit(parent,kind)
        except InterruptedError:raise
        except Exception as error:result={'requeued':False,'reason':str(error),'cause':'unknown'}
        if result.get('defer'):
            with db_factory() as db:record_waiting(db,result.get('reason') or 'Retry admission is waiting.')
            if report:report({'state':'waiting','job_id':parent,'reason':result.get('reason') or 'Retry requests are saved; admission is waiting.'})
            return None
        with db_factory() as db:
            if result.get('requeued') and result.get('job_id'):
                admitted=db.execute("UPDATE m4b_readmissions SET state='admitted',child_job_id=?,detail=?,updated=? WHERE parent_job_id=? AND seq=? AND state='queued'",
                    (result['job_id'],json.dumps({'reason':result.get('reason','')}),_stamp(now),parent,seq)).rowcount
                if not admitted:_withdrawn_meanwhile(db,parent,result['job_id'],now)
            else:
                refusal=retry_refusal.record(result.get('reason'),result.get('cause'),_stamp(now))
                db.execute("UPDATE m4b_readmissions SET state='refused',detail=?,updated=? WHERE parent_job_id=? AND seq=? AND state='queued'",
                    (json.dumps(refusal,ensure_ascii=False),_stamp(now),parent,seq))

WITHDRAWN_REASON='Set aside: its Retry or Repair was cancelled before it started. Nothing ran.'


def withdraw(db,parent_job_id,now,any_state=False):
    """0.30.0 (Judy's 0.30.0 spec 8.5; Sergei's answer 9): take back an accepted request that has not started. A request
    still waiting for its check ('queued') becomes 'withdrawn': it leaves the order, describe() reads it as never pressed and
    a new press may request it again. any_state (Join into one book only): an admitted request whose child has not started
    is withdrawn too; the caller sets the child aside with the book's other jobs. Inside the caller's transaction. Returns
    the state it had ('queued' or 'admitted'), or None when there was nothing to withdraw."""
    if not _exists(db):return None
    row=db.execute('SELECT state FROM m4b_readmissions WHERE parent_job_id=?',(parent_job_id,)).fetchone()
    if not row or row[0] not in (('queued','admitted') if any_state else ('queued',)):return None
    db.execute("UPDATE m4b_readmissions SET state='withdrawn',detail=?,updated=? WHERE parent_job_id=? AND state=?",
               (json.dumps({'withdrawn':True}),_stamp(now),parent_job_id,row[0]))
    return row[0]


def _withdrawn_meanwhile(db,parent,child,now):
    """The request was withdrawn while its check admitted a child (the check had already begun): the child never runs. It is
    set aside with WITHDRAWN_REASON, its row kept; this runs on the worker's own thread, before it could claim the child."""
    row=db.execute('SELECT state FROM m4b_readmissions WHERE parent_job_id=?',(parent,)).fetchone()
    if not row or row[0]!='withdrawn':return
    import book_restart
    book_restart.ensure(db)
    job=db.execute("SELECT json_extract(manifest,'$.candidate_id'),json_extract(manifest,'$.candidate_revision') FROM audio_jobs WHERE job_id=?",(child,)).fetchone()
    if not job:return
    db.execute("UPDATE audio_jobs SET state='needs attention',reason=?,updated=? WHERE job_id=? AND state='pending'",(WITHDRAWN_REASON,_stamp(now),child))
    db.execute('INSERT OR IGNORE INTO audio_job_set_aside VALUES(?,?,?,?,?)',(child,job[0] or '',int(job[1] or 0),'withdrawn',_stamp(now)))


def convert_legacy(db):
    """Startup, once per catalog: v0.18.0 plain-text refusals become typed records (retry_refusal.legacy), then refusals
    caused by a defect fixed since are marked resolved (retry_refusal.convert_resolved). Returns the number changed."""
    return retry_refusal.convert_legacy(db)+retry_refusal.convert_resolved(db)


def pending_count(db):
    return db.execute("SELECT COUNT(*) FROM m4b_readmissions WHERE state='queued'").fetchone()[0] if _exists(db) else 0

def target_progress(db,job_ids,checking_job=None):
    """Mutually exclusive current states; accepted requests are never child jobs."""
    counts={key:0 for key in ('waiting','checking','queued','running','completed','stopped')};targets=[]
    for job_id in job_ids:
        request=db.execute('SELECT * FROM m4b_readmissions WHERE parent_job_id=?',(job_id,)).fetchone() if _exists(db) else None
        child=request['child_job_id'] if request else job_id
        job=db.execute('SELECT state,reason FROM audio_jobs WHERE job_id=?',(child or job_id,)).fetchone()
        reason=''
        if request and request['state']=='queued':
            state='checking' if checking_job==job_id else 'waiting'
            if state=='waiting':reason=json.loads(request['detail'] or '{}').get('waiting_reason','')
        elif request and request['state']=='refused':
            state='stopped'
            try:reason=__import__('json').loads(request['detail']).get('reason','')
            except (ValueError,TypeError):reason='Retry request refused; see details'
        elif job and job['state'] in ('pending','running','completed'):state={'pending':'queued','running':'running','completed':'completed'}[job['state']]
        else:state='stopped';reason=job['reason'] if job else 'Saved retry target is unavailable'
        counts[state]+=1;targets.append({'job_id':job_id,'state':state,'child_job_id':child,'reason':reason})
    return {'schema':'books-retry-progress-v1','counts':counts,'targets':targets}


def save_bulk(db,run):
    """Submission receipt only; durable request rows remain the admission authority."""
    import json
    db.execute('CREATE TABLE IF NOT EXISTS retry_bulk_runs(id TEXT PRIMARY KEY,created TEXT NOT NULL,data TEXT NOT NULL)')
    db.execute('INSERT OR REPLACE INTO retry_bulk_runs VALUES(?,?,?)',(run['id'],run['created'],json.dumps(run,ensure_ascii=False,allow_nan=False)))

def latest_bulk(db):
    import json
    if not _table_exists(db,'retry_bulk_runs'):return None
    row=db.execute('SELECT data FROM retry_bulk_runs ORDER BY created DESC,rowid DESC LIMIT 1').fetchone()
    return json.loads(row[0]) if row else None

def _table_exists(db,name):return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",(name,)).fetchone() is not None


def record_waiting(db,reason):
    """A failed start preserves requests and records its real reason; never admits a child."""
    if not _exists(db):return
    db.execute("UPDATE m4b_readmissions SET detail=json_set(CASE WHEN json_valid(detail) THEN detail ELSE '{}' END,'$.waiting_reason',?) WHERE state='queued'",(str(reason),))
