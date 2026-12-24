"""Bench Sales KPI dashboard data.

GET /api/recruit/bench-kpis

The Bench Sales counterpart of /api/recruitment/kpis, with the same shape of
request so the dashboards behave alike:

    scope=me    the caller's own numbers (rows they created, or, for rows that
                carry no creator, the recruiter name typed on the row).
                Requires recruitment.kpi.view_own.
    scope=all   org-wide, plus the per-recruiter leaderboard. ?recruiter=<key>
                narrows every figure to one person.
                Requires recruitment.kpi.view_org.
    range=day|week|month|quarter|all, or ?from=&to= for a custom window.
    status / client / tech   optional narrowing of the submissions.

Everything is read through ``region.scope`` so a regional recruiter never sees
the other team's roster or submissions.
"""
import re
from collections import Counter, defaultdict
from datetime import timedelta

from django.http import JsonResponse
from rest_framework.decorators import api_view
from rest_framework.response import Response

from . import region as regions
from .models import AppUser, BenchSalesProfile, BenchSubmission
from .permissions import require_perm, header_email, _user_has_perm
from .timeutil import local_today
from .views import _parse_day, _pct, _period_label, _creator_names, norm_email

STATUSES = ['Submitted', 'Interview Scheduled', 'Offered', 'Placed', 'Rejected', 'On Hold']
PRIORITIES = ['High', 'Medium', 'Low']


def _window(range_param, start, end):
    """(first_day, last_day) the report covers; either may be None (open)."""
    if start or end:
        return start, end
    today = local_today()
    days = {'week': 7, 'month': 30, 'quarter': 90}.get(range_param)
    if range_param == 'day':
        return today, today
    if days:
        return today - timedelta(days=days), today
    return None, None


def _in_window(day, first, last):
    if day is None:
        return first is None and last is None
    if first and day < first:
        return False
    if last and day > last:
        return False
    return True


def _split(value):
    return [p.strip() for p in str(value or '').split(',') if p.strip()]


_NUM = re.compile(r'\d+(?:\.\d+)?')


def _first_number(value):
    m = _NUM.search(str(value or '').replace(',', ''))
    return float(m.group()) if m else None


def _bucket(value, edges, labels):
    """Label of the first edge `value` is below; the last label catches the rest."""
    for edge, label in zip(edges, labels):
        if value < edge:
            return label
    return labels[-1]


def _ordered(counter, labels):
    return [{'name': l, 'count': counter.get(l, 0)} for l in labels]


def _top(counter, n=8):
    return [{'name': k, 'count': v} for k, v in counter.most_common(n)]


@api_view(['GET'])
@require_perm('recruitment.view')
def bench_kpis(request):
    scope = request.GET.get('scope', 'me')
    range_param = request.GET.get('range', 'all')
    d_from = _parse_day(request.GET.get('from'))
    d_to = _parse_day(request.GET.get('to'))
    if d_from and d_to and d_from > d_to:
        d_from, d_to = d_to, d_from
    recruiter_param = (request.GET.get('recruiter') or '').strip()
    status_param = (request.GET.get('status') or '').strip()
    client_param = (request.GET.get('client') or '').strip()
    tech_param = (request.GET.get('tech') or '').strip()

    caller_email = norm_email(header_email(request))
    caller = AppUser.objects.select_related('role_ref').filter(email=caller_email).first() if caller_email else None
    can_org = _user_has_perm(caller, 'recruitment.kpi.view_org')
    can_own = _user_has_perm(caller, 'recruitment.kpi.view_own')
    if scope == 'all' and not can_org:
        return JsonResponse({'message': 'You do not have permission to view org-wide KPIs.'}, status=403)
    if scope != 'all' and not (can_own or can_org):
        return JsonResponse({'message': 'You do not have permission to view the KPI dashboard.'}, status=403)

    first, last = _window(range_param, d_from, d_to)

    subs = list(regions.scope(BenchSubmission.objects.all(), request).values(
        'id', 'name', 'client_name', 'vendor_prime_vendor', 'technology', 'status', 'work_type', 'rate', 'region',
        'submission_date', 'created_at', 'created_by', 'recruiter_name', 'interview_schedule'))
    profiles = list(regions.scope(BenchSalesProfile.objects.all(), request).values(
        'id', 'tech_stack', 'work_authorization', 'priority', 'location', 'region', 'experience',
        'created_by', 'created_at'))

    def sub_day(r):
        return r['submission_date'] or (r['created_at'].date() if r['created_at'] else None)

    def person_key(r):
        return (r['created_by'] or '').strip() or (r['recruiter_name'] or '').strip()

    # Every person who has submitted anything (before narrowing), for the filter box.
    keys = {person_key(r) for r in subs if person_key(r)} | {(p['created_by'] or '').strip() for p in profiles if (p['created_by'] or '').strip()}
    names = _creator_names(keys)

    def label(key):
        return names.get(key) or key.split('@')[0] if key else ''

    # ---- narrow to a person -------------------------------------------------
    caller_name = ((caller.full_name if caller else '') or '').strip()

    def mine(r, created_by, recruiter_name=''):
        cb = (created_by or '').strip().lower()
        if cb:
            return cb == caller_email
        return bool(caller_name) and (recruiter_name or '').strip().lower() == caller_name.lower()

    person = None
    if scope != 'all':
        subs = [r for r in subs if mine(r, r['created_by'], r['recruiter_name'])]
        profiles = [p for p in profiles if mine(p, p['created_by'])]
    elif recruiter_param:
        person = recruiter_param.strip().lower()
        subs = [r for r in subs if person_key(r).lower() == person]
        profiles = [p for p in profiles if (p['created_by'] or '').strip().lower() == person]

    # Options for the filter drawer are built from what the person/scope can see.
    clients = sorted({(r['client_name'] or '').strip() for r in subs if (r['client_name'] or '').strip()})
    techs = sorted({t for r in subs for t in _split(r['technology'])})

    # ---- window + remaining filters ----------------------------------------
    subs = [r for r in subs if _in_window(sub_day(r), first, last)]
    profiles = [p for p in profiles if _in_window(p['created_at'].date() if p['created_at'] else None, first, last)]
    if status_param:
        subs = [r for r in subs if (r['status'] or '').lower() == status_param.lower()]
    if client_param:
        subs = [r for r in subs if (r['client_name'] or '').strip().lower() == client_param.lower()]
    if tech_param:
        subs = [r for r in subs if tech_param.lower() in [t.lower() for t in _split(r['technology'])]]

    # ---- submissions ---------------------------------------------------------
    total = len(subs)
    by_status = Counter((r['status'] or 'Submitted') for r in subs)
    interviews = by_status.get('Interview Scheduled', 0)
    offered = by_status.get('Offered', 0)
    placed = by_status.get('Placed', 0)
    rejected = by_status.get('Rejected', 0)
    on_hold = by_status.get('On Hold', 0)
    progressed = interviews + offered + placed          # reached interview or beyond
    clients_c = Counter((r['client_name'] or '').strip() for r in subs if (r['client_name'] or '').strip())
    vendors_c = Counter((r['vendor_prime_vendor'] or '').strip() for r in subs if (r['vendor_prime_vendor'] or '').strip())
    tech_c = Counter(t for r in subs for t in _split(r['technology']))
    work_c = Counter((r['work_type'] or '').strip() for r in subs if (r['work_type'] or '').strip())

    # weekly trend (Monday-based buckets, oldest first, at most 12)
    weeks = defaultdict(lambda: {'submissions': 0, 'placed': 0, 'interviews': 0, 'reached': 0})
    months = defaultdict(lambda: {'submissions': 0, 'placed': 0})
    weekdays = Counter()
    for r in subs:
        d = sub_day(r)
        if not d:
            continue
        wk = d - timedelta(days=d.weekday())
        weeks[wk]['submissions'] += 1
        mk = d.strftime('%Y-%m')
        months[mk]['submissions'] += 1
        weekdays[d.weekday()] += 1
        if r['status'] == 'Placed':
            weeks[wk]['placed'] += 1
            months[mk]['placed'] += 1
        if r['status'] == 'Interview Scheduled':
            weeks[wk]['interviews'] += 1
        if r['status'] in ('Interview Scheduled', 'Offered', 'Placed'):
            weeks[wk]['reached'] += 1
    trend = [dict(week=k.isoformat(), **weeks[k]) for k in sorted(weeks)][-12:]
    # Monthly Volume: the last 6 months that have data, unless the chart asks for the last N calendar
    # months (monthly_n=3/6/12) or every month in range (monthly_n=0).
    monthly_n = request.GET.get('monthly_n')
    if monthly_n is not None and monthly_n.strip().isdigit():
        n = int(monthly_n)
        if n > 0:
            n = min(n, 36)
            t = local_today()
            keys = []
            y, m = t.year, t.month
            for _ in range(n):
                keys.append('%04d-%02d' % (y, m))
                m -= 1
                if m == 0:
                    y, m = y - 1, 12
            keys.reverse()
            monthly = [dict(month=k, **months.get(k, {'submissions': 0, 'placed': 0})) for k in keys]
        else:
            monthly = [dict(month=k, **months[k]) for k in sorted(months)][-60:]
    else:
        monthly = [dict(month=k, **months[k]) for k in sorted(months)][-6:]
    day_names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

    # conversion by client / technology: how many of what was submitted got placed
    def win_rates(keys_of, n=8, min_subs=1):
        sub_c, placed_c = Counter(), Counter()
        for r in subs:
            for k in keys_of(r):
                sub_c[k] += 1
                if r['status'] == 'Placed':
                    placed_c[k] += 1
        rows = [{'name': k, 'submitted': v, 'placed': placed_c[k], 'rate': _pct(placed_c[k], v)}
                for k, v in sub_c.items() if v >= min_subs]
        rows.sort(key=lambda x: (-x['submitted'], x['name']))
        return rows[:n]

    client_status = []
    for cname, _n in clients_c.most_common(6):
        sc = Counter((r['status'] or 'Submitted') for r in subs if (r['client_name'] or '').strip() == cname)
        client_status.append({'name': cname, 'counts': {s: sc.get(s, 0) for s in STATUSES}})

    # hourly rate distribution + average by work type (first number in the free-text rate)
    rate_labels = ['Under $40', '$40-59', '$60-79', '$80-99', '$100+']
    rate_c, rate_sum, rate_n = Counter(), defaultdict(float), Counter()
    for r in subs:
        v = _first_number(r['rate'])
        if v is None or v <= 0 or v > 1000:      # blank, or an annual figure rather than hourly
            continue
        rate_c[_bucket(v, [40, 60, 80, 100], rate_labels)] += 1
        wt = (r['work_type'] or '').strip() or 'Not set'
        rate_sum[wt] += v
        rate_n[wt] += 1
    avg_rate = sorted([{'name': k, 'avg': round(rate_sum[k] / rate_n[k], 1), 'count': rate_n[k]} for k in rate_n],
                      key=lambda x: -x['avg'])

    # how long open submissions have been waiting
    today = local_today()
    age_labels = ['0-7 days', '8-14 days', '15-30 days', '31-60 days', '60+ days']
    open_age = Counter()
    for r in subs:
        d = sub_day(r)
        if d and (r['status'] or 'Submitted') in ('Submitted', 'Interview Scheduled', 'On Hold'):
            open_age[_bucket((today - d).days, [8, 15, 31, 61], age_labels)] += 1

    # ---- bench roster ---------------------------------------------------------
    prof_total = len(profiles)
    prio_c = Counter((p['priority'] or 'Medium') for p in profiles)
    auth_c = Counter((p['work_authorization'] or 'Not set') for p in profiles)
    stack_c = Counter(t for p in profiles for t in _split(p['tech_stack']))
    loc_c = Counter(t for p in profiles for t in _split(p['location']))
    exp_labels = ['Fresher (0-2 yrs)', '3-5 yrs', '6-8 yrs', '9-12 yrs', '13+ yrs']
    exp_c = Counter()
    for p in profiles:
        v = 0.0 if 'fresher' in str(p['experience'] or '').lower() else _first_number(p['experience'])
        if v is not None:
            exp_c[_bucket(v, [3, 6, 9, 13], exp_labels)] += 1
    bench_labels = ['0-30 days', '31-60 days', '61-90 days', '91-180 days', '180+ days']
    bench_c = Counter()
    for p in profiles:
        if p['created_at']:
            bench_c[_bucket((today - p['created_at'].date()).days, [31, 61, 91, 181], bench_labels)] += 1
    region_names = {'usa': 'USA', 'india': 'India'}
    region_c = Counter(region_names.get(p['region'], 'Unassigned') for p in profiles)

    # ---- team ------------------------------------------------------------------
    team = []
    if scope == 'all':
        per = defaultdict(lambda: Counter())
        for r in subs:
            k = person_key(r)
            if not k:
                continue
            per[k]['submissions'] += 1
            per[k][r['status'] or 'Submitted'] += 1
        per_prof = Counter((p['created_by'] or '').strip() for p in profiles if (p['created_by'] or '').strip())
        for k in set(per) | set(per_prof):
            c = per.get(k, Counter())
            n = c['submissions']
            team.append({
                'key': k, 'name': label(k), 'attributed': k in names,
                'consultants': per_prof.get(k, 0), 'submissions': n,
                'interviews': c['Interview Scheduled'], 'offers': c['Offered'], 'placed': c['Placed'],
                'rejected': c['Rejected'], 'onHold': c['On Hold'],
                'interviewRate': _pct(c['Interview Scheduled'] + c['Offered'] + c['Placed'], n),
                'placementRate': _pct(c['Placed'], n),
            })
        team.sort(key=lambda t: (-t['placed'], -t['submissions'], t['name'].lower()))

    viewing = None
    if person:
        viewing = {'email': recruiter_param if '@' in recruiter_param else '', 'name': label(recruiter_param) or recruiter_param}

    return Response({
        'period': {'label': _period_label(range_param, d_from, d_to)},
        'scope': scope,
        'viewing': viewing,
        'filters': {
            'recruiters': sorted(
                [{'value': k, 'label': label(k) + ('' if k in names else ' (unattributed)')} for k in keys],
                key=lambda o: o['label'].lower()) if scope == 'all' else [],
            'statuses': STATUSES,
            'clients': clients,
            'techs': techs,
        },
        'overview': {
            'consultants': prof_total,
            'submissions': total,
            'interviews': interviews,
            'offers': offered,
            'placed': placed,
            'rejected': rejected,
            'onHold': on_hold,
            'interviewRate': _pct(progressed, total),
            'offerRate': _pct(offered + placed, total),
            'placementRate': _pct(placed, total),
            'rejectionRate': _pct(rejected, total),
            'clients': len(clients_c),
            'vendors': len(vendors_c),
            'highPriority': prio_c.get('High', 0),
        },
        'charts': {
            'status': [{'name': s, 'count': by_status.get(s, 0)} for s in STATUSES if by_status.get(s, 0)],
            'clients': _top(clients_c),
            'vendors': _top(vendors_c),
            'technologies': _top(tech_c),
            'workTypes': _top(work_c),
            'priority': [{'name': p, 'count': prio_c.get(p, 0)} for p in PRIORITIES],
            'workAuth': _top(auth_c),
            'benchStacks': _top(stack_c),
            'locations': _top(loc_c),
            'clientStatus': client_status,
            'clientWinRate': win_rates(lambda r: [(r['client_name'] or '').strip()] if (r['client_name'] or '').strip() else []),
            'techWinRate': win_rates(lambda r: _split(r['technology'])),
            'rateBuckets': _ordered(rate_c, rate_labels),
            'avgRateByWork': avg_rate,
            'openAge': _ordered(open_age, age_labels),
            'experience': _ordered(exp_c, exp_labels),
            'benchAge': _ordered(bench_c, bench_labels),
            'regions': [{'name': k, 'count': v} for k, v in region_c.most_common()],
            'weekday': [{'name': day_names[i], 'count': weekdays.get(i, 0)} for i in range(5)],  # Mon-Fri only
        },
        'trend': trend,
        'monthly': monthly,
        'team': team,
    })
