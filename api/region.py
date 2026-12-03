"""Region isolation for the USA / India recruiter teams.

Job Postings, Staffing / Client Assignments (BenchSalesProfile) and Timesheets /
Work Submissions (BenchSubmission) each carry a ``region`` column ('usa' |
'india' | '' ).  A Recruiter (USA) only ever reads or writes rows stamped 'usa';
a Recruiter (India) only rows stamped 'india'.  Everyone else (Super Admin, HR,
admins, any other role) is unrestricted and sees both regions.  Rows with an
empty region (data nobody could attribute) are therefore visible to admins only.

Every read path - list, detail by id, file download, reveal - must go through
``scope()`` so one region cannot reach the other by guessing an id.
"""

REGION_BY_ROLE = {'Recruiter (USA)': 'usa', 'Recruiter (India)': 'india'}
VALID = ('usa', 'india')


def user_region(user):
    """'usa' / 'india' for a regional recruiter, else None (unrestricted)."""
    if not user or getattr(user, 'is_superadmin', False):
        return None
    ref = getattr(user, 'role_ref', None)
    return REGION_BY_ROLE.get(getattr(ref, 'name', None)) if ref else None


def viewer_region(request):
    from .permissions import _get_caller
    _email, user = _get_caller(request)
    return user_region(user)


def scope(qs, request, field='region'):
    """Restrict a queryset to the caller's region (no-op for unrestricted roles).

    ``field`` is the lookup that holds the region, e.g. 'job__region' for rows
    that belong to a job and inherit its region.
    """
    r = viewer_region(request)
    return qs.filter(**{field: r}) if r else qs


def is_unrestricted(request):
    """True for Super Admin, HR and every other role that is not a regional recruiter."""
    return viewer_region(request) is None


def filter_by_param(qs, request, field='region'):
    """Admin / HR only: honour ``?region=usa|india|none`` on a list endpoint
    ('none' = rows nobody has attributed to a team). A regional recruiter is
    ignored here on purpose - scope() already pins them to their own region, so
    this parameter can never be used to reach the other one."""
    if not is_unrestricted(request):
        return qs
    v = str(request.query_params.get('region') or '').strip().lower()
    if v in VALID:
        return qs.filter(**{field: v})
    if v == 'none':
        return qs.filter(**{field: ''})
    return qs


def add_region(data, qs, request):
    """Admin / HR only: put each row's region ('usa' | 'india' | '') on the
    serialized list so the screen can show a Region column. Recruiters get the
    data untouched (no extra field)."""
    if not is_unrestricted(request):
        return data
    by_id = dict(qs.values_list('id', 'region'))
    for row in data:
        row['region'] = by_id.get(row.get('id'), '')
    return data


def stamp_region(request, body=None):
    """Region to write on a new row: the recruiter's own; an admin may pass one
    explicitly in the body, otherwise the row is admin-only ('')."""
    r = viewer_region(request)
    if r:
        return r
    asked = str((body or {}).get('region') or '').strip().lower()
    return asked if asked in VALID else ''
