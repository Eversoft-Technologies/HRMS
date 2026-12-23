"""ATS interview scheduling, My Interviews dashboard, scorecards, decisions, offers, and hiring setup."""
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
import hashlib
import html
import json
import logging
import secrets

from django.conf import settings
from django.db.models import Q
from django.http import HttpResponseNotAllowed
from django.shortcuts import render
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt
from rest_framework.decorators import api_view
from rest_framework.response import Response

from api.models import InterviewLink, JobPost
from api.timeutil import local_now
from . import ats
from . import careers
from .careers import EDIT, VIEW, _audit, _can, _msg, _require, _to_int, clean_text, client_ip, public_base
from .models import (
    HiringDecision, Interview, InterviewRound, JobApplication, JobHiringPlan, JobOffer, Scorecard,
)

logger = logging.getLogger(__name__)

INTERVIEW_STATUSES = ('scheduled', 'completed', 'cancelled')
RECOMMENDATIONS = ('strong_yes', 'yes', 'mixed', 'no')
DECISION_RATINGS = ('strong_hire', 'hire', 'hold', 'no_hire')
OFFER_MANAGE = 'offer.manage'
OFFER_APPROVE = 'offer.approve'
OFFER_SENT_STATUSES = ('sent', 'signed', 'declined')      # locked: no edits
OFFER_RESET_STATUSES = ('pending_approval', 'approved')   # editing sends the offer back to draft
MAX_MONEY = Decimal('1000000000000')


def _iso(v):
    if not v:
        return None
    try:
        return v.isoformat()
    except AttributeError:
        return str(v)


def _valid_email(em):
    em = str(em or '').strip()
    return bool(em) and '@' in em and ' ' not in em and '.' in em.split('@')[-1]


def _panel_list(raw):
    """Normalize panel entries (emails or {email, name} dicts) to clean lowercase emails."""
    items = raw if isinstance(raw, list) else str(raw or '').replace(';', ',').split(',')
    out, seen = [], set()
    for item in items:
        em = item.get('email') if isinstance(item, dict) else item
        em = str(em or '').strip().lower()
        if em and '@' in em and em not in seen:
            seen.add(em)
            out.append(em[:255])
    return out[:20]


def _comp_list(raw):
    items = raw if isinstance(raw, list) else str(raw or '').replace(';', ',').split(',')
    out, seen = [], set()
    for item in items:
        s = clean_text(item.get('name') if isinstance(item, dict) else item, 80)[:80]
        if s and s.lower() not in seen:
            seen.add(s.lower())
            out.append(s)
    return out[:15]


def _parse_dt(raw):
    if not raw:
        return None
    s = str(raw).strip()
    if s.endswith('Z'):
        s = s[:-1] + '+00:00'
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if settings.USE_TZ:
        if timezone.is_naive(dt):
            dt = timezone.make_aware(dt, timezone.get_current_timezone())
    elif timezone.is_aware(dt):
        dt = timezone.make_naive(dt, timezone.get_current_timezone())
    return dt


def _serialize_scorecard(sc):
    return {
        'id': sc.id,
        'interviewerEmail': sc.interviewer_email,
        'ratings': sc.ratings or {},
        'recommendation': sc.recommendation or '',
        'strengths': sc.strengths or '',
        'concerns': sc.concerns or '',
        'submittedAt': _iso(sc.submitted_at),
        'updatedAt': _iso(sc.updated_at),
    }


def _serialize_interview(iv, viewer_email='', include_candidate=True):
    app = iv.application
    job = app.job if app else None
    scs = list(iv.scorecards.all())
    mine = next((s for s in scs if (s.interviewer_email or '').lower() == (viewer_email or '').lower()), None)
    panel = _panel_list(iv.panel)
    return {
        'id': iv.id,
        'source': 'ats',
        'applicationId': app.id if app else None,
        'reference': f'APP-{app.id:06d}' if app else '',
        'candidateName': (app.full_name if include_candidate else f'Candidate #{app.id}') if app else '',
        'candidateEmail': (app.email if include_candidate else '') if app else '',
        'jobId': job.id if job else None,
        'jobTitle': job.title if job else '',
        'jobCode': job.code if job else '',
        'roundId': iv.round_id,
        'roundName': iv.round.name if iv.round else '',
        'title': iv.title,
        'status': iv.status,
        'startAt': _iso(iv.start_at),
        'durationMinutes': iv.duration_minutes,
        'panel': panel,
        'competencies': iv.competencies or [],
        'notes': iv.notes or '',
        'cancelReason': iv.cancel_reason or '',
        'scorecards': [_serialize_scorecard(s) for s in scs],
        'scorecardsCount': len(scs),
        'myScorecard': _serialize_scorecard(mine) if mine else None,
        'canSubmitScorecard': (
            iv.status != 'cancelled'
            and ((viewer_email or '').lower() in panel or (iv.created_by or '').lower() == (viewer_email or '').lower())
        ),
        'createdBy': iv.created_by or '',
        'createdAt': _iso(iv.created_at),
    }


def _serialize_f2f(row):
    return {
        'id': f'f2f-{row.id}',
        'rawId': row.id,
        'source': 'f2f',
        'applicationId': None,
        'reference': '',
        'candidateName': row.name or '',
        'candidateEmail': row.email or '',
        'jobId': None,
        'jobTitle': row.role or '',
        'jobCode': '',
        'roundName': row.interview_type or 'Interview',
        'title': f'{row.interview_type or "Interview"} — {row.role or row.name}',
        'status': (row.status or 'Pending').lower(),
        'outcome': row.outcome or '',
        'interviewDate': row.interview_date or '',
        'interviewTime': row.interview_time or '',
        'startAt': None,
        'durationMinutes': _to_int(str(row.duration or '45').split()[0], 45),
        'panel': [row.interviewer] if row.interviewer else [],
        'platform': row.platform or '',
        'link': row.link or '',
        'notes': row.notes or '',
        'canSubmitScorecard': False,
        'createdBy': row.created_by_email or '',
        'createdAt': _iso(row.created_at),
    }


def _scorecard_summary(ivs):
    """Consensus over submitted scorecards: per-competency averages and a recommendation tally."""
    submitted = 0
    recs = {k: 0 for k in RECOMMENDATIONS}
    comp = {}
    for iv in ivs:
        for sc in iv.scorecards.all():
            if not sc.submitted_at:
                continue
            submitted += 1
            if sc.recommendation in recs:
                recs[sc.recommendation] += 1
            for name, score in (sc.ratings or {}).items():
                try:
                    val = float(score)
                except (TypeError, ValueError):
                    continue
                bucket = comp.setdefault(str(name), [0.0, 0])
                bucket[0] += val
                bucket[1] += 1
    return {
        'submitted': submitted,
        'competencies': [
            {'name': name, 'average': round(total / count, 1), 'count': count}
            for name, (total, count) in sorted(comp.items())
        ],
        'recommendations': recs,
    }


# ---------------------------------------------------------------------------
# Interview notifications
# ---------------------------------------------------------------------------
def _send_mail(to, subject, html_body):
    """Send one email. Never raises; returns (ok, error)."""
    from api import mailer
    try:
        res = mailer.send_email(to, subject, html=html_body) or {}
    except Exception as exc:  # noqa: BLE001 - mail must never break the request
        logger.exception('ats: mail to %s crashed', to)
        res = {'ok': False, 'error': f'{type(exc).__name__}: {exc}'}
    ok = bool(res.get('ok'))
    return ok, ('' if ok else str(res.get('error') or 'Unknown email error')[:250])


def _fmt_when(dt):
    return dt.strftime('%d %b %Y, %I:%M %p') if dt else 'To be confirmed'


def _interview_mail(iv, kind, audience, reason=''):
    """(subject, html) for an interview email. kind: scheduled | rescheduled | cancelled.
    audience: 'panel' or 'candidate'. The candidate is identified by reference only."""
    from api import mailer
    app = iv.application
    job_title = app.job.title if app and app.job else ''
    company = careers.company_info()['name']
    e = html.escape
    base = public_base()
    ref = f'APP-{app.id:06d}'
    verb = {'scheduled': 'scheduled', 'rescheduled': 'rescheduled', 'cancelled': 'cancelled'}.get(kind, kind)
    subject = f'Interview {verb}: {iv.title} · {ref}'
    rows = [
        ('When', _fmt_when(iv.start_at)),
        ('Duration', f'{iv.duration_minutes} minutes'),
        ('Reference', ref),
    ]
    if job_title:
        rows.append(('Role', job_title))
    details = ''.join(
        f'<p style="margin:0 0 4px;font-size:13px;color:#64748b;">{e(k)}: <b style="color:#0f172a;">{e(v)}</b></p>'
        for k, v in rows
    )
    if reason:
        details += f'<p style="margin:10px 0 0;font-size:13px;">Reason: {e(reason)}</p>'
    if audience == 'candidate':
        intro = f'Your {e(iv.title)} at {e(company)} has been {verb}.'
        highlight = details
    else:
        intro = f'The {e(iv.title)} for {e(ref)} at {e(company)} has been {verb}. Please check your interview schedule.'
        link = f'{base}/my-interviews' if base else '/my-interviews'
        highlight = details + (f'<p style="margin:12px 0 0;"><a href="{e(link)}">Open My Interviews</a></p>' if link else '')
    body = mailer.render_branded(
        title=f'Interview {verb}', intro=intro, highlight_html=highlight, company=company, signoff=True,
    )
    return subject, body


def _panel_recipients(iv, actor_email):
    """Stored panel minus the person making the change (they already know)."""
    actor = (actor_email or '').strip().lower()
    return [em for em in _panel_list(iv.panel) if em != actor and _valid_email(em)]


def _notify_interview(iv, kind, panel_emails, notify_candidate, reason=''):
    """Email the panel (and optionally the candidate). Returns the response 'notified' shape."""
    out = {'panel': 0, 'candidate': False, 'errors': []}
    for em in panel_emails:
        subject, body = _interview_mail(iv, kind, 'panel', reason)
        ok, err = _send_mail(em, subject, body)
        if ok:
            out['panel'] += 1
        else:
            out['errors'].append(f'{em}: {err}')
    if notify_candidate:
        cand = iv.application.email if iv.application else ''
        if _valid_email(cand):
            subject, body = _interview_mail(iv, kind, 'candidate', reason)
            ok, err = _send_mail(cand, subject, body)
            out['candidate'] = ok
            if not ok:
                out['errors'].append(f'candidate: {err}')
        else:
            out['errors'].append('candidate: the application has no valid email address')
    return out


# ---------------------------------------------------------------------------
# Public offer page (candidate e-signature)
# ---------------------------------------------------------------------------
def _offer_form(request):
    if (request.content_type or '').lower() == 'application/json':
        try:
            raw = json.loads(request.body or b'{}')
        except ValueError:
            return {}
        return raw if isinstance(raw, dict) else {}
    return request.POST


def _offer_page(request, state, offer=None, status=200, error=''):
    ctx = {
        'company': careers.company_info(),
        'settings': {},
        'embed': False,
        'state': state,
        'offer': offer,
        'app': offer.application if offer else None,
        'error': error,
    }
    resp = render(request, 'careers/offer_sign.html', ctx, status=status)
    resp['X-Robots-Tag'] = 'noindex, nofollow'
    resp['Referrer-Policy'] = 'no-referrer'
    resp['Cache-Control'] = 'no-store'
    return resp


def _sign_hash(token, name, signed_at, ip, ua, letter):
    raw = '|'.join([token, name, signed_at.isoformat(), ip, ua, letter])
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()


def _notify_offer_owner(offer, verb):
    if not offer.created_by:
        return
    try:
        from api.views import create_notification
        app = offer.application
        create_notification(
            offer.created_by, f'Offer {verb}',
            f'{app.full_name} (APP-{app.id:06d}) {verb} the offer.',
            'info', f'/recruit/applications/{app.id}',
        )
    except Exception:  # noqa: BLE001
        logger.exception('ats: could not notify offer owner for offer %s', offer.id)


def _offer_respond(request, offer):
    """Handle the candidate's accept or decline. Only a 'sent' offer can be answered."""
    app = offer.application
    if offer.status != 'sent':
        return _offer_page(request, 'responded', offer=offer, status=409)

    data = _offer_form(request)
    action = str(data.get('action') or 'accept').strip().lower()
    if action == 'decline':
        reason = clean_text(data.get('reason'), 1000, multiline=True)[:1000]
        offer.status = 'declined'
        offer.declined_reason = reason
        offer.save(update_fields=['status', 'declined_reason', 'updated_at'])
        _audit('offer.declined', app, request, app.email, {'status': 'declined'}, notes=reason)
        _notify_offer_owner(offer, 'declined')
        return _offer_page(request, 'done_declined', offer=offer)
    if action != 'accept':
        return _offer_page(request, 'sign', offer=offer, status=400, error='Unknown action.')

    name = clean_text(data.get('signedName') or data.get('name'), 200)[:200]
    if len(name) < 3:
        return _offer_page(request, 'sign', offer=offer, status=400,
                           error='Type your full name (at least 3 characters) to sign.')
    if not careers._bool(data.get('consent')):
        return _offer_page(request, 'sign', offer=offer, status=400,
                           error='Tick the consent box to confirm you accept this offer.')

    now = local_now()
    ip = client_ip(request)[:64]
    ua = (request.META.get('HTTP_USER_AGENT', '') or '')[:400]
    offer.signed_name = name
    offer.signed_at = now
    offer.signed_ip = ip
    offer.signed_user_agent = ua
    offer.signed_hash = _sign_hash(offer.sign_token, name, now, ip, ua, offer.letter_html or '')
    offer.status = 'signed'
    offer.save(update_fields=[
        'signed_name', 'signed_at', 'signed_ip', 'signed_user_agent', 'signed_hash', 'status', 'updated_at',
    ])
    _audit('offer.signed', app, request, app.email, {'status': 'signed', 'hash': offer.signed_hash[:16]})
    _notify_offer_owner(offer, 'signed')
    return _offer_page(request, 'done_signed', offer=offer)


@csrf_exempt
def offer_sign_page(request, token):
    """Public candidate page for an offer. No sign-in: the unguessable token is the credential."""
    if request.method not in ('GET', 'HEAD', 'POST'):
        return HttpResponseNotAllowed(['GET', 'POST'])
    token = str(token or '')
    offer = None
    if token and len(token) <= 64:
        offer = JobOffer.objects.select_related('application', 'application__job').filter(sign_token=token).first()
    if offer is None:
        return _offer_page(request, 'not_found', status=404)
    if request.method == 'POST':
        return _offer_respond(request, offer)
    if offer.status == 'sent' and not offer.viewed_at:
        offer.viewed_at = local_now()
        offer.save(update_fields=['viewed_at', 'updated_at'])
    if offer.status != 'sent':
        return _offer_page(request, 'responded', offer=offer)
    return _offer_page(request, 'sign', offer=offer)


# ---------------------------------------------------------------------------
# Offer helpers (recruiter side)
# ---------------------------------------------------------------------------
def _money(raw):
    """Non-negative Decimal rounded to cents; blank counts as zero; None when invalid."""
    if raw is None or str(raw).strip() == '':
        return Decimal('0.00')
    try:
        d = Decimal(str(raw).replace(',', '').strip())
    except (InvalidOperation, ValueError, TypeError):
        return None
    if not d.is_finite() or d < 0 or d >= MAX_MONEY:
        return None
    return d.quantize(Decimal('0.01'))


def _fmt_money(amount, currency=''):
    return f'{currency} {float(amount or 0):,.2f}'.strip()


def _band_for(app):
    """(plan, band) where band is None unless the job plan has a min or max."""
    plan = JobHiringPlan.objects.filter(job_id=app.job_id).first()
    if not plan or (plan.band_min is None and plan.band_max is None):
        return plan, None
    return plan, {
        'min': float(plan.band_min) if plan.band_min is not None else None,
        'max': float(plan.band_max) if plan.band_max is not None else None,
        'currency': plan.currency or '',
    }


def _chain_for(plan):
    out, seen = [], set()
    items = (plan.approval_chain or []) if plan else []
    for item in items:
        em = str(item.get('email') if isinstance(item, dict) else item or '').strip().lower()
        if _valid_email(em) and em not in seen:
            seen.add(em)
            out.append(em)
    return out[:10]


def _offer_serialize(offer):
    if not offer:
        return None
    return {
        'id': offer.id,
        'designation': offer.designation or '',
        'currency': offer.currency or '',
        'baseSalary': float(offer.base_salary or 0),
        'bonus': float(offer.bonus or 0),
        'annualCtc': float(offer.annual_ctc or 0),
        'startDate': offer.joining_date.isoformat() if offer.joining_date else None,
        'benefitsSummary': offer.benefits_summary or '',
        'bandExceeded': bool(offer.band_exceeded),
        'bandNote': offer.band_note or '',
        'status': offer.status,
        'approvals': offer.approvals or [],
        'currentStep': offer.current_step or 0,
        'sentAt': _iso(offer.sent_at),
        'viewedAt': _iso(offer.viewed_at),
        'signedName': offer.signed_name or '',
        'signedAt': _iso(offer.signed_at),
        'declinedReason': offer.declined_reason or '',
        'createdBy': offer.created_by or '',
        'updatedAt': _iso(offer.updated_at),
    }


def _current_approver(offer):
    if not offer or offer.status != 'pending_approval':
        return ''
    for step in offer.approvals or []:
        if step.get('status') == 'pending':
            return step.get('email') or ''
    return ''


def _render_letter(offer, app):
    e = html.escape
    company = careers.company_info()['name']
    cur = offer.currency or ''
    start = offer.joining_date.strftime('%d %B %Y') if offer.joining_date else 'To be confirmed'
    benefits = (
        e(offer.benefits_summary or '').replace('\n', '<br>')
        if offer.benefits_summary else 'As per company policy.'
    )
    rows = [
        ('Designation', offer.designation or ''),
        ('Annual CTC', _fmt_money(offer.annual_ctc, cur)),
        ('Base salary', _fmt_money(offer.base_salary, cur)),
        ('Bonus', _fmt_money(offer.bonus, cur)),
        ('Proposed start date', start),
    ]
    table = ''.join(
        f'<tr><td style="padding:6px 12px 6px 0;color:#5b6474;">{e(k)}</td>'
        f'<td style="padding:6px 0;"><b>{e(v)}</b></td></tr>'
        for k, v in rows
    )
    return (
        '<div style="font-family:Arial,sans-serif;color:#1f2937;line-height:1.6;">'
        '<h2 style="margin:0 0 12px;">Offer of employment</h2>'
        f'<p>Dear {e(app.full_name)},</p>'
        f'<p>{e(company)} is pleased to offer you the position described below.</p>'
        f'<table style="border-collapse:collapse;margin:8px 0 16px;">{table}</table>'
        f'<p><b>Benefits</b><br>{benefits}</p>'
        f'<p>This offer is subject to your acceptance and to the policies of {e(company)}.</p>'
        f'<p>Regards,<br>{e(company)}</p>'
        '</div>'
    )


def _send_offer_email(app, offer, link):
    from api import mailer
    company = careers.company_info()['name']
    e = html.escape
    intro = (
        f'Hi {e(app.full_name)}, we are pleased to offer you the position of <b>{e(offer.designation)}</b> '
        f'at {e(company)}. Please review the offer letter and sign it using the button below.'
    )
    highlight = (
        f'<p style="margin:0 0 12px;"><a href="{e(link)}">Review and sign your offer</a></p>'
        f'<p style="font-size:13px;color:#64748b;margin:0;">Reference: APP-{app.id:06d}</p>'
    )
    body = mailer.render_branded(title='Your offer', intro=intro, highlight_html=highlight,
                                 company=company, signoff=True)
    return _send_mail(app.email, f'Offer: {offer.designation} at {company}'[:200], body)


def _notify_approver(email, app, offer):
    if not email:
        return
    try:
        from api.views import create_notification
        create_notification(
            email, 'Offer awaiting your approval',
            f'The offer for {app.full_name} (APP-{app.id:06d}) needs your approval.',
            'info', f'/recruit/applications/{app.id}',
        )
    except Exception:  # noqa: BLE001
        logger.exception('ats: could not notify approver for offer %s', offer.id)


def _app_or_404(pk):
    return JobApplication.objects.select_related('job').filter(pk=pk).first()


def _current_step_error(offer, email):
    """(index, None) when `email` is the pending approver, else (None, error Response)."""
    if not offer or offer.status != 'pending_approval':
        return None, _msg('This offer is not waiting for approval.', 400, 'INVALID_STATE')
    idx = next((i for i, s in enumerate(offer.approvals or []) if s.get('status') == 'pending'), None)
    if idx is None:
        return None, _msg('No approval step is pending.', 400, 'INVALID_STATE')
    current = str(offer.approvals[idx].get('email') or '')
    if current.lower() != (email or '').lower():
        return None, _msg(f"It is {current}'s turn to approve this offer.", 403, 'NOT_CURRENT_APPROVER')
    return idx, None


# ---------------------------------------------------------------------------
# Interviews
# ---------------------------------------------------------------------------
@api_view(['GET'])
def my_interviews(request):
    """List scheduled ATS & F2F interviews assigned to the signed-in user (or all for recruiters)."""
    email, user, err = _require(request, None)
    if err:
        return err

    can_all = _can(user, VIEW)
    req_scope = str(request.query_params.get('scope') or 'mine').strip().lower()
    scope = 'all' if (req_scope == 'all' and can_all) else 'mine'

    ats_qs = (
        Interview.objects
        .select_related('application', 'application__job', 'round')
        .prefetch_related('scorecards')
        .order_by('-start_at', '-id')
    )
    all_ats = list(ats_qs[:300])
    if scope == 'mine':
        mine_email = email.lower()
        ats_rows = [
            iv for iv in all_ats
            if mine_email in _panel_list(iv.panel)
            or (iv.created_by or '').strip().lower() == mine_email
        ]
    else:
        ats_rows = all_ats

    ats_items = [_serialize_interview(iv, viewer_email=email) for iv in ats_rows]

    f2f_qs = InterviewLink.objects.order_by('-id')
    if scope == 'mine':
        name = (getattr(user, 'full_name', '') or '').strip()
        cond = Q(created_by_email__iexact=email) | Q(interviewer__icontains=email)
        if name:
            cond |= Q(interviewer__icontains=name)
        f2f_qs = f2f_qs.filter(cond)
    f2f_items = [_serialize_f2f(r) for r in f2f_qs[:150]]

    upcoming = sum(1 for x in ats_items if x['status'] == 'scheduled')
    needs_sc = sum(1 for x in ats_items if x['status'] != 'cancelled' and not x['myScorecard'])
    completed = sum(1 for x in ats_items if x['status'] == 'completed')

    return Response({
        'interviews': ats_items + f2f_items,
        'counts': {
            'upcoming': upcoming,
            'needsScorecard': needs_sc,
            'completed': completed,
            'f2f': len(f2f_items),
            'total': len(ats_items) + len(f2f_items),
        },
        'scope': scope,
        'canViewAll': can_all,
        'canEdit': _can(user, EDIT),
        'userEmail': email,
    })


@api_view(['GET', 'PUT'])
def ats_setup(request):
    """Read or update global ATS settings and per-job hiring plans / interview rounds."""
    perm = VIEW if request.method == 'GET' else EDIT
    email, user, err = _require(request, perm)
    if err:
        return err

    if request.method == 'PUT':
        body = request.data if isinstance(request.data, dict) else {}
        if isinstance(body.get('settings'), dict):
            ats.save_settings(body['settings'])

        job_cfg = body.get('jobPlan')
        if isinstance(job_cfg, dict) and job_cfg.get('jobId'):
            job = JobPost.objects.filter(pk=_to_int(job_cfg.get('jobId'))).first()
            if not job:
                return _msg('Job post not found.', 404, 'NOT_FOUND')
            JobHiringPlan.objects.update_or_create(
                job=job,
                defaults={
                    'hiring_manager_email': clean_text(job_cfg.get('hiringManagerEmail'), 255)[:255].lower(),
                    'currency': clean_text(job_cfg.get('currency'), 8)[:8].upper(),
                    'updated_by': email,
                },
            )
            if isinstance(job_cfg.get('rounds'), list):
                InterviewRound.objects.filter(job=job).delete()
                for idx, rnd in enumerate(job_cfg['rounds'][:15], start=1):
                    if not isinstance(rnd, dict):
                        continue
                    rname = clean_text(rnd.get('name'), 120)[:120]
                    if not rname:
                        continue
                    InterviewRound.objects.create(
                        job=job,
                        name=rname,
                        order=idx,
                        duration_minutes=max(15, min(_to_int(rnd.get('durationMinutes'), 45), 240)),
                        competencies=_comp_list(rnd.get('competencies')),
                        default_panel=_panel_list(rnd.get('defaultPanel')),
                    )

    jobs = JobPost.objects.prefetch_related('interview_rounds').order_by('-id')[:100]
    plans = {p.job_id: p for p in JobHiringPlan.objects.all()}
    job_list = []
    for j in jobs:
        plan = plans.get(j.id)
        job_list.append({
            'id': j.id,
            'code': j.code,
            'title': j.title,
            'status': j.status,
            'hiringManagerEmail': plan.hiring_manager_email if plan else '',
            'currency': plan.currency if plan else '',
            'rounds': [
                {
                    'id': r.id,
                    'name': r.name,
                    'order': r.order,
                    'durationMinutes': r.duration_minutes,
                    'competencies': r.competencies or [],
                    'defaultPanel': r.default_panel or [],
                }
                for r in j.interview_rounds.all()
            ],
        })

    return Response({
        'ok': True,
        'settings': ats.get_settings(),
        'jobs': job_list,
    })


@api_view(['GET'])
def application_ats(request, pk):
    """Return interviews, scorecard consensus, hiring decision, and job rounds for an application."""
    email, user, err = _require(request, VIEW)
    if err:
        return err

    app = _app_or_404(pk)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')

    blind = request.query_params.get('blind') == '1'
    ivs = list(
        Interview.objects.filter(application=app)
        .select_related('application', 'application__job', 'round')
        .prefetch_related('scorecards')
        .order_by('-start_at', '-id')
    )
    rounds = list(InterviewRound.objects.filter(job=app.job).order_by('order', 'id'))
    dec = HiringDecision.objects.filter(application=app).first()

    return Response({
        'interviews': [_serialize_interview(iv, viewer_email=email, include_candidate=not blind) for iv in ivs],
        'scorecardSummary': _scorecard_summary(ivs),
        'rounds': [
            {
                'id': r.id,
                'name': r.name,
                'durationMinutes': r.duration_minutes,
                'competencies': r.competencies or [],
                'defaultPanel': r.default_panel or [],
            }
            for r in rounds
        ],
        'decision': {
            'rating': dec.rating,
            'note': dec.note,
            'decidedBy': dec.decided_by,
            'decidedAt': _iso(dec.decided_at),
        } if dec else None,
        'canEdit': _can(user, EDIT),
    })


@api_view(['POST'])
def schedule_interview(request, pk):
    """Schedule a structured ATS interview on a job application and email the panel."""
    email, user, err = _require(request, EDIT)
    if err:
        return err

    app = _app_or_404(pk)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')

    body = request.data if isinstance(request.data, dict) else {}
    rnd = None
    if body.get('roundId'):
        rnd = InterviewRound.objects.filter(pk=_to_int(body.get('roundId')), job=app.job).first()

    title = clean_text(body.get('title') or (rnd.name if rnd else 'Technical Interview'), 160)[:160]
    if not title:
        return _msg('Interview title is required.')

    start_at = _parse_dt(body.get('startAt'))
    if body.get('startAt') and not start_at:
        return _msg('Invalid interview date/time format.')

    duration = max(15, min(_to_int(body.get('durationMinutes'), rnd.duration_minutes if rnd else 45), 240))
    explicit_panel = _panel_list(body.get('panel') if 'panel' in body else (rnd.default_panel if rnd else []))
    # The scheduler is stored on the panel so they can see and score it, but is only emailed
    # when they were explicitly listed.
    panel = list(explicit_panel)
    if email.lower() not in panel:
        panel.append(email.lower())
    comps = _comp_list(body.get('competencies') if 'competencies' in body else (rnd.competencies if rnd else []))
    if not comps:
        comps = ['Technical Skills', 'Problem Solving', 'Communication']

    iv = Interview.objects.create(
        application=app,
        round=rnd,
        title=title,
        status='scheduled',
        start_at=start_at,
        duration_minutes=duration,
        panel=panel,
        competencies=comps,
        notes=clean_text(body.get('notes'), 2000, multiline=True)[:2000],
        room_token=secrets.token_urlsafe(24)[:64],
        created_by=email,
    )
    if app.status in ('new', 'screening'):
        app.status = 'interview'
        app.reviewed_by = email
        app.save(update_fields=['status', 'reviewed_by', 'updated_at'])

    notified = _notify_interview(
        iv, 'scheduled',
        [em for em in explicit_panel if _valid_email(em)],
        careers._bool(body.get('notifyCandidate')),
    )
    _audit('ats.interview_scheduled', app, request, email, {'interviewId': iv.id, 'title': iv.title})
    data = _serialize_interview(iv, viewer_email=email)
    data['notified'] = notified
    return Response(data, status=201)


@api_view(['PATCH'])
def update_interview(request, pk):
    """Update status, timing, panel, or notes on an ATS interview; email on cancel and reschedule."""
    email, user, err = _require(request, None)
    if err:
        return err

    iv = Interview.objects.select_related('application', 'application__job', 'round').filter(pk=pk).first()
    if not iv:
        return _msg('Interview not found.', 404, 'NOT_FOUND')

    is_panel = email.lower() in _panel_list(iv.panel) or (iv.created_by or '').lower() == email.lower()
    if not (_can(user, EDIT) or is_panel):
        return _msg('Only panel members or recruiters can update this interview.', 403, 'PERMISSION_DENIED')

    body = request.data if isinstance(request.data, dict) else {}
    notify_candidate = careers._bool(body.get('notifyCandidate'))
    old_status, old_start = iv.status, iv.start_at

    # Validate everything that can reject the request before changing the row.
    new_status = None
    cancel_reason = ''
    if 'status' in body:
        st = str(body['status'] or '').strip().lower()
        if st not in INTERVIEW_STATUSES:
            return _msg('Invalid interview status.')
        if st == 'cancelled':
            if old_status == 'completed':
                return _msg('A completed interview cannot be cancelled.', 400, 'INVALID_STATE')
            cancel_reason = clean_text(body.get('cancelReason'), 500)[:500]
            if not cancel_reason:
                return _msg('A cancellation reason is required to cancel an interview.', 400, 'CANCEL_REASON_REQUIRED')
        new_status = st

    fields = ['updated_at']
    if new_status is not None:
        iv.status = new_status
        fields.append('status')
    if 'startAt' in body:
        iv.start_at = _parse_dt(body['startAt'])
        fields.append('start_at')
    if 'durationMinutes' in body:
        iv.duration_minutes = max(15, min(_to_int(body['durationMinutes'], iv.duration_minutes), 240))
        fields.append('duration_minutes')
    if 'panel' in body:
        iv.panel = _panel_list(body['panel'])
        fields.append('panel')
    if 'notes' in body:
        iv.notes = clean_text(body['notes'], 2000, multiline=True)[:2000]
        fields.append('notes')
    if 'cancelReason' in body:
        iv.cancel_reason = clean_text(body['cancelReason'], 500)[:500]
        fields.append('cancel_reason')

    iv.save(update_fields=fields)

    notified = {'panel': 0, 'candidate': False, 'errors': []}
    if new_status == 'cancelled' and old_status != 'cancelled':
        notified = _notify_interview(
            iv, 'cancelled', _panel_recipients(iv, email), notify_candidate, cancel_reason,
        )
    elif iv.status == 'scheduled' and 'startAt' in body and iv.start_at != old_start:
        notified = _notify_interview(iv, 'rescheduled', _panel_recipients(iv, email), notify_candidate)

    data = _serialize_interview(iv, viewer_email=email)
    data['notified'] = notified
    return Response(data)


@api_view(['POST'])
def submit_scorecard(request, pk):
    """Create or update the signed-in interviewer's scorecard for an ATS interview."""
    email, user, err = _require(request, None)
    if err:
        return err

    iv = Interview.objects.select_related('application', 'application__job').filter(pk=pk).first()
    if not iv:
        return _msg('Interview not found.', 404, 'NOT_FOUND')

    is_panel = email.lower() in _panel_list(iv.panel) or (iv.created_by or '').lower() == email.lower()
    if not (_can(user, EDIT) or is_panel):
        return _msg('You are not on the interview panel.', 403, 'PERMISSION_DENIED')

    body = request.data if isinstance(request.data, dict) else {}
    rec = str(body.get('recommendation') or '').strip().lower()
    if rec not in RECOMMENDATIONS:
        return _msg('Choose a valid recommendation (strong_yes, yes, mixed, no).')

    raw_ratings = body.get('ratings') if isinstance(body.get('ratings'), dict) else {}
    ratings = {}
    for k, v in raw_ratings.items():
        key = clean_text(k, 80)[:80]
        score = _to_int(v, 0)
        if key and 1 <= score <= 5:
            ratings[key] = score

    sc, _ = Scorecard.objects.update_or_create(
        interview=iv,
        interviewer_email=email.lower(),
        defaults={
            'ratings': ratings,
            'recommendation': rec,
            'strengths': clean_text(body.get('strengths'), 3000, multiline=True)[:3000],
            'concerns': clean_text(body.get('concerns'), 3000, multiline=True)[:3000],
            'submitted_at': local_now(),
        },
    )
    if iv.status == 'scheduled' and body.get('markCompleted'):
        iv.status = 'completed'
        iv.save(update_fields=['status', 'updated_at'])

    return Response({'ok': True, 'scorecard': _serialize_scorecard(sc)})


@api_view(['POST'])
def save_decision(request, pk):
    """Record or update the final hiring decision for a job application."""
    email, user, err = _require(request, EDIT)
    if err:
        return err

    app = JobApplication.objects.filter(pk=pk).first()
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')

    body = request.data if isinstance(request.data, dict) else {}
    rating = str(body.get('rating') or '').strip().lower()
    if rating not in DECISION_RATINGS:
        return _msg('Choose a valid hiring decision (strong_hire, hire, hold, no_hire).')

    dec, _ = HiringDecision.objects.update_or_create(
        application=app,
        defaults={
            'rating': rating,
            'note': clean_text(body.get('note'), 2000, multiline=True)[:2000],
            'decided_by': email,
            'decided_at': local_now(),
        },
    )
    _audit('ats.decision', app, request, email, {'rating': rating})
    return Response({
        'ok': True,
        'decision': {
            'rating': dec.rating,
            'note': dec.note,
            'decidedBy': dec.decided_by,
            'decidedAt': _iso(dec.decided_at),
        },
    })


# ---------------------------------------------------------------------------
# Offers (one per application)
# ---------------------------------------------------------------------------
@api_view(['GET', 'POST'])
def application_offer(request, pk):
    """GET: offer, band, approval chain and the caller's offer permissions. POST: create or update the draft."""
    if request.method == 'POST':
        return _save_offer(request, pk)
    email, user, err = _require(request, VIEW)
    if err:
        return err
    app = _app_or_404(pk)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')
    offer = JobOffer.objects.filter(application=app).first()
    plan, band = _band_for(app)
    return Response({
        'offer': _offer_serialize(offer),
        'band': band,
        'approvalChain': _chain_for(plan),
        'currentApprover': _current_approver(offer),
        'canManage': _can(user, OFFER_MANAGE),
        'canApprove': _can(user, OFFER_APPROVE),
        'userEmail': email,
    })


def _save_offer(request, pk):
    email, user, err = _require(request, OFFER_MANAGE)
    if err:
        return err
    app = _app_or_404(pk)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')

    body = request.data if isinstance(request.data, dict) else {}
    offer = JobOffer.objects.filter(application=app).first()
    if offer and offer.status in OFFER_SENT_STATUSES:
        return _msg('This offer has been sent to the candidate and can no longer be edited.', 400, 'OFFER_LOCKED')

    plan, band = _band_for(app)
    vals = {
        'designation': offer.designation if offer else '',
        'currency': offer.currency if offer else '',
        'base_salary': offer.base_salary if offer else Decimal('0.00'),
        'bonus': offer.bonus if offer else Decimal('0.00'),
        'annual_ctc': offer.annual_ctc if offer else Decimal('0.00'),
        'joining_date': offer.joining_date if offer else None,
        'benefits_summary': offer.benefits_summary if offer else '',
    }
    if 'designation' in body:
        vals['designation'] = clean_text(body.get('designation'), 160)[:160]
    if 'currency' in body:
        vals['currency'] = clean_text(body.get('currency'), 8)[:8].upper()
    for key, field in (('baseSalary', 'base_salary'), ('bonus', 'bonus'), ('annualCtc', 'annual_ctc')):
        if key in body:
            amount = _money(body.get(key))
            if amount is None:
                return _msg(f'{key} must be a non-negative amount.', 400, 'INVALID_AMOUNT')
            vals[field] = amount
    if 'startDate' in body:
        raw_date = str(body.get('startDate') or '').strip()
        if raw_date:
            try:
                vals['joining_date'] = date.fromisoformat(raw_date[:10])
            except ValueError:
                return _msg('Start date must be a valid date (YYYY-MM-DD).', 400, 'INVALID_DATE')
        else:
            vals['joining_date'] = None
    if 'benefitsSummary' in body:
        raw_benefits = str(body.get('benefitsSummary') or '')
        if len(raw_benefits) > 3000:
            return _msg('Benefits summary must be 3000 characters or fewer.', 400, 'TOO_LONG')
        vals['benefits_summary'] = clean_text(raw_benefits, 3000, multiline=True)[:3000]

    if plan and plan.currency and not vals['currency']:
        vals['currency'] = plan.currency.upper()
    if band and band['currency'] and vals['currency'].upper() != band['currency'].upper():
        return _msg(f"Offer currency must match the approved band currency ({band['currency']}).",
                    400, 'CURRENCY_MISMATCH')

    band_exceeded, band_note = False, ''
    if band is not None:
        ctc = vals['annual_ctc']
        lo, hi = plan.band_min, plan.band_max
        if (lo is not None and ctc < lo) or (hi is not None and ctc > hi):
            band_exceeded = True
            lo_s = f'{lo:,.2f}' if lo is not None else 'no minimum'
            hi_s = f'{hi:,.2f}' if hi is not None else 'no maximum'
            band_note = f'Annual CTC {ctc:,.2f} is outside the approved band [{lo_s}, {hi_s}]'
            reason = clean_text(body.get('bandExceptionReason'), 500)[:500]
            if len(reason) < 10:
                return _msg(
                    'Annual CTC is outside the approved band. Give a band exception reason '
                    '(at least 10 characters) to save this offer.',
                    400, 'BAND_EXCEEDED', band=band,
                )
            band_note += f'. Exception reason: {reason}'

    created = offer is None
    if created:
        offer = JobOffer(application=app, created_by=email)
    reset = offer.status in OFFER_RESET_STATUSES
    for field, value in vals.items():
        setattr(offer, field, value)
    offer.band_exceeded = band_exceeded
    offer.band_note = band_note
    if reset:
        offer.status = 'draft'
        offer.approvals = []
        offer.current_step = 0
    offer.save()
    _audit('offer.saved', app, request, email, {
        'annualCtc': str(vals['annual_ctc']), 'bandExceeded': band_exceeded, 'reset': reset,
    })
    return Response({
        'ok': True,
        'offer': _offer_serialize(offer),
        'bandExceeded': band_exceeded,
        'reset': reset,
    }, status=201 if created else 200)


@api_view(['POST'])
def submit_offer(request, pk):
    """Move a draft into the approval chain from JobHiringPlan (or approve it directly if there is none)."""
    email, user, err = _require(request, OFFER_MANAGE)
    if err:
        return err
    app = _app_or_404(pk)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')
    offer = JobOffer.objects.filter(application=app).first()
    if not offer:
        return _msg('Save the offer draft before submitting it.', 400, 'NO_DRAFT')
    if offer.status != 'draft':
        return _msg(f'Only a draft offer can be submitted (current status: {offer.status}).', 400, 'INVALID_STATE')
    if not (offer.designation or '').strip() or (offer.annual_ctc or 0) <= 0:
        return _msg('A designation and an annual CTC above zero are required before submitting.',
                    400, 'INCOMPLETE_OFFER')

    plan, _band = _band_for(app)
    chain = _chain_for(plan)
    if chain:
        offer.approvals = [{'email': em, 'status': 'pending', 'at': None} for em in chain]
        offer.status = 'pending_approval'
        offer.current_step = 0
        auto = False
        message = f'Submitted for approval. Waiting for {chain[0]}.'
    else:
        offer.approvals = []
        offer.status = 'approved'
        offer.current_step = 0
        auto = True
        message = 'No approval chain is configured for this job, so the offer was approved automatically.'
    offer.save(update_fields=['approvals', 'status', 'current_step', 'updated_at'])
    _audit('offer.submitted', app, request, email, {'approvers': chain, 'autoApproved': auto})
    if chain:
        _notify_approver(chain[0], app, offer)
    return Response({
        'ok': True,
        'offer': _offer_serialize(offer),
        'autoApproved': auto,
        'message': message,
    })


@api_view(['POST'])
def approve_offer(request, pk):
    """Approve the current approval step. Only the pending approver may do this."""
    email, user, err = _require(request, OFFER_APPROVE)
    if err:
        return err
    app = _app_or_404(pk)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')
    offer = JobOffer.objects.filter(application=app).first()
    idx, step_err = _current_step_error(offer, email)
    if step_err:
        return step_err

    steps = [dict(s) for s in offer.approvals]
    steps[idx] = {**steps[idx], 'status': 'approved', 'at': _iso(local_now())}
    offer.approvals = steps
    offer.current_step = idx + 1
    complete = all(s.get('status') == 'approved' for s in steps)
    if complete:
        offer.status = 'approved'
    offer.save(update_fields=['approvals', 'current_step', 'status', 'updated_at'])
    _audit('offer.approved', app, request, email, {'step': idx, 'complete': complete})
    if not complete:
        nxt = next((s.get('email') for s in steps if s.get('status') == 'pending'), '')
        _notify_approver(nxt, app, offer)
    return Response({'ok': True, 'offer': _offer_serialize(offer), 'complete': complete})


@api_view(['POST'])
def reject_offer(request, pk):
    """Reject the offer at the current step. Returns it to draft; the note goes to the audit log."""
    email, user, err = _require(request, OFFER_APPROVE)
    if err:
        return err
    app = _app_or_404(pk)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')
    offer = JobOffer.objects.filter(application=app).first()
    idx, step_err = _current_step_error(offer, email)
    if step_err:
        return step_err
    body = request.data if isinstance(request.data, dict) else {}
    note = clean_text(body.get('note'), 1000, multiline=True)[:1000]
    if not note:
        return _msg('A note explaining the rejection is required.', 400, 'NOTE_REQUIRED')

    offer.status = 'draft'
    offer.approvals = []
    offer.current_step = 0
    offer.save(update_fields=['status', 'approvals', 'current_step', 'updated_at'])
    _audit('offer.rejected', app, request, email, {'step': idx}, notes=note)
    return Response({'ok': True, 'offer': _offer_serialize(offer), 'note': note})


@api_view(['POST'])
def send_offer(request, pk):
    """Issue the candidate sign link and email it. Send is only allowed for an approved offer;
    pass resend=true to email the existing link again after a sent offer."""
    email, user, err = _require(request, OFFER_MANAGE)
    if err:
        return err
    app = _app_or_404(pk)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')
    offer = JobOffer.objects.filter(application=app).first()
    if not offer:
        return _msg('There is no offer to send.', 400, 'NO_DRAFT')
    body = request.data if isinstance(request.data, dict) else {}
    resend = careers._bool(body.get('resend'))

    if offer.status == 'sent' and resend:
        pass
    elif offer.status == 'sent':
        return _msg('This offer was already sent. Pass resend=true to email the link again.',
                    400, 'INVALID_STATE')
    elif offer.status != 'approved':
        return _msg('Only an approved offer can be sent to the candidate.', 400, 'INVALID_STATE')
    else:
        token = ''
        for _ in range(5):
            token = secrets.token_urlsafe(32)
            if not JobOffer.objects.filter(sign_token=token).exists():
                break
        offer.sign_token = token
        offer.letter_html = _render_letter(offer, app)
        offer.status = 'sent'
        offer.sent_at = local_now()
        offer.viewed_at = None
        offer.save(update_fields=['sign_token', 'letter_html', 'status', 'sent_at', 'viewed_at', 'updated_at'])
        if app.status == 'interview' and 'offer' in careers.TRANSITIONS.get(app.status, []):
            app.status = 'offer'
            app.save(update_fields=['status', 'updated_at'])

    base = public_base(request)
    link = f'{base}/offer/{offer.sign_token}' if base else f'/offer/{offer.sign_token}'
    emailed, email_error = _send_offer_email(app, offer, link)
    _audit('offer.resent' if resend else 'offer.sent', app, request, email, {'emailed': emailed})
    return Response({
        'ok': True,
        'offer': _offer_serialize(offer),
        'emailed': emailed,
        'emailError': email_error,
        'signLink': link,
    })


@api_view(['GET'])
def preview_offer(request, pk):
    """Return the offer letter HTML (stored copy once sent, otherwise rendered from current fields)."""
    email, user, err = _require(request, VIEW)
    if err:
        return err
    app = _app_or_404(pk)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')
    offer = JobOffer.objects.filter(application=app).first()
    if not offer:
        return _msg('Save the offer first to preview the letter.', 404, 'NOT_FOUND')
    return Response({
        'html': offer.letter_html or _render_letter(offer, app),
        'sent': offer.status in OFFER_SENT_STATUSES,
    })
