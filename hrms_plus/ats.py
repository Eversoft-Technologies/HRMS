"""Applicant Tracking System helpers used by hrms_plus.careers.

Provides knockout screening question sanitization & evaluation, candidate
normalization for cross-application duplicate detection, blind-review PII
masking, and persistent ATS configuration stored in MasterDataSet.
"""
import re
from urllib.parse import urlsplit

from django.db.models import Q

from api.models import MasterDataSet
from .models import JobApplication

SETTINGS_KEY = 'ats_settings'

DEFAULT_SETTINGS = {
    'blindByDefault': False,
    'autoRejectKnockouts': False,
    'duplicateWindowDays': 90,
    'retentionDays': 0,          # 0 = keep PII forever (no automatic cleanup)
    'autoScoreResumes': False,   # score new applications with the resume engine in the background
}

_BOOL_TRUE = {'1', 'true', 'yes', 'y', 'on'}
_BOOL_FALSE = {'0', 'false', 'no', 'n', 'off'}


def get_settings():
    """Return merged ATS settings dict from MasterDataSet (never raises)."""
    out = dict(DEFAULT_SETTINGS)
    try:
        row = MasterDataSet.objects.filter(key=SETTINGS_KEY).first()
        raw = row.options if row else None
        if isinstance(raw, list) and raw and isinstance(raw[0], dict):
            raw = raw[0]
        data = raw if isinstance(raw, dict) else {}
    except Exception:  # noqa: BLE001 - safe fallback during startup/migrations
        data = {}
    if 'blindByDefault' in data:
        out['blindByDefault'] = bool(data['blindByDefault'])
    if 'autoRejectKnockouts' in data:
        out['autoRejectKnockouts'] = bool(data['autoRejectKnockouts'])
    out['autoScoreResumes'] = bool(data.get('autoScoreResumes', out['autoScoreResumes']))
    try:
        out['retentionDays'] = max(0, min(int(data.get('retentionDays', 0) or 0), 3650))
    except (TypeError, ValueError):
        pass
    try:
        days = int(data.get('duplicateWindowDays', out['duplicateWindowDays']))
        out['duplicateWindowDays'] = max(0, min(days, 3650))
    except (TypeError, ValueError):
        pass
    return out


def save_settings(values):
    """Persist ATS configuration overrides and return the updated settings."""
    cur = get_settings()
    if isinstance(values, dict):
        if 'blindByDefault' in values:
            cur['blindByDefault'] = bool(values['blindByDefault'])
        if 'autoRejectKnockouts' in values:
            cur['autoRejectKnockouts'] = bool(values['autoRejectKnockouts'])
        if 'autoScoreResumes' in values:
            cur['autoScoreResumes'] = bool(values['autoScoreResumes'])
        if 'retentionDays' in values:
            try:
                cur['retentionDays'] = max(0, min(int(values['retentionDays'] or 0), 3650))
            except (TypeError, ValueError):
                pass
        if 'duplicateWindowDays' in values:
            try:
                cur['duplicateWindowDays'] = max(0, min(int(values['duplicateWindowDays']), 3650))
            except (TypeError, ValueError):
                pass
    MasterDataSet.objects.update_or_create(
        key=SETTINGS_KEY,
        defaults={'label': 'ATS Settings', 'options': cur},
    )
    return cur


def norm_phone(phone):
    """Normalize a phone string for duplicate detection (up to 20 chars)."""
    digits = re.sub(r'\D+', '', str(phone or ''))
    if len(digits) < 7:
        return ''
    return (digits[-10:] if len(digits) > 10 else digits)[:20]


def norm_linkedin(url):
    """Normalize a LinkedIn profile URL to a canonical lowercase path slug."""
    s = str(url or '').strip().lower()
    if not s:
        return ''
    if '://' not in s and 'linkedin.com' in s:
        s = 'https://' + s.lstrip('/')
    try:
        parts = urlsplit(s)
        host = (parts.netloc or '').lower()
        path = (parts.path or '').strip('/')
    except ValueError:
        return ''
    if host and 'linkedin.com' not in host:
        return path[:200]
    return path[:200]


def _to_float(val):
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def _norm_bool(val):
    if isinstance(val, bool):
        return val
    s = str(val or '').strip().lower()
    if s in _BOOL_TRUE:
        return True
    if s in _BOOL_FALSE:
        return False
    return None


def clean_knockout(raw, qtype, options=None):
    """Sanitize a question's knockout rule definition, or return None if inactive."""
    if not isinstance(raw, dict):
        return None
    if raw.get('enabled') is False:
        return None

    rule = {}
    qtype = (qtype or 'text').lower()
    opt_list = [str(o).strip() for o in (options or []) if str(o).strip()]

    if qtype == 'boolean':
        if 'expected' in raw:
            b = _norm_bool(raw.get('expected'))
            if b is not None:
                rule['expected'] = 'yes' if b else 'no'
        elif 'failWhen' in raw:
            b = _norm_bool(raw.get('failWhen'))
            if b is not None:
                rule['failValue'] = 'yes' if b else 'no'
    elif qtype == 'number':
        for bound in ('min', 'max'):
            if raw.get(bound) not in (None, ''):
                num = _to_float(raw.get(bound))
                if num is not None:
                    rule[bound] = num
        if raw.get('op') in ('eq', 'neq', 'gt', 'gte', 'lt', 'lte') and raw.get('value') not in (None, ''):
            num = _to_float(raw.get('value'))
            if num is not None:
                rule['op'] = raw['op']
                rule['value'] = num
    elif qtype == 'select' and opt_list:
        allowed = [str(x).strip() for x in (raw.get('allowed') or []) if str(x).strip() in opt_list]
        disallowed = [str(x).strip() for x in (raw.get('disallowed') or []) if str(x).strip() in opt_list]
        if allowed:
            rule['allowed'] = allowed
        if disallowed:
            rule['disallowed'] = disallowed
        exp = str(raw.get('expected') or '').strip()
        if exp and exp in opt_list:
            rule['expected'] = exp
    else:
        for list_key in ('allowed', 'disallowed'):
            vals = [str(x).strip() for x in (raw.get(list_key) or []) if str(x).strip()]
            if vals:
                rule[list_key] = vals
        for str_key in ('expected', 'failValue'):
            val = raw.get(str_key)
            if val not in (None, ''):
                rule[str_key] = str(val).strip()[:200]

    # Generic fallback for op/value rules on any field type.
    if not rule and raw.get('op') in ('eq', 'neq', 'in', 'not_in') and raw.get('value') not in (None, ''):
        rule['op'] = raw['op']
        rule['value'] = raw['value']

    if not rule:
        return None
    rule['enabled'] = True
    return rule


def _extract_answer(answers, qid):
    raw = (answers or {}).get(qid)
    if isinstance(raw, dict):
        return raw.get('value', '')
    return '' if raw is None else raw


def _knockout_reason(rule, qtype, raw_answer):
    """Return a failure reason string if `raw_answer` violates `rule`, else None."""
    if not isinstance(rule, dict) or rule.get('enabled') is False:
        return None

    ans_str = str(raw_answer or '').strip()
    ans_low = ans_str.lower()

    if qtype == 'boolean':
        ans_bool = _norm_bool(ans_str)
        if 'expected' in rule:
            exp_bool = _norm_bool(rule['expected'])
            if exp_bool is not None and ans_bool != exp_bool:
                return f'Expected {rule["expected"]}'
        if 'failValue' in rule:
            fail_bool = _norm_bool(rule['failValue'])
            if fail_bool is not None and ans_bool == fail_bool:
                return f'Disqualified answer: {ans_str or "empty"}'
        return None

    if qtype == 'number':
        num = _to_float(ans_str)
        if num is None:
            if any(k in rule for k in ('min', 'max', 'op')):
                return 'Numeric answer required'
            return None
        if 'min' in rule and num < rule['min']:
            return f'Below minimum ({rule["min"]})'
        if 'max' in rule and num > rule['max']:
            return f'Above maximum ({rule["max"]})'
        op, val = rule.get('op'), _to_float(rule.get('value'))
        if op and val is not None:
            passed = {
                'eq': num == val,
                'neq': num != val,
                'gt': num > val,
                'gte': num >= val,
                'lt': num < val,
                'lte': num <= val,
            }.get(op, True)
            if not passed:
                return f'Failed numeric criterion ({op} {val})'
        return None

    if 'expected' in rule:
        if ans_low != str(rule['expected']).strip().lower():
            return f'Expected {rule["expected"]}'
    if 'failValue' in rule:
        if ans_low == str(rule['failValue']).strip().lower():
            return f'Disqualified answer: {ans_str}'
    if rule.get('allowed'):
        allowed = {str(x).strip().lower() for x in rule['allowed']}
        if ans_low not in allowed:
            return 'Answer not in allowed options'
    if rule.get('disallowed'):
        disallowed = {str(x).strip().lower() for x in rule['disallowed']}
        if ans_low in disallowed:
            return f'Disqualified option: {ans_str}'
    op = rule.get('op')
    if op in ('eq', 'neq', 'in', 'not_in'):
        target = rule.get('value')
        if op == 'eq' and ans_low != str(target or '').strip().lower():
            return f'Expected {target}'
        if op == 'neq' and ans_low == str(target or '').strip().lower():
            return f'Disqualified answer: {ans_str}'
        if op in ('in', 'not_in') and isinstance(target, (list, tuple, set)):
            pool = {str(x).strip().lower() for x in target}
            if op == 'in' and ans_low not in pool:
                return 'Answer not in allowed options'
            if op == 'not_in' and ans_low in pool:
                return f'Disqualified option: {ans_str}'
    return None


def apply_screening(app, questions):
    """Evaluate knockout questions, populate normalized contact keys, and persist."""
    phone_norm = norm_phone(app.phone)
    linkedin_norm = norm_linkedin(app.linkedin_url)
    triggered = []

    for q in (questions or []):
        ko = q.get('knockout') if isinstance(q, dict) else None
        if not ko:
            continue
        qid = str(q.get('key') or q.get('id') or '').strip()
        if not qid:
            continue
        ans = _extract_answer(app.answers, qid)
        reason = _knockout_reason(ko, q.get('type') or 'text', ans)
        if reason:
            triggered.append({
                'questionId': qid,
                'label': str(q.get('label') or qid),
                'answer': ans,
                'reason': reason,
            })

    app.phone_norm = phone_norm
    app.linkedin_norm = linkedin_norm
    app.knockouts = triggered
    update_fields = ['phone_norm', 'linkedin_norm', 'knockouts']
    if triggered and app.status == 'new' and get_settings().get('autoRejectKnockouts'):
        app.status = 'rejected'
        app.stage_note = 'Auto-screened out by knockout question(s).'
        update_fields.extend(['status', 'stage_note'])
    app.save(update_fields=update_fields)
    return triggered


def _row_contact_keys(a):
    return (
        (a.email or '').strip().lower(),
        a.phone_norm or norm_phone(a.phone),
        a.linkedin_norm or norm_linkedin(a.linkedin_url),
    )


def _find_matching_peers(rows):
    """Find non-withdrawn duplicate applications within duplicateWindowDays for `rows`.

    Returns `{app_id: [peer_dict, ...]}` sorted newest-first (`-created_at`, `-id`).
    Withdrawn rows themselves get no matches (`[]`).
    """
    row_list = list(rows or [])
    if not row_list:
        return {}

    active_rows = [a for a in row_list if a.status != 'withdrawn']
    if not active_rows:
        return {a.id: [] for a in row_list}

    emails, phones, linkedins = set(), set(), set()
    row_keys = {}
    timestamps = []
    for a in active_rows:
        em, ph, li = _row_contact_keys(a)
        row_keys[a.id] = (em, ph, li)
        if em:
            emails.add(em)
        if ph:
            phones.add(ph)
        if li:
            linkedins.add(li)
        if a.created_at:
            timestamps.append(a.created_at)

    cond = Q()
    for em in emails:
        cond |= Q(email__iexact=em)
    if phones:
        cond |= Q(phone_norm__in=phones)
    if linkedins:
        cond |= Q(linkedin_norm__in=linkedins)
    if not cond:
        return {a.id: [] for a in row_list}

    window_days = get_settings().get('duplicateWindowDays', 90)
    qs = JobApplication.objects.select_related('job').exclude(status='withdrawn').filter(cond)
    if window_days > 0 and timestamps:
        from datetime import timedelta
        delta = timedelta(days=window_days)
        qs = qs.filter(created_at__gte=min(timestamps) - delta, created_at__lte=max(timestamps) + delta)

    peers_data = {}
    by_email, by_phone, by_li = {}, {}, {}
    for mid, mjob_id, mjob_title, mjob_code, mname, mem, mstatus, mcreated, mph, mli in qs.order_by('-created_at', '-id').values_list(
        'id', 'job_id', 'job__title', 'job__code', 'full_name', 'email',
        'status', 'created_at', 'phone_norm', 'linkedin_norm',
    ):
        em = (mem or '').strip().lower()
        peers_data[mid] = {
            'id': mid,
            'fullName': mname or '',
            'email': mem or '',
            'jobId': mjob_id,
            'jobTitle': mjob_title or '',
            'jobCode': mjob_code or '',
            'status': mstatus or '',
            'created_at': mcreated,
            'createdAt': mcreated.isoformat() if mcreated else None,
        }
        if em:
            by_email.setdefault(em, set()).add(mid)
        if mph:
            by_phone.setdefault(mph, set()).add(mid)
        if mli:
            by_li.setdefault(mli, set()).add(mid)

    max_secs = window_days * 86400 if window_days > 0 else None
    out = {a.id: [] for a in row_list}
    for a in active_rows:
        em, ph, li = row_keys[a.id]
        peer_ids = set()
        if em:
            peer_ids |= by_email.get(em, set())
        if ph:
            peer_ids |= by_phone.get(ph, set())
        if li:
            peer_ids |= by_li.get(li, set())
        peer_ids.discard(a.id)

        matched = []
        for mid in peer_ids:
            p = peers_data[mid]
            if max_secs is not None and a.created_at and p['created_at']:
                try:
                    if abs((p['created_at'] - a.created_at).total_seconds()) > max_secs:
                        continue
                except TypeError:
                    pass
            matched.append({
                'id': p['id'],
                'fullName': p['fullName'],
                'email': p['email'],
                'jobId': p['jobId'],
                'jobTitle': p['jobTitle'],
                'jobCode': p['jobCode'],
                'status': p['status'],
                'sameJob': p['jobId'] == a.job_id,
                'createdAt': p['createdAt'],
            })
        matched.sort(key=lambda m: (not m['sameJob'], -(m['id'] or 0)))
        out[a.id] = matched
    return out


def duplicate_summary(rows):
    """Return `{app_id: {'total': int, 'sameJob': int, 'otherJobs': int}}` for `rows`."""
    by_app = _find_matching_peers(rows)
    out = {}
    for aid, peers in by_app.items():
        same_job = sum(1 for p in peers if p['sameJob'])
        out[aid] = {
            'total': len(peers),
            'sameJob': same_job,
            'otherJobs': len(peers) - same_job,
        }
    return out


def duplicate_counts(rows):
    """Return `{app_id: count_of_other_matching_applications}` across email, phone, and LinkedIn."""
    return {aid: info['total'] for aid, info in duplicate_summary(rows).items()}


def duplicate_matches(app):
    """Return matching non-withdrawn duplicate applications for a single `JobApplication`."""
    if not app:
        return []
    return _find_matching_peers([app]).get(app.id, [])[:20]


def mask_row(d):
    """Mask candidate PII from an application summary or detail dict for blind review."""
    if not isinstance(d, dict):
        return d
    masked = dict(d)
    aid = masked.get('id')
    had_resume = bool(masked.get('hasResume') or masked.get('resumeName'))
    masked.update({
        'blind': True,
        'fullName': f'Candidate #{aid}' if aid else 'Anonymous applicant',
        'email': '',
        'phone': '',
        'location': '',
        'linkedinUrl': '',
        'hasResume': False,
        'resumeHidden': had_resume,
        'resumeName': '',
        'resumeSize': 0,
        'duplicates': 0,
        'duplicateSameJob': 0,
        'duplicateOtherJobs': 0,
        'duplicateMatches': [],
    })
    return masked
