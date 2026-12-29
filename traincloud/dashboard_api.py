"""Account-scoped workspace totals and administrator infrastructure view."""
from fastapi import APIRouter, Request
from traincloud.auth_api import SignedIn, Admin
from traincloud import infrastructure

router = APIRouter(prefix='/api')

@router.get('/overview')
def overview(request: Request, account: SignedIn):
    owner = account.owner_scope
    with request.app.state.database.connect() as conn:
        conn.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        scope = (owner, owner)
        assets = {r['kind']: r['count'] for r in conn.execute(
            'SELECT kind, count(*) FROM asset WHERE (%s::uuid IS NULL OR owner_id=%s) GROUP BY kind', scope)}
        tasks = {r['status']: r['count'] for r in conn.execute(
            'SELECT status, count(*) FROM run WHERE (%s::uuid IS NULL OR owner_id=%s) GROUP BY status', scope)}
        total = sum(tasks.values())
        tasks = {status: tasks.get(status, 0) for status in ['draft','waiting','submitted','pending','running','succeeded','failed','canceling','canceled','blocked']}
        tasks['total'] = total
        experiment_count = conn.execute("SELECT count(*) FROM pipeline WHERE (%s::uuid IS NULL OR owner_id=%s)", scope).fetchone()['count']
        versions = conn.execute('SELECT count(*) FROM asset_version v JOIN asset a ON a.id=v.asset_id WHERE (%s::uuid IS NULL OR a.owner_id=%s)', scope).fetchone()['count']
        recent_tasks = conn.execute('''SELECT r.id, r.stage, r.status, r.pipeline_id AS experiment_id,
            p.name AS experiment_name, r.created_at, r.updated_at FROM run r LEFT JOIN pipeline p ON p.id=r.pipeline_id
            WHERE (%s::uuid IS NULL OR r.owner_id=%s) ORDER BY r.created_at DESC, r.id DESC LIMIT 8''', scope).fetchall()
        recent_assets = conn.execute('''SELECT a.id, a.kind, a.name, v.format, v.id AS version_id, v.version, v.created_at
            FROM asset a JOIN LATERAL (SELECT * FROM asset_version WHERE asset_id=a.id ORDER BY version DESC LIMIT 1) v ON true
            WHERE (%s::uuid IS NULL OR a.owner_id=%s) ORDER BY v.created_at DESC, v.id DESC LIMIT 6''', scope).fetchall()
        activity = conn.execute('''SELECT d.day::text AS day, count(r.id) AS submitted,
            count(r.id) FILTER (WHERE r.status='succeeded') AS succeeded
            FROM (SELECT generate_series((now() AT TIME ZONE 'UTC')::date-6,
                  (now() AT TIME ZONE 'UTC')::date, interval '1 day')::date AS day) d
            LEFT JOIN run r ON (r.created_at AT TIME ZONE 'UTC')::date=d.day AND (%s::uuid IS NULL OR r.owner_id=%s)
            GROUP BY d.day ORDER BY d.day''', scope).fetchall()
        return {'assets': {kind: assets.get(kind, 0) for kind in ['model','dataset','report']},
                'versions': versions, 'experiments': experiment_count, 'tasks': tasks,
                'recent_tasks': recent_tasks, 'recent_assets': recent_assets, 'activity': activity,
                'updated_at': conn.execute('SELECT now() AS time').fetchone()['time']}

@router.get('/admin/cluster')
def cluster(account: Admin):
    return infrastructure.cluster_snapshot()
