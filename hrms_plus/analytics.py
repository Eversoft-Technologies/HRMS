"""Recruitment funnel analytics: stage counts, stage-to-stage conversion, the
SLA bottleneck list and source effectiveness.

  GET /api/recruit/analytics/funnel          (recruitment.view, see urls_analytics.py)
      ?job=<id>        optional job id
      ?from=&to=       YYYY-MM-DD on created_at (same semantics as /recruit/applications)
      ?slaDays=5       1-90, an application older than this in new/screening is a bottleneck

Scope: the queryset comes from careers._list_qs, which pins a regional recruiter
to their own region through api.region.scope(..., 'job__region').

Conversion method
-----------------
"reached stage X" means the application got to X or any later funnel stage.
Two sources are combined per application:
  * history  - the careers.status audit rows in PayrollAuditLog carry {from, to};
               every stage named there was reached. Used when any row exists.
  * snapshot - the current status. A non-terminal application has reached its
               current stage (hired therefore counts as offer-reached).
A rejected or withdrawn application with no stage history is left out of the
conversion base, because we cannot tell how far it got. The response field
'method' is 'history' when audit rows were found for the scoped applications and
'snapshot' otherwise.

Stage counts (the 'stages' block) are a snapshot of the current status and are
not the same as "reached"."""
from datetime import timedelta

from django.db.models import Count
from rest_framework.decorators import api_view
from rest_framework.response import Response

from api.models import PayrollAuditLog
from api.timeutil import local_now

from . import careers

FUNNEL = ('new', 'screening', 'interview', 'offer', 'hired')
RANK = {s: i for i, s in enumerate(FUNNEL)}
TERMINAL = ('rejected', 'withdrawn')
CONVERSION_PAIRS = (('new', 'screening'), ('screening', 'interview'), ('interview', 'offer'), ('offer', 'hired'))
SLA_STAGES = ('new', 'screening')
SLA_ITEM_CAP = 50
SOURCE_ORDER = ('careers', 'widget', 'referral', 'manual')


def _pct(part, whole):
    return round(part * 100.0 / whole, 1) if whole else None


def _audit_events(ids):
    """{application id: [(created_at, from_status, to_status), ...]} for the
    careers.status rows of the given application ids. One query."""
    out = {}
    rows = (PayrollAuditLog.objects.filter(entity_type='job_application', action='careers.status')
            .values_list('entity_id', 'created_at', 'changes'))
    for entity_id, at, changes in rows.iterator():
        try:
            app_id = int(entity_id)
        except (TypeError, ValueError):
            continue
        if app_id not in ids or not isinstance(changes, dict):
            continue
        out.setdefault(app_id, []).append((at, changes.get('from'), changes.get('to')))
    return out


def _furthest(statuses, events):
    """{id: highest funnel rank reached} for applications that count in the
    conversion base (see module docstring). Terminal rows with no stage in their
    history are omitted."""
    out = {}
    for app_id, status in statuses.items():
        ranks = [RANK[s] for ev in events.get(app_id, ()) for s in (ev[1], ev[2]) if s in RANK]
        if status in RANK:
            ranks.append(RANK[status])
        if ranks:
            out[app_id] = max(ranks)
    return out


def _stage_entered(app, events, now):
    """When the application entered its current stage. The latest audit row
    moving it into that status wins; otherwise it is the creation time for 'new'
    (never moved) and updated_at for a stage with no audit row (best effort)."""
    current = app['status']
    moves = [at for at, _f, to in events.get(app['id'], ()) if to == current and at]
    if moves:
        return max(moves)
    return app['created_at'] if current == 'new' else (app['updated_at'] or app['created_at'])


def _funnel_parts(rows, events, now, sla_days):
    statuses = {r['id']: r['status'] for r in rows}
    furthest = _furthest(statuses, events)

    # reached[k] = applications whose furthest stage is funnel stage k or later
    hist = [0] * len(FUNNEL)
    for rank in furthest.values():
        hist[rank] += 1
    reached = [sum(hist[k:]) for k in range(len(FUNNEL))]
    conversion = []
    for a, b in CONVERSION_PAIRS:
        base, nxt = reached[RANK[a]], reached[RANK[b]]
        conversion.append({'from': a, 'to': b, 'fromCount': base, 'toCount': nxt, 'rate': _pct(nxt, base)})

    cutoff = now - timedelta(days=sla_days)
    overdue = []
    for r in rows:
        if r['status'] not in SLA_STAGES:
            continue
        entered = _stage_entered(r, events, now)
        if entered is None or entered >= cutoff:
            continue
        overdue.append({
            'id': r['id'],
            'reference': f"APP-{r['id']:06d}",
            'jobTitle': r['job__title'] or '',
            'status': r['status'],
            'daysInStage': (now - entered).days,
        })
    overdue.sort(key=lambda d: (-d['daysInStage'], d['id']))

    by_source = {}
    for r in rows:
        key = r['source'] or 'unknown'
        s = by_source.setdefault(key, {'source': key, 'applications': 0, 'interviewed': 0, 'offered': 0, 'hired': 0})
        s['applications'] += 1
        rank = furthest.get(r['id'], -1)
        if rank >= RANK['interview']:
            s['interviewed'] += 1
        if rank >= RANK['offer']:
            s['offered'] += 1
        if rank >= RANK['hired'] or r['status'] == 'hired':
            s['hired'] += 1
    sources = []
    for key in list(SOURCE_ORDER) + sorted(k for k in by_source if k not in SOURCE_ORDER):
        s = by_source.get(key) or {'source': key, 'applications': 0, 'interviewed': 0, 'offered': 0, 'hired': 0}
        s['hireRate'] = _pct(s['hired'], s['applications'])
        sources.append(s)

    return {
        'method': 'history' if any(events.get(i) for i in statuses) else 'snapshot',
        'conversion': conversion,
        'sla': {'days': sla_days, 'bottlenecks': len(overdue), 'items': overdue[:SLA_ITEM_CAP]},
        'sources': sources,
    }


@api_view(['GET'])
def recruit_funnel(request):
    email, user, err = careers._require(request, careers.VIEW)
    if err:
        return err
    sla_days = min(max(careers._to_int(request.query_params.get('slaDays'), 5), 1), 90)
    scoped = careers._list_qs({k: request.query_params.get(k) for k in ('job', 'from', 'to')}, request)

    counts = {r['status']: r['n'] for r in scoped.order_by().values('status').annotate(n=Count('id'))}
    rows = list(scoped.order_by().values('id', 'status', 'source', 'created_at', 'updated_at', 'job__title'))
    events = _audit_events({r['id'] for r in rows})
    now = local_now()
    parts = _funnel_parts(rows, events, now, sla_days)

    stages = {s: counts.get(s, 0) for s in FUNNEL}
    stages.update({s: counts.get(s, 0) for s in TERMINAL})
    return Response({
        'generatedAt': careers._iso(now),
        'total': len(rows),
        'method': parts['method'],
        'stages': stages,
        'conversion': parts['conversion'],
        'sla': parts['sla'],
        'sources': parts['sources'],
    })


def _hired_at(app, events):
    """(when the application was hired, whether that date is recorded). The latest
    careers.status audit row into 'hired' wins; without one, updated_at is used
    (best effort, same as _stage_entered)."""
    moves = [at for at, _f, to in events.get(app['id'], ()) if to == 'hired' and at]
    if moves:
        return max(moves), True
    return app['updated_at'] or app['created_at'], False


@api_view(['GET'])
def recruit_time_to_hire(request):
    """Days from application to hire, overall and for each job.

      GET /api/recruit/analytics/time-to-hire    (recruitment.view)
          ?job=<id>&from=&to=    same semantics as the funnel

    'estimated' counts the hires with no recorded hire date (see _hired_at)."""
    email, user, err = careers._require(request, careers.VIEW)
    if err:
        return err
    scoped = careers._list_qs({k: request.query_params.get(k) for k in ('job', 'from', 'to')}, request)
    rows = list(scoped.filter(status='hired').order_by().values(
        'id', 'created_at', 'updated_at', 'job_id', 'job__code', 'job__title', 'job__dept'))
    events = _audit_events({r['id'] for r in rows}) if rows else {}

    by_job, all_days, estimated = {}, [], 0
    for r in rows:
        hired, recorded = _hired_at(r, events)
        spent = max((hired - r['created_at']).total_seconds() / 86400.0, 0)
        all_days.append(spent)
        estimated += 0 if recorded else 1
        job = by_job.setdefault(r['job_id'], {
            'jobId': r['job_id'], 'jobCode': r['job__code'] or '', 'jobTitle': r['job__title'] or '',
            'department': r['job__dept'] or '', 'days': [], 'last': hired})
        job['days'].append(spent)
        job['last'] = max(job['last'], hired)

    jobs = []
    for job in by_job.values():
        spent, last = job.pop('days'), job.pop('last')
        jobs.append({**job, 'hires': len(spent), 'avgDays': round(sum(spent) / len(spent), 1),
                     'minDays': round(min(spent), 1), 'maxDays': round(max(spent), 1),
                     'lastHiredAt': careers._iso(last)})
    jobs.sort(key=lambda j: (-j['avgDays'], j['jobTitle'].lower(), j['jobId']))   # slowest first
    return Response({
        'generatedAt': careers._iso(local_now()),
        'hires': len(rows),
        'avgDays': round(sum(all_days) / len(all_days), 1) if all_days else None,
        'estimated': estimated,
        'jobs': jobs,
    })
