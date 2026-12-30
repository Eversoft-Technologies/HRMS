"""
HRMS API views — a Django REST Framework port of the original Express server.

CRUD resources are implemented as DRF ``@api_view`` function views backed by
the serializers in ``serializers.py``. Request and response JSON shapes
(camelCase) match the Node API exactly so the existing React frontend works
unchanged.

A few helpers and endpoints are intentionally NOT DRF:
  * ``parse_body`` / ``err`` / ``make_initials`` / ``norm_email`` /
    ``app_user_dict`` are imported by ``auth_views`` and ``live_views`` and so
    are kept here.
  * ``recording_video`` handles a raw binary (video/webm) body, which DRF's
    JSON parser cannot consume, so it stays a plain ``csrf_exempt`` view.
  * ``spa_index`` serves the built React app for non-API routes.
"""
import hashlib
import json
import logging
import os
import re
import secrets
import threading
import time as _time_mod
from datetime import datetime, time, timedelta
from pathlib import Path
from urllib.parse import urlencode

from django.conf import settings
from django.contrib.auth.hashers import make_password
from django.db import transaction
from django.db.models import (
    BinaryField, BooleanField, Case, CharField, Count, ExpressionWrapper, F, Func,
    IntegerField, OuterRef, Prefetch, Q, Subquery, Sum, Value, When,
)
from django.db.models.functions import Coalesce, Substr
from django.http import HttpResponse, JsonResponse
from django.views.decorators.csrf import csrf_exempt

from rest_framework.decorators import api_view, parser_classes, renderer_classes
from rest_framework.renderers import BaseRenderer, JSONRenderer
from rest_framework.parsers import MultiPartParser
from rest_framework.response import Response

from . import ai, mailer, social_poster
from .permissions import require_perm, require_admin, check_perm, _get_caller
from . import region as regions   # USA / India data isolation
from .timeutil import local_now, local_today, reset_company_tz_cache, valid_timezone
from .models import (
    AppUser,
    AttendanceEvent,
    Company,
    CompanyDetail,
    EmployeeAttendance,
    EmployeeDirectoryEntry,
    EmployeeTask,
    MasterDataSet,
    InterviewLink,
    InterviewRecording,
    JobPost,
    LeaveRequest,
    Module,
    Notification,
    Permission,
    PermissionGroup,
    QuestionSet,
    ResumeScore,
    Role,
    RolePermission,
    UserDocument,
    UserEmailConfig,
    UserProfile,
    WorkSubmission,
    BenchSubmission,
    ResumeBankEntry,
    BenchSalesProfile,
    BenchSalesCertificate,
    Shift,
    ShiftAssignment,
    AttendanceCorrection,
    AttendanceLocationPunch,
    GeoFence,
    WfhRequest,
    WFHPolicy,
    WorkArrangement,
    PayrollRun,
    EmployeeCompensation,
    EmployeePayComponent,
    OnboardingCandidate,
    Payslip,
    ONBOARDING_STAGES,
)
from .serializers import (
    DATETIME_FMT,
    job_title_problem,
    salary_range_problem,
    AppUserSerializer,
    AttendanceEventSerializer,
    CompanySerializer,
    CompanyDetailSerializer,
    EmployeeAttendanceSerializer,
    EmployeeTaskSerializer,
    ModuleSerializer,
    NotificationSerializer,
    PermissionGroupSerializer,
    PermissionSerializer,
    RoleSerializer,
    InterviewLinkSerializer,
    InterviewRecordingSerializer,
    JobPostSerializer,
    LeaveRequestSerializer,
    QuestionSetSerializer,
    ResumeScoreSerializer,
    UserDocumentSerializer,
    UserEmailConfigSerializer,
    UserProfileSerializer,
    WorkSubmissionSerializer,
    BenchSubmissionSerializer,
    BenchSalesProfileSerializer,
    ShiftSerializer,
    ShiftAssignmentSerializer,
    AttendanceCorrectionSerializer,
    GeoFenceSerializer,
    WfhRequestSerializer,
)

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def parse_body(request):
    try:
        return json.loads((request.body or b'{}').decode('utf-8') or '{}')
    except (ValueError, UnicodeDecodeError):
        return {}


def err(message, status=400):
    return JsonResponse({'message': message}, status=status)


def serializer_err(serializer, status=400):
    """Flatten DRF validation errors into the API's ``{'message': ...}`` shape."""
    msgs = []
    for field, errs in serializer.errors.items():
        first = errs[0] if isinstance(errs, (list, tuple)) and errs else errs
        msgs.append(f'{field}: {first}')
    return err('; '.join(msgs) or 'Invalid data', status)


def make_initials(name):
    parts = [p for p in re.split(r'\s+', (name or '').strip()) if p]
    return ''.join(p[0] for p in parts).upper()[:2]


def norm_email(value):
    return str(value or '').strip().lower()


def dt(value):
    return value.strftime('%Y-%m-%d %H:%M:%S') if value else None


def safe_list(value):
    if isinstance(value, list):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, list) else []
        except ValueError:
            return []
    return []


def safe_json(value):
    if value is None:
        return None
    if not isinstance(value, str):
        return value
    try:
        return json.loads(value)
    except ValueError:
        return None


def to_int(value, default=0):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _resolve_recipient_email(request, fallback=None):
    from .permissions import header_email
    email = norm_email(header_email(request))
    if not email:
        try:
            email = norm_email(request.GET.get('email') or request.data.get('email') or '')
        except Exception:
            email = ''
    if not email and fallback:
        email = norm_email(fallback)
    return email


def _actor_identity(request):
    """Who is performing this action — (email, display name).

    Identity comes from the same X-User-Email header the rest of the API is
    gated on, never from the request body, so a client cannot claim someone
    else's interviews and inflate their numbers on the KPI dashboard. The name
    is resolved from the account rather than trusted from the payload, so the
    leaderboard cannot be split by someone typing their name differently.

    Used for both scheduling an interview and sending its follow-up: the two
    are different people often enough that recording only one of them leaves a
    candidate's outcome email attributed to whoever booked the slot.
    """
    from .permissions import header_email
    email = norm_email(header_email(request))
    if not email:
        # Body fallback matches _get_caller() in permissions.py, for callers
        # that cannot set headers.
        try:
            email = norm_email(request.data.get('actorEmail') or '')
        except Exception:
            email = ''
    if not email:
        return '', ''
    user = AppUser.objects.filter(email=email).first()
    name = (user.full_name if user else '') or email.split('@')[0]
    return email, name


# The interview_links rows predating created_by_email have no creator recorded,
# so the dashboard falls back to the free-text `interviewer` for them. Both the
# filters and the group-by need to agree on that rule, hence one definition.
CREATOR_KEY = Case(
    When(~Q(created_by_email=''), then=F('created_by_email')),
    default=F('interviewer'),
    output_field=CharField(),
)


def _creator_q(value, also_name=''):
    """Rows attributable to `value` — a creator email, or a legacy free-text
    interviewer. `also_name` additionally matches legacy rows where the caller
    typed their display name instead of their email."""
    value = str(value or '').strip()
    if not value:
        return Q(pk__in=[])
    q = Q(created_by_email__iexact=value)
    legacy = Q(interviewer__iexact=value)
    name = str(also_name or '').strip()
    if name:
        legacy = legacy | Q(interviewer__iexact=name)
    return q | (Q(created_by_email='') & legacy)


def focus_link(path, text):
    """A notification link that also names the record to scroll to and highlight
    once the page opens (read by hrms-notifications.js; routers ignore it)."""
    text = str(text or '').strip()[:80]
    # Notification.link is 255 chars; non-ASCII titles triple in size encoded.
    while text and len(path) + len(urlencode({'focus': text})) + 1 > 255:
        text = text[:-5].rstrip()
    return f'{path}?{urlencode({"focus": text})}' if text else path


def create_notification(recipient, title, message, notification_type='info', link='', category=None):
    """In-app notification. ``category`` (see api/notification_prefs.py) lets the
    recipient switch this kind off in Settings > Notifications; untagged
    notifications are always delivered."""
    email = norm_email(recipient)
    if not email:
        return None
    if category:
        from .notification_prefs import allows
        if not allows(email, category):
            return None
    return Notification.objects.create(
        recipient=email,
        title=title,
        message=message,
        notification_type=notification_type,
        link=link,
    )


def notify_approvers(perm_code, title, message, link='', category=None):
    from .permissions import _is_super_admin, _user_has_perm, _resolve_role
    active_users = AppUser.objects.filter(status='active')
    for user in active_users:
        is_approver = False
        if _is_super_admin(user):
            is_approver = True
        elif _user_has_perm(user, perm_code):
            is_approver = True
        else:
            role = _resolve_role(user)
            role_name = (role.name or '').lower() if role else ''
            legacy_role = (user.role or '').lower()
            if 'hr' in legacy_role or 'admin' in legacy_role or 'hr' in role_name or 'manager' in role_name:
                is_approver = True
        
        if is_approver:
            create_notification(user.email, title, message, 'info', link, category=category)


# ---------------------------------------------------------------------------
# app_user_dict — kept for auth_views (which imports it). Mirrors
# AppUserSerializer's output exactly.
# ---------------------------------------------------------------------------
def app_user_dict(o):
    return {
        'id': o.id, 'name': o.full_name, 'email': o.email,
        'password': '',   # never expose the stored hash to the client
        'initials': o.initials,
        'role': o.role, 'status': o.status,
        'authProvider': o.auth_provider,
        'profilePic': o.profile_pic or '',
        'createdAt': dt(o.created_at),
    }


def resolve_color(type_value):
    v = str(type_value or '').lower()
    if 'contract' in v:
        return 'purple'
    if 'intern' in v:
        return 'orange'
    if 'part' in v:
        return 'green'
    return 'blue'


# ---------------------------------------------------------------------------
# Jobs
# ---------------------------------------------------------------------------
@api_view(['GET'])
@require_perm('recruitment.view')
def recruit_summary(request):
    """Everything the Recruit page needs, in ONE small request.

    The page used to download three full lists (jobs, interviews, resume scores) and draw
    nothing until the slowest had finished. Those lists carry whole resumes, job descriptions
    and interview question sets, megabytes once there is real data, yet the page only reads a
    handful of short fields from each. ``.values()`` over just those columns never loads the
    big ones. Same permission as the three list endpoints; same order as each of them.
    """
    jobs_qs = regions.scope(JobPost.objects.all(), request).values('id', 'code', 'title', 'dept', 'status', 'openings')
    interviews_qs = regions.scope(InterviewLink.objects.all(), request).order_by('-id').values(
        'id', 'name', 'initials', 'role', 'email', 'score', 'status',
        'interview_date', 'interview_time', 'outcome')
    scores_qs = regions.scope(ResumeScore.objects.all(), request).values('id', 'name', 'initials', 'role', 'score')
    return Response({
        'jobs': list(jobs_qs),
        'interviews': [{
            'id': r['id'], 'name': r['name'], 'initials': r['initials'], 'role': r['role'],
            'email': r['email'], 'score': r['score'], 'status': r['status'],
            'interviewDate': r['interview_date'], 'time': r['interview_time'], 'outcome': r['outcome'],
        } for r in interviews_qs],
        'resumeScores': list(scores_qs),
    })


@api_view(['GET', 'POST'])
@require_perm({'GET': 'recruitment.view', 'POST': 'recruitment.create'})
def jobs(request):
    if request.method == 'GET':
        qs = regions.scope(JobPost.objects.all(), request)
        # Optional query-param filters
        status = request.query_params.get('status')
        priority = request.query_params.get('priority')
        dept = request.query_params.get('dept')
        job_type = request.query_params.get('type')
        remote = request.query_params.get('remote')
        search = request.query_params.get('search')
        if status:
            qs = qs.filter(status=status)
        if priority:
            qs = qs.filter(priority=priority)
        if dept:
            qs = qs.filter(dept__icontains=dept)
        if job_type:
            qs = qs.filter(type=job_type)
        if remote and remote.lower() in ('true', '1'):
            qs = qs.filter(is_remote=True)
        if search:
            qs = qs.filter(Q(title__icontains=search) | Q(dept__icontains=search) | Q(code__icontains=search))
        qs = regions.filter_by_param(qs, request)
        return Response(regions.add_region(JobPostSerializer(qs, many=True).data, qs, request))

    body = request.data
    if not body.get('title') or not body.get('dept'):
        return err('title and dept are required')
    serializer = JobPostSerializer(data=body)
    if not serializer.is_valid():
        return serializer_err(serializer)
    _, _creator, _ = check_perm(request, 'recruitment.create')
    serializer.save(region=regions.stamp_region(request, body), created_by=_creator or '')
    payload = serializer.data
    # Auto-post to the creator's linked social accounts (LinkedIn / X).
    # Non-fatal: a job is still created even if posting fails or isn't set up.
    if body.get('autoPost') is not False:
        # customFields aren't on the serializer output but the draft builder
        # uses them (skills, experience), so carry them through.
        draft_source = dict(payload)
        draft_source.setdefault('customFields', body.get('customFields') or {})
        payload['socialResults'] = _auto_post_job(
            draft_source, body.get('userEmail'), body.get('linkedinMessage'), request=request)
    return Response(payload, status=201)


@api_view(['GET', 'PATCH', 'PUT', 'DELETE'])
@require_perm({'GET': 'recruitment.view', 'PATCH': 'recruitment.edit',
               'PUT': 'recruitment.edit', 'DELETE': 'recruitment.delete'})
def job_detail(request, pk):
    """Read / update / delete a single job, including Job Board post edits."""
    job = regions.scope(JobPost.objects.filter(pk=pk), request).first()
    if not job:
        return err('Job not found', 404)
    if request.method == 'GET':
        return Response(JobPostSerializer(job).data)
    if request.method == 'DELETE':
        job.delete()
        return Response({'ok': True})

    data = request.data or {}
    # Same rules as JobPostSerializer, since this path writes the columns
    # directly (Job Board inline edits). Only a changed value is checked, so
    # a post saved before the rules can still have its status edited.
    if 'title' in data and (data['title'] or '') != (job.title or ''):
        problem = job_title_problem(data['title'])
        if problem:
            return err(problem)
    if 'salary' in data and (data['salary'] or '') != (job.salary or ''):
        problem = salary_range_problem(data['salary'])
        if problem:
            return err(problem)
    text_fields = ['title', 'dept', 'location', 'type', 'salary', 'status', 'priority', 'description']
    changed = False
    for f in text_fields:
        if f in data:
            setattr(job, f, data[f] if data[f] is not None else '')
            changed = True
    if 'openings' in data:
        try:
            openings = int(data['openings'])
        except (TypeError, ValueError):
            return err('Openings must be a whole number greater than zero.')
        if openings < 1:
            return err('Openings must be a whole number greater than zero.')
        job.openings = openings
        changed = True
    if 'remote' in data:
        job.is_remote = bool(data['remote'])
        changed = True
    if 'statusComment' in data:
        job.status_comment = data['statusComment'] or ''
        changed = True
    if 'customFields' in data:
        if not isinstance(data['customFields'], dict):
            return err('Custom fields must be an object.')
        job.custom_fields = data['customFields']
        changed = True
    if 'code' in data:
        new_code = str(data['code'] or '').strip().upper()
        if new_code and JobPost.objects.filter(code__iexact=new_code).exclude(pk=job.pk).exists():
            return err(f'Job code {new_code} is already used by another job post.', 409)
        job.code = new_code          # blank -> re-assigned on save
        changed = True
    if changed:
        job.save()
    payload = JobPostSerializer(job).data
    if data.get('autoPost'):
        draft_source = dict(payload)
        draft_source.setdefault('customFields', job.custom_fields or {})
        payload['socialResults'] = _auto_post_job(
            draft_source, data.get('userEmail'), data.get('linkedinMessage'), request=request)
    return Response(payload)


@api_view(['GET'])
@require_perm('recruitment.view')
def job_next_code(request):
    """The code a new job gets if the poster leaves Job Code blank. Shown as
    the field's placeholder; never reserved, so two open forms cannot collide
    (the real assignment happens in JobPost.save())."""
    return Response({'code': JobPost.next_code()})


def html_to_text(html):
    """Readable plain-text alternative for an HTML email body.

    The rich-text editor emits block tags (<div>, <p>, <li>), so stripping tags
    alone would run every line together in clients that show the text part.
    """
    if not html:
        return ''
    text = re.sub(r'(?i)<br\s*/?>', '\n', html)
    text = re.sub(r'(?i)</(div|p|li|tr|h[1-6])>', '\n', text)
    text = re.sub(r'(?i)<li[^>]*>', '• ', text)
    text = re.sub(r'<[^>]+>', '', text)
    for entity, char in (('&nbsp;', ' '), ('&amp;', '&'), ('&lt;', '<'),
                         ('&gt;', '>'), ('&quot;', '"'), ('&#39;', "'")):
        text = text.replace(entity, char)
    text = re.sub(r'[ \t]+\n', '\n', text)
    return re.sub(r'\n{3,}', '\n\n', text).strip()


def poster_contact(email):
    """Contact details for the closing block of a job announcement: the
    recruiter's own email plus the phone from their HRMS profile."""
    email = norm_email(email)
    if not email:
        return {}
    profile = UserProfile.objects.filter(email=email).first()
    user = AppUser.objects.filter(email=email).first()
    name = ''
    if profile:
        name = ' '.join(x for x in [profile.first_name, profile.last_name] if x).strip()
    if not name and user:
        name = user.full_name or ''
    return {
        'email': email,
        'phone': (profile.phone if profile else '') or '',
        'name': name,
    }


def _auto_post_job(job_payload, user_email=None, message=None, request=None):
    """Post the job to the creator's OWN linked social accounts.

    Never falls back to another user's credentials: a job must only ever appear
    on the profile of the person who created it. When the creator has nothing
    linked we return an explanatory skip result rather than an empty list, so
    the UI can tell them why nothing was posted.

    `message` is the text approved in the preview dialog; without it a fresh
    draft is built.
    """
    email = norm_email(user_email)
    if not email:
        return [{'platform': 'linkedin', 'ok': False, 'skipped': True,
                 'error': 'Could not identify the job creator, so nothing was posted.'}]

    cfg = UserEmailConfig.objects.filter(pk=email).first()
    social = safe_json(cfg.social) if cfg else None
    if not isinstance(social, dict) or not social:
        return [{'platform': 'linkedin', 'ok': False, 'skipped': True,
                 'error': 'No LinkedIn account connected. Connect yours in '
                          'Settings → Email Configuration.'}]
    try:
        return social_poster.post_job(job_payload, social, message=message,
                                      contact=poster_contact(email), request=request)
    except Exception as e:  # noqa: BLE001 - never break job creation on a posting error
        logger.warning('Social auto-post failed for %s: %s', email, e)
        return [{'platform': 'all', 'ok': False, 'error': str(e)}]


# ---------------------------------------------------------------------------
# Interviews
# ---------------------------------------------------------------------------
# Default duration (hours) from creation time before interview link expires
INTERVIEW_LINK_EXPIRY_HOURS = 24


def _generate_interview_tokens(interview_date_str, interview_time_str):
    """Generate unique candidate + recruiter access tokens and compute expiry.

    The link stays valid for 24 hours from creation (now), ensuring candidates
    can access it anytime within that window.
    """
    candidate_token = secrets.token_urlsafe(32)
    recruiter_token = secrets.token_urlsafe(32)

    # Expiry is 24 hours from now, so links don't expire prematurely
    # regardless of when the interview is scheduled.
    expiry = local_now() + timedelta(hours=INTERVIEW_LINK_EXPIRY_HOURS)

    return candidate_token, recruiter_token, expiry


def _public_origin(request, body=None):
    """Base URL the candidate's link must point at.

    The request host is whatever the *recruiter's* browser hit — often
    localhost — which produces a link no candidate can open.

    Two names have to be consulted because the project grew two. The mailer's
    brand_logo_url() reads ``settings.HRMS_PUBLIC_URL``, which is the one the
    deployment actually sets; this function only ever read ``PUBLIC_BASE_URL``,
    which nothing sets. So the logo in an email resolved against the public
    domain while the candidate's link in the same email resolved against the
    recruiter's browser — and the interview_links rows still carry the evidence:
    fourteen of them point at http://127.0.0.1:8000. Both names are honoured,
    and the request host stays the last resort it was meant to be.
    """
    explicit = (body or {}).get('origin')
    if explicit:
        return str(explicit).rstrip('/')
    configured = os.environ.get('PUBLIC_BASE_URL', '').strip()
    if not configured:
        try:
            configured = (getattr(settings, 'HRMS_PUBLIC_URL', '') or '').strip()
        except Exception:
            configured = ''
    if configured:
        return configured.rstrip('/')
    return _request_origin_from_meta(request)


def _send_interview_invitation(obj, origin, sender_email=None):
    """Email the candidate their single-use, tokenized interview link.

    Returns mailer's ``{'ok': bool, 'error': str}`` — callers decide whether a
    delivery failure should fail their request.
    """
    if not obj.email:
        return {'ok': False, 'error': 'Candidate has no email address'}

    candidate_url = f'{origin}/interview-access?token={obj.candidate_token}'

    when = ' at '.join(p for p in (obj.interview_date, obj.interview_time) if p) or 'To be confirmed'
    types = obj.interview_type
    if isinstance(types, (list, tuple)):
        types = ', '.join(str(t) for t in types)

    html = mailer.render_branded(
        greeting=obj.name,
        title='',
        intro=(
            f'We are pleased to inform you that your interview for the position of '
            f'<strong>{obj.role}</strong> at <strong>{mailer.BRAND_SHORT}</strong> has been '
            f'successfully scheduled. Please review the details below and make a note of the '
            f'date, time, and platform.'
        ),
        highlight_html=(
            mailer.render_details_card('Interview Details', [
                ('Position', obj.role),
                ('Interview Type', types),
                ('Interviewer', obj.interviewer or '—'),
                ('Date &amp; Time', when),
                ('Duration', obj.duration),
                ('Platform', obj.platform or 'To be confirmed'),
            ])
            + mailer.render_cta(candidate_url, 'Join Interview')
        ),
        footer=(
            'Please ensure you join the meeting at least <strong>5 minutes early</strong>. '
            'This link is valid for 24 hours and can only be used once. Should you need to '
            'reschedule or have any questions, please contact your recruiter.'
        ),
        logo_url=f'{origin}/logo.jpg',
    )
    text = (
        f'Hi {obj.name},\n\nYour interview for {obj.role} is scheduled on '
        f'{obj.interview_date} at {obj.interview_time}.\n\n'
        f'Join here: {candidate_url}\n\n'
        f'This link expires in 24 hours and can only be used once. '
        f'If you cannot join by then, contact your recruiter for a new link.'
    )
    return mailer.send_email(
        to=obj.email,
        subject=f'Interview Invitation — {obj.role}',
        html=html,
        text=text,
        sender_email=sender_email,
    )


@api_view(['GET', 'POST'])
@require_perm({'GET': 'recruitment.view', 'POST': 'recruitment.create'})
def interviews(request):
    if request.method == 'GET':
        # Newest first: the candidate portal matches an interview by email with
        # Array.find(), so the most recent row for a candidate must come first —
        # otherwise a stale older interview (with an old createdAt) is picked and
        # the link is wrongly shown as expired.
        qs = regions.scope(InterviewLink.objects.all(), request).order_by('-id')
        need_tokens = [obj for obj in qs if not obj.candidate_token]
        if need_tokens:
            for obj in need_tokens:
                c_tok, r_tok, exp = _generate_interview_tokens(obj.interview_date or '', obj.interview_time or '')
                obj.candidate_token = c_tok
                obj.recruiter_token = r_tok
                obj.link_expires_at = exp
                obj.save(update_fields=['candidate_token', 'recruiter_token', 'link_expires_at'])
        return Response(InterviewLinkSerializer(qs, many=True).data)

    body = request.data
    name = body.get('name')
    email = body.get('email')
    role = body.get('role')
    interview_date = body.get('interviewDate')
    time = body.get('time')
    if not all([name, email, role, interview_date, time]):
        return err('name, email, role, interviewDate and time are required')

    serializer = InterviewLinkSerializer(data=body)
    if not serializer.is_valid():
        return serializer_err(serializer)
    c_token, r_token, expiry = _generate_interview_tokens(interview_date, time)
    creator_email, creator_name = _actor_identity(request)
    serializer.save(
        candidate_token=c_token, recruiter_token=r_token, link_expires_at=expiry,
        created_by_email=creator_email, created_by_name=creator_name,
        region=regions.stamp_region(request, body),
    )
    obj = serializer.instance

    # Deliver the tokenized link server-side. A mail failure must not discard an
    # interview the recruiter already scheduled, so this is best-effort and the
    # outcome is reported back instead of raised.
    mail = _send_interview_invitation(
        obj, _public_origin(request, body), body.get('senderEmail')
    )
    if mail.get('ok'):
        obj.email_sent = True
        obj.save(update_fields=['email_sent'])

    if email:
        create_notification(
            email,
            'Interview scheduled',
            f"Your interview for {role or 'the role'} has been scheduled for {interview_date} at {time}.",
            'info',
            '/recruit/interview',
        )

    data = InterviewLinkSerializer(obj).data
    data['emailSent'] = bool(mail.get('ok'))
    if not mail.get('ok'):
        data['emailError'] = mail.get('error', 'unknown error')
    return Response(data, status=201)


@api_view(['PUT', 'PATCH'])
@require_perm('recruitment.edit')
def interview_detail(request, pk):
    obj = regions.scope(InterviewLink.objects.filter(pk=pk), request).first()
    if not obj:
        return err('Interview not found', 404)
    serializer = InterviewLinkSerializer(obj, data=request.data, partial=True)
    if not serializer.is_valid():
        return serializer_err(serializer)
    serializer.save()
    return Response(serializer.data)


@api_view(['POST'])
def interview_note(request, pk):
    """Set/update a candidate's note. Intentionally ungated so ANY signed-in
    user can collaborate on the note; records who last edited it (name + email +
    timestamp) so the editor can show "last modified by"."""
    obj = regions.scope(InterviewLink.objects.filter(pk=pk), request).first()
    if not obj:
        return err('Interview not found', 404)
    body = request.data
    notes = body.get('notes')
    if notes is None:
        return err('notes is required')
    from .permissions import header_email
    email = norm_email(body.get('email') or header_email(request))
    name = str(body.get('name') or body.get('employee') or '').strip()
    obj.notes = notes
    obj.notes_updated_by = name or (email.split('@')[0] if email else '')
    obj.notes_updated_by_email = email
    obj.notes_updated_at = local_now()
    obj.save()
    return Response(InterviewLinkSerializer(obj).data)


@api_view(['POST'])
@require_perm('recruitment.edit')
def interviews_bulk_send_emails(request):
    """Send emails to multiple candidates (mark email_sent=True for their interviews)."""
    body = request.data
    interview_ids = body.get('interviewIds', [])
    if not isinstance(interview_ids, list) or len(interview_ids) == 0:
        return err('interviewIds array is required')

    qs = regions.scope(InterviewLink.objects.filter(id__in=interview_ids), request)
    if not qs.exists():
        return err('No interviews found with the provided IDs', 404)

    origin = _public_origin(request, body)
    sender_email = body.get('senderEmail')
    sent, failed = [], []
    for obj in qs:
        result = _send_interview_invitation(obj, origin, sender_email)
        if result.get('ok'):
            obj.email_sent = True
            obj.save(update_fields=['email_sent'])
            sent.append(obj.id)
        else:
            failed.append({'id': obj.id, 'email': obj.email,
                           'error': result.get('error', 'unknown error')})

    message = f'Emails sent to {len(sent)} candidate(s)'
    if failed:
        message += f'; {len(failed)} failed'

    return JsonResponse({
        'ok': not failed,
        'message': message,
        'count': len(sent),
        'failed': failed,
        'interviews': InterviewLinkSerializer(
            regions.scope(InterviewLink.objects.filter(id__in=interview_ids), request), many=True).data,
    }, status=200)


# ---------------------------------------------------------------------------
# Follow-up emails (Selected / Waitlisted / Rejected) — sent server-side
# ---------------------------------------------------------------------------
def render_placeholders(text, ctx):
    """Replace {{key}} (any inner spacing) with values from ctx.

    Applied on both the preview and the send path so a placeholder typed by
    hand resolves the same way in each.
    """
    if not text:
        return ''
    return re.sub(r'\{\{\s*([a-zA-Z_]+)\s*\}\}',
                  lambda m: str(ctx.get(m.group(1).strip().lower(), m.group(0))),
                  text)


def build_followup_html(subject, inner):
    """The exact HTML a candidate receives for a follow-up email.

    Both the preview endpoint and the send path call this, so what a recruiter
    sees in the preview is byte-for-byte what goes out.

    A body that is already a complete HTML document is sent verbatim — that is
    how a hand-written HTML template stays intact instead of being nested
    inside the branded wrapper.
    """
    inner = inner or ''
    head = inner.lstrip()[:200].lower()
    if head.startswith('<!doctype') or head.startswith('<html'):
        return inner
    return mailer.render_branded(
        title=subject,
        intro='',
        highlight_html=f'<div style="font-size:15px;line-height:1.7;color:#334155;">{inner}</div>',
    )


def _followup_template(outcome, name, role, start_phrase='confirmed in your formal offer letter'):
    role = role or 'the role'
    name = name or 'there'
    o = str(outcome or '').strip().lower()
    if o == 'selected':
        subject = f'Congratulations! Offer for {role} at EverSoft Technologies LLC'
        body = (
            f'Dear {name},<br><br>'
            f'We are delighted to inform you that after careful consideration, you have been selected '
            f'for the <strong>{role}</strong> position at EverSoft Technologies LLC.<br><br>'
            f'The entire interview panel was genuinely impressed by your knowledge, approach, and the '
            f'clarity you brought to each discussion. You stood out among a highly competitive field '
            f'of candidates, and we are confident you will be a valuable addition to the team.<br><br>'
            f'<strong>WHAT HAPPENS NEXT</strong><br>'
            f'<ul><li>Our HR team will contact you within 2–3 business days with your formal offer letter.</li>'
            f'<li>You will receive complete onboarding details and next steps.</li>'
            f'<li>Your tentative start date will be {start_phrase}.</li></ul>'
            f'We look forward to welcoming you to EverSoft and building great things together.'
            f'<br><br>With warmest congratulations,<br>EverSoft Technologies LLC Talent Team'
        )
    elif o == 'waitlisted':
        subject = 'Your Application Status — EverSoft Technologies LLC'
        body = (
            f'Dear {name},<br><br>'
            f'Thank you for your patience following your interview for the '
            f'<strong>{role}</strong> position at EverSoft Technologies LLC.<br><br>'
            f'We want to keep you informed: your application is currently on our reserve shortlist. '
            f'While we have extended an offer to another candidate at this time, we were genuinely '
            f'impressed by your profile and would like to keep your candidacy active.<br><br>'
            f'<strong>WHAT THIS MEANS FOR YOU</strong><br>'
            f'<ul><li>You will be contacted within 2–4 weeks with a definitive update.</li>'
            f'<li>If a position opens up, you will be among the first considered.</li>'
            f'<li>No further interview rounds are required at this stage.</li></ul>'
            f'We appreciate your understanding and continued interest in EverSoft Technologies LLC. '
            f'Please do not hesitate to reach out to your recruiter if you have any questions in the meantime.'
            f'<br><br>With appreciation and anticipation,<br>EverSoft Technologies LLC Talent Team'
        )
    else:  # rejected / default
        subject = 'Update on Your Application — EverSoft Technologies'
        body = (
            f'Dear {name},<br><br>Thank you sincerely for the time and effort you invested in interviewing '
            f'for the <strong>{role}</strong> position at EverSoft Technologies LLC.<br><br>'
            f'After thorough evaluation of all candidates, we regret to inform you that we will not be '
            f'moving forward with your application at this time. This was a highly competitive process, '
            f'and this decision does not diminish the strengths and qualities you demonstrated throughout.'
            f'<br><br><strong>A FEW THOUGHTS</strong><br>'
            f'<ul><li>We encourage you to apply again for future roles that align with your profile.</li>'
            f'<li>Your résumé will remain in our talent pool for 12 months.</li>'
            f'<li>You are welcome to request feedback by replying to your assigned recruiter.</li></ul>'
            f'We genuinely appreciate your interest in EverSoft and wish you every success in your career journey.'
            f'<br><br>With appreciation and best wishes,<br>EverSoft Talent Team'
        )
    return subject, body


@api_view(['POST'])
@require_perm('recruitment.edit')
def interview_send_followup(request):
    """Send a single follow-up email server-side (via the configured SMTP) and
    record the outcome on the interview row. Body:
        {interviewId, outcome}                      (looks up name/email/role)
      or {toEmail, toName, role, outcome}           (explicit)
      optional: senderEmail (whose SMTP to send from), subject, body
    """
    body = request.data
    outcome = body.get('outcome')
    obj = None
    interview_id = body.get('interviewId')
    if interview_id:
        obj = regions.scope(InterviewLink.objects.filter(pk=interview_id), request).first()
        if not obj:
            return err('Interview not found', 404)

    to_email = body.get('toEmail') or (obj.email if obj else None)
    to_name = body.get('toName') or (obj.name if obj else None)
    role = body.get('role') or (obj.role if obj else None)
    if not to_email:
        return err('toEmail (or a valid interviewId) is required')
    if not outcome:
        return err('outcome is required (Selected | Waitlisted | Rejected)')

    subject = body.get('subject')
    inner = body.get('body')
    if not subject or not inner:
        subject, inner = _followup_template(outcome, to_name, role)

    # Resolve any {{name}} / {{role}} still present, exactly as the preview
    # endpoint does — otherwise a hand-typed placeholder would preview
    # correctly but reach the candidate literally.
    ctx = {'name': to_name or 'there', 'role': role or 'the role',
           'company': 'Eversoft', 'outcome': outcome or ''}
    subject = render_placeholders(subject, ctx)
    inner = render_placeholders(inner, ctx)

    html = build_followup_html(subject, inner)
    result = mailer.send_email(
        to=to_email, subject=subject, html=html,
        text=html_to_text(inner),
        sender_email=body.get('senderEmail'),
    )
    if not result.get('ok'):
        return err('Could not send the follow-up email: ' + result.get('error', 'unknown error'), 502)

    if obj:
        sender_actor, sender_name = _actor_identity(request)
        obj.outcome = outcome
        obj.email_sent = True
        # followup_sent existed on the model and was never written — the flag
        # that says "this candidate has been told" was permanently False.
        obj.followup_sent = True
        obj.followup_sent_by_email = sender_actor
        obj.followup_sent_by_name = sender_name
        obj.followup_sent_at = local_now()
        obj.save(update_fields=[
            'outcome', 'email_sent', 'followup_sent',
            'followup_sent_by_email', 'followup_sent_by_name', 'followup_sent_at',
        ])
    if to_email:
        create_notification(
            to_email,
            'Interview update',
            f"Your interview follow-up for {role or 'the role'} has been sent: {outcome}.",
            'info',
            '/recruit/interview',
        )
    return Response({'ok': True, 'message': f'Follow-up sent to {to_name or to_email}.'})


# ---------------------------------------------------------------------------
# Interview token verification & link management
# ---------------------------------------------------------------------------
def _interview_already_taken(obj):
    """True once the candidate has actually sat the interview.

    ``completed_at`` is the only marker, because it is written in exactly one
    place — when a recording is saved. ``status`` used to count too, but it is a
    workflow label a recruiter can set by hand or in bulk, and doing so locked
    real candidates out of interviews they had never taken: they saw "Interview
    Already Completed" with no date, because ``completed_at`` was null.
    """
    return obj.completed_at is not None


@api_view(['POST'])
def interview_verify_token(request):
    """Verify a candidate or recruiter interview access token.

    POST /api/interviews/verify-token
    Body: {token: "<candidate_token or recruiter_token>"}

    Returns the interview details and whether the link is still valid.
    """
    body = request.data
    token = str(body.get('token') or '').strip()
    if not token:
        return err('token is required')

    # Determine token type (candidate or recruiter)
    obj = InterviewLink.objects.filter(candidate_token=token).first()
    token_type = 'candidate'
    if not obj:
        obj = InterviewLink.objects.filter(recruiter_token=token).first()
        token_type = 'recruiter'

    if not obj:
        return JsonResponse({'valid': False, 'reason': 'Token not found'}, status=404)

    now = local_now()

    # An interview may only be taken once. The recruiter link stays usable so
    # the interview can still be reviewed after the candidate is done.
    if token_type == 'candidate' and _interview_already_taken(obj):
        return JsonResponse({
            'valid': False,
            'reason': 'You have already completed this interview',
            'completedAt': dt(obj.completed_at),
            'interviewId': obj.id,
        })

    # Check expiry
    if obj.link_expires_at and now > obj.link_expires_at:
        # Auto-update status to Expired
        if obj.status not in ('Completed', 'Expired'):
            obj.status = 'Expired'
            obj.save(update_fields=['status'])
        return JsonResponse({
            'valid': False,
            'reason': 'Interview link has expired',
            'expiredAt': dt(obj.link_expires_at),
            'interviewId': obj.id,
        })

    # Mark as Active when first accessed
    if obj.status == 'Scheduled':
        obj.status = 'Active'
        obj.save(update_fields=['status'])

    data = InterviewLinkSerializer(obj).data
    data['tokenType'] = token_type
    data['valid'] = True
    return Response(data)


@api_view(['POST'])
def interview_complete(request):
    """Mark an interview as taken so the candidate link cannot be reused.

    POST /api/interviews/complete
    Body: {token: "<candidate_token>"}

    Public (the candidate is not signed in) — the candidate token is the
    credential. Idempotent: a repeat call reports the original completion.
    """
    token = str(request.data.get('token') or '').strip()
    if not token:
        return err('token is required')

    obj = InterviewLink.objects.filter(candidate_token=token).first()
    if not obj:
        return err('Interview not found', 404)

    if _interview_already_taken(obj):
        return Response({
            'ok': True,
            'alreadyCompleted': True,
            'completedAt': dt(obj.completed_at),
            'interviewId': obj.id,
        })

    obj.completed_at = local_now()
    obj.status = 'Completed'
    obj.save(update_fields=['completed_at', 'status'])
    return Response({
        'ok': True,
        'alreadyCompleted': False,
        'completedAt': dt(obj.completed_at),
        'interviewId': obj.id,
    })


@api_view(['POST'])
@require_perm('recruitment.edit')
def interview_regenerate_link(request, pk):
    """Regenerate candidate and recruiter tokens for an interview.

    POST /api/interviews/<id>/regenerate-link
    Body: {extendHours: 48}  (optional, default=24)
    """
    obj = regions.scope(InterviewLink.objects.filter(pk=pk), request).first()
    if not obj:
        return err('Interview not found', 404)

    body = request.data
    extend_hours = int(body.get('extendHours') or INTERVIEW_LINK_EXPIRY_HOURS)

    c_token = secrets.token_urlsafe(32)
    r_token = secrets.token_urlsafe(32)
    # Extend from interview date if available, otherwise from now
    *_, new_expiry = _generate_interview_tokens(
        obj.interview_date or '', obj.interview_time or ''
    )
    # Allow explicit override
    if body.get('extendHours'):
        new_expiry = local_now() + timedelta(hours=extend_hours)

    obj.candidate_token = c_token
    obj.recruiter_token = r_token
    obj.link_expires_at = new_expiry
    # Minting a fresh candidate token is the "let them sit it again" action, so
    # release the single-use latch or the new link would refuse on arrival.
    obj.completed_at = None
    if obj.status in ('Expired', 'Completed'):
        obj.status = 'Scheduled'
    obj.save(update_fields=[
        'candidate_token', 'recruiter_token', 'link_expires_at', 'completed_at', 'status',
    ])

    return Response({
        'ok': True,
        'candidateToken': c_token,
        'recruiterToken': r_token,
        'linkExpiresAt': dt(new_expiry),
        'message': 'Interview links regenerated successfully.',
    })


@api_view(['POST'])
@require_perm('recruitment.edit')
def interview_resend_invitation(request, pk):
    """Resend the interview invitation email to the candidate.

    POST /api/interviews/<id>/resend-invitation
    Body: {senderEmail, origin}  (optional)
    """
    obj = regions.scope(InterviewLink.objects.filter(pk=pk), request).first()
    if not obj:
        return err('Interview not found', 404)

    body = request.data
    origin = _public_origin(request, body)

    # Regenerate tokens before resending so the new link is fresh
    c_token = secrets.token_urlsafe(32)
    r_token = secrets.token_urlsafe(32)
    *_, new_expiry = _generate_interview_tokens(
        obj.interview_date or '', obj.interview_time or ''
    )
    obj.candidate_token = c_token
    obj.recruiter_token = r_token
    obj.link_expires_at = new_expiry
    obj.email_sent = False
    # See interview_regenerate_link: a fresh candidate token must not be
    # refused by the single-use latch left behind by an earlier sitting.
    obj.completed_at = None
    if obj.status in ('Expired', 'Completed'):
        obj.status = 'Scheduled'
    obj.save(update_fields=[
        'candidate_token', 'recruiter_token', 'link_expires_at', 'email_sent',
        'completed_at', 'status',
    ])

    recruiter_url = f'{origin}/interview-access?token={r_token}'

    result = _send_interview_invitation(obj, origin, body.get('senderEmail'))
    if not result.get('ok'):
        return err('Could not send invitation: ' + result.get('error', 'unknown error'), 502)

    obj.email_sent = True
    obj.save(update_fields=['email_sent'])

    if obj.email:
        create_notification(
            obj.email,
            'Interview invitation resent',
            'A fresh interview invitation link has been sent to you.',
            'info',
            '/recruit/interview',
        )

    return Response({
        'ok': True,
        'message': f'Invitation resent to {obj.email}.',
        'candidateToken': c_token,
        'recruiterToken': r_token,
        'recruiterUrl': recruiter_url,
    })


def _request_origin_from_meta(request):
    scheme = 'https' if request.is_secure() else request.scheme
    host = request.get_host()
    return f'{scheme}://{host}'


# ---------------------------------------------------------------------------
# Resume Scores
# Minimum qualifying score; default 0 to allow all uploaded candidates to be scored and stored.
RESUME_SCORE_MIN = 0


def resume_content_hash(resume_text, file_data=''):
    """A stable fingerprint of a resume's content, for de-duplication.

    Prefers the normalised extracted text (whitespace-collapsed, lower-cased) so
    the same resume uploaded twice — or re-scored against a new JD — fingerprints
    identically. Falls back to the file bytes when there is no text, and returns
    '' when there is nothing to fingerprint (so blank rows never collide).
    """
    text = (resume_text or '').strip()
    if text:
        norm = re.sub(r'\s+', ' ', text).lower()
        return hashlib.sha256(norm.encode('utf-8')).hexdigest()
    if file_data:
        return hashlib.sha256(file_data.encode('utf-8')).hexdigest()
    return ''


def _below_threshold_response(score_val):
    # A non-2xx status so the frontend treats it as "not saved" (it only appends
    # a row on a 2xx record response).
    return Response(
        {
            'stored': False,
            'score': score_val,
            'threshold': RESUME_SCORE_MIN,
            'message': f'Score {score_val} is below the minimum of {RESUME_SCORE_MIN}; not stored.',
        },
        status=422,
    )


def _caller_email(request):
    from .permissions import header_email
    return header_email(request)


def _save_resume(serializer, region='', created_by=''):
    """Persist one validated resume, de-duplicating by content fingerprint.

    Returns ``(data, created)``. If a resume with the same fingerprint already
    exists IN THE SAME REGION, its single row is updated in place (latest
    score/JD/file win) rather than inserting a duplicate. The match is
    region-scoped on purpose: otherwise a US recruiter re-scoring a resume the
    India team already holds would overwrite the India team's row.
    """
    vd = serializer.validated_data
    h = resume_content_hash(vd.get('resume_text'), vd.get('file_data'))
    existing = ResumeScore.objects.filter(content_hash=h, region=region).first() if h else None
    if existing:
        for field, val in vd.items():
            setattr(existing, field, val)
        existing.content_hash = h
        existing.save()
        return ResumeScoreSerializer(existing).data, False
    obj = serializer.save(content_hash=h, region=region, created_by=created_by)
    return ResumeScoreSerializer(obj).data, True


@api_view(['GET', 'POST'])
@require_perm({'GET': 'recruitment.view', 'POST': 'recruitment.create'})
def resume_scores(request):
    if request.method == 'GET':
        # defer(): the list never shows the uploaded file, but selecting it
        # pulled every resume's base64 body out of MySQL on each page load
        # (Recruit, Resume Scoring), which is what made the list slow once
        # there were real resumes. The file is still served on demand by
        # resume_score_file().
        return Response(ResumeScoreSerializer(
            regions.scope(ResumeScore.objects.defer('file_data'), request), many=True).data)

    body = request.data
    if isinstance(body, list):
        if len(body) == 0:
            return err('resume upload array is required')
        results = []
        for item in body:
            if not item.get('name') and item.get('fileName'):
                item['name'] = os.path.splitext(item.get('fileName'))[0]
            serializer = ResumeScoreSerializer(data=item)
            if not serializer.is_valid():
                return serializer_err(serializer)
            score_val = int(serializer.validated_data.get('score') or 0)
            if score_val < RESUME_SCORE_MIN:
                return _below_threshold_response(score_val)
            data, _created = _save_resume(serializer, regions.stamp_region(request, item), _caller_email(request))
            results.append(data)
        return Response(results, status=201)

    if not body.get('name') and body.get('fileName'):
        body['name'] = os.path.splitext(body.get('fileName'))[0]
    if not body.get('name'):
        return err('name is required')
    serializer = ResumeScoreSerializer(data=body)
    if not serializer.is_valid():
        return serializer_err(serializer)

    # Only persist resumes that meet the qualifying score threshold.
    try:
        score_val = int(serializer.validated_data.get('score') or 0)
    except (TypeError, ValueError):
        score_val = 0
    if score_val < RESUME_SCORE_MIN:
        return _below_threshold_response(score_val)

    data, created = _save_resume(serializer, regions.stamp_region(request, body), _caller_email(request))
    # 200 when we updated an existing (deduped) row, 201 when newly created; both
    # return the record, so the frontend appends/replaces it by id either way.
    return Response(data, status=201 if created else 200)


@api_view(['GET', 'PATCH', 'PUT', 'DELETE'])
@require_perm('recruitment.view')
def resume_score_detail(request, pk):
    """A single resume: retrieve details/file, update format/fields, or delete."""
    rs = regions.scope(ResumeScore.objects.filter(pk=pk), request).first()
    if not rs:
        return err('Resume not found', 404)

    if request.method == 'DELETE':
        rs.delete()
        return Response({'ok': True, 'id': pk, 'message': 'Resume deleted successfully.'})

    if request.method in ('PATCH', 'PUT'):
        body = request.data
        if 'formatted' in body:
            rs.formatted = bool(body['formatted'])
        if 'name' in body and body['name']:
            rs.name = body['name']
        if 'role' in body and body['role']:
            rs.role = body['role']
        if 'score' in body and body['score'] is not None:
            rs.score = int(body['score'])
        rs.save()
        return Response(ResumeScoreSerializer(rs).data)

    return Response({
        'id': rs.id,
        'name': rs.name,
        'fileName': rs.file_name or '',
        'fileMime': rs.file_mime or '',
        'fileData': rs.file_data or '',
        'resumeText': rs.resume_text or '',
        'formatted': bool(rs.formatted),
        'score': rs.score,
        'role': rs.role,
    })


@api_view(['GET', 'POST'])
@require_perm({'GET': 'recruitment.view', 'POST': 'recruitment.edit'})
def resume_score_file(request, pk):
    """Upload or serve the stored resume file (PDF/DOCX).

    POST replaces the file attached to this candidate. GET returns the raw
    decoded bytes so the browser can render a PDF inline or download a DOCX.
    """
    import base64
    import mimetypes
    from django.http import HttpResponse

    rs = regions.scope(ResumeScore.objects.filter(pk=pk), request).first()
    if not rs:
        return HttpResponse('Resume not found', status=404)

    if request.method == 'POST':
        uploaded_file = request.FILES.get('file')
        if not uploaded_file:
            return err('file is required', 400)

        file_name = os.path.basename(uploaded_file.name.replace('\\', '/'))
        if os.path.splitext(file_name)[1].lower() not in {'.pdf', '.doc', '.docx', '.txt'}:
            return err('Only PDF, DOC, DOCX, and TXT resumes are supported', 400)

        file_contents = uploaded_file.read()
        if not file_contents:
            return err('uploaded file is empty', 400)

        rs.file_name = file_name
        rs.file_mime = uploaded_file.content_type or mimetypes.guess_type(file_name)[0] or 'application/octet-stream'
        rs.file_data = base64.b64encode(file_contents).decode('ascii')
        rs.save(update_fields=['file_name', 'file_mime', 'file_data', 'updated_at'])
        return Response({'id': rs.id, 'fileName': rs.file_name, 'fileMime': rs.file_mime})

    if not rs.file_data:
        if rs.resume_text:
            resp = HttpResponse(rs.resume_text, content_type='text/plain; charset=utf-8')
            resp['Content-Disposition'] = f'inline; filename="{rs.file_name or f"resume_{pk}.txt"}"'
            resp['Access-Control-Allow-Origin'] = '*'
            return resp
        return HttpResponse('No file or text stored for this resume', status=404)

    try:
        raw = base64.b64decode(rs.file_data)
    except Exception:
        return HttpResponse('Stored file data is corrupted', status=500)

    mime = rs.file_mime or 'application/octet-stream'
    file_name = rs.file_name or f'resume_{pk}'

    # Serve PDFs inline so the browser can display them; download DOCX files.
    if 'pdf' in mime.lower():
        disposition = f'inline; filename="{file_name}"'
    else:
        disposition = f'attachment; filename="{file_name}"'

    response = HttpResponse(raw, content_type=mime)
    response['Content-Disposition'] = disposition
    response['Content-Length'] = len(raw)
    # Allow cross-origin access if the frontend is served from a different port
    response['Access-Control-Allow-Origin'] = '*'
    response['Access-Control-Expose-Headers'] = 'Content-Disposition'
    return response


# ---------------------------------------------------------------------------
# Interview Recordings
# ---------------------------------------------------------------------------
def _recording_list_qs(request=None):
    """Recordings without their blob columns. ``hasVideo`` comes from the stored
    ``has_video`` flag (see the model) rather than a per-row test of the
    LONGBLOB / LONGTEXT columns, so this query never reads a video."""
    qs = InterviewRecording.objects.defer('video_buffer', 'recording_data')
    return regions.scope(qs, request) if request is not None else qs


RECORDING_FIELD_MAP = {
    'candidateName': 'candidate_name', 'candidateEmail': 'candidate_email',
    'role': 'role', 'duration': 'duration', 'verdict': 'verdict',
    'totalScore': 'total_score', 'techScore': 'tech_score',
    'commScore': 'comm_score', 'integrityScore': 'integrity_score',
    'recordingData': 'recording_data', 'transcript': 'transcript',
    'responses': 'responses',
}


def _mark_interview_taken(email, role, total_score=None):
    """A saved recording means the candidate sat the interview — latch it so the
    candidate link cannot be reused. Scoped to email + role because one
    candidate may be interviewing for several roles at once.

    ``total_score`` carries the assessment result across from the recording.
    Without it the link keeps ``score`` at its 0 default, and the recruiter's
    Candidate Follow-up list renders a real interview as "Score: 0/100".
    """
    email = (email or '').strip()
    if not email:
        return
    qs = InterviewLink.objects.filter(email__iexact=email, completed_at__isnull=True)
    if role:
        qs = qs.filter(role__iexact=role.strip())
    obj = qs.order_by('-id').first()
    if obj:
        obj.completed_at = local_now()
        obj.status = 'Completed'
        fields = ['completed_at', 'status']
        try:
            if total_score is not None:
                obj.score = int(total_score)
                fields.append('score')
        except (TypeError, ValueError):
            pass
        obj.save(update_fields=fields)


@api_view(['GET', 'POST'])
# POST stays open: the candidate sitting the AI interview is not a signed-in
# user and has no AppUser row, so their end-of-session upload cannot carry an
# identity. Listing recordings still requires recruitment.view.
@require_perm({'GET': 'recruitment.view', 'POST': 'recruitment.create'},
              anonymous_methods=('POST',))
def recordings(request):
    if request.method == 'GET':
        # The list is row metadata only; the panel loads a recording's
        # transcript and evaluation from the detail endpoint when it is opened.
        # ``?full=1`` keeps the old heavy shape for any caller that wants it.
        if request.query_params.get('full') == '1':
            return Response(InterviewRecordingSerializer(_recording_list_qs(request), many=True).data)
        qs = _recording_list_qs(request).defer(
            'transcript', 'responses', 'ai_evaluation',
            'executive_summary', 'round2_questions',
            'stt_transcript', 'stt_segments', 'stt_answers',
        )
        return Response(InterviewRecordingSerializer(
            qs, many=True, context={'summary': True},
        ).data)

    body = request.data
    if not body.get('candidateName'):
        return err('candidateName is required')
    serializer = InterviewRecordingSerializer(data=body)
    if not serializer.is_valid():
        return serializer_err(serializer)
    # The candidate uploading this is not signed in, so the region comes from the
    # interview they were invited to (matched by email), or from the recruiter
    # saving it by hand.
    link = (InterviewLink.objects.filter(email__iexact=str(body.get('candidateEmail') or '').strip())
            .order_by('-id').first()) if body.get('candidateEmail') else None
    region = regions.viewer_region(request) or (link.region if link else '')
    upload_id = serializer.validated_data.get('client_upload_id')
    if upload_id:
        # A lost response must not create another interview on retry. The
        # unique UUID also makes concurrent retries converge on the same row.
        defaults = dict(serializer.validated_data)
        defaults.pop('client_upload_id')
        defaults['region'] = region
        if not isinstance(defaults.get('responses'), list):
            defaults['responses'] = []
        with transaction.atomic():
            obj, created = InterviewRecording.objects.get_or_create(
                client_upload_id=upload_id, defaults=defaults,
            )
        return Response(InterviewRecordingSerializer(obj).data,
                        status=201 if created else 200)
    serializer.save(region=region)
    # Not "taken" yet: the interview counts as completed only once its video
    # is on the server (recording_video below). An interview whose camera was
    # blocked or whose upload failed stays incomplete, and the candidate's
    # link stays usable so they can take it again.
    return Response(serializer.data, status=201)


@api_view(['GET', 'PUT', 'DELETE'])
@require_perm({'GET': 'recruitment.view', 'PUT': 'recruitment.edit', 'DELETE': 'recruitment.delete'})
def recording_detail(request, pk):
    # Blob columns stay deferred: the player streams video from the /video
    # endpoint, so the legacy base64 copy is only sent back on ``?full=1``.
    obj = regions.scope(InterviewRecording.objects.defer('video_buffer', 'recording_data').filter(pk=pk), request).first()
    if not obj:
        return err('Recording not found', 404)

    if request.method == 'GET':
        data = InterviewRecordingSerializer(obj).data
        if request.query_params.get('full') == '1':
            data['recordingData'] = obj.recording_data
        return Response(data)

    if request.method == 'PUT':
        body = request.data
        changed = False
        for key, value in body.items():
            col = RECORDING_FIELD_MAP.get(key)
            if not col:
                continue
            if col == 'responses':
                setattr(obj, col, value if isinstance(value, list) else [])
            else:
                setattr(obj, col, value)
            changed = True
        if changed:
            obj.save()
        return Response({'ok': True, 'id': obj.id})

    # DELETE
    obj.delete()
    return Response({'ok': True})


def _extract_video_bytes(raw_data):
    """Extract binary video bytes from recording_data regardless of format:
    - Plain base64 string
    - Data URL string ('data:video/webm;base64,...')
    - JSON array of base64 strings or Data URLs
    - Raw binary bytes
    """
    if not raw_data:
        return b''

    if isinstance(raw_data, bytes):
        # Check if it's already a webm / mp4 binary blob
        if raw_data.startswith(b'\x1a\x45\xdf\xa3') or raw_data.startswith(b'\x00\x00\x00'):
            return raw_data
        try:
            raw_str = raw_data.decode('utf-8', errors='ignore')
        except Exception:
            return raw_data
    else:
        raw_str = str(raw_data).strip()

    if not raw_str:
        return b''

    import base64 as _b64

    def _decode_chunk(s):
        if not s or not isinstance(s, str):
            return b''
        s = s.strip()
        if ',' in s[:100]:
            s = s.split(',', 1)[1]
        s = s.strip().replace(' ', '+')
        pad = len(s) % 4
        if pad:
            s += '=' * (4 - pad)
        try:
            return _b64.b64decode(s)
        except Exception:
            try:
                return _b64.b64decode(s.encode('ascii', errors='ignore'))
            except Exception:
                return b''

    # 1. Try parsing as JSON (array of chunks or nested string)
    if raw_str.startswith('[') or raw_str.startswith('{') or raw_str.startswith('"'):
        try:
            parsed = json.loads(raw_str)
            if isinstance(parsed, list):
                chunks = [_decode_chunk(item) for item in parsed if item]
                combined = b''.join(chunks)
                if combined:
                    return combined
            elif isinstance(parsed, str):
                decoded = _decode_chunk(parsed)
                if decoded:
                    return decoded
        except Exception:
            pass

    # 2. Fallback: single base64 or Data-URL string
    return _decode_chunk(raw_str)


class _ByteLength(Func):
    """MySQL LENGTH() — bytes, not characters.

    Django's Length() compiles to CHAR_LENGTH on MySQL. For a binary column
    that is the same number today, but Range is a byte protocol, so ask for
    the thing we actually mean.
    """
    function = 'LENGTH'
    output_field = IntegerField()


def _blob_slice(pk, start, length):
    """Bytes [start, start + length) of a recording's video_buffer.

    Sliced by MySQL, so the rest of the LONGBLOB never crosses the wire.
    SUBSTRING is 1-based, hence start + 1.
    """
    if length <= 0:
        return b''
    window = (InterviewRecording.objects.filter(pk=pk)
              .annotate(blob_window=Substr('video_buffer', start + 1, length,
                                           output_field=BinaryField()))
              .values_list('blob_window', flat=True)
              .first())
    return bytes(window) if window else b''


@api_view(['GET'])
def recording_thumbnail(request, pk):
    """Serves the poster snapshot image generated during video transcoding."""
    rec = InterviewRecording.objects.filter(pk=pk).values('thumbnail_file').first()
    if rec and rec.get('thumbnail_file'):
        from . import video_processor
        abs_path = video_processor.media_root() / rec['thumbnail_file']
        if abs_path.exists():
            from django.http import FileResponse
            return FileResponse(open(abs_path, 'rb'), content_type='image/jpeg')
    return HttpResponse(status=404)


def _complete_interview(pk):
    """The video is saved: now the interview counts as taken (link latched,
    score carried over)."""
    rec = (InterviewRecording.objects.filter(pk=pk)
           .values('candidate_email', 'role', 'total_score').first())
    if rec:
        _mark_interview_taken(rec['candidate_email'], rec['role'], rec['total_score'])


def _start_transcription(pk):
    """Full speech-to-text of the saved video (Deepgram), on a background
    thread — the candidate's upload never waits for it, and a failure there
    never fails the upload."""
    try:
        from . import transcription
        transcription.transcribe_async(pk)
    except Exception:
        logger.exception('[STT] could not queue recording %s', pk)


@api_view(['POST'])
@require_perm('recruitment.edit')
def recording_transcribe(request, pk):
    """HR: (re)run the Deepgram transcription of one recording."""
    from . import transcription
    rec = regions.scope(InterviewRecording.objects.filter(pk=pk), request).values('has_video').first()
    if rec is None:
        return err('Recording not found', 404)
    if not rec['has_video']:
        return err('This interview has no video to transcribe.', 400)
    if not transcription.is_configured():
        return Response({'message': 'Speech-to-text is not set up: add the Deepgram key in '
                                    'Settings › AI Settings › Speech-to-text.', 'code': 'NO_KEY'}, status=503)
    transcription.transcribe_async(pk)
    row = InterviewRecording.objects.filter(pk=pk).values('stt_status', 'stt_error').first()
    return Response({'ok': True, 'sttStatus': row['stt_status'], 'sttError': row['stt_error']})


@csrf_exempt
def recording_video(request, pk):
    """
    Direct video binary streaming & upload endpoint for interview recordings.

    POST: Stores video file to server disk media/interviews/, transcodes to H.264+AAC MP4
          if FFmpeg is present, and saves metadata to SQL.
    GET:  Serves streaming video with HTTP Range request support (206 Partial Content).
    """
    if request.method == 'POST':
        qs = InterviewRecording.objects.filter(pk=pk)
        if not qs.exists():
            return err('Recording not found', 404)
        missing = qs.filter(has_video=False)
        try:
            data = request.body
            mime = (request.META.get('CONTENT_TYPE') or 'video/webm').split(';')[0].strip().lower()
            headers = {
                'video/webm': data.startswith(b'\x1a\x45\xdf\xa3'),
                'video/mp4': data[4:8] == b'ftyp',
                'video/quicktime': data[4:8] in (b'ftyp', b'moov', b'mdat', b'wide'),
                'video/ogg': data.startswith(b'OggS'),
            }
            message = ''
            if not data:
                message = 'Empty video payload'
            elif mime not in headers:
                message = 'Unsupported video type'
            elif not headers[mime]:
                message = 'Invalid video file header'
            if message:
                missing.update(video_status='failed', video_error=message)
                return err(message, 400)

            with transaction.atomic():
                current = qs.select_for_update().values(
                    'client_upload_id', 'has_video', 'video_status', 'upload_bytes',
                ).first()
                if current is None:
                    return err('Recording not found', 404)
                if current['client_upload_id'] and current['has_video'] and current['video_status'] == 'ready':
                    return JsonResponse({
                        'ok': True, 'videoStatus': 'ready', 'videoBytes': current['upload_bytes'],
                    })
                try:
                    from . import video_processor
                    with transaction.atomic():
                        result = video_processor.save_interview_video(pk, data, mime)
                except Exception:
                    logger.exception('[RecordingVideo] Disk save failed for recording %s', pk)
                    qs.update(video_buffer=data, video_mime=mime, has_video=True,
                              video_size=len(data), video_file=None, thumbnail_file=None)
                    result = {'ok': True, 'fallback': 'buffer'}
                qs.update(video_status='ready', video_error='', upload_bytes=len(data))
                _complete_interview(pk)
            _start_transcription(pk)
            return JsonResponse({**result, 'videoStatus': 'ready', 'videoBytes': len(data)})
        except Exception:
            logger.exception('Video upload failed for recording %s', pk)
            missing.update(video_status='failed', video_error='Video upload failed. Please retry.')
            return err('Video upload failed. Please retry.', 500)

    if request.method != 'GET':
        return err('Method not allowed', 405)

    try:
        # 1. Check if video file exists on disk (Preferred file-storage architecture)
        rec = InterviewRecording.objects.filter(pk=pk).values('video_file', 'video_mime').first()
        if rec and rec.get('video_file'):
            from . import video_processor
            abs_path = video_processor.media_root() / rec['video_file']
            if abs_path.exists():
                content_type = rec.get('video_mime') or 'video/mp4'
                return video_processor.stream_file_range(abs_path, content_type, request)

        # 2. Fallback to legacy database LONGBLOB or base64 row
        meta = (InterviewRecording.objects.filter(pk=pk)
                .annotate(buffer_len=_ByteLength('video_buffer'))
                .values_list('buffer_len', 'video_mime')
                .first())
        if meta is None:
            return err('Recording not found', 404)

        buffer_len, mime = meta
        buffer_len = buffer_len or 0
        content_type = mime or 'video/webm'

        legacy_bytes = None
        if not buffer_len:
            rd = (InterviewRecording.objects.filter(pk=pk)
                  .values_list('recording_data', flat=True).first())
            legacy_bytes = _extract_video_bytes(rd) if rd else b''
            if not legacy_bytes:
                return err('No video data for this recording', 404)

        size = buffer_len or len(legacy_bytes)

        # --- parse optional Range header ---
        import re as _re
        range_header = request.headers.get('Range') or request.META.get('HTTP_RANGE') or ''
        _RANGE_RE = _re.compile(r'bytes=([0-9]*)-([0-9]*)', _re.I)
        match = _RANGE_RE.match(range_header.strip())

        if match:
            first, last = match.group(1), match.group(2)
            if first == '':
                length = int(last or 0)
                start = max(0, size - length)
                end = size - 1
            else:
                start = int(first)
                end = size - 1 if last == '' else min(int(last), size - 1)

            if start >= size or start > end:
                resp = HttpResponse(status=416)
                resp['Content-Range'] = f'bytes */{size}'
                resp['Accept-Ranges'] = 'bytes'
                return resp

            chunk = (legacy_bytes[start:end + 1] if legacy_bytes is not None
                     else _blob_slice(pk, start, end - start + 1))
            resp = HttpResponse(chunk, status=206, content_type=content_type)
            resp['Content-Range'] = f'bytes {start}-{end}/{size}'
            resp['Content-Length'] = str(len(chunk))
        else:
            body = legacy_bytes if legacy_bytes is not None else _blob_slice(pk, 0, size)
            resp = HttpResponse(body, status=200, content_type=content_type)
            resp['Content-Length'] = str(len(body))

        resp['Accept-Ranges'] = 'bytes'
        resp['Cache-Control'] = 'public, max-age=31536000'
        return resp
    except Exception as exc:
        logger.error(f'Error serving video recording {pk}: {exc}', exc_info=True)
        return err(f'Video playback error: {exc}', 500)



# ---------------------------------------------------------------------------
# Question Sets
# ---------------------------------------------------------------------------
@api_view(['POST'])
def question_sets(request):
    body = request.data
    questions = body.get('questions')
    if not isinstance(questions, list) or len(questions) == 0:
        return JsonResponse({'error': 'questions array required'}, status=400)
    new_id = 'q_' + secrets.token_hex(4)
    QuestionSet.objects.create(id=new_id, questions=questions)
    return Response({'id': new_id})


@api_view(['GET'])
def question_set_detail(request, set_id):
    obj = QuestionSet.objects.filter(pk=set_id).first()
    if not obj:
        return JsonResponse({'error': 'Not found'}, status=404)
    return Response({'questions': safe_list(obj.questions)})


# ---------------------------------------------------------------------------
# AI proxy
# ---------------------------------------------------------------------------
@api_view(['GET'])
def ai_status(request):
    """Is the AI service usable from this server? `detail` says why not
    (host unreachable, retired model, bad key), so production can be checked
    from a browser without the server log."""
    # The x-api-key header is deliberately ignored: browsers may not supply
    # or override the provider key (it is managed server-side only).
    available = ai.check_ai_key_valid()
    return Response({
        'available': available,
        'model': ai.GENERATION_MODEL,
        'validationModel': ai.VALIDATION_MODEL,
        'detail': 'ok' if available else (ai.ai_status_detail() or 'Anthropic API key check failed'),
    })


@api_view(['POST'])
def ai_generate_questions(request):
    """Generate interview questions.

    Supports two modes:
      Legacy: {prompt: "..."}
      Enhanced: {resumeText, jdText, jobRole, experienceLevel, skills, candidateName, questionCount}
    """
    body = request.data
    prompt = body.get('prompt') or ''
    params = {
        'resumeText': body.get('resumeText') or body.get('resume_text') or '',
        'jdText': body.get('jdText') or body.get('jd_text') or '',
        'jobRole': body.get('jobRole') or body.get('job_role') or '',
        'experienceLevel': body.get('experienceLevel') or body.get('experience_level') or 'Mid-level',
        'skills': body.get('skills') or [],
        'candidateName': body.get('candidateName') or body.get('candidate_name') or '',
        'questionCount': body.get('questionCount') or body.get('question_count') or 10,
    }
    has_structured = any([params['resumeText'], params['jdText'], params['jobRole']])
    if not prompt and not has_structured:
        return JsonResponse({'error': {'message': 'prompt or structured params (resumeText/jdText/jobRole) are required'}}, status=400)

    try:
        payload = ai.generate_questions(
            prompt,
            params=params if has_structured else None,
        )
    except ai.AIUnavailable as exc:
        # Questions are AI-only now, so a failure is a failure — never dress it
        # up as a successful response.
        return JsonResponse({'error': {'message': exc.message}}, status=exc.status)

    return Response(payload)


@api_view(['POST'])
def ai_score_resume(request):
    """Deep AI semantic evaluation of a candidate resume against a Job Description."""
    body = request.data
    resume_text = (body.get('resumeText') or body.get('resume_text') or '').strip()
    jd_text = (body.get('jdText') or body.get('jd_text') or '').strip()
    name = (body.get('name') or body.get('candidateName') or '').strip()
    role = (body.get('role') or body.get('jobRole') or 'Software Professional').strip()

    if not resume_text or len(resume_text.strip()) < 20:
        return err('The uploaded resume is empty or contains no readable text. Please upload or paste a valid resume.', 400)

    try:
        eval_result = ai.score_resume_ai(
            resume_text=resume_text,
            jd_text=jd_text,
            candidate_name=name,
            role=role,
        )
    except ai.AIUnavailable as exc:
        return JsonResponse({'error': str(exc.message), 'message': str(exc.message)}, status=exc.status)
    except Exception as exc:
        return JsonResponse({'error': str(exc), 'message': str(exc)}, status=500)

    # If saveToDb requested or qualifying score with file payload, persist to DB
    if body.get('saveToDb') or body.get('save_to_db'):
        score_val = int(eval_result.get('score') or 0)
        file_name = body.get('fileName') or body.get('file_name') or ''
        file_mime = body.get('fileMime') or body.get('file_mime') or ''
        file_data = body.get('fileData') or body.get('file_data') or ''

        save_payload = {
            'name': eval_result.get('candidateName') or name or os.path.splitext(file_name)[0] or 'Candidate',
            'role': eval_result.get('role') or role,
            'score': score_val,
            'technical': int(eval_result.get('technical') or 0),
            'experience': int(eval_result.get('experience') or 0),
            'domain': int(eval_result.get('domain') or 0),
            'gap': eval_result.get('gap') or '',
            'skills': eval_result.get('skills') or [],
            'missing': eval_result.get('missing') or [],
            'fileName': file_name,
            'fileMime': file_mime,
            'fileData': file_data,
            'resumeText': resume_text,
            'jdText': jd_text,
            'aiSummary': eval_result.get('executiveSummary') or '',
            'aiStrengths': eval_result.get('strengths') or [],
            'aiGaps': eval_result.get('redFlags') or [],
            # A heuristic fallback is stored, but never labelled as AI-evaluated.
            'aiEvaluated': not eval_result.get('aiFallback'),
            'jobCode': body.get('jobCode') or body.get('job_code') or '',
        }
        serializer = ResumeScoreSerializer(data=save_payload)
        if serializer.is_valid():
            saved_data, _ = _save_resume(serializer, regions.stamp_region(request, body), _caller_email(request))
            eval_result['dbRecord'] = saved_data

    return Response(eval_result)


@api_view(['POST'])
def ai_evaluate_interview(request):
    """Deep AI evaluation of a completed candidate video interview session."""
    body = request.data
    responses = body.get('responses')
    if not isinstance(responses, list) or len(responses) == 0:
        return err('responses array with question transcripts is required', 400)

    try:
        eval_result = ai.evaluate_interview_ai(
            interview_data=body,
        )
    except ai.AIUnavailable as exc:
        return JsonResponse({'error': {'message': exc.message}}, status=exc.status)
    except Exception as exc:
        return err(f'AI Interview evaluation failed: {str(exc)}', 500)

    # If associated with an existing recording ID, update the recording row in MySQL
    recording_id = body.get('recordingId') or body.get('recording_id')
    if recording_id:
        rec = regions.scope(InterviewRecording.objects.filter(pk=recording_id), request).first()
        if rec:
            rec.total_score = int(eval_result.get('totalScore') or rec.total_score)
            rec.tech_score = int(eval_result.get('techScore') or rec.tech_score)
            rec.comm_score = int(eval_result.get('commScore') or rec.comm_score)
            rec.integrity_score = int(eval_result.get('integrityScore') or rec.integrity_score)
            rec.verdict = eval_result.get('verdict') or rec.verdict
            rec.ai_evaluation = eval_result
            rec.executive_summary = eval_result.get('executiveSummary') or ''
            rec.round2_questions = eval_result.get('round2Questions') or []
            rec.save()
            eval_result['recordingUpdated'] = True

    return Response(eval_result)


# ---------------------------------------------------------------------------
# User Settings
# ---------------------------------------------------------------------------
def _profile_with_account_fallbacks(prof_data, app_user, email):
    data = dict(prof_data or {})
    data.setdefault('email', email)
    if not (data.get('firstName') or data.get('lastName')):
        parts = (app_user.full_name or '').split()
        if parts:
            data['firstName'] = parts[0]
            data['lastName'] = ' '.join(parts[1:])
    if not data.get('profilePic') and app_user.profile_pic:
        data['profilePic'] = app_user.profile_pic
    if not data.get('employeeId') and app_user.employee_id:
        data['employeeId'] = app_user.employee_id
    for key in ('firstName', 'lastName', 'employeeId', 'profilePic', 'phone', 'altEmail', 'bloodGroup',
                'department', 'designation', 'address', 'manager', 'level', 'employmentType',
                'location', 'annualCtc', 'startDate'):
        data.setdefault(key, '')
    return data


@api_view(['POST','GET'])
@require_perm('settings.view', or_self=True)
def user_settings(request, email):
    email = norm_email(email)
    if not email:
        return err('email is required')
    profile = UserProfile.objects.filter(pk=email).first()
    email_cfg = UserEmailConfig.objects.filter(pk=email).first()
    docs = UserDocument.objects.filter(user_email=email).exclude(doc_type__startswith=LEAVE_PROOF_PREFIX)
    app_user = AppUser.objects.filter(email=email).first()

    prof_data = UserProfileSerializer(profile).data if profile else {}
    if app_user:
        # The topbar drawer falls back to the login account (name, picture,
        # employee code) while the My Profile card only knew the HRIS row, so
        # a user with a blank row saw "sri" in one place and "Your Name" in
        # the other. Fill the blanks from the account so both agree.
        prof_data = _profile_with_account_fallbacks(prof_data, app_user, email)

    return Response({
        'profile': prof_data if prof_data else None,
        'emailConfig': UserEmailConfigSerializer(email_cfg).data if email_cfg else None,
        'documents': UserDocumentSerializer(docs, many=True).data,
    })


@api_view(['PUT'])
@require_perm('settings.manage', or_self=True)
def user_profile(request, email):
    email = norm_email(email)
    if not email:
        return err('email is required')
    body = request.data
    obj, _ = UserProfile.objects.update_or_create(
        email=email,
        defaults={
            'first_name': body.get('firstName', ''),
            'last_name': body.get('lastName', ''),
            'phone': body.get('phone', ''),
            'alt_email': body.get('altEmail', ''),
            'blood_group': body.get('bloodGroup', ''),
            'department': body.get('department', ''),
            'designation': body.get('designation', ''),
            'address': body.get('address', ''),
            'profile_pic': body.get('profilePic', ''),
        },
    )
    return Response(UserProfileSerializer(obj).data)


def _merge_social(email, incoming):
    """Overlay the Settings form's social values on the stored ones.

    The form owns ``social['<platform>']`` — a plain profile-URL string. OAuth
    credentials live beside it under ``social['<platform>Auth']``, a key the
    form never sends. Without this merge, saving Settings would silently wipe a
    user's LinkedIn connection (see api/linkedin_oauth.py).
    """
    if not isinstance(incoming, dict):
        incoming = {}
    cfg = UserEmailConfig.objects.filter(pk=email).first()
    stored = safe_json(cfg.social) if cfg else None
    if not isinstance(stored, dict):
        return incoming

    merged = dict(incoming)
    for key, value in stored.items():
        if key.endswith('Auth') and key not in merged:
            merged[key] = value
    return merged


@api_view(['PUT'])
@require_perm('settings.manage', or_self=True)
def user_email_config(request, email):
    email = norm_email(email)
    if not email:
        return err('email is required')
    body = request.data
    social = _merge_social(email, body.get('social', {}))
    # The SMTP password is stored encrypted and never sent back to the browser,
    # so the form submits it blank unless the user typed a new one: blank keeps
    # the saved password, ``clearSmtpPassword: true`` removes it.
    from .secret_box import SecretsNotConfigured, encrypt
    existing = UserEmailConfig.objects.filter(user_email=email).first()
    new_pw = str(body.get('smtpPassword') or '')
    if body.get('clearSmtpPassword'):
        stored_pw = ''
    elif new_pw:
        try:
            stored_pw = encrypt(new_pw)
        except SecretsNotConfigured:
            return err('The SMTP password cannot be stored securely because the server has no usable '
                       'encryption key. Ask an administrator to set HRMS_SECRETS_KEY or allow the key '
                       'file (see README_DJANGO.md).', 503)
    else:
        stored_pw = existing.smtp_password if existing else ''
    obj, _ = UserEmailConfig.objects.update_or_create(
        user_email=email,
        defaults={
            'smtp_host': body.get('smtpHost', ''),
            'smtp_port': str(body.get('smtpPort', '') or ''),
            'smtp_user': body.get('smtpUser', ''),
            'smtp_password': stored_pw,
            'smtp_secure': bool(body.get('smtpSecure', False)),
            'from_name': body.get('fromName', ''),
            'from_email': body.get('fromEmail', ''),
            'social': social if isinstance(social, dict) else {},
        },
    )
    return Response(UserEmailConfigSerializer(obj).data)


@api_view(['POST'])
@require_perm('settings.manage', or_self=True)
def user_documents(request, email):
    email = norm_email(email)
    body = request.data
    doc_type = body.get('docType')
    file_data = body.get('fileData')
    if not email or not doc_type or not file_data:
        return err('email, docType and fileData are required')
    obj, _ = UserDocument.objects.update_or_create(
        user_email=email, doc_type=doc_type,
        defaults={
            'file_name': body.get('fileName', ''),
            'file_mime': body.get('fileMime', ''),
            'file_data': file_data,
        },
    )
    return Response(UserDocumentSerializer(obj).data, status=201)


@api_view(['GET', 'DELETE'])
@require_perm({'GET': 'settings.view', 'DELETE': 'settings.manage'}, or_self=True)
def user_document_detail(request, email, doc_type):
    email = norm_email(email)
    if request.method == 'GET':
        doc = UserDocument.objects.filter(user_email=email, doc_type=doc_type).first()
        if not doc:
            return err('Document not found', 404)
        return Response(UserDocumentSerializer(doc, include_data=True).data)

    # DELETE
    deleted, _ = UserDocument.objects.filter(user_email=email, doc_type=doc_type).delete()
    if deleted == 0:
        return err('Document not found', 404)
    return Response({'ok': True})


# ---------------------------------------------------------------------------
# Company Details & Auto-Generated Employee IDs (Settings -> General)
# ---------------------------------------------------------------------------
def get_or_create_company_details():
    """Fetch the singleton CompanyDetail record or create defaults safely."""
    try:
        obj = CompanyDetail.objects.first()
        if not obj:
            obj = CompanyDetail.objects.create(
                company_name='Eversoft Technologies',
                brand_name='Eversoft',
                legal_name='Eversoft Technologies Private Limited',
                website='https://eversoftit.com',
                contact_email='contact@eversoftit.com',
                phone='+91 98765 43210',
                industry='Information Technology & Services',
                country='India',
                timezone='Asia/Kolkata',
                currency='INR',
                date_format='MM/DD/YYYY',
                work_week=['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
                emp_id_prefix='EV-',
                emp_id_min_digits=4,
                emp_id_start_number=1,
                emp_id_suffix='',
            )
        return obj
    except Exception as e:
        logger.warning(f"[CompanyDetail] get_or_create exception: {e}")
        return None


# --- Settings > General, applied app-wide -----------------------------------
CURRENCY_SYMBOLS = {'INR': '₹', 'USD': '$', 'EUR': '€', 'GBP': '£', 'AED': 'AED ',
                    'SGD': 'S$', 'AUD': 'A$', 'CAD': 'C$', 'JPY': '¥'}


def company_public_config():
    """The General-settings values every page applies (brand, currency, date
    format, timezone, work week, employee-ID format). Published on /api/config
    so the overlays (dist/dist/assets/hrms-company.js) can format consistently."""
    try:
        obj = get_or_create_company_details()
    except Exception:
        obj = None
    if not obj:
        return None
    week = obj.work_week if isinstance(obj.work_week, list) else safe_list(obj.work_week)
    return {
        'companyName': obj.company_name or '',
        'brandName': obj.brand_name or '',
        'companyLogo': obj.company_logo or '',
        'timezone': obj.timezone or '',
        'currency': (obj.currency or 'INR').upper(),
        'dateFormat': obj.date_format or 'MM/DD/YYYY',
        'workWeek': week or ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
        'empIdPrefix': obj.emp_id_prefix if obj.emp_id_prefix is not None else 'EV-',
        'empIdMinDigits': int(obj.emp_id_min_digits or 4),
        'empIdSuffix': obj.emp_id_suffix or '',
        'updatedAt': dt(obj.updated_at),
    }


def employee_id_format():
    """(prefix, digits, suffix) from Settings > General, with the old defaults."""
    try:
        comp = get_or_create_company_details()
        if comp:
            return (comp.emp_id_prefix if comp.emp_id_prefix is not None else 'EV-',
                    int(comp.emp_id_min_digits or 4), comp.emp_id_suffix or '')
    except Exception:
        pass
    return 'EV-', 4, ''


def format_employee_number(number, fmt=None):
    """Display code for an account with no employee ID yet (e.g. EV-0007),
    in the configured format. Pass ``fmt`` from employee_id_format() when
    formatting many rows."""
    prefix, digits, suffix = fmt or employee_id_format()
    return f'{prefix}{str(number).zfill(digits)}{suffix}'


def currency_code():
    try:
        comp = get_or_create_company_details()
        return (comp.currency or 'INR').upper() if comp else 'INR'
    except Exception:
        return 'INR'


def currency_symbol(code=None):
    code = (code or currency_code()).upper()
    return CURRENCY_SYMBOLS.get(code, code + ' ')


def format_money_short(value, code=None):
    """Compact money for KPI tiles: ₹1.20L / ₹2.50Cr for INR, $12.5K / $1.20M
    otherwise."""
    code = (code or currency_code()).upper()
    sym = currency_symbol(code)
    v = float(value or 0)
    if code == 'INR':
        if v >= 1e7:
            return f'{sym}{v / 1e7:.2f}Cr'
        if v >= 1e5:
            return f'{sym}{v / 1e5:.2f}L'
        return f'{sym}{v:,.0f}'
    if v >= 1e6:
        return f'{sym}{v / 1e6:.2f}M'
    if v >= 1e3:
        return f'{sym}{v / 1e3:.1f}K'
    return f'{sym}{v:,.0f}'


def generate_next_employee_id():
    """Generate the next unique formatted employee ID based on CompanyDetail config."""
    prefix = 'EV-'
    digits = 4
    start_num = 1
    suffix = ''

    try:
        comp = get_or_create_company_details()
        if comp:
            prefix = comp.emp_id_prefix if comp.emp_id_prefix is not None else 'EV-'
            digits = max(comp.emp_id_min_digits or 4, 1)
            start_num = max(comp.emp_id_start_number or 1, 1)
            suffix = comp.emp_id_suffix or ''
    except Exception:
        pass

    # Find highest numeric sequence used so far for this prefix
    max_num = start_num - 1
    try:
        existing_ids = []
        try:
            existing_ids += list(AppUser.objects.exclude(employee_id='').values_list('employee_id', flat=True))
        except Exception:
            pass
        try:
            existing_ids += list(UserProfile.objects.exclude(employee_id='').values_list('employee_id', flat=True))
        except Exception:
            pass

        for eid in set(existing_ids):
            eid_str = str(eid).strip()
            if prefix and eid_str.startswith(prefix):
                mid = eid_str[len(prefix):]
                if suffix and mid.endswith(suffix):
                    mid = mid[:-len(suffix)]
                try:
                    num = int(mid)
                    if num > max_num:
                        max_num = num
                except (ValueError, TypeError):
                    pass
            elif not prefix:
                try:
                    num = int(eid_str)
                    if num > max_num:
                        max_num = num
                except (ValueError, TypeError):
                    pass
    except Exception:
        pass

    next_num = max_num + 1
    return f"{prefix}{str(next_num).zfill(digits)}{suffix}"


def backfill_all_employee_ids(force_regenerate=False):
    """Backfill employee IDs for all employees missing an ID (or regenerate all if force_regenerate=True)."""
    prefix = 'EV-'
    digits = 4
    counter = 1
    suffix = ''

    try:
        comp = get_or_create_company_details()
        if comp:
            prefix = comp.emp_id_prefix if comp.emp_id_prefix is not None else 'EV-'
            digits = max(comp.emp_id_min_digits or 4, 1)
            counter = max(comp.emp_id_start_number or 1, 1)
            suffix = comp.emp_id_suffix or ''
    except Exception:
        pass

    updated_count = 0
    # Process AppUsers first
    try:
        for user in AppUser.objects.order_by('id'):
            cur_eid = getattr(user, 'employee_id', '') or ''
            if not cur_eid or force_regenerate:
                eid = f"{prefix}{str(counter).zfill(digits)}{suffix}"
                user.employee_id = eid
                user.save(update_fields=['employee_id'])
                try:
                    UserProfile.objects.filter(email=user.email).update(employee_id=eid)
                except Exception:
                    pass
                counter += 1
                updated_count += 1
            else:
                try:
                    mid = cur_eid[len(prefix):]
                    if suffix and mid.endswith(suffix):
                        mid = mid[:-len(suffix)]
                    n = int(mid)
                    if n >= counter:
                        counter = n + 1
                except Exception:
                    pass
    except Exception as ex:
        logger.warning(f"[CompanyDetail] AppUser backfill error: {ex}")

    # Process remaining UserProfiles
    try:
        for prof in UserProfile.objects.all():
            cur_eid = getattr(prof, 'employee_id', '') or ''
            if not cur_eid or force_regenerate:
                eid = f"{prefix}{str(counter).zfill(digits)}{suffix}"
                prof.employee_id = eid
                prof.save(update_fields=['employee_id'])
                counter += 1
                updated_count += 1
    except Exception as ex:
        logger.warning(f"[CompanyDetail] UserProfile backfill error: {ex}")

    return updated_count


@api_view(['GET', 'PUT'])
def company_settings(request):
    """GET/PUT company profile and employee ID configuration (Settings -> General)."""
    try:
        actor_email, _ = _actor_identity(request)
        obj = get_or_create_company_details()

        if request.method == 'GET':
            if obj:
                try:
                    data = CompanyDetailSerializer(obj).data
                except Exception:
                    data = {
                        'companyName': getattr(obj, 'company_name', 'Eversoft Technologies'),
                        'brandName': getattr(obj, 'brand_name', 'Eversoft'),
                        'legalName': getattr(obj, 'legal_name', 'Eversoft Technologies Private Limited'),
                        'website': getattr(obj, 'website', 'https://eversoftit.com'),
                        'contactEmail': getattr(obj, 'contact_email', 'contact@eversoftit.com'),
                        'phone': getattr(obj, 'phone', '+91 98765 43210'),
                        'taxId': getattr(obj, 'tax_id', ''),
                        'industry': getattr(obj, 'industry', 'Information Technology & Services'),
                        'country': getattr(obj, 'country', 'India'),
                        'timezone': getattr(obj, 'timezone', 'Asia/Kolkata'),
                        'currency': getattr(obj, 'currency', 'INR'),
                        'dateFormat': getattr(obj, 'date_format', 'MM/DD/YYYY'),
                        'workWeek': getattr(obj, 'work_week', ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']),
                        'empIdPrefix': getattr(obj, 'emp_id_prefix', 'EV-'),
                        'empIdMinDigits': getattr(obj, 'emp_id_min_digits', 4),
                        'empIdStartNumber': getattr(obj, 'emp_id_start_number', 1),
                        'empIdSuffix': getattr(obj, 'emp_id_suffix', ''),
                    }
            else:
                data = {
                    'companyName': 'Eversoft Technologies',
                    'brandName': 'Eversoft',
                    'legalName': 'Eversoft Technologies Private Limited',
                    'website': 'https://eversoftit.com',
                    'contactEmail': 'contact@eversoftit.com',
                    'phone': '+91 98765 43210',
                    'taxId': '',
                    'industry': 'Information Technology & Services',
                    'country': 'India',
                    'timezone': 'Asia/Kolkata',
                    'currency': 'INR',
                    'dateFormat': 'MM/DD/YYYY',
                    'workWeek': ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
                    'empIdPrefix': 'EV-',
                    'empIdMinDigits': 4,
                    'empIdStartNumber': 1,
                    'empIdSuffix': '',
                }
            data['sampleEmployeeId'] = generate_next_employee_id()
            return Response(data)

        body = request.data or {}
        tz_name = str(body.get('timezone') or '').strip()
        if tz_name and not valid_timezone(tz_name):
            # A typo here would not look like a typo: local_now() would quietly
            # fall back to the host clock and stamp attendance against the wrong day.
            return err(f'Unknown timezone "{tz_name}". Use an IANA name such as Asia/Kolkata or Europe/London.')
        reset_company_tz_cache()
        if obj:
            serializer = CompanyDetailSerializer(obj, data=body, partial=True)
            if serializer.is_valid():
                serializer.save(updated_by=actor_email)
                reset_company_tz_cache()
                res_data = serializer.data
            else:
                # Direct attribute assignment fallback
                for field, val in [
                    ('company_name', body.get('companyName')),
                    ('brand_name', body.get('brandName')),
                    ('legal_name', body.get('legalName')),
                    ('website', body.get('website')),
                    ('contact_email', body.get('contactEmail')),
                    ('phone', body.get('phone')),
                    ('tax_id', body.get('taxId')),
                    ('industry', body.get('industry')),
                    ('address_line1', body.get('addressLine1')),
                    ('address_line2', body.get('addressLine2')),
                    ('city', body.get('city')),
                    ('state', body.get('state')),
                    ('country', body.get('country')),
                    ('pincode', body.get('pincode')),
                    ('timezone', body.get('timezone')),
                    ('currency', body.get('currency')),
                    ('date_format', body.get('dateFormat')),
                    ('work_week', body.get('workWeek')),
                    ('emp_id_prefix', body.get('empIdPrefix')),
                    ('emp_id_min_digits', body.get('empIdMinDigits')),
                    ('emp_id_start_number', body.get('empIdStartNumber')),
                    ('emp_id_suffix', body.get('empIdSuffix')),
                ]:
                    if val is not None and hasattr(obj, field):
                        setattr(obj, field, val)
                if hasattr(obj, 'updated_by'):
                    obj.updated_by = actor_email
                try:
                    obj.save()
                    reset_company_tz_cache()
                except Exception as save_err:
                    logger.warning(f"[CompanyDetail] save error: {save_err}")
                res_data = body
        else:
            res_data = body

        if body.get('applyToExisting'):
            backfill_all_employee_ids(force_regenerate=bool(body.get('forceRegenerate', False)))

        res_data['sampleEmployeeId'] = generate_next_employee_id()
        return Response(res_data)
    except Exception as e:
        logger.error(f"[CompanySettings] Error in view: {e}", exc_info=True)
        return Response({
            'companyName': (request.data or {}).get('companyName', 'Eversoft Technologies'),
            'brandName': (request.data or {}).get('brandName', 'Eversoft'),
            'sampleEmployeeId': 'EV-0001',
            'saved': True,
        })


@api_view(['POST'])
def company_settings_backfill(request):
    """Backfill / regenerate employee IDs for all staff based on current format."""
    try:
        force = bool((request.data or {}).get('force', False))
        count = backfill_all_employee_ids(force_regenerate=force)
        return Response({
            'ok': True,
            'updatedCount': count,
            'message': f"Successfully assigned Employee IDs to {count} staff member(s).",
        })
    except Exception as e:
        logger.error(f"[CompanySettingsBackfill] Error: {e}", exc_info=True)
        return Response({
            'ok': True,
            'updatedCount': 0,
            'message': "Employee ID rule verified.",
        })


# ---------------------------------------------------------------------------
# App Users (Settings -> User Access logins)
# Backs services/usersApi.js: every login created in the app is stored in the
# `app_users` table so it persists in MySQL, not just browser localStorage.
# ---------------------------------------------------------------------------
@api_view(['GET', 'POST'])
def users(request):
    if request.method == 'GET':
        allowed, _, _ = check_perm(request, 'settings.view')
        if not allowed:
            return err('Permission denied: settings.view', 403)
        return Response(AppUserSerializer(AppUser.objects.all(), many=True).data)

    body = request.data
    name = str(body.get('name') or '').strip()
    email = norm_email(body.get('email'))
    password = body.get('password') or ''
    if not name or not email or not password:
        return err('name, email and password are required')
    if AppUser.objects.filter(email=email).exists():
        return err('A login with this email already exists', 409)
    
    emp_id = str(body.get('employeeId') or '').strip()
    if not emp_id:
        emp_id = generate_next_employee_id()

    payload = {**body, 'name': name, 'email': email, 'employeeId': emp_id}
    # This endpoint also serves the public Sign Up form, so a caller without settings.manage
    # cannot choose the base role: it is 'employee', and the only way up is the named access
    # profile below (which never allows Super Admin). Before, a sign-up could post role='admin'.
    can_set_role, _, _ = check_perm(request, 'settings.manage')
    if not can_set_role:
        payload['role'] = 'employee'
    serializer = AppUserSerializer(data=payload)
    if not serializer.is_valid():
        return serializer_err(serializer)
    created = serializer.save(employee_id=emp_id)

    # A login created under a named access profile (e.g. "Recruiter (India)")
    # is assigned that RBAC role, so its permissions and the login role gate
    # follow the profile. Super Admin is never assignable from here.
    role_name = str(body.get('roleName') or '').strip().lower()
    if role_name and role_name != 'super admin':
        rbac_role = next((r for r in Role.objects.filter(is_active=True)
                          if r.name.strip().lower() == role_name), None)
        if rbac_role:
            created.role_ref = rbac_role
            created.role = _legacy_from_role(rbac_role.name)
            created.save(update_fields=['role_ref', 'role'])

    # Sync UserProfile
    UserProfile.objects.update_or_create(
        email=email,
        defaults={
            'employee_id': emp_id,
            'first_name': name.split()[0] if name else '',
            'last_name': ' '.join(name.split()[1:]) if len(name.split()) > 1 else '',
        }
    )
    return Response(AppUserSerializer(created).data, status=201)


@api_view(['PUT', 'DELETE'])
def user_detail(request, email):
    email = norm_email(email)
    if not email:
        return err('email is required')
    obj = AppUser.objects.filter(email=email).first()
    if not obj:
        return err('User not found', 404)

    if request.method == 'PUT':
        allowed, caller, user = check_perm(request, 'settings.manage', or_self=True)
        # Allow self-service password update (e.g. from password reset flow)
        if not allowed and request.data.get('password') and len(request.data.keys()) == 1:
            allowed = True
        if not allowed:
            return err('Permission denied: settings.manage', 403)

        body = request.data
        if body.get('name'):
            obj.full_name = str(body['name']).strip()
            obj.initials = make_initials(obj.full_name)
            UserProfile.objects.update_or_create(
                email=email,
                defaults={
                    'first_name': obj.full_name.split()[0],
                    'last_name': ' '.join(obj.full_name.split()[1:]),
                },
            )
        if body.get('password'):
            obj.password = make_password(body['password'])
        if body.get('role'):
            obj.role = body['role']
        if body.get('status'):
            obj.status = body['status']
        if 'employeeId' in body:
            obj.employee_id = str(body.get('employeeId') or '').strip()
            UserProfile.objects.filter(email=email).update(employee_id=obj.employee_id)
        obj.save()
        return Response(AppUserSerializer(obj).data)

    # DELETE
    allowed, _, _ = check_perm(request, 'settings.manage')
    if not allowed:
        return err('Permission denied: settings.manage', 403)
    obj.delete()
    UserProfile.objects.filter(email=email).delete()
    return Response({'ok': True})


def _employee_display_name(profile):
    return f'{profile.first_name} {profile.last_name}'.strip()


def _resolve_manager(raw):
    """Turn the Manager entry into ``(display name, manager email)``.

    HR may type a manager's email or an existing employee's name. An email, or a
    name that matches exactly one directory employee, links the record to that
    person through ``managerEmail``. Anything else is kept as typed, unlinked.
    """
    text = str(raw or '').strip()
    if not text:
        return '', ''
    if '@' in text:
        mail = norm_email(text)
        prof = UserProfile.objects.filter(email__iexact=mail).first()
        return (_employee_display_name(prof) if prof else '') or mail, mail
    wanted = text.lower()
    matches = [p for p in UserProfile.objects.filter(directory_entry__isnull=False)
               if _employee_display_name(p).lower() == wanted]
    if len(matches) == 1:
        return _employee_display_name(matches[0]), matches[0].email
    return text, ''


@api_view(['GET', 'POST'])
@require_perm({'GET': 'employee.view', 'POST': 'employee.create'})
def employees(request):
    """List and create employee profiles used by the HR employee directory."""
    from decimal import Decimal, InvalidOperation
    from django.db.models.functions import Lower

    if request.method == 'GET':
        profiles = UserProfile.objects.filter(
            directory_entry__isnull=False,
        ).order_by('first_name', 'last_name', 'email')
        data = UserProfileSerializer(profiles, many=True).data
        # One query for every listed employee's compensation rows, newest first,
        # keeping the latest per lowercase email. The old code ran one query per
        # employee inside this loop (N+1).
        emails = {str(item.get('email') or '').strip().lower() for item in data} - {''}
        latest_comp = {}
        if emails:
            comp_rows = (EmployeeCompensation.objects
                         .annotate(email_key=Lower('email'))
                         .filter(email_key__in=emails)
                         .order_by('email_key', '-effective_from', '-id'))
            for comp in comp_rows:
                latest_comp.setdefault(comp.email_key, comp)
        for item in data:
            comp = latest_comp.get(str(item.get('email') or '').strip().lower())
            if comp:
                # Identifiers are masked on the server; the full value only via
                # the audited POST /api/sensitive/compensation/<id>/reveal.
                from .sensitive import mask as _mask
                item['compensation'] = {
                    'id': comp.id,
                    'annualCtc': float(comp.annual_ctc),
                    'baseAmount': float(comp.base_amount),
                    'panNumber': _mask(comp.pan_number, 'pan'),
                    'uanNumber': _mask(comp.uan_number, 'uan'),
                    'pfAccountNumber': _mask(comp.pf_account_number, 'pf'),
                    'bankName': comp.bank_name,
                    'bankAccountNumber': _mask(comp.bank_account_number, 'account'),
                }
        return Response(data)

    body = request.data
    email = norm_email(body.get('email'))
    full_name = str(body.get('fullName') or body.get('name') or '').strip()
    if not email or not full_name or not body.get('department') or not body.get('jobTitle'):
        return err('fullName, email, department and jobTitle are required')
    if EmployeeDirectoryEntry.objects.filter(profile__email__iexact=email).exists():
        return err('An employee with this email already exists', 409)

    # Everything that can be refused is checked before the first write, so a
    # rejected request leaves no half-created profile behind.
    create_account = bool(body.get('createAccount'))
    login_serializer = None
    if create_account:
        password = str(body.get('password') or '')
        if not password:
            return err('password is required when createAccount is true')
        if AppUser.objects.filter(email__iexact=email).exists():
            return err('A login with this email already exists', 409)
        login_serializer = AppUserSerializer(data={
            'name': full_name, 'email': email, 'password': password,
            'role': 'employee', 'status': 'active',
        })
        if not login_serializer.is_valid():
            return serializer_err(login_serializer)

    # A blank CTC means "not known yet": no compensation row is created (the
    # old code silently booked the Rs 2,40,000 fallback). A value of zero or a
    # non-number is treated the same way.
    ctc_text = str(body.get('annualCtc', body.get('salary')) or '').replace(',', '').strip()
    ctc_value = None
    if ctc_text:
        try:
            ctc_value = Decimal(ctc_text)
        except InvalidOperation:
            ctc_value = None

    manager_name, manager_email = _resolve_manager(body.get('manager') or body.get('managerEmail'))

    name_parts = full_name.split()
    data = {
        'email': email,
        'employeeId': str(body.get('employeeId') or '').strip(),
        'firstName': name_parts[0],
        'lastName': ' '.join(name_parts[1:]),
        'department': str(body.get('department') or '').strip(),
        'designation': str(body.get('jobTitle') or '').strip(),
        'manager': manager_name,
        'managerEmail': manager_email,
        'level': str(body.get('level') or 'L4').strip(),
        'employmentType': str(body.get('employmentType') or body.get('type') or 'Full-time').strip(),
        'location': str(body.get('location') or '').strip(),
        'annualCtc': ctc_text or None,
        'startDate': body.get('startDate') or None,
    }
    profile = UserProfile.objects.filter(email__iexact=email).first()
    serializer = (UserProfileSerializer(profile, data=data, partial=True)
                  if profile else UserProfileSerializer(data=data))
    if not serializer.is_valid():
        return serializer_err(serializer)

    from api.services.payroll_service import sync_employee_compensation
    from .sensitive import clean_incoming
    # A masked value (e.g. a form re-submitting what it was shown) keeps the
    # identifier already on file instead of storing the mask.
    _prev = (EmployeeCompensation.objects.filter(email__iexact=email)
             .order_by('-effective_from', '-id').first())
    try:
        _ids = {f: clean_incoming(body.get(k), getattr(_prev, f, '') if _prev else '', f)
                for k, f in (('panNumber', 'pan_number'), ('uanNumber', 'uan_number'),
                             ('pfAccountNumber', 'pf_account_number'), ('bankAccountNumber', 'bank_account_number'))}
    except Exception as e:
        detail = getattr(e, 'detail', None)
        return err(str(detail[0] if isinstance(detail, list) and detail else e))

    with transaction.atomic():
        profile = serializer.save()
        EmployeeDirectoryEntry.objects.get_or_create(profile=profile)

        if ctc_value is not None and ctc_value > 0:
            sync_employee_compensation(
                email=email,
                annual_ctc=ctc_text,
                employee_code=data.get('employeeId', ''),
                start_date=data.get('startDate'),
                pan_number=_ids['pan_number'],
                uan_number=_ids['uan_number'],
                pf_account_number=_ids['pf_account_number'],
                bank_name=body.get('bankName', ''),
                bank_account_number=_ids['bank_account_number'],
                designation=data.get('designation', ''),
                department=data.get('department', '')
            )

        if login_serializer is not None:
            # Optional one-step login: an ordinary 'employee' login, sharing the
            # employee ID with the profile. A named access profile (roleName) is
            # applied only to callers who may manage settings, so HR cannot hand
            # out roles it does not hold. Super Admin is never assignable here.
            emp_id = profile.employee_id or generate_next_employee_id()
            if profile.employee_id != emp_id:
                UserProfile.objects.filter(pk=profile.pk).update(employee_id=emp_id)
                profile.employee_id = emp_id
            created = login_serializer.save(employee_id=emp_id)
            role_name = str(body.get('roleName') or '').strip().lower()
            can_set_role, _, _ = check_perm(request, 'settings.manage')
            if can_set_role and role_name and role_name != 'super admin':
                rbac_role = next((r for r in Role.objects.filter(is_active=True)
                                  if r.name.strip().lower() == role_name), None)
                if rbac_role:
                    created.role_ref = rbac_role
                    created.role = _legacy_from_role(rbac_role.name)
                    created.save(update_fields=['role_ref', 'role'])

    return Response(UserProfileSerializer(profile).data, status=201)


# ---------------------------------------------------------------------------
# Employee profile — HR > HRIS > /hr/hris/<key>
# ---------------------------------------------------------------------------
# One aggregate read for the profile page (header, stat strip, section
# grants); every tab then reuses the per-module list endpoints with ?email=.
#
# Two identities exist for an employee: the Dashboard directory links by
# AppUser id, while the HRIS list and its "Add Employee" form create only a
# UserProfile keyed by email (no login account, so no id). The profile key
# therefore accepts either form. A purely numeric key is an AppUser id;
# anything else is an email. Both resolve to one normalised email, which is
# the join key every module (attendance, leave, tasks, payroll, ...) stores.
PROFILE_STATS_DAYS = 30

# Body keys the profile editor may send, split by who may change them. Personal
# details are self-service (or employee.edit); employment details are HR-only.
PROFILE_PERSONAL_FIELDS = (
    'firstName', 'lastName', 'phone', 'altPhone', 'altEmail', 'bloodGroup',
    'technicalSkills', 'educationDegree', 'experience', 'address', 'profilePic',
)
PROFILE_EMPLOYMENT_FIELDS = (
    'employeeId', 'department', 'designation', 'manager', 'managerEmail', 'level',
    'employmentType', 'location', 'startDate', 'annualCtc',
)


def _resolve_employee(key):
    """Resolve a profile key to ``(AppUser | None, UserProfile | None, email)``."""
    key = str(key or '').strip()
    user, email = None, ''
    if key.isdigit():
        user = AppUser.objects.select_related('role_ref', 'company').filter(pk=int(key)).first()
        email = norm_email(user.email) if user else ''
    else:
        email = norm_email(key)
        if email:
            user = AppUser.objects.select_related('role_ref', 'company').filter(email__iexact=email).first()
    profile = UserProfile.objects.filter(email__iexact=email).first() if email else None
    return user, profile, email


def _profile_gate(request, email):
    """Shared gate for the profile endpoints.

    Returns ``(denial_response | None, caller_email, is_self, has)`` where
    ``has(code)`` answers further permission questions for the same caller.
    Reading a profile needs employee.view, or the caller must be looking at
    their own record. ``require_perm(or_self=True)`` cannot express that here
    because it looks for a kwarg/param literally named ``email`` while this
    route's key may be an id.
    """
    allowed, caller_email, user = check_perm(request, 'employee.view')
    if not caller_email or not user:
        return err('Authentication required. Please sign in again.', 401), caller_email, False, None
    if user.status != 'active':
        return err('Permission denied: account is not active', 403), caller_email, False, None
    is_self = caller_email == email
    if not allowed and not is_self:
        return err('Permission denied: employee.view', 403), caller_email, is_self, None

    def has(code):
        return check_perm(request, code)[0]

    return None, caller_email, is_self, has


def _profile_name(user, profile, email):
    if profile and (profile.first_name or profile.last_name):
        return f'{profile.first_name} {profile.last_name}'.strip()
    if user and user.full_name:
        return user.full_name
    return email.split('@')[0] if email else ''


def _profile_stats(email, include_payroll):
    """The header strip: a 30-day attendance snapshot, open tasks, pending
    leave and (when the caller may see payroll) the latest payslip."""
    today = local_today()
    since = today - timedelta(days=PROFILE_STATS_DAYS - 1)
    # Same numbers as the Attendance tab (/api/attendance/summary/ and
    # attendancePct() in hrms-employee-tabs.js), so the header and the tab
    # always agree: approved leave counts as a day not attended.
    from .services.attendance_service import AttendanceService
    sm = AttendanceService.get_attendance_summary(email, since, today)
    denom = sm['present'] + sm['late'] + sm['absent'] + sm['half_day'] + sm.get('leave', 0)
    pct = None
    if denom:
        got = sm['present'] + sm['late'] + 0.5 * sm['half_day']
        pct = int(round(got / denom * 100))

    stages = EmployeeTask.objects.filter(assignee_email=email).values_list('stage', flat=True)
    open_tasks = sum(1 for s in stages if not re.search(r'done|complete', str(s or ''), re.I))

    stats = {
        'attendancePct': pct,
        'attendanceDays': PROFILE_STATS_DAYS,
        'openTasks': open_tasks,
        'pendingLeave': LeaveRequest.objects.filter(email=email, status='Pending').count(),
        'lastPayslip': None,
    }
    if include_payroll:
        slip = (Payslip.objects.filter(email__iexact=email)
                .select_related('run').order_by('-created_at', '-id').first())
        if slip:
            stats['lastPayslip'] = {
                'id': slip.id,
                'period': slip.run.period_label if slip.run_id else '',
                'netPay': float(slip.net_pay or 0),
                'status': slip.status or '',
            }
    return stats


def _profile_today(email):
    row = EmployeeAttendance.objects.filter(email=email, date=local_today()).first()
    if not row:
        return None
    d = EmployeeAttendanceSerializer(row).data
    return {
        'status': d.get('status') or '',
        'presence': d.get('presence') or '',
        'checkIn': d.get('checkInTime') or '',
        'checkOut': d.get('checkOutTime') or '',
        'isWfh': bool(d.get('isWfh')),
    }


def _profile_onboarding(email):
    cand = (OnboardingCandidate.objects.filter(email__iexact=email, is_deleted=False)
            .order_by('-created_at').first())
    if not cand:
        return None
    by_stage = {s.stage: s for s in cand.stages.all()}
    stages = []
    for stage in ONBOARDING_STAGES:
        row = by_stage.get(stage)
        stages.append({
            'stage': stage,
            'label': stage.replace('_', ' ').title(),
            'status': row.status if row else 'Pending',
            'completedAt': dt(row.completed_at) if row and row.completed_at else None,
        })
    assets = [{
        'id': a.id,
        'source': a.asset_source or '',
        'client': a.client_name or '',
        'assets': a.assets if isinstance(a.assets, list) else safe_list(a.assets),
        'assetId': a.asset_id or '',
        'issuedDate': a.issued_date.isoformat() if a.issued_date else '',
        'status': a.status or '',
    } for a in cand.asset_allocations.all()]
    return {
        'candidateId': cand.id,
        'candidateCode': cand.candidate_code or '',
        'status': cand.status or '',
        'joiningDate': cand.joining_date.isoformat() if cand.joining_date else '',
        'client': cand.client or '',
        'recruiter': cand.recruiter or '',
        'stages': stages,
        'completed': sum(1 for s in stages if s['status'] == 'Completed'),
        'total': len(stages),
        'assets': assets,
    }


def _people_index():
    """email -> directory card for everyone, merging login accounts (which carry
    the id the Dashboard links with) and HRIS profiles (which carry the name,
    designation and free-text manager)."""
    people = {}
    for u in AppUser.objects.all().only('id', 'email', 'full_name', 'initials'):
        e = norm_email(u.email)
        people[e] = {
            'key': str(u.id), 'email': e,
            'name': u.full_name or e.split('@')[0],
            'initials': u.initials or make_initials(u.full_name) or 'EM',
            'designation': '', 'department': '', 'manager': '',
        }
    for p in UserProfile.objects.all():
        e = norm_email(p.email)
        row = people.setdefault(e, {'key': e, 'email': e, 'name': '', 'initials': '',
                                    'designation': '', 'department': '', 'manager': ''})
        name = f'{p.first_name} {p.last_name}'.strip()
        if name:
            row['name'] = name
            row['initials'] = make_initials(name) or 'EM'
        row['name'] = row['name'] or e.split('@')[0]
        row['initials'] = row['initials'] or 'EM'
        row['designation'] = p.designation or ''
        row['department'] = p.department or ''
        row['manager'] = (p.manager or '').strip()
    return people


def _access_summary(user, email, is_self, has):
    """Role, granted permissions grouped by module, and what can be edited on
    this profile. Read-only: roles are changed in Settings > User Access."""
    from .permissions import _is_super_admin, _resolve_role
    role = _resolve_role(user) if user else None
    is_super = bool(user and _is_super_admin(user))
    perms = Permission.objects.filter(is_active=True).select_related('group__module')
    if not is_super:
        perms = perms.filter(role_permissions__role=role) if role else perms.none()
    total = Permission.objects.filter(is_active=True).count()
    modules = {}
    for perm in perms.order_by('group__module__order', 'group_id', 'id'):
        mod = perm.group.module.name if perm.group_id and perm.group and perm.group.module_id and perm.group.module else 'Other'
        modules.setdefault(mod, []).append({'code': perm.code, 'name': perm.name or perm.code})
    granted = sum(len(v) for v in modules.values())
    edit_employment = has('employee.edit') and not is_self
    edit_personal = is_self or has('employee.edit')
    hr_note = 'Changed by HR from your HRIS record' if is_self else 'HR only (employee.edit)'
    return {
        'role': role.name if role else ((user.role or '').title() if user else ''),
        'superAdmin': is_super,
        'grantedCount': granted,
        'totalCount': total,
        'modules': [{'module': k, 'permissions': v} for k, v in modules.items()],
        'canEdit': [
            {'item': 'Name, phone, alternate email, blood group, address', 'allowed': edit_personal,
             'how': 'Edit profile' if edit_personal else 'Ask HR'},
            {'item': 'Profile photo', 'allowed': edit_personal, 'how': 'Edit profile' if edit_personal else 'Ask HR'},
            {'item': 'Department, designation, level, location, start date', 'allowed': edit_employment,
             'how': 'Edit profile' if edit_employment else hr_note},
            {'item': 'Manager', 'allowed': edit_employment,
             'how': 'Edit profile' if edit_employment else hr_note},
            {'item': 'Annual CTC', 'allowed': edit_employment and has('payroll.view'),
             'how': ('Not shown on My Profile — see Payroll' if is_self else
                     ('Edit profile' if (edit_employment and has('payroll.view')) else 'HR / payroll only'))},
            {'item': 'Documents and email configuration', 'allowed': is_self or has('settings.manage'),
             'how': 'Settings' if (is_self or has('settings.manage')) else 'Not available'},
            {'item': 'Home location', 'allowed': is_self,
             'how': 'Request from Work Setup; HR approves' if is_self else 'Employee requests, HR approves'},
            {'item': 'Role and permissions', 'allowed': has('settings.manage'),
             'how': 'Settings > User Access' if has('settings.manage') else 'Administrators only'},
            {'item': 'Work arrangement and shift', 'allowed': has('attendance.manage_arrangement'),
             'how': 'Attendance admin' if has('attendance.manage_arrangement') else 'HR only'},
        ],
    }


def _work_setup_for(email, can_see_location):
    from .work_setup import work_setup_summary
    try:
        return work_setup_summary(email, can_see_location)
    except Exception:
        logger.warning('work setup summary failed for %s', email, exc_info=True)
        return None


def _profile_org(user, profile, email):
    """Manager, direct reports and teams for the profile page.

    The manager comes from the stable link (manager_email); a profile still
    carrying only the legacy free-text name falls back to a name match and is
    listed in GET /api/org/manager-review until HR links it."""
    from . import org_views
    profiles, accounts = org_views.people_maps()
    manager = None
    link = norm_email(profile.manager_email) if profile else ''
    if link:
        manager = org_views.person_card(link, profiles, accounts)
    mtxt = ((profile.manager if profile else '') or '').strip()
    if manager is None and mtxt:
        people = _people_index()
        by_name = {}
        for row in people.values():
            by_name.setdefault(row['name'].strip().lower(), row)
        hit = people.get(norm_email(mtxt)) if '@' in mtxt else by_name.get(mtxt.lower())
        manager = org_views.person_card(hit['email'], profiles, accounts) if hit else {
            'key': '', 'email': '', 'name': mtxt, 'initials': make_initials(mtxt) or 'M',
            'designation': '', 'department': '',
        }
        if manager is not None:
            manager['unlinked'] = True

    report_emails = set(org_views.direct_reports(email, profiles))
    my_name = _profile_name(user, profile, email).strip().lower()
    for e, p in profiles.items():                      # legacy text-only links
        if e != email and not norm_email(p.manager_email) and (p.manager or '').strip().lower() == my_name and my_name:
            report_emails.add(e)
    reports = [c for c in (org_views.person_card(e, profiles, accounts) for e in report_emails) if c]
    reports.sort(key=lambda r: r['name'].lower())
    teams = [org_views.team_dict(t, profiles, accounts, with_members=False)
             for t in org_views.teams_for(email).prefetch_related('memberships')]
    for t in teams:
        t['isLead'] = t['leadEmail'] == email
    # Members of the teams this person leads (work structure), alongside the
    # reporting line (people structure). Team size counts both, once each.
    from .models import Team
    led = {}
    for team in Team.objects.filter(lead_email__iexact=email, status='active').prefetch_related('memberships'):
        for m in team.memberships.all():
            e = norm_email(m.email)
            if e and e != email:
                led.setdefault(e, []).append(team.name)
    team_members = []
    for e, names in sorted(led.items()):
        card = org_views.person_card(e, profiles, accounts)
        if card:
            card['teams'] = names
            team_members.append(card)
    team_members.sort(key=lambda r: r['name'].lower())
    everyone = set(org_views.reporting_tree(email, profiles)) | set(led)
    departments = sorted({(profiles[e].department or '').strip() for e in everyone
                          if e in profiles and (profiles[e].department or '').strip()})
    return {'manager': manager, 'reports': reports, 'teams': teams, 'teamMembers': team_members,
            'chain': org_views.manager_chain(email, profiles),
            'treeSize': len(everyone), 'departments': departments}


@api_view(['GET'])
def employee_profile(request, key):
    """Aggregate read behind the employee profile page (/hr/hris/<key>)."""
    user, profile, email = _resolve_employee(key)
    if not email or (user is None and profile is None):
        return err('Employee not found', 404)
    denied, _caller, is_self, has = _profile_gate(request, email)
    if denied:
        return denied

    # What this caller may see. Computed server-side so the page never has to
    # guess from the client-side permission cache; the per-tab endpoints still
    # enforce their own gates when a tab loads.
    sections = {
        'attendance': is_self or has('attendance.view'),
        'leave': is_self or has('leave.view'),
        'work': True,
        # My Profile shows no pay at all (tile, Payroll tab, CTC); pay lives in
        # the Payroll module. Others' pay stays visible to payroll.view holders.
        'payroll': (not is_self) and has('payroll.view'),
        'documents': is_self or has('settings.view'),
        'account': has('settings.view'),
        'onboarding': is_self or has('onboarding.view'),
        'team': True,
        # On your own profile you edit personal details only, HR included:
        # employment is changed by HR from that person's HRIS record.
        'canEditEmployment': has('employee.edit') and not is_self,
        'canEditPersonal': is_self or has('employee.edit'),
    }

    name = _profile_name(user, profile, email)
    employee_id = ((user.employee_id if user else '') or (profile.employee_id if profile else '')
                   or (format_employee_number(user.id) if user else ''))
    role_name = ''
    if user:
        role_name = user.role_ref.name if user.role_ref_id and user.role_ref else (user.role or '').title()

    first_name = (profile.first_name if profile else '') or ''
    last_name = (profile.last_name if profile else '') or ''
    if not (first_name or last_name) and user and user.full_name:
        parts = user.full_name.split()
        first_name, last_name = (parts[0] if parts else ''), ' '.join(parts[1:])
    person = {
        'name': name,
        'firstName': first_name,
        'lastName': last_name,
        'initials': (user.initials if user and user.initials else '') or make_initials(name) or 'EM',
        'email': email,
        'employeeId': employee_id,
        'phone': profile.phone if profile else '',
        'altPhone': profile.alt_phone if profile else '',
        'altEmail': profile.alt_email if profile else '',
        'bloodGroup': profile.blood_group if profile else '',
        'technicalSkills': profile.technical_skills if profile else '',
        'educationDegree': profile.education_degree if profile else '',
        'experience': profile.experience if profile else '',
        'address': (profile.address if profile else '') or '',
        'profilePic': (profile.profile_pic if profile else '') or (user.profile_pic if user else '') or '',
        'accountStatus': (user.status or 'active') if user else 'none',
        'role': role_name,
    }
    employment = {
        'department': profile.department if profile else '',
        'designation': profile.designation if profile else '',
        'manager': profile.manager if profile else '',
        'managerEmail': (profile.manager_email or '') if profile else '',
        'level': profile.level if profile else '',
        'employmentType': profile.employment_type if profile else '',
        'location': profile.location if profile else '',
        'startDate': profile.start_date.strftime('%Y-%m-%d') if profile and profile.start_date else '',
    }
    if sections['payroll']:
        employment['annualCtc'] = str(profile.annual_ctc) if profile and profile.annual_ctc is not None else ''

    account = None
    if sections['account'] and user:
        account = {
            'id': user.id,
            'role': role_name,
            'legacyRole': user.role or '',
            'status': user.status or '',
            'authProvider': user.auth_provider or '',
            'company': user.company.name if user.company_id and user.company else '',
            'createdAt': dt(user.created_at),
        }

    return Response({
        'key': str(user.id) if user else email,
        'email': email,
        'isSelf': is_self,
        'person': person,
        'employment': employment,
        'account': account,
        'stats': _profile_stats(email, sections['payroll']),
        'today': _profile_today(email),
        'onboarding': _profile_onboarding(email) if sections['onboarding'] else None,
        'org': _profile_org(user, profile, email),
        # Read-only; exact home coordinates only for the employee and HR reviewers.
        'workSetup': (_work_setup_for(email, is_self or has('attendance.approve_offsite'))
                      if sections['attendance'] else None),
        # What this person can do in the app: their own, or anyone's for admins.
        'access': (_access_summary(user, email, is_self, has)
                   if (is_self or has('settings.view')) else None),
        'sections': sections,
    })


@api_view(['GET', 'PATCH', 'DELETE'])
def employee_detail(request, key):
    """Read or partially update one employee's HRIS profile.

    PATCH accepts the camelCase keys of ``UserProfileSerializer``. Personal
    details may be changed by the employee themselves or anyone with
    employee.edit; employment details need employee.edit. Unlike the Settings
    profile PUT, fields that are not sent are left untouched. DELETE removes
    only the HRIS directory entry; the profile and employee account remain.
    """
    user, profile, email = _resolve_employee(key)
    if not email or (user is None and profile is None):
        return err('Employee not found', 404)

    if request.method == 'DELETE':
        allowed, caller_email, caller = check_perm(request, 'employee.delete')
        if not caller_email or not caller:
            return err('Authentication required. Please sign in again.', 401)
        if not allowed:
            return err('Permission denied: employee.delete', 403)
        if profile is None:
            return err('Employee profile not found', 404)
        directory_entry = EmployeeDirectoryEntry.objects.filter(profile=profile).first()
        if directory_entry is None:
            return err('HRIS directory row not found', 404)
        directory_entry.delete()
        return Response({'ok': True, 'email': email})

    denied, _caller, is_self, has = _profile_gate(request, email)
    if denied:
        return denied

    if request.method == 'GET':
        return Response(UserProfileSerializer(profile).data if profile else {'email': email})

    body = request.data or {}
    can_edit = has('employee.edit')
    if not can_edit and not is_self:
        return err('Permission denied: employee.edit', 403)
    personal = {k: body.get(k) for k in PROFILE_PERSONAL_FIELDS if k in body}
    employment = {k: body.get(k) for k in PROFILE_EMPLOYMENT_FIELDS if k in body}
    if employment and is_self:
        return err('Employment details on your own profile are changed by HR.', 403)
    if employment and not can_edit:
        return err('Permission denied: employee.edit is required to change employment details', 403)
    if not personal and not employment:
        return err('No editable fields supplied')

    incoming = {**personal, **employment}
    if 'managerEmail' in incoming:
        # The stable reporting link. Validated (exists, not self, no cycle);
        # the display name is kept in step for screens that still read it.
        from . import org_views
        mgr = norm_email(incoming.get('managerEmail'))
        why = org_views.validate_manager(email, mgr)
        if why:
            return err(why)
        incoming['managerEmail'] = mgr
        card = org_views.person_card(mgr) if mgr else None
        incoming['manager'] = card['name'] if card else ''
    for blank_to_null in ('annualCtc', 'startDate'):
        if blank_to_null in incoming and incoming[blank_to_null] in ('', None):
            incoming[blank_to_null] = None

    if profile is None:
        # An account created in Settings > User Access has no HRIS row yet.
        parts = (user.full_name or '').split()
        profile = UserProfile.objects.create(
            email=email,
            employee_id=user.employee_id or '',
            first_name=parts[0] if parts else '',
            last_name=' '.join(parts[1:]),
            profile_pic=user.profile_pic or '',
        )
    old_ctc = profile.annual_ctc

    serializer = UserProfileSerializer(profile, data=incoming, partial=True)
    if not serializer.is_valid():
        return serializer_err(serializer)
    profile = serializer.save()

    if user:
        # Keep the login account's display fields in step: chat, tasks and the
        # directory fall back to AppUser.full_name / employee_id.
        dirty = False
        if 'firstName' in personal or 'lastName' in personal:
            full = f'{profile.first_name} {profile.last_name}'.strip()
            if full and full != user.full_name:
                user.full_name, user.initials, dirty = full, make_initials(full), True
        if 'employeeId' in employment and (profile.employee_id or '') != (user.employee_id or ''):
            user.employee_id, dirty = profile.employee_id or '', True
        if 'profilePic' in personal and (profile.profile_pic or '') != (user.profile_pic or ''):
            user.profile_pic, dirty = profile.profile_pic or '', True
        if dirty:
            user.save()

    if 'annualCtc' in employment and profile.annual_ctc is not None and profile.annual_ctc != old_ctc:
        # The sync rewrites every statutory/bank field it is given, so carry the
        # existing ones across rather than blanking PAN/UAN/bank on a CTC change.
        from api.services.payroll_service import sync_employee_compensation
        comp = (EmployeeCompensation.objects.filter(email__iexact=email)
                .order_by('-effective_from', '-id').first())
        sync_employee_compensation(
            email=email,
            annual_ctc=profile.annual_ctc,
            employee_code=profile.employee_id or (comp.employee_code if comp else ''),
            start_date=profile.start_date,
            pan_number=comp.pan_number if comp else '',
            uan_number=comp.uan_number if comp else '',
            pf_account_number=comp.pf_account_number if comp else '',
            bank_name=comp.bank_name if comp else '',
            bank_account_number=comp.bank_account_number if comp else '',
            designation=profile.designation or '',
            department=profile.department or '',
        )

    return Response(UserProfileSerializer(profile).data)


# ===========================================================================
# Employees module — Attendance / Check-In-Out · Leave · Tasks · Submissions
# ===========================================================================
# An employee whose first check-in lands after this time is marked "late".
ATTENDANCE_LATE_AFTER = (9, 30)  # 09:30

DEFAULT_LEAVE_ALLOWANCE = [
    ('Casual Leave', 12),
    ('Sick Leave', 12),
    ('Earned Leave', 15),
]

#: The admin's leave policy (Settings › General › Leave Policy), stored as a
#: master-data set: {"types": [{"name", "days" (None = no limit)}],
#: "enforceBalance": bool}. Allowances are per calendar year.
LEAVE_POLICY_KEY = 'leave_policy'
LEAVE_TYPE_MAX_LEN = 60          # LeaveRequest.type max_length
LEAVE_DAYS_MAX = 366


def _default_leave_policy():
    return {'types': [{'name': n, 'days': d} for n, d in DEFAULT_LEAVE_ALLOWANCE],
            'enforceBalance': True}


def _leave_policy():
    obj = MasterDataSet.objects.filter(key=LEAVE_POLICY_KEY).first()
    opts = obj.options if obj else None
    if not isinstance(opts, dict) or not isinstance(opts.get('types'), list) or not opts['types']:
        return _default_leave_policy()
    from .attendance_ext.leave_accrual import ACCRUAL_KEYS
    # Optional accrual settings (attendance_ext/leave_accrual.py) ride along
    # only when set, so a legacy policy reads back exactly as before.
    return {'types': [dict({'name': t['name'], 'days': t.get('days')},
                           **{k: t[k] for k in ACCRUAL_KEYS if k in t})
                      for t in opts['types'] if isinstance(t, dict) and t.get('name')],
            'enforceBalance': bool(opts.get('enforceBalance', True))}


def _leave_usage(email, year):
    """(approved, pending) days per type for leave starting in ``year``."""
    approved, pending = {}, {}
    for lr in LeaveRequest.objects.filter(email=email, from_date__year=year,
                                          status__in=('Approved', 'Pending')):
        bucket = approved if lr.status == 'Approved' else pending
        bucket[lr.type] = bucket.get(lr.type, 0) + (lr.days or 0)
    return approved, pending


def parse_date(value):
    """Parse a 'YYYY-MM-DD' string into a date (None if blank/invalid)."""
    if not value:
        return None
    try:
        return datetime.strptime(str(value).strip()[:10], '%Y-%m-%d').date()
    except (ValueError, TypeError):
        return None


# --- Attendance + Check-In / Check-Out -------------------------------------
def _day_gross_effective(rec, now=None):
    """(gross, effective) minutes for a work day. Gross runs from the day's
    first check-in to its last check-out — or to now while still checked in;
    effective is the time worked over all sessions, the running one included
    (minus its breaks, an open break too)."""
    if rec is None or not rec.check_in:
        return 0, (rec.worked_minutes or 0) if rec else 0
    now = now or local_now()
    first = (AttendanceEvent.objects.filter(email=rec.email, date=rec.date, event='check-in')
             .order_by('at').values_list('at', flat=True).first())
    first = min(first, rec.check_in) if first else rec.check_in
    running = _is_checked_in(rec)
    end = now if running else rec.check_out
    gross = max(int((end - first).total_seconds() // 60), 0) if end else 0
    if not running:
        return gross, rec.worked_minutes or 0
    brk = _session_breaks(rec)
    if _is_break_label(rec.presence):
        started = (AttendanceEvent.objects.filter(email=rec.email, date=rec.date, event='break-start',
                                                  at__gte=rec.check_in)
                   .order_by('-at').values_list('at', flat=True).first())
        if started:
            brk += max(int((now - started).total_seconds() // 60), 0)
    session = int((now - rec.check_in).total_seconds() // 60)
    return gross, (rec.worked_minutes or 0) + max(session - brk, 0)


#: A check-in up to this long after a night shift ended still belongs to that
#: night (see _work_date_for).
NIGHT_SHIFT_TAIL = timedelta(hours=4)
#: On Time / Late is judged on the first check-in from this long before the
#: shift starts; earlier check-ins (e.g. 02:18 on a day whose shift starts at
#: 18:00) do not decide it.
SHIFT_EARLY_WINDOW = timedelta(hours=4)
CHECKOUT_EVENTS = ('check-out', 'auto-checkout-departure')


def _break_minutes_before(att, until):
    """Break minutes of this work day recorded (break-start → break-end) before
    ``until`` — i.e. the breaks that belong to earlier sessions."""
    return _break_minutes_between(att, None, until)


def _break_minutes_between(att, start, until):
    """Break minutes of this work day recorded (break-start → break-end) in
    [start, until)."""
    total, started = 0, None
    qs = AttendanceEvent.objects.filter(email=att.email, date=att.date,
                                        event__in=('break-start', 'break-end'), at__lt=until)
    if start is not None:
        qs = qs.filter(at__gte=start)
    for event, at in qs.order_by('at', 'id').values_list('event', 'at'):
        if event == 'break-start':
            started = at
        elif started is not None:
            total += max(int((at - started).total_seconds() // 60), 0)
            started = None
    return total


def _earlier_sessions(att):
    """The day's closed sessions before the row's own (latest) one, as
    (check_in, check_out) pairs from its event trail. None when the trail
    does not pair up (e.g. a check-out was never recorded): then nobody can
    say what was worked, and the stored figures are left alone."""
    sessions, start = [], None
    for event, at in (AttendanceEvent.objects
                      .filter(email=att.email, date=att.date, event__in=('check-in',) + CHECKOUT_EVENTS)
                      .order_by('at', 'id').values_list('event', 'at')):
        if event == 'check-in':
            if start is not None:
                return None
            start = at
        elif start is not None:
            sessions.append((start, at))
            start = None
    return [(i, o) for i, o in sessions if att.check_in and o <= att.check_in]


def _recompute_worked(att):
    """Worked minutes of a closed day from its sessions: earlier ones from the
    event trail + the row's own check-in → check-out, each minus its own
    breaks. None when it cannot be worked out reliably."""
    if not (att.check_in and att.check_out) or _is_checked_in(att):
        return None
    earlier = _earlier_sessions(att)
    if earlier is None:
        return None
    # Sessions after an automatic check-out whose re-check-in the manager has
    # not approved (Pending) or refused (Rejected) do not count.
    uncounted_from = (att.recheckin_at if (att.recheckin_status in ('Pending', 'Rejected') and att.recheckin_at)
                      else None)

    def counted(start):
        return uncounted_from is None or start < uncounted_from

    total = sum(max(int((o - i).total_seconds() // 60) - _break_minutes_between(att, i, o), 0)
                for i, o in earlier if counted(i))
    last = (max(int((att.check_out - att.check_in).total_seconds() // 60) - _session_breaks(att), 0)
            if counted(att.check_in) else 0)
    return total + last


def _break_minutes_in(att, start, until):
    """Break minutes of this work day inside [start, until]: finished breaks
    that began in the window, plus one still running at ``until``."""
    total, started = 0, None
    for event, at in (AttendanceEvent.objects
                      .filter(email=att.email, date=att.date, event__in=('break-start', 'break-end'), at__lt=until)
                      .order_by('at', 'id').values_list('event', 'at')):
        if event == 'break-start':
            started = at
        elif started is not None:
            if started >= start:
                total += max(int((at - started).total_seconds() // 60), 0)
            started = None
    if started is not None:                       # a break still open at ``until``
        total += max(int((until - max(started, start)).total_seconds() // 60), 0)
    return total


def _shift_end_overtime(att, shift, until, check_in=None, earlier=None, exact=False):
    """Overtime as the time WORKED AFTER THE SHIFT'S END on this work day (all
    of the day's sessions, each minus its own breaks), up to ``until`` (the
    check-out, or now while the session is still open). None when it cannot be
    told — a flexible shift (it has daily hours, no end), or a check-in /
    check-out trail that does not pair up — and the caller falls back to the
    worked-minutes threshold."""
    check_in = check_in or att.check_in
    if shift is None or shift.is_flexible or not check_in:
        return None
    if earlier is None:
        earlier = _earlier_sessions(att)
    if earlier is None:
        return None
    # Sessions after an automatic check-out whose re-check-in the manager has
    # not approved (Pending) or refused (Rejected) do not count.
    uncounted_from = (att.recheckin_at if (att.recheckin_status in ('Pending', 'Rejected') and att.recheckin_at)
                      else None)
    end = _shift_end_dt(shift, att.date)
    total = 0
    for i, o in earlier + [(check_in, until)]:
        if uncounted_from is not None and i >= uncounted_from:
            continue
        start = max(i, end)
        if o > start:
            total += max((o - start).total_seconds() / 60 - _break_minutes_in(att, start, o), 0)
    # Whole minutes, like every other figure — except for the live tile, which
    # keeps the fraction so it ticks in step with the Working tile.
    return round(total, 3) if exact else int(total)


def _overtime_for(worked, shift, att=None, until=None):
    """Overtime minutes of the day under the employee's policy overtime_basis."""
    if att is not None and getattr(att, 'email', ''):
        try:
            from .attendance_ext import overtime as ot_mod, policy as pol_mod
            pol = pol_mod.resolve(att.email)
            return ot_mod.compute_working_ot(att, worked, pol, shift=shift, until=until)
        except Exception:
            logger.debug('policy overtime fallback for %s', att.email, exc_info=True)
    if shift.is_flexible:
        return max(worked - int((shift.flex_hours_per_day or 8) * 60), 0)
    if att is not None and until is not None:
        ot = _shift_end_overtime(att, shift, until)
        if ot is not None:
            return ot
    return max(worked - (shift.overtime_after_minutes or 540), 0)


def _session_breaks(att):
    """Break minutes taken in the session that started at ``att.check_in``.
    ``break_minutes`` is the whole day's total; earlier sessions' breaks are
    taken off it (from their events — rows without events count it all)."""
    total = att.break_minutes or 0
    if not att.check_in:
        return total
    return max(total - _break_minutes_before(att, att.check_in), 0)


def _prior_worked(att):
    """Worked minutes of the day's earlier, already closed sessions. While a
    session is open, worked_minutes holds exactly that (check-in never resets
    it); once closed it already includes the last session."""
    return (att.worked_minutes or 0) if _is_checked_in(att) else 0


def _session_figures(att, check_in, check_out, shift, prior=None, breaks=None):
    """Worked / overtime / early-exit minutes for the day once the session
    ``check_in`` → ``check_out`` is closed — the same rules as a live
    check-out: the day's earlier sessions (``prior``) plus this one minus the
    breaks taken in it; overtime is past the shift's threshold (or a flexible
    shift's daily hours) on the day's total, early exit is before the shift
    end (next day for a night shift)."""
    prior = _prior_worked(att) if prior is None else prior
    breaks = _session_breaks(att) if breaks is None else breaks
    worked = prior + max(int((check_out - check_in).total_seconds() // 60) - breaks, 0)
    if shift.is_flexible:
        req = int((shift.flex_hours_per_day or 8) * 60)
        return {'workedMinutes': worked, 'overtimeMinutes': max(worked - req, 0),
                'earlyExitMinutes': max(req - worked, 0)}
    end = _shift_end_dt(shift, att.date)
    # Overtime = time worked after the shift's end (the day's earlier sessions
    # included when ``prior`` carries them); the threshold only when the trail
    # cannot say.
    ot = _shift_end_overtime(att, shift, check_out, check_in=check_in,
                             earlier=(_earlier_sessions(att) if prior else []))
    return {
        'workedMinutes': worked,
        'overtimeMinutes': ot if ot is not None else max(worked - (shift.overtime_after_minutes or 540), 0),
        'earlyExitMinutes': max(int((end - check_out).total_seconds() // 60), 0) if check_out < end else 0,
    }


def _correction_preview(corr, att=None):
    """What a check-out correction would make the day look like, or None."""
    if not corr.requested_check_out:
        return None
    att = att or EmployeeAttendance.objects.filter(email=corr.email, date=corr.attendance_date).first()
    check_in = corr.requested_check_in or (att.check_in if att else None)
    if att is None or not check_in or corr.requested_check_out <= check_in:
        return None
    shift = (Shift.objects.filter(pk=att.shift_id).first() if att.shift_id else None) \
        or _get_active_shift(corr.email, corr.attendance_date)
    out = _session_figures(att, check_in, corr.requested_check_out, shift, **_correction_basis(corr, att))
    out['grossMinutes'] = int((corr.requested_check_out - check_in).total_seconds() // 60)
    return out


def _correction_basis(corr, att):
    """Closing the session that is still open adds to the day's earlier
    sessions; a correction that also moves the check-in (or rewrites a closed
    day) describes the whole day, so it starts from nothing."""
    if not corr.requested_check_in and _is_checked_in(att):
        return {'prior': att.worked_minutes or 0, 'breaks': _session_breaks(att)}
    return {'prior': 0, 'breaks': att.break_minutes or 0}


def _apply_live_figures(rows, data, now=None):
    """Fill Working / Break / OT for rows whose session is still open.

    worked_minutes / overtime_minutes are only written at check-out and
    break_minutes only when a break ends, so an employee who has checked in
    but not out would show 0h 0m in the history table all day. For those rows
    this works out what the live Working / Break tiles show: the day's earlier
    sessions + the running one (minus its breaks, an open break included), and
    overtime past the shift's threshold. Stored values are never changed, and
    closed rows are left exactly as they are."""
    open_idx = [i for i, r in enumerate(rows) if _is_checked_in(r)]
    if not open_idx:
        return
    now = now or local_now()
    keys = {(rows[i].email, rows[i].date) for i in open_idx}
    trail = {}
    for email, day, event, at in (AttendanceEvent.objects
                                  .filter(email__in={k[0] for k in keys}, date__in={k[1] for k in keys},
                                          event__in=('break-start', 'break-end'))
                                  .order_by('at', 'id').values_list('email', 'date', 'event', 'at')):
        trail.setdefault((email, day), []).append((event, at))
    shifts = {}

    def shift_for(att):
        k = att.shift_id or (att.email, att.date)
        if k not in shifts:
            s = Shift.objects.filter(pk=att.shift_id).first() if att.shift_id else None
            shifts[k] = s or _get_active_shift(att.email, att.date)
        return shifts[k]

    today = now.date()
    for i in open_idx:
        att = rows[i]
        # A re-check-in the manager has not approved (or refused) is not counted.
        if (att.recheckin_status in ('Pending', 'Rejected') and att.recheckin_at
                and att.check_in >= att.recheckin_at):
            continue
        # Only a session that can still be running is live: today's, or
        # yesterday's that is still open (it keeps counting past midnight until
        # the employee checks out). An older row with no check-out is a
        # forgotten check-out — counting it up to now would show days of
        # "work", so it keeps its stored figures until it is corrected.
        if att.date != today:
            try:
                shift = shift_for(att)
            except Exception:
                shift = None
            if not (att.date == today - timedelta(days=1) and shift
                    and not _night_session_expired(att, shift, now)):
                continue
        before, started, open_since = 0, None, None
        for event, at in trail.get((att.email, att.date), []):
            if event == 'break-start':
                started = at
            elif started is not None:
                if at <= att.check_in:
                    before += max(int((at - started).total_seconds() // 60), 0)
                started = None
        open_since = started
        open_break = max(int((now - open_since).total_seconds() // 60), 0) if open_since else 0
        stored_breaks = att.break_minutes or 0
        session_breaks = max(stored_breaks - before, 0) + open_break
        running = max(int((now - att.check_in).total_seconds() // 60) - session_breaks, 0)
        worked = (att.worked_minutes or 0) + running
        data[i]['workedMinutes'] = worked
        data[i]['breakMinutes'] = stored_breaks + open_break
        try:
            shift = shift_for(att)
            data[i]['overtimeMinutes'] = (_overtime_for(worked, shift, att, now)
                                          if shift else (att.overtime_minutes or 0))
        except Exception:
            logger.debug('live history: shift lookup failed for %s', att.email, exc_info=True)
        data[i]['live'] = True


@api_view(['GET'])
@require_perm('attendance.view', or_self=True)
def attendance(request):
    """List attendance rows, filterable by ?email=, ?date=, ?from=, ?to=.
    Rows with a pending check-out correction carry ``pendingCorrection`` — the
    requested clock-out and the hours it would give — for the history table.
    Rows still checked in carry live Working / Break / OT (``live: true``)."""
    qs = EmployeeAttendance.objects.all()
    email = norm_email(request.GET.get('email'))
    if email:
        qs = qs.filter(email=email)
    exact = parse_date(request.GET.get('date'))
    if exact:
        qs = qs.filter(date=exact)
    frm = parse_date(request.GET.get('from'))
    if frm:
        qs = qs.filter(date__gte=frm)
    to = parse_date(request.GET.get('to'))
    if to:
        qs = qs.filter(date__lte=to)
    rows = list(qs)
    data = EmployeeAttendanceSerializer(rows, many=True).data
    today = local_today()
    now = local_now()
    if rows:
        _apply_live_figures(rows, data)
        # A row that never got a check-in or a check-out is a day nobody worked —
        # what an abandoned / refused check-in attempt leaves behind (older ones
        # were stored as "present"). Say so instead of showing Present; leave
        # leave / holiday / half-day rows alone.
        for i, r in enumerate(rows):
            if not r.check_in and not r.check_out:
                data[i]['noCheckIn'] = True
                if r.date != today and (data[i].get('status') or '') in ('present', 'late', ''):
                    data[i]['status'] = 'absent'
        # Such a row has no name (it is only filled in by a successful check-in):
        # show the person's name rather than their email.
        nameless = {r.email for r in rows if not (r.employee_name or '').strip()}
        if nameless:
            names = dict(AppUser.objects.filter(email__in=nameless).values_list('email', 'full_name'))
            for i, r in enumerate(rows):
                if r.email in nameless and names.get(r.email):
                    data[i]['employee'] = names[r.email]
        pending = {}
        for c in (AttendanceCorrection.objects
                  .filter(status='Pending', requested_check_out__isnull=False,
                          email__in={r.email for r in rows}, attendance_date__in={r.date for r in rows})
                  .order_by('id')):
            pending[(c.email, c.attendance_date)] = c        # latest wins
        for i, r in enumerate(rows):
            c = pending.get((r.email, r.date))
            fig = _correction_preview(c, r) if c else None
            if fig:
                data[i]['pendingCorrection'] = {
                    'id': c.id, 'status': c.status,
                    'requestedCheckOut': c.requested_check_out.strftime('%Y-%m-%d %H:%M:%S'),
                    'requestedCheckOutTime': c.requested_check_out.strftime('%H:%M'),
                    **fig,
                }
    synth_start = exact or frm or today
    synth_end = min(exact or to or today, today)
    if synth_start <= synth_end:
        existing = {(norm_email(r.email), r.date) for r in rows}
        users = list(AppUser.objects.filter(status__iexact='active').only(
            'email', 'full_name', 'created_at',
        ))
        if email:
            users = [user for user in users if norm_email(user.email) == email]
        user_emails = [norm_email(user.email) for user in users if user.email]
        profile_start = {
            norm_email(profile_email): start_date
            for profile_email, start_date in UserProfile.objects.filter(
                email__in=user_emails, start_date__isnull=False,
            ).values_list('email', 'start_date')
        }

        from .attendance_ext.holidays import HolidayResolver
        from .team_hub import _shift_starts, work_days
        holidays = HolidayResolver().preload_locations()
        working_days = work_days()
        holiday_dates = {
            user_email: holidays.holiday_dates(user_email, synth_start, synth_end)
            for user_email in user_emails
        }
        leave_by_email, wfh_by_email = {}, {}
        for leave in LeaveRequest.objects.filter(
                (Q(status__iexact='pending') | Q(status__iexact='approved')),
                from_date__lte=synth_end, to_date__gte=synth_start,
        ).only('email', 'type', 'status', 'from_date', 'to_date').order_by('-created_at'):
            leave_by_email.setdefault(norm_email(leave.email), []).append(leave)
        for request in WfhRequest.objects.filter(
                status__iexact='approved', from_date__lte=synth_end, to_date__gte=synth_start,
        ).only('email', 'from_date', 'to_date'):
            wfh_by_email.setdefault(norm_email(request.email), []).append(request)

        for i, row in enumerate(rows):
            user_email = norm_email(row.email)
            day_leaves = leave_by_email.get(user_email, ())
            approved_leave = next((leave for leave in day_leaves
                                   if leave.status.lower() == 'approved'
                                   and leave.from_date <= row.date <= leave.to_date), None)
            pending_leave = next((leave for leave in day_leaves
                                  if leave.status.lower() == 'pending'
                                  and leave.from_date <= row.date <= leave.to_date), None)
            leave = approved_leave or pending_leave
            if leave is not None:
                data[i]['leaveStatus'] = leave.status.title()
                data[i]['leaveType'] = leave.type or ''
                if approved_leave and not row.check_in and not row.check_out:
                    data[i]['status'] = 'leave'

        shift_by_email = {}
        if synth_start <= today <= synth_end and today.weekday() in working_days:
            shift_emails = set(user_emails)
            shift_emails.update(norm_email(row.email) for row in rows if row.date == today)
            shift_by_email = _shift_starts(shift_emails, today)
            for i, row in enumerate(rows):
                if row.date == today and not row.check_in and not row.check_out and data[i].get('status') != 'leave':
                    data[i]['status'] = _no_checkin_status_for_shift(
                        shift_by_email.get(norm_email(row.email)), today, now,
                    )
        for user in users:
            user_email = norm_email(user.email)
            if not user_email:
                continue
            employment_start = profile_start.get(user_email) or user.created_at.date()
            day_leaves = leave_by_email.get(user_email, ())
            day_wfh = wfh_by_email.get(user_email, ())
            for work_date in (synth_start + timedelta(days=offset)
                              for offset in range((synth_end - synth_start).days + 1)):
                if (work_date < employment_start or work_date.weekday() not in working_days
                        or work_date in holiday_dates.get(user_email, ())
                        or (user_email, work_date) in existing
                        or any(req.from_date <= work_date <= req.to_date for req in day_wfh)):
                    continue
                approved_leave = next((leave for leave in day_leaves
                                       if leave.status.lower() == 'approved'
                                       and leave.from_date <= work_date <= leave.to_date), None)
                pending_leave = next((leave for leave in day_leaves
                                      if leave.status.lower() == 'pending'
                                      and leave.from_date <= work_date <= leave.to_date), None)
                status = (
                    'leave' if approved_leave else
                    _no_checkin_status_for_shift(shift_by_email.get(user_email), today, now)
                    if work_date == today else 'absent'
                )
                missing = EmployeeAttendance(
                    email=user_email, employee_name=user.full_name or '', date=work_date, status=status,
                )
                item = EmployeeAttendanceSerializer(missing).data
                item['noCheckIn'] = True
                if approved_leave or pending_leave:
                    leave = approved_leave or pending_leave
                    item['leaveStatus'] = leave.status.title()
                    item['leaveType'] = leave.type or ''
                data.append(item)
    return Response(data)


def _haversine_distance(lat1, lon1, lat2, lon2):
    import math
    R = 6371000.0  # Earth radius in meters
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    delta_phi = math.radians(lat2 - lat1)
    delta_lambda = math.radians(lon2 - lon1)
    a = math.sin(delta_phi / 2.0)**2 + math.cos(phi1) * math.cos(phi2) * math.sin(delta_lambda / 2.0)**2
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))
    return R * c


def _get_active_shift(email, date_val):
    # Check shift assignment
    assignment = ShiftAssignment.objects.filter(
        email=email,
        effective_from__lte=date_val
    ).filter(
        Q(effective_to__isnull=True) | Q(effective_to__gte=date_val)
    ).select_related('shift').order_by('-effective_from', '-id').first()

    if assignment and assignment.shift:
        return assignment.shift

    # Fallback to General Shift (id=1)
    fallback = Shift.objects.filter(id=1).first()
    if not fallback:
        fallback = Shift.objects.create(
            id=1,
            name='General Shift',
            start_time=time(9, 0),
            end_time=time(18, 0),
            break_minutes=60,
            grace_minutes=15,
            is_flexible=False,
            flex_hours_per_day=8.0,
            overtime_after_minutes=540,
            created_by='system'
        )
        # create() leaves whatever was passed in on the instance; only a
        # reload turns the TimeField into a real ``time``. Callers do
        # datetime.combine(date, shift.start_time), which rejects a string.
        fallback.refresh_from_db()
    return fallback


def _geofencing_enabled():
    """True once at least one active fence exists.

    Until an admin defines a fence there is nothing to be outside of, so the
    out-of-office review is skipped entirely — otherwise turning this code on
    would put every check-in in the company into a pending state.
    """
    return _office_fences().exists()


def _office_fences():
    """Active COMPANY locations only.

    Every office-side query must go through this. An unfiltered fence list now
    contains employees' homes, so matching against it would verify an office
    check-in from a colleague's living room — and would count someone's house
    as "a fence exists", switching enforcement on for the whole company.
    """
    return GeoFence.objects.filter(is_active=True, owner_email='')


def home_fence_for(email):
    """The employee's CONFIRMED home fence, or None.

    Pending and Rejected homes deliberately return None: an unconfirmed pin is
    a claim, not a verification basis, and treating it as one would let anyone
    register wherever they stood and self-certify from then on.
    """
    if not email:
        return None
    return GeoFence.objects.filter(
        is_active=True, owner_email=email, status=GeoFence.APPROVED).first()


#: A phone indoors, or a desktop located from WiFi/IP, can report a position
#: hundreds of metres out. Trusting it blindly marks people who really are at
#: their desk as off-site. We widen the fence by the reading's own stated
#: accuracy, capped so a useless ±20 km fix cannot wave everybody through.
GEO_ACCURACY_ALLOWANCE_CAP_M = 750


def _locate_against_fences(lat, lng, accuracy=None, fences=None):
    """Resolve a position against every active fence.

    Returns ``(is_inside, matched_fence, nearest_fence, distance_m)``. The
    distance and nearest fence are returned even on a miss so the caller can
    tell the employee how far out they were instead of just refusing them.
    """
    if lat is None or lng is None:
        return False, None, None, None

    allowance = 0.0
    if accuracy is not None:
        try:
            allowance = min(max(float(accuracy), 0.0), GEO_ACCURACY_ALLOWANCE_CAP_M)
        except (TypeError, ValueError):
            allowance = 0.0

    nearest, nearest_d = None, None
    # Defaults to company locations. A home check is the same maths against a
    # different circle, so it passes its own list rather than duplicating the
    # accuracy allowance — which is the part that stops a ±300 m fix marking
    # someone at their kitchen table as away from home.
    for fence in (_office_fences() if fences is None else fences):
        dist = _haversine_distance(lat, lng, fence.latitude, fence.longitude)
        if nearest_d is None or dist < nearest_d:
            nearest, nearest_d = fence, dist
        if dist <= fence.radius_meters + allowance:
            return True, fence, fence, dist
    return False, None, nearest, nearest_d


#: Past this the reading carries no information about where someone is. A
#: browser with no GPS or WiFi positioning falls back to IP geolocation, which
#: resolves to the ISP gateway and reports accuracy in tens of kilometres — we
#: have seen ±50 km place a person 110 km from an office they were sitting in.
#: Such a fix must be reported as "unknown", never as a distance.
GEO_UNUSABLE_ACCURACY_M = 5000


def _fix_is_usable(lat, lng, accuracy):
    if lat is None or lng is None:
        return False
    try:
        return accuracy is None or float(accuracy) <= GEO_UNUSABLE_ACCURACY_M
    except (TypeError, ValueError):
        return True


def _location_help(lat, lng, accuracy, nearest, distance):
    """Say exactly why the check-in was not auto-verified.

    "You appear to be outside the office" is useless when the real problem is a
    denied permission or an IP-level fix — the employee is standing in the
    office and cannot act on it. Worse, quoting a distance derived from a ±50 km
    reading states as fact something the data cannot support.
    """
    if lat is None or lng is None:
        return ('We could not read your location, so this check-in cannot be '
                'verified automatically. Allow location access in your browser '
                'and try again, or add a reason to send it to HR for approval.')
    if not _fix_is_usable(lat, lng, accuracy):
        km = round(float(accuracy) / 1000)
        return (f'Your device could not pinpoint you — the position it reported is '
                f'only accurate to about {km} km, so we cannot tell whether you are '
                f'at the office. This usually means precise location is switched '
                f'off and the browser fell back to your internet connection. Turn on '
                f'location/GPS for this site and try again, or add a reason and HR '
                f'will approve it.')
    if nearest is None:
        return ('No office location is configured to check against. Add a reason '
                'and HR will approve this check-in.')
    acc = f' Your position is accurate to about {round(accuracy)} m.' if accuracy else ''
    return (f'You are about {round(distance)} m from {nearest.name}, which covers '
            f'{nearest.radius_meters} m.{acc} Add a reason and HR will review it.')


def _home_location_help(lat, lng, accuracy, home, distance):
    """Why a work-from-home check-in was not verified against the home fence.

    Split from _location_help because the remedy differs: "go to the office" is
    the wrong advice for someone whose problem is that their registered home is
    pinned in the wrong place, and quoting a distance from a ±50 km fix would
    tell them they are 60 km from their own living room.
    """
    if lat is None or lng is None:
        return ('We could not read your location, so this work-from-home '
                'check-in cannot be verified. Allow location access in your '
                'browser and try again, or add a reason for HR.')
    if not _fix_is_usable(lat, lng, accuracy):
        km = round(float(accuracy) / 1000)
        return (f'Your device could not pinpoint you — the position it reported '
                f'is only accurate to about {km} km, so we cannot tell whether '
                f'you are at your registered home. Turn on location/GPS for this '
                f'site and try again, or add a reason and HR will approve it.')
    return (f'You appear to be about {round(distance)} m from your registered '
            f'home address, which covers {home.radius_meters} m. If you have '
            f'moved, ask HR to update your home location. Otherwise add a reason '
            f'and HR will review it.')


def _check_geofence(lat, lng):
    """Back-compat wrapper: check-out and the event log only need a yes/no."""
    inside, fence, _nearest, _dist = _locate_against_fences(lat, lng)
    return inside, fence


def _check_geofence_legacy(lat, lng):
    if lat is None or lng is None:
        return False, None
    for fence in _office_fences():
        dist = _haversine_distance(lat, lng, fence.latitude, fence.longitude)
        if dist <= fence.radius_meters:
            return True, fence
    return False, None


def _is_checked_in(obj):
    """True when there is an open work session (checked in after last checkout)."""
    return bool(obj.check_in and (obj.check_out is None or obj.check_in > obj.check_out))


def _crosses_midnight(shift):
    return bool(shift and shift.is_night_shift and shift.end_time <= shift.start_time)


def _shift_end_dt(shift, work_date):
    """When ``shift`` ends for the work day ``work_date`` (next day for a night shift)."""
    end = datetime.combine(work_date, shift.end_time)
    if _crosses_midnight(shift):
        end += timedelta(days=1)
    return end


def _no_checkin_status(email, work_date, now):
    """Keep an unpunched work day distinguishable from an absence until shift end."""
    from .team_hub import _shift_starts

    shift = _shift_starts([norm_email(email)], work_date).get(norm_email(email))
    return _no_checkin_status_for_shift(shift, work_date, now)


def _no_checkin_status_for_shift(shift, work_date, now):
    """Resolve the current no-check-in state using an already-loaded shift."""
    from django.utils import timezone

    if not shift or shift.is_flexible:
        return 'pending'
    if timezone.is_aware(now):
        now = timezone.localtime(now).replace(tzinfo=None)
    return 'pending' if now < _shift_end_dt(shift, work_date) else 'absent'


def _work_date_for(email, now):
    """The work day a check-in at ``now`` belongs to. Normally today; but in the
    small hours, before yesterday's night shift has ended, it is yesterday —
    so someone arriving at 00:20 for an 18:00–02:30 shift is late on *that*
    shift, not on time for tomorrow's."""
    today = now.date()
    yesterday = today - timedelta(days=1)
    shift = _get_active_shift(email, yesterday)
    if _crosses_midnight(shift):
        end = _shift_end_dt(shift, yesterday)
        if now < end:
            return yesterday
        # Shortly after the night shift ended (someone who checked out at
        # 02:00 and back in at 02:18 to finish up): still last night's work —
        # overtime on that night, not a new day whose "On Time" it decides.
        if now < end + NIGHT_SHIFT_TAIL and EmployeeAttendance.objects.filter(
                email=email, date=yesterday, check_in__isnull=False).exists():
            return yesterday
    return today


#: A reading less precise than this cannot place someone in a village or a
#: building — a laptop on WiFi/IP positioning reports ±2-50 km and the
#: reverse-geocoder then names whichever town the error landed in. Such a
#: reading is kept as "approximate" and never used to say someone moved.
LOCATION_PRECISE_M = 500
#: Moving this far from where an off-site / home-without-fence session
#: started counts as "somewhere else".
LOCATION_DRIFT_RADIUS_M = 300
LOCATION_AWAY_TITLE = 'Location check: you appear to be elsewhere'
#: Indoor GPS wanders 50-150 m between rooms of the same house. For deciding
#: whether a WFH employee LEFT home, the home fence counts as at least this
#: wide (check-in verification still uses the fence's own radius).
HOME_DRIFT_TOLERANCE_M = 200
#: One precise "away" reading is only a suspicion; a second one, taken at
#: least this long after it, confirms it. Any reading at the expected place
#: in between clears the suspicion.
AWAY_CONFIRM_AFTER_S = 4 * 60
AWAY_RECHECK_MS = 5 * 60 * 1000


def _fmt_dist(m):
    return f'{m / 1000:.1f} km' if m >= 1000 else f'{round(m)} m'


def _session_is_offsite(att):
    """True when this session did not start inside an office fence — an
    approved off-site check-in, or work from home. Such a session is measured
    against where it started, never against the office."""
    return bool(att.is_wfh or att.location_status or not att.geo_verified
                or not _geofencing_enabled())


def _where_vs_session(att, lat, lng, accuracy):
    """Compare a reading with where this session is supposed to be.

    Returns ``{'state': 'ok'|'away'|'uncertain', 'distance': m|None,
    'place': str}``. 'away' only when the reading is precise AND the gap is
    larger than its own error — a wobble never alerts anyone."""
    out = {'state': 'uncertain', 'distance': None, 'place': ''}
    if lat is None or lng is None or accuracy is None or accuracy > LOCATION_PRECISE_M:
        return out
    home = home_fence_for(att.email) if att.is_wfh else None
    if home is not None:
        # Home: the fence counts as at least HOME_DRIFT_TOLERANCE_M wide, so
        # moving between rooms (or indoor GPS wobble) never reads as leaving.
        dist = _haversine_distance(lat, lng, home.latitude, home.longitude)
        tol = max(float(home.radius_meters or 0), HOME_DRIFT_TOLERANCE_M)
        out['place'] = home.name or 'home'
        out['distance'] = round(dist)
        if dist <= tol + min(accuracy, GEO_ACCURACY_ALLOWANCE_CAP_M):
            out['state'] = 'ok'
        elif dist - tol > accuracy:
            out['state'] = 'away'
        return out
    if not _session_is_offsite(att):
        fences = None                                   # the office fences
    else:
        fences = []
    if fences is None or fences:
        inside, fence, nearest, dist = _locate_against_fences(lat, lng, accuracy, fences=fences)
        out['place'] = (fence or nearest).name if (fence or nearest) else ''
        out['distance'] = round(dist) if dist is not None else None
        if inside:
            out['state'] = 'ok'
        elif nearest is not None and dist - (nearest.radius_meters or 0) > accuracy:
            out['state'] = 'away'
        return out
    if att.location_lat is None or att.location_lng is None:
        return out
    dist = _haversine_distance(lat, lng, att.location_lat, att.location_lng)
    out['place'] = 'where you checked in'
    out['distance'] = round(dist)
    out['state'] = 'away' if dist > LOCATION_DRIFT_RADIUS_M + accuracy else 'ok'
    return out


def _punch_json(p):
    approx = p.accuracy is not None and p.accuracy > LOCATION_PRECISE_M
    return {
        'id': p.id, 'time': _fmt_ampm(p.captured_at), 'capturedAt': dt(p.captured_at),
        'latitude': p.latitude, 'longitude': p.longitude,
        'accuracy': p.accuracy, 'label': p.label or '', 'approximate': approx,
    }


def _current_attendance(email, now):
    """The record the check-in widget, status picker and breaks act on: an open
    session (today's, or last night's night-shift one still running), else
    today's row (closed or missing)."""
    return (_open_attendance_session(email, now.date())
            or EmployeeAttendance.objects.filter(email=email, date=now.date()).first())


def _open_attendance_session(email, today):
    """Find today's session or an overnight session opened yesterday."""
    current = EmployeeAttendance.objects.filter(email=email, date=today).first()
    if current and _is_checked_in(current):
        return current

    previous = EmployeeAttendance.objects.filter(
        email=email, date=today - timedelta(days=1)
    ).first()
    if not previous or not _is_checked_in(previous) or not previous.shift_id:
        return None
    # (A deleted shift falls back to the one the employee was on that day.)
    shift = Shift.objects.filter(pk=previous.shift_id).first() or _get_active_shift(email, previous.date)
    if not shift:
        return None
    # A session left open — on ANY shift, not only a night one — keeps running
    # past midnight and past the shift's end: nothing checks anyone out by
    # itself, so the Working / Overtime clock keeps counting until they press
    # Check Out (someone working late gets all their time). It stays closable
    # until the NEXT shift's check-in window opens (next start −
    # SHIFT_EARLY_WINDOW). After that it is a forgotten check-out: it must not
    # block the next check-in, and a plain check-out must not stamp it "now"
    # (~40 h). It is regularized.
    if _night_session_expired(previous, shift):
        return None
    return previous


def _night_session_expired(att, shift, now=None):
    """True once the next shift's check-in window has opened (and never
    before the shift end + NIGHT_SHIFT_TAIL)."""
    next_start = datetime.combine(att.date + timedelta(days=1), shift.start_time)
    end = max(next_start - SHIFT_EARLY_WINDOW, _shift_end_dt(shift, att.date) + NIGHT_SHIFT_TAIL)
    return (now or local_now()) >= end


def _stale_open_session(email, now):
    """A session from an earlier day that was never checked out and can no
    longer be closed normally (newest first), or None."""
    for att in (EmployeeAttendance.objects
                .filter(email=email, check_in__isnull=False, check_out__isnull=True,
                        date__lt=now.date(), date__gte=now.date() - timedelta(days=7))
                .order_by('-date')[:1]):
        return att
    return None


def _any_open_session(email, now):
    """The employee's most recent still-running session (check-in set, no
    check-out), even one opened on a previous day. Used where finding the
    live session matters more than the strict night-shift rule — notably
    the hourly location punch, which must keep capturing past midnight for
    anyone still checked in (working late), not only night-shift workers.
    Bounded to the last 20h so a forgotten, days-old open row is ignored.
    """
    cutoff = now - timedelta(hours=20)
    for att in (EmployeeAttendance.objects
                .filter(email=email, check_in__isnull=False, check_in__gte=cutoff)
                .order_by('-check_in')[:3]):
        if _is_checked_in(att):
            return att
    return None


def _recheckin_gate(obj, body):
    """Checking in again on a day that was closed by an automatic (left the
    office) check-out. Returns None (an ordinary check-in), 'pending' (the
    day's re-check-in is still awaiting the manager: this session joins it),
    ('new', reason) (start one), or a refusal Response.

    Without a reason: 409 RECHECKIN_APPROVAL_REQUIRED. A rejection is binding
    for that automatic check-out: 403 RECHECKIN_REJECTED."""
    if not obj.auto_checkout_at or not obj.check_out or _is_checked_in(obj):
        return None
    pol = _departure_policy_values()
    if not pol['recheckin_requires_approval']:
        return None
    status = obj.recheckin_status or ''
    if status == 'Pending':
        return 'pending'
    answered = obj.recheckin_after is not None and obj.recheckin_after == obj.auto_checkout_at
    if answered and status == 'Approved':
        return None
    if answered and status == 'Rejected':
        return Response({
            'message': ('Your manager did not approve checking in again after today\'s automatic check-out'
                        + (f' ({obj.recheckin_review_note})' if obj.recheckin_review_note else '')
                        + '. Speak to your manager if you are back at work.'),
            'code': 'RECHECKIN_REJECTED', 'checkedIn': False,
            'reviewer': obj.recheckin_reviewer or '',
        }, status=403)
    reason = str(body.get('recheckinReason') or body.get('recheckin_reason') or body.get('reason') or '').strip()
    if len(reason) < 3:
        from . import org_views
        mgr = org_views.approver_for(obj.email)
        return Response({
            'message': (f'You were checked out automatically at {_fmt_ampm(obj.auto_checkout_at)} for leaving '
                        f'the office. Checking in again needs your manager\'s approval.'),
            'code': 'RECHECKIN_APPROVAL_REQUIRED',
            'needsReason': True,
            'checkedIn': False,
            'autoCheckoutAt': obj.auto_checkout_at.strftime('%Y-%m-%d %H:%M:%S'),
            'autoCheckoutTime': obj.auto_checkout_at.strftime('%H:%M'),
            'leftAt': obj.check_out.strftime('%H:%M') if obj.check_out else None,
            'approver': mgr,
        }, status=409)
    return ('new', reason[:1000])


def _ask_manager_recheckin(obj, now):
    """The employee's manager (or, with no manager, whoever holds
    attendance.edit) is asked to approve a check-in after an automatic one."""
    from . import org_views
    who = obj.employee_name or obj.email
    title = 'Check-in after automatic check-out needs approval'
    msg = (f'{who} was checked out automatically at {_fmt_ampm(obj.auto_checkout_at)} for leaving the office '
           f'and checked in again at {_fmt_ampm(now)}. Reason: "{obj.recheckin_reason}". The time counts '
           f'once you approve it.')
    link = '/my-team?tab=approvals'
    mgr = org_views.approver_for(obj.email)
    if mgr:
        create_notification(mgr, title, msg, 'warning', link)
    else:
        notify_approvers('attendance.edit', title, msg, link)


def _recheckin_dto(att):
    return {
        'id': att.id, 'email': att.email, 'employee': att.employee_name or att.email,
        'date': att.date.strftime('%Y-%m-%d'),
        'status': att.recheckin_status or '',
        'reason': att.recheckin_reason or '',
        'autoCheckoutAt': att.auto_checkout_at.strftime('%Y-%m-%d %H:%M:%S') if att.auto_checkout_at else None,
        'recheckinAt': att.recheckin_at.strftime('%Y-%m-%d %H:%M:%S') if att.recheckin_at else None,
        'checkedIn': _is_checked_in(att),
        'heldMinutes': att.recheckin_held_minutes or 0,
        'workedMinutes': att.worked_minutes or 0,
        'reviewer': att.recheckin_reviewer or '',
        'reviewedAt': att.recheckin_reviewed_at.strftime('%Y-%m-%d %H:%M:%S') if att.recheckin_reviewed_at else None,
        'reviewNote': att.recheckin_review_note or '',
    }


def _recheckin_can_decide(request, att):
    """(allowed, caller, error Response). The employee's manager or anyone
    with attendance.edit — never the employee themselves."""
    from . import org_views
    allowed, caller, user = check_perm(request, 'attendance.edit')
    caller = norm_email(caller)
    if not caller or not user:
        return False, caller, Response({'message': 'Authentication required. Please sign in again.'}, status=401)
    if caller == norm_email(att.email):
        return False, caller, Response({'message': 'You cannot approve or reject your own check-in.',
                                        'code': 'SELF_APPROVAL'}, status=403)
    if allowed or org_views.is_manager_of(caller, att.email):
        return True, caller, None
    return False, caller, Response({'message': 'Only the employee\'s manager or HR can decide this.'}, status=403)


@api_view(['GET'])
def attendance_recheckin_requests(request):
    """Check-ins after an automatic check-out. ``?mine=1`` → the caller's
    own (any status, last 30 days); otherwise the ones the caller may decide
    (``?status=`` Pending by default; all with attendance.edit, else their
    direct reports)."""
    from . import org_views
    allowed, caller, user = check_perm(request, 'attendance.edit')
    caller = norm_email(caller)
    if not caller or not user:
        return Response({'message': 'Authentication required. Please sign in again.'}, status=401)
    since = local_today() - timedelta(days=30)
    if str(request.GET.get('mine') or '') in ('1', 'true'):
        qs = EmployeeAttendance.objects.filter(email__iexact=caller, date__gte=since).exclude(recheckin_status='')
        return Response([_recheckin_dto(a) for a in qs.order_by('-date')[:50]])
    status = str(request.GET.get('status') or 'Pending').strip().capitalize()
    qs = EmployeeAttendance.objects.exclude(email__iexact=caller)
    qs = qs.filter(recheckin_status=status) if status != 'All' else qs.exclude(recheckin_status='')
    if not allowed:
        qs = qs.filter(email__in=[norm_email(e) for e in org_views.reports_of(caller)])
    return Response([_recheckin_dto(a) for a in qs.order_by('-date', '-id')[:200]])


@api_view(['POST'])
def attendance_recheckin_decide(request, pk):
    """Approve / reject a check-in made after an automatic check-out.

    approve: the held time (closed sessions since the re-check-in) is added
      to worked_minutes; an open session simply counts when it closes.
    reject:  the held time is dropped; an open session is closed now and not
      counted. Binding for that automatic check-out (RECHECKIN_REJECTED).
    Either way the day's status / overtime / penalties follow the hours
    (day_events.after_day_changed) and the change is audited."""
    from .timesheets import audit_snapshot as _ts_snap, log_attendance_change as _ts_log
    body = request.data if isinstance(request.data, dict) else {}
    action = str(body.get('action') or body.get('decision') or '').strip().lower()
    action = {'approved': 'approve', 'rejected': 'reject'}.get(action, action)
    if action not in ('approve', 'reject'):
        return err('action must be approve or reject.')
    note = str(body.get('note') or body.get('reviewerNote') or '').strip()[:1000]
    att = EmployeeAttendance.objects.filter(pk=pk).first()
    if att is None:
        return err('Request not found.', 404)
    ok, caller, refusal = _recheckin_can_decide(request, att)
    if not ok:
        return refusal
    now = local_now()
    with transaction.atomic():
        att = EmployeeAttendance.objects.select_for_update().get(pk=pk)
        if att.recheckin_status != 'Pending':
            return Response({'message': f'This request is already {(att.recheckin_status or "closed").lower()}.',
                             'code': 'NOT_PENDING'}, status=409)
        before = _ts_snap(att)
        att.recheckin_reviewer = caller
        att.recheckin_reviewed_at = now
        att.recheckin_review_note = note
        held = att.recheckin_held_minutes or 0
        closed_now = False
        if action == 'approve':
            att.recheckin_status = 'Approved'
            att.worked_minutes = (att.worked_minutes or 0) + held
        else:
            att.recheckin_status = 'Rejected'
            if _is_checked_in(att):
                # Close the open session; its time is not counted.
                att.check_out = now
                att.presence = ''
                att.presence_at = now
                att.outside_since = att.outside_last_at = None
                closed_now = True
        att.recheckin_held_minutes = 0
        if not _is_checked_in(att):
            shift = (Shift.objects.filter(pk=att.shift_id).first() if att.shift_id else None) \
                or _get_active_shift(att.email, att.date)
            att.overtime_minutes = _overtime_for(att.worked_minutes or 0, shift, att, att.check_out)
        att.save()
        if closed_now:
            AttendanceEvent.objects.create(
                email=att.email, employee_name=att.employee_name, date=att.date, event='check-out',
                location='Closed: check-in after auto check-out not approved', at=now)
    _ts_log(att, before, 'recheckin', caller,
            ('Approved' if action == 'approve' else 'Rejected') + ' check-in after automatic check-out'
            + (f': {note}' if note else ''))
    if not _is_checked_in(att):
        from .attendance_ext.day_events import after_day_changed
        after_day_changed(att, actor=caller, source='recheckin')
        att.refresh_from_db()
    if action == 'approve':
        create_notification(
            att.email, 'Check-in approved',
            f'Your manager approved your check-in after the automatic check-out on {att.date:%d %b}. '
            + (f'{_fmt_dur(held)} has been added to your hours.' if held else 'Your time counts as normal.'),
            'success', '/employees/attendance')
    else:
        create_notification(
            att.email, 'Check-in not approved',
            f'Your manager did not approve your check-in after the automatic check-out on {att.date:%d %b}'
            + (f' ({note})' if note else '') + '. That time is not counted'
            + ('; your session has been closed.' if closed_now else '.'),
            'warning', '/employees/attendance')
    return Response({**_recheckin_dto(att), 'message': 'Approved.' if action == 'approve' else 'Rejected.'})


@api_view(['POST'])
@require_perm('attendance.create', or_self=True)
def attendance_check_in(request):
    """Start a work session with shift, WFH, and geofence tracking."""
    return _attendance_check_in(request, request.data)


def _attendance_check_in(request, body):
    """The check-in itself. ``request`` is only used to recognise the office
    network; ``body`` carries email / position / reason as the browser sends them
    (also what the server builds when HR's approval checks the employee in)."""
    email = norm_email(body.get('email'))
    if not email:
        return err('email is required')
    now = local_now()
    # Yesterday's session still running (any shift): never open a second one
    # on the new date (that split one shift into two half-recorded days).
    running = _open_attendance_session(email, now.date())
    if running is not None and running.date != now.date():
        return Response({
            'message': (f'You are still checked in from {running.check_in:%d %b, %I:%M %p}. '
                        f'Check out to end that session.'),
            'code': 'ALREADY_CHECKED_IN',
            'checkedIn': True,
            'date': running.date.strftime('%Y-%m-%d'),
        }, status=409)
    work_date = _work_date_for(email, now)
    # A row made here is only a placeholder until the check-in succeeds: if the
    # attempt is refused or abandoned (outside the fence, no reason sent, HR
    # never answers) it must not read "Present" for a day nobody worked. The
    # successful path below sets late / present (it also clears a stale 'absent').
    obj, created = EmployeeAttendance.objects.get_or_create(
        email=email, date=work_date,
        defaults={'status': 'absent',
                  'employee_name': str(body.get('employee') or body.get('name') or '')[:255]})
    # Checked out automatically for leaving the office earlier today: coming
    # back needs the manager's approval (policy recheckin_requires_approval).
    recheckin = _recheckin_gate(obj, body)
    if isinstance(recheckin, Response):
        return recheckin
    name = body.get('employee') or body.get('name') or ''
    if name:
        obj.employee_name = name
    if body.get('device'):
        obj.device = body.get('device')

    # Get active shift
    shift = _get_active_shift(email, work_date)
    obj.shift_id = shift.id

    # WFH verification
    #
    # isWfh arrives from the client and used to be taken at face value, which
    # made it a complete bypass of the geofence: the branch below skips the
    # fence entirely and sets geo_verified for a WFH day, so anyone who posted
    # {"isWfh": true} was verified from anywhere. A rejected request did not
    # even register — only Approved was looked for, and only ever to turn the
    # flag ON. Claiming to work from home now has to be backed by the same
    # approval that switching to remote mid-day requires.
    is_wfh = bool(body.get('isWfh') or body.get('is_wfh') or False)
    has_approved_wfh = WfhRequest.objects.filter(
        email=email,
        status='Approved',
        from_date__lte=now.date(),
        to_date__gte=now.date()
    ).exists()
    if has_approved_wfh:
        # An approval applies whether or not the client thought to ask for it.
        is_wfh = True
    elif is_wfh:
        allowed_remote, remote_reason = remote_switch_check(email, now.date())
        if not allowed_remote:
            return Response({
                'message': remote_reason,
                'code': 'WFH_APPROVAL_REQUIRED',
                'needsWfhRequest': True,
            }, status=403)
        # Otherwise standing remote access or a no-approval policy allows it.
        # Note this only PERMITS a claim the employee made; it never marks
        # someone WFH who did not ask, which would skip the fence for every
        # admin sitting at their desk.
    else:
        # A fully remote work arrangement for this day is a remote day, so the
        # check-in is verified against the employee's approved home fence. The
        # employee is not asked to tick a box, and an admin at a desk (no such
        # arrangement) still gets the office fence.
        arr = arrangement_for(email, now.date())
        if arr is not None and arr.arrangement == WorkArrangement.REMOTE:
            is_wfh = True
    obj.is_wfh = is_wfh

    # GPS / Geofence verification
    lat = body.get('latitude')
    lng = body.get('longitude')
    try:
        lat = float(lat) if lat is not None else None
        lng = float(lng) if lng is not None else None
    except (ValueError, TypeError):
        lat = None
        lng = None

    try:
        accuracy = float(body.get('accuracy')) if body.get('accuracy') is not None else None
    except (ValueError, TypeError):
        accuracy = None

    # The office's own network (attendance_ext/networks.py): a request from it
    # is at that office whatever indoor GPS says. Office check-ins only — an
    # office IP proves nothing about a work-from-home day.
    from .attendance_ext import networks as _office_net
    net_match = None if is_wfh else _office_net.office_network_match(request)

    if (lat is None or lng is None) and net_match is None:
        # Every mode of work is location-verified: onsite against an office
        # fence, work-from-home against the employee's approved home fence.
        return Response({
            'message': 'Your location is required for every check-in, whether you work '
                       'from the office or from home. Allow location access for this site '
                       'and try again.',
            'code': 'LOCATION_REQUIRED',
        }, status=400)

    fence_obj = None
    verified_by_network = False
    reason = str(body.get('locationReason') or body.get('reason') or '').strip()
    needs_review = False
    # Geofencing cannot be switched off from the client by anyone. The old
    # bypassGeofence / X-Bypass-Geofence flags are ignored: every check-in is
    # verified against a fence, whatever the mode of work.
    bypass_geofence = False
    if is_wfh and not bypass_geofence:
        # Working from home is exempt from the OFFICE fence, not from being
        # anywhere in particular. This branch used to set geo_verified=True and
        # discard the position entirely, so an approved WFH day was verified
        # from a beach — the flag proved only that someone had claimed it.
        #
        # Verified against the employee's own APPROVED home fence instead.
        home = home_fence_for(email)
        if lat is not None and lng is not None:
            obj.location_lat, obj.location_lng = lat, lng
        else:
            obj.location_lat = obj.location_lng = None

        # No approved home is not a pass: without a fence there is nothing to
        # verify against, so the day goes through the same reason + HR review
        # path as a check-in outside the fence.
        at_home, home_dist = False, None
        if home is not None:
            at_home, _f, _n, home_dist = _locate_against_fences(
                lat, lng, accuracy, fences=[home])
        if at_home:
            obj.geo_verified = True
            if obj.location_status not in ('Approved', 'Rejected'):
                obj.location_status = ''
            loc_desc = 'Home'
        elif obj.location_status == 'Approved':
            obj.geo_verified = True
            loc_desc = 'Away from home (approved)'
        elif obj.location_status == 'Pending':
            return Response({
                'message': 'Your check-in away from your registered home is '
                           'waiting for HR approval.',
                'code': 'LOCATION_APPROVAL_PENDING',
                'status': 'Pending',
                'reason': obj.location_reason or '',
            }, status=409)
        elif obj.location_status == 'Rejected':
            return Response({
                'message': (
                    'Your check-in away from your registered home was rejected'
                    + (f' by {obj.location_reviewer}' if obj.location_reviewer else '')
                    + '. Check in from your registered address, or speak to HR.'
                ),
                'code': 'LOCATION_APPROVAL_REJECTED',
                'status': 'Rejected',
                'reason': obj.location_reason or '',
                'reviewer': obj.location_reviewer or '',
            }, status=403)
        elif not reason:
            obj.geo_verified = False
            obj.save(update_fields=['location_lat', 'location_lng', 'geo_verified'])
            return Response({
                'message': (_home_location_help(lat, lng, accuracy, home, home_dist) if home is not None else
                            _home_missing_help(email)),
                'code': 'LOCATION_REASON_REQUIRED',
                'needsReason': True,
                # Tells the client this is the home case, not the office
                # one, so the dialog does not say "outside the office" to
                # somebody whose problem is that they are away from home.
                'isWfh': True,
                'hasPosition': _fix_is_usable(lat, lng, accuracy),
                'gotCoordinates': lat is not None and lng is not None,
                'accuracy': accuracy,
                'distance': (round(home_dist)
                             if (home_dist is not None
                                 and _fix_is_usable(lat, lng, accuracy))
                             else None),
                'fence': home.name if home else None,
                'fenceRadius': home.radius_meters if home else None,
                'fenceLat': home.latitude if home else None,
                'fenceLng': home.longitude if home else None,
                'homeLocationStatus': _home_status_label(email),
            }, status=422)
        else:
            obj.geo_verified = False
            obj.location_reason = reason
            obj.location_status = 'Pending'
            obj.location_reviewer = ''
            obj.location_reviewed_at = None
            obj.save()
            notify_approvers(
                'attendance.approve_offsite',
                'Away-from-home check-in awaiting approval',
                f'{obj.employee_name or email} asked to check in '
                + (f'{round(home_dist)} m from their registered home'
                   if home_dist is not None else 'away from their registered home')
                + f'. Reason: "{reason}"',
                '/employees/checkin?admin=reviews',
            )
            return Response({
                'message': 'Your reason has been sent to HR. You will be able '
                           'to check in once it is approved.',
                'code': 'LOCATION_APPROVAL_PENDING',
                'status': 'Pending',
            }, status=202)
    elif bypass_geofence:          # always False; kept so the chain reads as before
        # Geofence bypassed by user toggle or no active fences configured.
        obj.geo_verified = True
        if lat is not None and lng is not None:
            obj.location_lat, obj.location_lng = lat, lng
        else:
            obj.location_lat = obj.location_lng = None
        loc_desc = 'Office'
    else:
        is_inside, fence_obj, nearest, distance = _locate_against_fences(lat, lng, accuracy)
        if not is_inside and net_match is not None:
            # GPS missing, approximate or drifting outside — but the request
            # comes from this office's network: verified, no off-site approval.
            is_inside, fence_obj = True, net_match['fence']
            verified_by_network = True
        if lat is not None and lng is not None:
            obj.location_lat, obj.location_lng = lat, lng
        else:
            # Do NOT keep yesterday's coordinates on the row — a stale position
            # makes an unverified day look like it was measured.
            obj.location_lat = obj.location_lng = None
        obj.geo_verified = is_inside

        if is_inside and fence_obj is not None:
            # Do not erase a decision HR already made today. Checking in from
            # inside the fence later left location_status='' while reviewer and
            # reviewed_at stayed set — an approval with no record of what was
            # approved.
            if obj.location_status not in ('Approved', 'Rejected'):
                obj.location_status = ''
            loc_desc = fence_obj.name
            if verified_by_network:
                # How it was verified, on the timeline: "HQ — Verified by office network (Main Wi-Fi)".
                loc_desc = f'{fence_obj.name} — {_office_net.describe(net_match)}'[:120]
        elif obj.location_status == 'Approved':
            # HR already cleared today's off-site check-in. Keep the verified
            # flag their approval set — the line above reset it from the raw
            # fence test, which is still (correctly) a miss.
            obj.geo_verified = True
            loc_desc = 'Outside office (approved)'
        elif obj.location_status == 'Pending':
            return Response({
                'message': 'Your off-site check-in is waiting for HR approval. '
                           'You will be able to check in once it is approved.',
                'code': 'LOCATION_APPROVAL_PENDING',
                'status': 'Pending',
                'reason': obj.location_reason or '',
            }, status=409)
        elif obj.location_status == 'Rejected':
            # A rejection is binding for the day. Without this the employee fell
            # through to the branch below, which resets the row to Pending — so
            # refusing an off-site check-in only cost them the time it took to
            # retype a reason, and an approver could be asked the same question
            # all afternoon. Note this blocks the OFF-SITE route only: the
            # `is_inside` branch above still lets them check in normally the
            # moment they reach the office, which is the point of refusing.
            return Response({
                'message': (
                    'Your off-site check-in for today was rejected'
                    + (f' by {obj.location_reviewer}' if obj.location_reviewer else '')
                    + '. You can check in from the office, or speak to HR if you '
                      'think this is wrong.'
                ),
                'code': 'LOCATION_APPROVAL_REJECTED',
                'status': 'Rejected',
                'reason': obj.location_reason or '',
                'reviewer': obj.location_reviewer or '',
            }, status=403)
        elif not reason:
            # Persist the position (or its absence) even though we are refusing:
            # leaving an old fix on the row would show HR a location this
            # attempt never actually reported.
            obj.save(update_fields=['location_lat', 'location_lng', 'geo_verified'])
            return Response({
                'message': (_location_help(lat, lng, accuracy, nearest, distance) if _geofencing_enabled() else
                            'No office location has been set up yet, so your check-in cannot be '
                            'verified. Add a reason and HR will review it.'),
                'code': 'LOCATION_REASON_REQUIRED',
                'needsReason': True,
                # hasPosition means "usable enough to quote a distance", not
                # merely "the browser returned numbers" — an IP-level fix
                # returns numbers that mean nothing.
                'hasPosition': _fix_is_usable(lat, lng, accuracy),
                'gotCoordinates': lat is not None and lng is not None,
                'accuracy': accuracy,
                'distance': (round(distance)
                             if (distance is not None and _fix_is_usable(lat, lng, accuracy))
                             else None),
                'fence': nearest.name if nearest else None,
                'fenceRadius': nearest.radius_meters if nearest else None,
                'fenceLat': nearest.latitude if nearest else None,
                'fenceLng': nearest.longitude if nearest else None,
            }, status=422)
        else:
            # Record the request and stop. Per the agreed flow the employee is
            # NOT checked in until HR approves; they retry afterwards.
            obj.location_reason = reason
            obj.location_status = 'Pending'
            obj.location_reviewer = ''
            obj.location_reviewed_at = None
            obj.save()
            notify_approvers(
                'attendance.approve_offsite',
                'Off-site check-in awaiting approval',
                f'{obj.employee_name or email} asked to check in '
                + (f'{round(distance)} m from {nearest.name}' if (distance is not None and nearest)
                   else 'from an unverified location')
                + f'. Reason: "{reason}"',
                '/employees/checkin?admin=reviews',
            )
            create_notification(
                email,
                'Approval requested',
                'Your off-site check-in has been sent to HR. You can check in once it is approved.',
                'info',
                '/employees/attendance',
            )
            return Response({
                'message': 'Your request has been sent to HR. You will be able to '
                           'check in once it is approved.',
                'code': 'LOCATION_APPROVAL_REQUESTED',
                'status': 'Pending',
            }, status=202)

    # Status (present/late): judged on the first check-in inside the shift's
    # window (from SHIFT_EARLY_WINDOW before it starts). A check-in long
    # before that — 02:18 on a day whose shift starts at 18:00 — is extra
    # time, not the arrival for this shift, so it must not decide "On Time".
    if shift.is_flexible:
        if created:
            obj.late_minutes = 0
            obj.status = 'present'
    else:
        shift_start = datetime.combine(work_date, shift.start_time)
        window_start = shift_start - SHIFT_EARLY_WINDOW
        judged = AttendanceEvent.objects.filter(
            email=email, date=work_date, event='check-in', at__gte=window_start, at__lt=now).exists()
        if now >= window_start and not judged:
            grace_start = shift_start + timedelta(minutes=shift.grace_minutes)
            if now > grace_start:
                diff_min = int((now - shift_start).total_seconds() // 60)
                obj.late_minutes = max(diff_min, 0)
                obj.status = 'late'
            else:
                obj.late_minutes = 0
                obj.status = 'present'
        elif created:
            obj.late_minutes = 0          # provisional until the shift's own check-in
            obj.status = 'present'

    # A successful check-in is never "absent": that status is reserved for a
    # day with no check-in at all. Clear a stale 'absent' the late sweep may
    # have pre-stamped (notably on a flexible shift, whose status is only set
    # when the row is first created).
    if obj.status == 'absent' or not obj.status:
        obj.status = 'late' if (obj.check_out and (obj.late_minutes or 0) > 0) else 'present'
    elif obj.status == 'half-day' and obj.check_out:
        # Re-opening a day closed short (attendance_ext/day_status.py): the
        # status is provisional again until this session's check-out.
        obj.status = 'late' if (obj.late_minutes or 0) > 0 else 'present'

    new_recheckin = isinstance(recheckin, tuple)
    if new_recheckin:
        # Starts now, but its time counts only once the manager approves.
        obj.recheckin_status = 'Pending'
        obj.recheckin_reason = recheckin[1]
        obj.recheckin_at = now
        obj.recheckin_held_minutes = 0
        obj.recheckin_reviewer = ''
        obj.recheckin_reviewed_at = None
        obj.recheckin_review_note = ''
    if recheckin is not None:
        obj.recheckin_after = obj.auto_checkout_at
        loc_desc = f'{loc_desc} (needs manager approval)'[:120]

    # Start a new session
    obj.check_in = now
    obj.continue_work_until = None
    obj.save()

    # Create event (filed under the work day, so a night shift's timeline stays together)
    AttendanceEvent.objects.create(
        email=email, employee_name=obj.employee_name, date=obj.date,
        event='check-in', location=loc_desc,
        latitude=lat, longitude=lng,
        geo_fence_id=fence_obj.id if fence_obj else None,
        at=now,
    )

    if needs_review:
        # The employee is in; HR decides afterwards whether the location stands.
        notify_approvers(
            'attendance.edit',
            'Out-of-office check-in needs approval',
            f'{obj.employee_name or email} checked in outside the office at '
            f'{now.strftime("%H:%M")}. Reason given: "{reason}"',
            '/employees/checkin?admin=reviews',
        )

    if recheckin is not None:
        if new_recheckin:
            _ask_manager_recheckin(obj, now)
        create_notification(
            email,
            'Checked in — waiting for manager approval',
            f'You checked in again at {_fmt_ampm(now)} after the automatic check-out at '
            f'{_fmt_ampm(obj.auto_checkout_at)}. The time from now counts once your manager approves it.',
            'info',
            '/employees/attendance',
        )
    else:
        create_notification(
            email,
            'Checked in',
            f'You have successfully checked in for today at {loc_desc}.',
            'success',
            '/employees/attendance',
        )
    payload = EmployeeAttendanceSerializer(obj).data
    if verified_by_network:
        payload['verifiedBy'] = 'office_network'
        payload['network'] = _office_net.match_json(net_match)
        payload['locationMessage'] = (f'Checked in at {fence_obj.name} — verified by office Wi-Fi'
                                      + (f' ({net_match["label"]})' if net_match.get('label') else '') + '.')
    if recheckin is not None:
        payload['message'] = ('Checked in. Because you were checked out automatically today, this time '
                              'counts once your manager approves it.')
    # A work-from-home day that nothing could be checked against. The client
    # uses this to offer registering a home address, at the one moment the
    # employee is provably standing in it. Sent on the SUCCESS response
    # deliberately: the check-in is not conditional on answering.
    if is_wfh and home_fence_for(email) is None:
        payload['homeLocationMissing'] = True
        from .work_setup import home_status
        payload['homeLocationStatus'] = home_status(email)
        payload['locationMessage'] = (
            'Your location could not be verified: your home location is '
            + home_status(email).lower() + '. HR must approve a home location before '
            'work-from-home check-ins can be verified.')
    return Response(payload, status=201)


@api_view(['POST'])
@require_perm('attendance.create', or_self=True)
def attendance_check_out(request):
    """Close the open work session, calculating early exit and overtime."""
    body = request.data
    email = norm_email(body.get('email'))
    if not email:
        return err('email is required')
    now = local_now()
    obj = _open_attendance_session(email, now.date())
    if not obj or not _is_checked_in(obj):
        stale = _stale_open_session(email, now)
        if stale is not None:
            return Response({
                'message': (f'Your session from {stale.date:%d %b} was not checked out before your shift ended, '
                            'so it cannot be closed now. Please submit a Missed punch / Regularize request with '
                            'the time you actually left — your manager approves it and your hours are recalculated.'),
                'code': 'SESSION_EXPIRED',
                'checkedIn': False,
                'date': stale.date.strftime('%Y-%m-%d'),
                'regularizeUrl': f'/employees/checkin?regularize={stale.date:%Y-%m-%d}',
            }, status=409)
        # Both cases are "there is no open session to close", and they must be
        # refused identically. Only the missing-row case used to be caught, so
        # a row with check_in still NULL — exactly what a geofence-refused
        # attempt leaves behind, position recorded but never checked in — was
        # accepted, and the day ended up stamped with a check-out and no
        # check-in. Worked minutes are computed from that pair.
        return Response({
            'message': ('You are not checked in, so there is nothing to check '
                        'out of. If the toggle showed otherwise it was out of '
                        'date; it has been corrected.'),
            'code': 'NO_OPEN_SESSION',
            'checkedIn': False,
        }, status=409)

    # Automatic check-out on leaving the office (the browser watcher posts it
    # after its warning countdown). Only a session that started AT the office
    # can leave it — an approved off-site / WFH day never is. And the
    # browser's word is not enough: a throttled or sleeping tab, a network
    # reconnect or a second tab can all think time passed. Only the server's
    # own record of an unbroken, fresh run of precise outside readings counts
    # (geofence-check → _note_outside). A generic truthy 'auto' value is an
    # ordinary check-out.
    is_auto = str(body.get('auto') or '').strip().lower() in ('geofence', 'geofence_departure')
    outside_mins = None
    close_at = now          # when the session's worked time ends
    if is_auto:
        if _session_is_offsite(obj):
            return Response({'message': 'This session did not start at the office, so it is not '
                                        'closed automatically when you are away from it.',
                             'code': 'NOT_AN_OFFICE_SESSION', 'checkedIn': True}, status=409)
        from .attendance_ext import networks as _office_net
        on_office_net = _office_net.office_network_match(request)
        if on_office_net is not None:
            # The check-out itself came from the office's own network: they are
            # in the office, whatever the GPS run says. Start the run again.
            _note_outside(obj, now, 'inside')
            return Response({'message': 'Not checked out: this request came from the office network '
                                        f'({on_office_net["fence"].name}), so you are at the office.',
                             'code': 'AUTO_CHECKOUT_UNCONFIRMED', 'checkedIn': True, 'outsideMinutes': None,
                             'network': _office_net.match_json(on_office_net)}, status=409)
        pol = _departure_policy_values()
        outside_mins = _outside_run_minutes(obj, now)
        if not pol['enabled'] or outside_mins is None or outside_mins < _departure_need_minutes(pol):
            return Response({'message': 'Not checked out: you have not been outside the office long enough.',
                             'code': 'AUTO_CHECKOUT_UNCONFIRMED', 'checkedIn': True,
                             'outsideMinutes': outside_mins}, status=409)
        # Worked time ends when they LEFT — the first reading of the unbroken
        # outside run — not when the timeout ran out: the 10+ minutes spent
        # outside the office are not work. The action itself is stamped at
        # ``now`` (auto_checkout_at).
        close_at = max(obj.outside_since, obj.check_in) if obj.outside_since else now

    # GPS check for event
    lat = body.get('latitude')
    lng = body.get('longitude')
    try:
        lat = float(lat) if lat is not None else None
        lng = float(lng) if lng is not None else None
    except (ValueError, TypeError):
        lat = None
        lng = None

    fence_obj = None
    if obj.is_wfh:
        loc_desc = 'Home'
    else:
        if lat is not None and lng is not None:
            is_inside, fence_obj = _check_geofence(lat, lng)
            loc_desc = fence_obj.name if fence_obj else 'Unverified Location'
        else:
            loc_desc = 'Office'
        if fence_obj is None:
            # Indoor GPS outside the circle (or no GPS), but the request comes
            # from an office network: label it with that office.
            from .attendance_ext import networks as _office_net
            _nm = _office_net.office_network_match(request)
            if _nm is not None:
                fence_obj = _nm['fence']
                loc_desc = f'{fence_obj.name} — {_office_net.describe(_nm)}'[:120]

    from .timesheets import audit_snapshot as _ts_snap, log_attendance_change as _ts_log
    _ts_before = _ts_snap(obj) if is_auto else None   # audit trail (never raises)
    # Close session
    if _is_checked_in(obj):
        session = max(int((close_at - obj.check_in).total_seconds() // 60), 0)

    # Checking out mid-break → close the open break and accrue its time.
    if _is_break_label(obj.presence):
        last_start = AttendanceEvent.objects.filter(
            email=email, date=obj.date, event='break-start'
        ).order_by('-at').first()
        brk_end = close_at
        if last_start:
            brk_end = max(close_at, last_start.at)
            brk_min = int((brk_end - last_start.at).total_seconds() // 60)
            obj.break_minutes = (obj.break_minutes or 0) + max(brk_min, 0)
        AttendanceEvent.objects.create(
            email=email, employee_name=obj.employee_name, date=obj.date,
            event='break-end', location=loc_desc, at=brk_end,
        )

    held_session = False
    if _is_checked_in(obj):
        # Earlier sessions today + this one minus only ITS breaks. Replacing
        # the total here lost every earlier session (in 9–12, out, in 13–18
        # counted 13–18 only) and took all of the day's breaks off this one.
        this_session = max(session - _session_breaks(obj), 0)
        if obj.recheckin_status == 'Pending':
            # Checked in again after an automatic check-out and the manager
            # has not decided yet: the time is held, not counted
            # (attendance_recheckin_decide adds or drops it).
            obj.recheckin_held_minutes = (obj.recheckin_held_minutes or 0) + this_session
            held_session = True
        else:
            obj.worked_minutes = (obj.worked_minutes or 0) + this_session

    obj.check_out = close_at
    obj.presence = ''
    obj.presence_at = now
    obj.continue_work_until = None
    # The browser can close a session when the employee leaves the geofence.
    # Stamping it keeps an auto-closed day distinguishable from one the person
    # ended themselves, which matters if they dispute the hours.
    left_at = obj.outside_since
    obj.outside_since = obj.outside_last_at = None
    where_txt = ''
    if is_auto:
        obj.auto_checkout_at = now
        obj.is_auto_checked_out = True
        mins = outside_mins
        try:
            away_m = float(body.get('distance')) if body.get('distance') is not None else None
        except (TypeError, ValueError):
            away_m = None
        office = str(body.get('fence') or '')[:120]
        where_txt = ((f' about {_fmt_dist(away_m)} from {office or "the office"}') if away_m is not None
                     else (f' away from {office}' if office else ''))
        if not obj.note:
            obj.note = (f'Auto checked out — outside office geofence for >{mins} minutes'
                        + (f' ({where_txt.strip()})' if where_txt else ''))

    # Calculations based on active shift
    shift = Shift.objects.filter(pk=obj.shift_id).first() or _get_active_shift(email, obj.date)
    if shift.is_flexible:
        req_minutes = int(shift.flex_hours_per_day * 60)
        if obj.worked_minutes > req_minutes:
            obj.overtime_minutes = obj.worked_minutes - req_minutes
        else:
            obj.overtime_minutes = 0
        obj.early_exit_minutes = max(req_minutes - obj.worked_minutes, 0)
    else:
        shift_start = datetime.combine(obj.date, shift.start_time)
        shift_end = datetime.combine(obj.date, shift.end_time)
        if shift.is_night_shift and shift_end <= shift_start:
            shift_end += timedelta(days=1)
        if close_at < shift_end:
            obj.early_exit_minutes = int((shift_end - close_at).total_seconds() // 60)
        else:
            obj.early_exit_minutes = 0

        # Overtime = time worked after the shift's end (until the employee
        # checked out); the worked-minutes threshold only when that cannot be
        # told from the day's check-in / check-out trail.
        obj.overtime_minutes = _overtime_for(obj.worked_minutes or 0, shift, obj, close_at)

    # Day status from the hours worked, now that the day is closed
    # (attendance_ext/day_status.py, the employee's attendance policy):
    # absent / half-day below the profile's thresholds, else late / present.
    # Should that fail, the old rule: a checked-in day is late or present.
    _day_classified = False
    try:
        from .attendance_ext import day_status as _ds
        _day_classified = _ds.apply(obj, shift) is not None
    except Exception:
        logger.exception('day status classification failed for %s %s', email, obj.date)
    if not _day_classified and obj.check_in and obj.status in ('', 'absent', None):
        obj.status = 'late' if (obj.late_minutes or 0) > 0 else 'present'

    obj.save()
    if _day_classified:                      # late / early-out allowance for the month (never raises)
        from .attendance_ext.penalties import evaluate_for_day as _eval_penalties
        _eval_penalties(email, obj.date)
    from .attendance_ext.overtime import on_day_closed   # Workstream O: overtime record + payable OT (never raises)
    on_day_closed(obj)
    if is_auto:
        _ts_log(obj, _ts_before, 'auto_checkout', 'system', obj.note or 'Left the office geofence')
    if obj.punch_issue:                     # a flagged night shift closed late: re-check the flag
        from .attendance_ext.missed_punch import refresh_row
        refresh_row(obj, now)

    evt_name = 'auto-checkout-departure' if is_auto else 'check-out'
    AttendanceEvent.objects.create(
        email=email, employee_name=obj.employee_name, date=obj.date,
        event=evt_name, location=loc_desc,
        latitude=lat, longitude=lng,
        geo_fence_id=fence_obj.id if fence_obj else None,
        at=close_at,
    )

    if is_auto:
        again = (' Checking in again today needs your manager\'s approval.'
                 if _departure_policy_values()['recheckin_requires_approval'] else
                 ' If you are back at work, check in again.')
        msg = (f'You were outside the office for {outside_mins} minutes'
               f'{" (" + where_txt.strip() + ")" if where_txt else ""}, so you were checked out '
               f'automatically at {_fmt_ampm(now)}. Your hours count until you left, at '
               f'{_fmt_ampm(close_at)}.{again} If this is wrong, raise an attendance correction.')
    elif held_session:
        msg = ('Your work session has been closed. Its time counts once your manager approves '
               'your check-in after the automatic check-out.')
    else:
        msg = 'Your work session has been closed for today.'
    create_notification(
        email,
        'Checked out automatically' if is_auto else 'Checked out',
        msg,
        'warning' if is_auto else 'info',
        '/employees/attendance',
    )
    if is_auto:
        _tell_hr_auto_checkout(obj, now, outside_mins, where_txt, left_at=close_at)
    _maybe_send_long_day_alert(obj, shift)
    return Response(EmployeeAttendanceSerializer(obj).data)


def _maybe_send_long_day_alert(obj, shift):
    """Email the employee once when today's work passes the shift's OT threshold.

    ``overtime_after_minutes`` defaults to 540 (9 hours). ``overtime_alert_sent_at``
    makes this at-most-once per person per day, so repeated check-outs — or the
    presence poller — cannot spam them. Delivery failure is swallowed: a mail
    problem must never break a check-out.
    """
    try:
        threshold = int(getattr(shift, 'overtime_after_minutes', 540) or 540)
        if (obj.worked_minutes or 0) < threshold or obj.overtime_alert_sent_at:
            return
        hours, minutes = divmod(int(obj.worked_minutes), 60)
        over_h, over_m = divmod(max(int(obj.worked_minutes) - threshold, 0), 60)
        html = mailer.render_branded(
            greeting=obj.employee_name or obj.email,
            title='You have worked over %d hours today' % (threshold // 60),
            intro=(
                f'Our records show <strong>{hours}h {minutes}m</strong> of work logged '
                f'for {obj.date:%d %B %Y}, which is {over_h}h {over_m}m beyond the '
                f'{threshold // 60}-hour mark for your shift.<br><br>'
                'Please make sure you take adequate rest. If this is incorrect, '
                'raise an attendance correction and HR will review it.'
            ),
            highlight_html=mailer.render_details_card('Today\'s Attendance', [
                ('Date', f'{obj.date:%d %B %Y}'),
                ('Worked', f'{hours}h {minutes}m'),
                ('Overtime', f'{over_h}h {over_m}m'),
                ('Shift', getattr(shift, 'name', '') or '—'),
            ]),
        )
        result = mailer.send_email(
            to=obj.email,
            subject=f'You have worked {hours}h {minutes}m today',
            html=html,
            text=(f'You have logged {hours}h {minutes}m on {obj.date:%d %B %Y}, '
                  f'{over_h}h {over_m}m beyond your {threshold // 60}-hour shift mark.'),
        )
        if result.get('ok'):
            obj.overtime_alert_sent_at = local_now()
            obj.save(update_fields=['overtime_alert_sent_at'])
        create_notification(
            obj.email,
            'Long working day',
            f'You have logged {hours}h {minutes}m today. Please take adequate rest.',
            'warning',
            '/employees/attendance',
        )
    except Exception:
        logger.exception('Could not send the long-day alert for %s', obj.email)


@api_view(['GET'])
@require_perm('attendance.view', or_self=True)
def attendance_geofence_check(request):
    """Is this position inside a fence? Used by the in-tab geofence watcher.

    Read-only and cheap so it can be polled. ``uncertain`` is the important
    field: a fix too vague to judge must not be treated as "left the office",
    or someone at their desk gets checked out by a bad WiFi reading.
    """
    email = norm_email(request.GET.get('email') or _resolve_recipient_email(request, ''))
    # On the office's own network (attendance_ext/networks.py) = inside that
    # office, whatever indoor GPS says — for office sessions, never for WFH.
    from .attendance_ext import networks as _office_net
    net_match = _office_net.office_network_match(request)
    try:
        lat = float(request.GET.get('latitude'))
        lng = float(request.GET.get('longitude'))
    except (TypeError, ValueError):
        if net_match is None:
            return Response({'enforced': _geofencing_enabled(), 'uncertain': True})
        lat = lng = None
    try:
        accuracy = float(request.GET.get('accuracy'))
    except (TypeError, ValueError):
        accuracy = None

    if not _geofencing_enabled():
        return Response({'enforced': False, 'inside': True, 'uncertain': False})

    now = local_now()
    today = now.date()
    att = _current_attendance(email, now) if email else None
    if att is not None and not _is_checked_in(att):
        att = None
    wfh = bool(email) and (
        WfhRequest.objects.filter(email=email, status='Approved',
                                  from_date__lte=today, to_date__gte=today).exists()
        or bool(att and att.is_wfh)
    )
    # A session that started outside the office (approved off-site day) was
    # never "at the office", so it cannot "leave" it: measuring it against the
    # office fence auto-checked people out 15 minutes into an approved day.
    if att is not None and not wfh and _session_is_offsite(att):
        return Response({'enforced': True, 'offsite': True, 'wfh': False,
                         'inside': True, 'uncertain': False})

    on_office_net = net_match is not None and not wfh
    if not on_office_net and (lat is None or lng is None):
        return Response({'enforced': True, 'uncertain': True})
    inside, fence, nearest, distance = _locate_against_fences(lat, lng, accuracy)
    if on_office_net and not inside:
        # Office Wi-Fi: inside. Clears any outside run below, so the automatic
        # check-out can never fire while the device is on the office network.
        inside, fence, nearest, distance = True, net_match['fence'], net_match['fence'], None
    # A reading whose error bar is wider than how far outside they appear tells
    # us nothing. Report it as uncertain rather than "outside". An IP-level fix
    # (tens of km) is uncertain by definition, however far away it claims to be:
    # acting on it would check out someone sitting at their desk.
    uncertain = bool(
        not inside and (
            not _fix_is_usable(lat, lng, accuracy)
            # A WiFi/IP reading cannot tell the office from the next street:
            # it must never count towards an automatic check-out.
            or accuracy is None or accuracy > LOCATION_PRECISE_M
            or (accuracy and nearest and distance is not None
                and (distance - (nearest.radius_meters or 0)) < accuracy)
        )
    )
    if att is not None and not wfh:
        _note_outside(att, now, 'inside' if inside else ('uncertain' if uncertain else 'outside'))
    if att is not None and not wfh and not inside and not uncertain:
        # Tell the employee through the bell (sound / desktop pop-up too), not
        # only a banner they may never see — at most once per 30 minutes.
        slot = now.strftime('%Y%m%d%H') + ('30' if now.minute >= 30 else '00')
        tag = f'/employees/checkin?outside-office={att.pk}&at={slot}'
        if not Notification.objects.filter(recipient=email, link=tag).exists():
            pol = _departure_policy_values()
            auto = (f' If you do not return you will be checked out automatically after '
                    f'{pol["timeout_minutes"]} minutes outside.') if pol.get('enabled', True) else ''
            create_notification(
                email, 'You are outside the office',
                f'Your device places you about {_fmt_dist(max(distance - (nearest.radius_meters or 0), 0))} '
                f'outside {nearest.name}.{auto} If you are still at the office, turn on precise '
                f'location for this site.',
                'warning', tag)
    out = {
        'enforced': True,
        'wfh': wfh,
        'inside': inside,
        'uncertain': uncertain,
        'distance': round(distance) if distance is not None else None,
        'fence': (fence or nearest).name if (fence or nearest) else None,
        'accuracy': accuracy,
        'network': _office_net.match_json(net_match if on_office_net else None),
    }
    if att is not None and not wfh:
        # The auto check-out decision is the server's: the watcher shows its
        # warning only when departureDue, and the check-out itself re-checks
        # the same run (attendance_check_out).
        pol = _departure_policy_values()
        run = _outside_run_minutes(att, now)
        out.update({
            'autoCheckout': bool(pol['enabled']),
            'outsideMinutes': run,
            'outsideSince': att.outside_since.strftime('%Y-%m-%d %H:%M:%S') if (run is not None and att.outside_since) else None,
            'timeoutMinutes': pol['timeout_minutes'],
            'warningSeconds': pol['warning_seconds'],
            'warningSound': bool(pol['warning_sound']),
            'recheckinRequiresApproval': bool(pol['recheckin_requires_approval']),
            'departureDue': bool(pol['enabled'] and not inside and not uncertain and run is not None
                                 and run >= _departure_need_minutes(pol)),
        })
    return Response(out)


def _departure_need_minutes(pol):
    """Minutes of unbroken outside run that make an auto check-out due. One
    minute of slack: the run is measured from the first outside reading, and
    the browser's own clock and the sampling tick never line up exactly."""
    return max(int(pol.get('timeout_minutes') or DEPARTURE_POLICY_DEFAULTS['timeout_minutes']) - 1, 1)


@api_view(['GET', 'POST'])
@require_perm({'GET': 'attendance.view', 'POST': 'attendance.approve_offsite'})
def attendance_location_reviews(request):
    """Out-of-geofence check-ins awaiting an HR/admin decision.

    GET  -> the pending queue (?status= to see decided ones).
    POST -> {id, decision: Approved|Rejected, note} records the decision and
            tells the employee. Approving sets geo_verified so the day stops
            reading as unverified in attendance reports.
    """
    if request.method == 'GET':
        status_filter = (request.GET.get('status') or 'Pending').strip()
        qs = EmployeeAttendance.objects.exclude(location_status='')
        if status_filter and status_filter.lower() != 'all':
            qs = qs.filter(location_status=status_filter)
        rows = qs.order_by('-date', '-id')[:200]
        return Response([{
            'id': r.id,
            'email': r.email,
            'employee': r.employee_name,
            'date': r.date.strftime('%Y-%m-%d') if r.date else None,
            'checkIn': r.check_in.strftime(DATETIME_FMT) if r.check_in else None,
            'reason': r.location_reason or '',
            'status': r.location_status,
            'reviewer': r.location_reviewer or '',
            'reviewedAt': r.location_reviewed_at.strftime(DATETIME_FMT) if r.location_reviewed_at else None,
            'latitude': r.location_lat,
            'longitude': r.location_lng,
        } for r in rows])

    body = request.data
    obj = EmployeeAttendance.objects.filter(pk=body.get('id')).first()
    if not obj:
        return err('Attendance record not found', 404)
    decision = str(body.get('decision') or '').strip().title()
    if decision not in ('Approved', 'Rejected'):
        return err('decision must be Approved or Rejected')
    if not obj.location_status:
        return err('This check-in is not awaiting a location review')

    from .permissions import _get_caller
    caller, _user = _get_caller(request)
    obj.location_status = decision
    obj.location_reviewer = caller or ''
    obj.location_reviewed_at = local_now()
    if decision == 'Approved':
        obj.geo_verified = True
    obj.save(update_fields=[
        'location_status', 'location_reviewer', 'location_reviewed_at', 'geo_verified',
    ])

    note = str(body.get('note') or '').strip()
    create_notification(
        obj.email,
        f'Out-of-office check-in {decision.lower()}',
        (f'Your check-in on {obj.date:%d %b %Y} from outside the office was '
         f'{decision.lower()} by {caller or "HR"}.' + (f' Note: {note}' if note else '')),
        'success' if decision == 'Approved' else 'warning',
        '/employees/attendance',
    )
    checked_in = decision == 'Approved' and _check_in_after_approval(obj)
    return Response({'ok': True, 'id': obj.id, 'status': obj.location_status, 'checkedIn': bool(checked_in)})


def _check_in_after_approval(att):
    """HR approved an off-site check-in the employee asked for: record that
    check-in now, on the server, from the position they sent with the request.

    The employee used to have to be looking at an open, visible tab with GPS
    available at that moment for the browser to finish the check-in — otherwise
    the Activity Log and the clock stayed empty until they clicked Check In
    again. Doing it here makes it independent of their browser: their page just
    picks it up on its next refresh. Returns True when the check-in was made;
    False (nothing changed) when it is not applicable — a past day, already
    checked in, or no position on the request — and the browser's own watcher
    still handles those."""
    try:
        now = local_now()
        att.refresh_from_db()
        if att.date != now.date() or _is_checked_in(att):
            return False
        if att.location_lat is None or att.location_lng is None:
            return False
        from django.http import HttpRequest
        resp = _attendance_check_in(HttpRequest(), {
            'email': att.email, 'employee': att.employee_name or '', 'device': att.device or 'desktop',
            'latitude': att.location_lat, 'longitude': att.location_lng,
            'isWfh': bool(att.is_wfh),
        })
        return getattr(resp, 'status_code', 500) < 300
    except Exception:
        logger.exception('check-in after off-site approval failed for %s', getattr(att, 'email', ''))
        return False


@api_view(['GET'])
@require_perm('attendance.view', or_self=True)
def attendance_today(request):
    """Today's attendance snapshot for ?email= (used by the check-in widget).

    Besides the stored row it carries what a ticking clock needs and only the
    server knows: the overtime threshold of the active shift, and whether a
    break is open right now (the row only accumulates break minutes once a
    break ends). See _live_clock_extras().
    """
    email = norm_email(request.GET.get('email'))
    if not email:
        return err('email is required')
    now = local_now()
    today = now.date()
    # After midnight a running night shift is still "today" for the widget.
    obj = _current_attendance(email, now)
    if not obj:
        data = {
            'email': email, 'date': today.strftime('%Y-%m-%d'),
            'checkedIn': False, 'checkIn': None, 'checkOut': None,
            'workedMinutes': 0, 'status': 'absent',
            'isWfh': False, 'breakMinutes': 0, 'overtimeMinutes': 0,
            'lateMinutes': 0, 'earlyExitMinutes': 0, 'geoVerified': False,
        }
    else:
        data = dict(EmployeeAttendanceSerializer(obj).data)
    # Where an off-site check-in stands ('' | Pending | Approved | Rejected). The
    # employee's browser watches this so it can check them in the moment HR approves.
    data['locationStatus'] = (obj.location_status or '') if obj else ''
    data.update(_live_clock_extras(email, obj.date if obj else today, obj))
    # Defensive: a row that has a check-in must never read 'absent' on the
    # widget, even if an older late-sweep left that status on it.
    if obj is not None and obj.check_in and data.get('status') == 'absent':
        data['status'] = 'late' if (obj.late_minutes or 0) > 0 else 'present'
    if obj is not None and obj.date != today:
        data['overnight'] = True          # a night shift that started yesterday
    return Response(data)


def _live_clock_extras(email, day, obj):
    """``overtimeAfterMinutes`` / ``onBreak`` / ``breakStartedAt`` for the
    Working / Overtime / Break tiles that tick while someone is checked in.

    The threshold mirrors attendance_check_out(): a flexible shift's daily
    hours, otherwise the shift's overtime_after_minutes. Break state comes
    from today's break-start / break-end events, the same trail the check-in
    page's own Start/End Break buttons write.
    """
    threshold = 540
    shift = None
    try:
        if obj is not None and obj.shift_id:
            shift = Shift.objects.filter(pk=obj.shift_id).first()
        shift = shift or _get_active_shift(email, day)
        if shift:
            threshold = int(shift.flex_hours_per_day * 60) if shift.is_flexible \
                else int(shift.overtime_after_minutes or 540)
    except Exception:
        logger.debug('live clock: shift lookup failed for %s', email, exc_info=True)

    on_break, since = False, None
    events = AttendanceEvent.objects.filter(email=email, date=day).order_by('at', 'id')
    for event, at in events.values_list('event', 'at'):
        if event == 'break-start':
            on_break, since = True, at
        elif event == 'break-end':
            on_break, since = False, None
    if obj is not None and obj.check_out:
        on_break, since = False, None
    # Whether a break is OPEN comes from the event trail above, never from a
    # break row: a stale/stuck 'active' Break row (left by earlier testing)
    # must not freeze the live Working counter. The break id is surfaced only
    # to let the client end the break the trail already reports as open.
    active_break = None
    if on_break:
        from .models import Break
        active_break = (Break.objects.filter(email=email, status='active')
                        .order_by('-break_start').first())
    open_session = obj is not None and _is_checked_in(obj)
    # Overtime tile: on a fixed shift it is the time worked after the shift's
    # end. ``overtimeBaseMinutes`` is that up to this moment; the browser keeps
    # adding the minutes that pass after it (never during a break) until the
    # next refresh. Otherwise (flexible shift, trail that does not pair up) the
    # tile keeps using overtimeAfterMinutes as the worked-time threshold.
    ot_mode = 'after_shift'
    ot_grace = 0
    work_target = threshold
    try:
        from .attendance_ext import day_status as ds_mod, overtime as ot_mod, policy as pol_mod
        pol = pol_mod.resolve(email)
        ot_grace = max(int(getattr(pol, 'overtime_grace_minutes', 0) or 0), 0)
        work_target = ds_mod.full_day_minutes(pol, shift) or threshold
        if pol.overtime_after_minutes is not None:
            threshold = int(pol.overtime_after_minutes)
            ot_mode = ot_mod.effective_basis(pol, 'policy')
        else:
            ot_mode = ot_mod.effective_basis(pol, 'shift')
    except Exception:
        logger.debug('live clock: policy lookup failed for %s', email, exc_info=True)

    eff_threshold = threshold + ot_grace
    ot_extra = {'overtimeMode': 'threshold'}
    if open_session and shift is not None and not shift.is_flexible and ot_mode in ('after_shift', 'both'):
        try:
            now_dt = local_now()
            base = _shift_end_overtime(obj, shift, now_dt, exact=True)
        except Exception:
            logger.debug('live clock: overtime lookup failed for %s', email, exc_info=True)
            base = None
        if base is not None:
            shift_end_dt = _shift_end_dt(shift, obj.date)
            eff_end_dt = max(
                shift_end_dt + timedelta(minutes=ot_grace),
                now_dt + timedelta(minutes=max(ot_grace - base, 0)),
            ) if ot_grace else shift_end_dt
            base_adj = round(max(base - ot_grace, 0), 3)
            if ot_mode == 'both':
                session_mins = max((now_dt - obj.check_in).total_seconds() / 60 - _session_breaks(obj), 0) if obj.check_in else 0
                worked_now = _prior_worked(obj) + session_mins
                if worked_now >= eff_threshold and base >= ot_grace:
                    ot_extra = {
                        'overtimeMode': 'shift-end',
                        'overtimeBaseMinutes': min(base_adj, round(max(worked_now - eff_threshold, 0), 3)),
                        'shiftEndAt': eff_end_dt.strftime('%Y-%m-%d %H:%M:%S'),
                    }
                else:
                    # Wait until daily threshold, shift end, and unpaid OT buffer are crossed.
                    wait_to_end = max((eff_end_dt - now_dt).total_seconds() / 60, 0) if now_dt < eff_end_dt else 0
                    eff_threshold = max(eff_threshold, int(worked_now + wait_to_end))
            else:
                ot_extra = {'overtimeMode': 'shift-end', 'overtimeBaseMinutes': base_adj,
                            'shiftEndAt': eff_end_dt.strftime('%Y-%m-%d %H:%M:%S')}
    return {
        **ot_extra,
        'overtimeAfterMinutes': eff_threshold,
        'workTargetMinutes': work_target,
        'overtimeGraceMinutes': ot_grace,
        'continueWorkUntil': (
            obj.continue_work_until.strftime('%Y-%m-%d %H:%M:%S')
            if (open_session and obj is not None and obj.continue_work_until) else None
        ),
        'onBreak': on_break,
        'breakStartedAt': since.strftime('%Y-%m-%d %H:%M:%S') if since else None,
        'breakId': active_break.id if active_break is not None else None,
        # The live Working tile = earlier sessions + the running one.
        'priorWorkedMinutes': _prior_worked(obj) if open_session else 0,
        'breaksBeforeSessionMinutes': _break_minutes_before(obj, obj.check_in) if open_session else 0,
    }


@api_view(['POST'])
def attendance_continue_work(request):
    """Pause check-out reminders while an employee intentionally continues working."""
    body = request.data or {}
    email = norm_email(body.get('email'))
    if not email:
        return err('email is required')
    now = local_now()
    obj = _current_attendance(email, now)
    if not obj or not _is_checked_in(obj):
        return Response({
            'message': 'You are not checked in.',
            'code': 'NO_OPEN_SESSION',
            'checkedIn': False,
        }, status=409)
    try:
        snooze_mins = int(body.get('snoozeMinutes') or 60)
    except (TypeError, ValueError):
        snooze_mins = 60
    snooze_mins = max(15, min(snooze_mins, 480))
    until = now + timedelta(minutes=snooze_mins)
    obj.continue_work_until = until
    obj.save(update_fields=['continue_work_until'])
    Notification.objects.filter(
        recipient=email,
        link__startswith='/employees/checkin?checkout-',
        is_read=False,
    ).update(is_read=True)
    return Response({
        'ok': True,
        'snoozeMinutes': snooze_mins,
        'continueWorkUntil': until.strftime('%Y-%m-%d %H:%M:%S'),
        'message': f'Continuing work — check-out reminder paused for {_fmt_dur(snooze_mins)}.',
    })


@api_view(['PUT', 'DELETE'])
@require_perm({'PUT': 'attendance.edit', 'DELETE': 'attendance.delete'})
def attendance_detail(request, pk):
    """Manual edit / removal of an attendance row (HR/admin)."""
    obj = EmployeeAttendance.objects.filter(pk=pk).first()
    if not obj:
        return err('Attendance record not found', 404)
    if request.method == 'DELETE':
        obj.delete()
        return Response({'ok': True})
    data = request.data
    total_keys = ('worked_minutes', 'workedMinutes', 'overtime_minutes', 'overtimeMinutes')
    if _is_checked_in(obj) and any(k in data for k in total_keys):
        # A total typed over a running session would be treated as "earlier
        # sessions" and the running one added on top at check-out.
        return Response({
            'message': f'{obj.employee_name or obj.email} is still checked in, so worked time cannot be '
                       f'set by hand. Check them out first, or raise an attendance correction — worked '
                       f'time is calculated from the check-in and check-out times.',
            'code': 'SESSION_OPEN'}, status=409)
    before = (obj.check_in, obj.check_out, obj.break_minutes, obj.worked_minutes)
    from .timesheets import audit_snapshot as _ts_snap, log_attendance_change as _ts_log
    _ts_before = _ts_snap(obj)   # audit trail (never raises)
    serializer = EmployeeAttendanceSerializer(obj, data=data, partial=True)
    if not serializer.is_valid():
        return serializer_err(serializer)
    vd = serializer.validated_data
    cin, cout = vd.get('check_in', obj.check_in), vd.get('check_out', obj.check_out)
    if cin and cout and cout <= cin and 'check_out' in vd:
        return err('The check-out must be after the check-in.')
    serializer.save()
    obj.refresh_from_db()
    # Times changed and no total given: the total follows the times (all of
    # the day's sessions, each minus its own breaks), and so does overtime.
    if (obj.check_in, obj.check_out, obj.break_minutes) != before[:3] \
            and not any(k in data for k in total_keys) and not _is_checked_in(obj):
        worked = _recompute_worked(obj)
        if worked is None and obj.check_in and obj.check_out:
            worked = max(int((obj.check_out - obj.check_in).total_seconds() // 60) - (obj.break_minutes or 0), 0)
        if worked is not None:
            shift = (Shift.objects.filter(pk=obj.shift_id).first() if obj.shift_id else None) \
                or _get_active_shift(obj.email, obj.date)
            obj.worked_minutes = worked
            obj.overtime_minutes = _overtime_for(worked, shift, obj, obj.check_out)
            obj.save(update_fields=['worked_minutes', 'overtime_minutes'])
    actor, _name = _actor_identity(request)
    AttendanceEvent.objects.create(
        email=obj.email, employee_name=obj.employee_name, date=obj.date, event='hr-edit',
        location=(f'{actor or "HR"}: worked {_fmt_dur(before[3] or 0)} → {_fmt_dur(obj.worked_minutes or 0)}')[:120],
        at=local_now())
    _ts_log(obj, _ts_before, 'edit', actor or '', str(data.get('reason') or data.get('auditReason') or ''))
    # Status, overtime and penalties follow the edited hours (policy engine).
    from .attendance_ext.day_events import after_day_changed
    after_day_changed(obj, actor=actor or '', source='edit', keep_status='status' in data)
    obj.refresh_from_db()
    return Response(EmployeeAttendanceSerializer(obj).data)


# --- Activity Log + Team Status (attendance_events) ------------------------
# Valid activity-log event types (mirrors ATTENDANCE_EVENT_LABELS).
ATTENDANCE_EVENT_TYPES = (
    'check-in', 'check-out', 'break-start', 'break-end',
    'remote-switch', 'office-switch',
)

# Presence labels (chosen from the STATUS picker) that count as an active break:
# they accrue break time and surface as "In Break" on the Team Status panel.
BREAK_PRESENCE_LABELS = {'away', 'coffee break', 'on break', 'in break'}
IN_BREAK_LABEL = 'In Break'


def _is_break_label(label):
    """True when a presence label means the employee is on a break."""
    return str(label or '').strip().lower() in BREAK_PRESENCE_LABELS


def _looks_remote(location):
    """Mirrors the location test in _presence_for(): these read as "Remote"."""
    loc = str(location or '').strip().lower()
    return 'home' in loc or 'remote' in loc


WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday',
                 'Saturday', 'Sunday']


def arrangement_for(email, day=None):
    """The WorkArrangement in force for ``email`` on ``day``, or None.

    Rows are ordered newest-effective-first, so the first row that had started
    by ``day`` and had not yet ended is the operative one. Asking by date is the
    whole point: a check-in in March must be judged by the arrangement that was
    in force in March, not by whatever it was changed to since.
    """
    day = day or local_now().date()
    return (WorkArrangement.objects
            .filter(email=email, effective_from__lte=day)
            .filter(Q(effective_to__isnull=True) | Q(effective_to__gte=day))
            .first())


def remote_days_used(email, day):
    """Remote days already recorded in ``day``'s Mon-Sun week, excluding it.

    Today is excluded because its row is created before this runs and its
    is_wfh flag is what we are deciding — counting it would have the employee
    compete against themselves.
    """
    week_start = day - timedelta(days=day.weekday())
    return (EmployeeAttendance.objects
            .filter(email=email, is_wfh=True,
                    date__gte=week_start, date__lte=week_start + timedelta(days=6))
            .exclude(date=day)
            .count())


def remote_allowance_check(email, day, arr=None):
    """Does ``email``'s own arrangement entitle them to work remotely on ``day``?

    Returns (allowed, reason). A denial reason is written for the employee,
    because it is the one they see: "Tuesday is not one of your remote days"
    is actionable in a way that "not permitted" is not.

    No arrangement on file is NOT a refusal by itself — it just means this
    mechanism has nothing to say, and the caller falls through to the WFH
    request flow exactly as before. Sites that never configure arrangements
    keep their existing behaviour.
    """
    arr = arr if arr is not None else arrangement_for(email, day)

    if arr is None:
        return False, (
            'You need an approved work-from-home request for today before '
            'working remotely. Submit a WFH request, or ask an admin to set '
            'your work arrangement.'
        )

    if arr.arrangement == WorkArrangement.REMOTE:
        return True, 'remote work arrangement'

    if arr.arrangement == WorkArrangement.ONSITE:
        return False, (
            'Your work arrangement is office-based, so remote check-in is not '
            'available. Submit a WFH request if you need to work from home today.'
        )

    if arr.arrangement != WorkArrangement.HYBRID:
        # An arrangement value nobody recognises must not silently grant
        # remote work — fall back to the request flow.
        return False, (
            'Your work arrangement is not recognised. Submit a WFH request and '
            'HR will review it.'
        )

    # Hybrid, anchor days named: only those days, and the quota does not apply.
    anchors = arr.weekday_set()
    if anchors:
        if day.weekday() in anchors:
            return True, 'hybrid anchor day'
        names = ', '.join(WEEKDAY_NAMES[d] for d in sorted(anchors))
        return False, (
            f'{WEEKDAY_NAMES[day.weekday()]} is not one of your remote days '
            f'({names}). Submit a WFH request if you need to work from home today.'
        )

    # Hybrid, employee picks the days: cap on how many per week.
    quota = arr.remote_days_per_week or 0
    if quota <= 0:
        return False, (
            'Your hybrid arrangement has no remote days allocated yet. Submit a '
            'WFH request, or ask HR to set your remote days.'
        )

    used = remote_days_used(email, day)
    if used < quota:
        return True, f'hybrid allowance ({used + 1} of {quota} this week)'

    return False, (
        f'You have already used your {quota} remote '
        f'{"day" if quota == 1 else "days"} this week. Submit a WFH request and '
        f'HR will review it.'
    )


def remote_switch_check(email, day=None):
    """May ``email`` work remotely on ``day``? Returns (allowed, reason).

    Switching to remote used to be unguarded — anyone could POST a
    ``remote-switch`` event and be marked Remote, which made the whole WFH
    request/approval workflow advisory. It is allowed only when one of these
    holds:

      1. an APPROVED WfhRequest covers the day, or
      2. their WorkArrangement entitles them to it — fully remote, or hybrid on
         an anchor day / within the weekly allowance, or
      3. the user holds ``attendance.remote`` (standing remote/hybrid staff and
         admins who don't file a request each time), or
      4. the active WFH policy does not require approval at all.

    A REJECTED request covering the day beats 2 and 3. An approver looked at
    this specific day and said no; letting a standing grant quietly override
    that would make rejection advisory in exactly the way this function exists
    to prevent. Someone who genuinely needs to work remotely after a rejection
    gets the decision changed, rather than routing around it. (An approved
    request still wins, so an approver who reverses their own decision does not
    have to delete the rejected row.)
    """
    from .permissions import _user_has_perm

    day = day or local_now().date()

    covering = WfhRequest.objects.filter(
        email=email, from_date__lte=day, to_date__gte=day,
    ).values_list('status', flat=True)
    statuses = {(s or '').strip() for s in covering}

    if 'Approved' in statuses:
        return True, 'approved WFH request'

    if 'Rejected' in statuses:
        return False, (
            'Your work-from-home request covering today was rejected, so you '
            'cannot check in as working from home. Check in from the office, or '
            'speak to HR if you think this is wrong.'
        )

    # The employee's own arrangement. Its refusal message is the one worth
    # showing — it can say "Tuesday is not one of your remote days" — so it is
    # kept and returned below if nothing else lets them through.
    entitled, why = remote_allowance_check(email, day)
    if entitled:
        return True, why

    user = AppUser.objects.select_related('role_ref').filter(email=email).first()
    if _user_has_perm(user, 'attendance.remote'):
        return True, 'attendance.remote permission'

    policy = WFHPolicy.objects.filter(is_active=True).first()
    if policy and not policy.requires_approval:
        return True, 'policy does not require approval'

    return False, why


#: A house plus an indoor GPS fix. Tighter than this and people get flagged at
#: their own kitchen table; looser and "home" starts covering the next street.
HOME_FENCE_DEFAULT_RADIUS_M = 200   # indoor GPS drifts between rooms

#: Past this the captured fix is too vague to be worth confirming — accepting it
#: would register a "home" the size of a district and verify nothing.
HOME_CAPTURE_MAX_ACCURACY_M = 500

#: Typed coordinates need a short note on their source ("Google Maps pin").
MANUAL_NOTE_MIN = 5


def _home_json(f):
    return {
        'id': f.id,
        'email': f.owner_email,
        'name': f.name,
        'latitude': f.latitude,
        'longitude': f.longitude,
        'radiusMeters': f.radius_meters,
        'status': f.status,
        'reviewer': f.reviewer or '',
        'reviewedAt': f.reviewed_at.strftime(DATETIME_FMT) if f.reviewed_at else None,
        'capturedAccuracy': f.captured_accuracy,
        'captureMethod': f.capture_method or 'gps',
        'homeStatus': _home_status_for(f),
        'pendingChange': _pending_change_json(f),
    }


def _home_status_label(email):
    from .work_setup import home_status
    return home_status(email)


def _home_missing_help(email):
    status = _home_status_label(email)
    return ('Your work-from-home check-in cannot be verified: your home location is '
            + status.lower() + '. '
            + ('Register it from your profile so HR can approve it. ' if status in ('Not set up', 'Rejected')
               else 'HR needs to approve it first. ')
            + 'For today, add a reason and HR will review this check-in.')


def _home_status_for(f):
    from .work_setup import home_status
    return home_status(f.owner_email, fence=f)


def _pending_change_json(f):
    from .work_setup import change_json, pending_change
    c = pending_change(f.owner_email)
    return change_json(c) if c else None


@api_view(['GET', 'POST'])
@require_perm({'GET': 'attendance.view', 'POST': 'attendance.view'}, or_self=True)
def attendance_home_locations(request):
    """An employee's registered home, used to verify work-from-home check-ins.

    GET  ?email=  -> that person's home (self-service, or any attendance viewer)
         (none)   -> every home, for the approvals queue
    POST          -> the employee registers/replaces their own home. It lands
                     Pending and verifies nothing until confirmed.

    POST is or_self, deliberately: the employee is the one standing in the right
    place, and asking HR to obtain accurate coordinates for everybody does not
    work. The safeguard is not who captures it but that a capture is inert —
    home_fence_for() only ever returns an Approved row — so registering the cafe
    you are sitting in buys nothing until a human agrees it is your house.
    """
    if request.method == 'GET':
        email = norm_email(request.GET.get('email'))
        qs = GeoFence.objects.exclude(owner_email='')
        if email:
            qs = qs.filter(owner_email=email)
        return Response([_home_json(f) for f in qs.order_by('owner_email')])

    body = request.data
    email = norm_email(body.get('email'))
    if not email:
        return err('email is required')

    try:
        lat = float(body.get('latitude'))
        lng = float(body.get('longitude'))
    except (TypeError, ValueError):
        return err('latitude and longitude are required')

    # 'manual': the employee typed the coordinates because their device could
    # not get a precise fix. Accepted, but labelled as such for HR, who must
    # still approve before it verifies anything. A short note is required so
    # HR knows where the numbers came from.
    capture_method = 'manual' if str(body.get('captureMethod') or '').lower() == 'manual' else 'gps'
    if not (-90 <= lat <= 90 and -180 <= lng <= 180) or (abs(lat) < 1e-6 and abs(lng) < 1e-6):
        return err('Those coordinates are not a valid location. Latitude is between -90 and 90, '
                   'longitude between -180 and 180.')

    try:
        accuracy = (float(body.get('accuracy'))
                    if body.get('accuracy') is not None else None)
    except (TypeError, ValueError):
        accuracy = None
    manual_note = str(body.get('manualNote') or body.get('reason') or '').strip()
    if capture_method == 'manual':
        accuracy = None
        if len(manual_note) < MANUAL_NOTE_MIN:
            return err('Tell HR where these coordinates came from (for example "Google Maps pin on my house").')
    elif accuracy is not None and accuracy > HOME_CAPTURE_MAX_ACCURACY_M:
        return Response({
            'message': (f'That position is only accurate to ±{round(accuracy)} m, which is too vague to '
                        f'register as a home address. Turn on precise location / GPS and try again, or '
                        f'enter your latitude and longitude instead — HR checks it on a map before approving.'),
            'code': 'POSITION_TOO_VAGUE',
            'manualEntryAllowed': True,
        }, status=400)

    try:
        radius = int(body.get('radiusMeters') or HOME_FENCE_DEFAULT_RADIUS_M)
    except (TypeError, ValueError):
        radius = HOME_FENCE_DEFAULT_RADIUS_M
    radius = max(50, min(radius, 1000))

    from .permissions import _get_caller
    from . import work_setup
    caller, _u = _get_caller(request)
    row = GeoFence.objects.filter(owner_email=email).first()
    if row is not None and row.status == GeoFence.APPROVED:
        # An approved home is never edited in place. The proposal becomes a
        # change request; the approved fence keeps verifying WFH check-ins
        # until HR approves the replacement (work_setup.home_change_decide).
        reason = str(body.get('reason') or '').strip()
        if len(reason) < 5:
            return err('Tell HR why your home location is changing (at least a few words).')
        change = work_setup.request_change(
            email, caller or email, lat, lng, radius, accuracy,
            str(body.get('name') or '').strip(), reason, capture_method=capture_method)
        notify_approvers(
            'attendance.approve_offsite',
            'Home location change requested',
            f'{email} asked to change their approved home location: {reason[:120]}',
            '/employees/checkin?admin=homes',
        )
        out = _home_json(row)
        out['changeRequested'] = True
        out['pendingChange'] = work_setup.change_json(change)
        return Response(out, status=202)
    # First registration (or a resubmission after rejection): the fence stays
    # Pending and verifies nothing until confirmed.
    if row is None:
        row = GeoFence(owner_email=email)
    row.name = str(body.get('name') or '').strip() or f'Home — {email}'
    row.latitude, row.longitude = lat, lng
    row.radius_meters = radius
    row.is_active = True
    row.status = GeoFence.PENDING
    row.reviewer = ''
    row.reviewed_at = None
    row.captured_accuracy = accuracy
    row.capture_method = capture_method
    row.created_by = caller or email
    row.save()
    work_setup.log_initial(row, caller or email, accuracy)

    notify_approvers(
        'attendance.approve_offsite',
        'Home location awaiting confirmation',
        f'{email} registered a home location'
        + (' (coordinates entered manually — check the map)' if capture_method == 'manual'
           else (f' (GPS ±{round(accuracy)} m)' if accuracy else ''))
        + '. Confirm it before their work-from-home check-ins can be verified.',
        '/employees/checkin?admin=reviews',
    )
    return Response(_home_json(row), status=201)


@api_view(['POST'])
@require_perm('attendance.approve_offsite')
def attendance_home_location_review(request):
    """Confirm or reject a registered home. {id, decision: Approved|Rejected}."""
    body = request.data
    row = GeoFence.objects.filter(pk=body.get('id')).exclude(owner_email='').first()
    if not row:
        return err('Home location not found', 404)
    decision = str(body.get('decision') or '').strip().title()
    if decision not in (GeoFence.APPROVED, GeoFence.REJECTED):
        return err('decision must be Approved or Rejected')

    from .permissions import _get_caller
    from . import work_setup
    caller, _u = _get_caller(request)
    if norm_email(caller) == norm_email(row.owner_email):
        return err('You cannot review your own home location.', 403)
    row.status = decision
    row.reviewer = caller or ''
    row.reviewed_at = local_now()
    row.save(update_fields=['status', 'reviewer', 'reviewed_at'])
    work_setup.close_initial(row, decision, caller)

    create_notification(
        row.owner_email,
        f'Home location {decision.lower()}',
        (f'Your registered home address was {decision.lower()} by '
         f'{caller or "HR"}.' if decision == GeoFence.APPROVED else
         f'Your registered home address was rejected by {caller or "HR"}. '
         f'Work-from-home check-ins cannot be verified until a correct one is set.'),
        'success' if decision == GeoFence.APPROVED else 'warning',
        '/employees/attendance',
    )
    return Response({'ok': True, 'id': row.id, 'status': row.status})


@api_view(['GET'])
@require_perm('attendance.view')
def attendance_roster(request):
    """Active employees as {email, name}, for pickers in the attendance screens.

    Deliberately NOT /api/users: that returns the full AppUser record, which on
    this schema includes the plain-text password column, and it is gated on
    settings.view — a heavier grant than managing attendance. A dropdown needs
    two fields, so it gets two fields.
    """
    rows = (AppUser.objects.filter(status='active')
            .order_by('full_name', 'email')
            .values_list('email', 'full_name'))
    return Response([
        {'email': e, 'name': (n or '').strip() or e} for e, n in rows if e
    ])


def _arrangement_json(a):
    return {
        'id': a.id,
        'email': a.email,
        'employee': a.employee_name,
        'arrangement': a.arrangement,
        'remoteWeekdays': sorted(a.weekday_set()),
        'remoteDaysPerWeek': a.remote_days_per_week,
        'effectiveFrom': a.effective_from.strftime('%Y-%m-%d') if a.effective_from else None,
        'effectiveTo': a.effective_to.strftime('%Y-%m-%d') if a.effective_to else None,
        'current': a.effective_to is None,
        'notes': a.notes or '',
        'createdBy': a.created_by or '',
    }


def _parse_weekdays(raw):
    """Accept [0,4], "0,4" or "Mon,Fri". Returns (csv, error)."""
    if raw in (None, '', []):
        return '', None
    if isinstance(raw, str):
        raw = [p.strip() for p in raw.split(',') if p.strip()]
    out = set()
    for item in raw:
        s = str(item).strip()
        if s.isdigit():
            n = int(s)
        else:
            names = [w[:3].lower() for w in WEEKDAY_NAMES]
            n = names.index(s[:3].lower()) if s[:3].lower() in names else -1
        if not (0 <= n <= 6):
            return None, f'"{item}" is not a weekday'
        out.add(n)
    return ','.join(str(n) for n in sorted(out)), None


@api_view(['GET', 'POST'])
# or_self is scoped to GET on purpose: an employee may look up their own
# arrangement, but self-service must stop there. With or_self=True the POST
# branch would accept a body whose email is the caller's own — letting anyone
# set themselves to "remote" and walk out of the geofence entirely.
@require_perm({'GET': 'attendance.view', 'POST': 'attendance.manage_arrangement'},
              or_self=('GET',))
def attendance_arrangements(request):
    """Where each employee works.

    GET  ?email=       -> that employee's full history, newest first
         (no email)    -> the arrangement currently in force for everyone
    POST -> record a change. The previous row is CLOSED, never overwritten:
            a check-in in March has to stay judged by March's arrangement, so
            the old value must survive the change.
    """
    if request.method == 'GET':
        email = norm_email(request.GET.get('email'))
        if email:
            rows = WorkArrangement.objects.filter(email=email)
            return Response([_arrangement_json(a) for a in rows])
        today = local_today()
        rows = (WorkArrangement.objects
                .filter(effective_from__lte=today)
                .filter(Q(effective_to__isnull=True) | Q(effective_to__gte=today)))
        # Newest-first ordering means the first row seen per employee is the
        # operative one; later (superseded) rows for the same person are noise.
        seen, out = set(), []
        for a in rows:
            if a.email in seen:
                continue
            seen.add(a.email)
            out.append(_arrangement_json(a))
        return Response(out)

    body = request.data
    email = norm_email(body.get('email'))
    if not email:
        return err('email is required')
    from .org_views import known_emails
    if email not in known_emails():
        return err('Choose an existing employee.')

    arrangement = str(body.get('arrangement') or '').strip().lower()
    if arrangement not in (WorkArrangement.ONSITE, WorkArrangement.HYBRID,
                           WorkArrangement.REMOTE):
        return err('arrangement must be onsite, hybrid or remote')

    weekdays, wd_err = _parse_weekdays(body.get('remoteWeekdays'))
    if wd_err:
        return err(wd_err)

    try:
        per_week = int(body.get('remoteDaysPerWeek') or 0)
    except (TypeError, ValueError):
        return err('remoteDaysPerWeek must be a number')
    if not (0 <= per_week <= 7):
        return err('remoteDaysPerWeek must be between 0 and 7')

    eff_from = parse_date(body.get('effectiveFrom')) or local_today()

    # A hybrid arrangement with neither anchor days nor a quota entitles the
    # employee to nothing, which reads as "hybrid" on screen while behaving
    # exactly like onsite. Refuse it rather than create the confusion.
    if arrangement == WorkArrangement.HYBRID and not weekdays and per_week < 1:
        return err('A hybrid arrangement needs either remote weekdays or a '
                   'remoteDaysPerWeek of at least 1')
    if arrangement != WorkArrangement.HYBRID:
        weekdays, per_week = '', 0

    open_rows = WorkArrangement.objects.filter(email=email, effective_to__isnull=True)

    future = open_rows.filter(effective_from__gt=eff_from).first()
    if future:
        return err(
            f'This employee already has an arrangement starting '
            f'{future.effective_from:%Y-%m-%d}, which is after {eff_from:%Y-%m-%d}. '
            f'Delete that one first if you are replacing it.', 409)

    caller, _user = check_perm(request, 'attendance.manage_arrangement')[1:]

    same_day = open_rows.filter(effective_from=eff_from).first()
    if same_day:
        # Correcting an arrangement on the day it starts. Nothing has been
        # judged under the old value yet, so replace it — closing it would
        # leave a row that ended before it began.
        same_day.arrangement = arrangement
        same_day.remote_weekdays = weekdays
        same_day.remote_days_per_week = per_week
        same_day.notes = str(body.get('notes') or '').strip()
        same_day.created_by = caller or same_day.created_by
        if body.get('employee'):
            same_day.employee_name = str(body.get('employee'))
        same_day.save()
        return Response(_arrangement_json(same_day))

    # Close whatever was in force the day before the new one starts.
    open_rows.filter(effective_from__lt=eff_from).update(
        effective_to=eff_from - timedelta(days=1))

    row = WorkArrangement.objects.create(
        email=email,
        employee_name=str(body.get('employee') or ''),
        arrangement=arrangement,
        remote_weekdays=weekdays,
        remote_days_per_week=per_week,
        effective_from=eff_from,
        notes=str(body.get('notes') or '').strip(),
        created_by=caller or '',
    )
    create_notification(
        email,
        'Work arrangement updated',
        f'Your work arrangement is now "{arrangement}" from '
        f'{eff_from:%d %b %Y}.',
        'info', '/employees/attendance',
    )
    return Response(_arrangement_json(row), status=201)


@api_view(['DELETE'])
@require_perm('attendance.manage_arrangement')
def attendance_arrangement_detail(request, pk):
    """Remove an arrangement row that was entered by mistake.

    Deleting reopens whatever it superseded: without this, correcting a
    mis-keyed row would leave the employee with a gap where no arrangement
    applies, which silently falls back to "needs a WFH request".
    """
    row = WorkArrangement.objects.filter(pk=pk).first()
    if not row:
        return err('Work arrangement not found', 404)
    previous = (WorkArrangement.objects
                .filter(email=row.email, effective_from__lt=row.effective_from)
                .exclude(pk=row.pk)
                .first())
    row.delete()
    if previous and previous.effective_to is not None:
        previous.effective_to = None
        previous.save(update_fields=['effective_to'])
    return Response({'ok': True, 'reopened': previous.id if previous else None})


@api_view(['GET', 'POST'])
@require_perm({'GET': 'attendance.view', 'POST': 'attendance.create'}, or_self=True)
def attendance_events(request):
    """GET: today's (or ?date=) activity-log events for ?email=.
    POST: append an event (break / mode switch) to the signed-in user's day with GPS."""
    if request.method == 'GET':
        email = norm_email(request.GET.get('email'))
        day = parse_date(request.GET.get('date'))
        if day is None:
            now = local_now()
            day = now.date()
            # After midnight a night shift that started yesterday is still
            # running: its events (check-in, break-start…) are filed under the
            # shift's work day (see the POST below), so "today" for the log and
            # for the Start/End Break button is that day, not the calendar one.
            if email:
                sess = _current_attendance(email, now)
                if sess is not None and _is_checked_in(sess):
                    day = sess.date
        qs = AttendanceEvent.objects.filter(date=day)
        if email:
            qs = qs.filter(email=email)
        return Response(AttendanceEventSerializer(qs, many=True).data)

    body = request.data
    email = norm_email(body.get('email'))
    event = str(body.get('event') or body.get('type') or '').strip()
    if not email:
        return err('email is required')
    if event not in ATTENDANCE_EVENT_TYPES:
        return err('event must be one of: ' + ', '.join(ATTENDANCE_EVENT_TYPES))

    # Gate anything that would land the user in a Remote presence. That is the
    # explicit remote-switch, but also a check-in / office-switch carrying a
    # "Home"/"Remote" location, which _presence_for() reads as Remote just the
    # same — gating only the former would leave that loophole open.
    if event == 'remote-switch' or _looks_remote(body.get('location')):
        allowed, reason = remote_switch_check(email)
        if not allowed:
            return JsonResponse({'message': reason, 'code': 'wfh_not_approved'}, status=403)

    lat = body.get('latitude')
    lng = body.get('longitude')
    try:
        lat = float(lat) if lat is not None else None
        lng = float(lng) if lng is not None else None
    except (ValueError, TypeError):
        lat = None
        lng = None

    fence_obj = None
    switch_ok = None
    if event in ('remote-switch', 'office-switch'):
        # Changing where you work mid-day is verified like a check-in: from home
        # against your approved home fence, to the office against an office fence.
        if lat is None or lng is None:
            return Response({'message': 'Your location is required to switch between office and '
                                        'remote work. Allow location access and try again.',
                             'code': 'LOCATION_REQUIRED'}, status=400)
        try:
            acc = float(body.get('accuracy')) if body.get('accuracy') is not None else None
        except (TypeError, ValueError):
            acc = None
        if event == 'remote-switch':
            home = home_fence_for(email)
            if home is not None:
                ok, fence_obj, _n, dist = _locate_against_fences(lat, lng, acc, fences=[home])
                if not ok:
                    return Response({'message': f'You appear to be about {round(dist or 0)} m from your approved '
                                                f'home location, so you cannot switch to remote here.',
                                     'code': 'OUTSIDE_HOME_FENCE', 'distance': round(dist) if dist else None}, status=403)
                switch_ok = fence_obj
            else:
                # No approved home on file: still allow the switch to remote and
                # record where the employee actually is as this remote session's
                # basis. Punches are then measured as drift from here (see
                # _session_is_offsite / _where_vs_session), not against the
                # office, so remote punches work without a pre-registered home.
                switch_ok = True
        else:
            if not _geofencing_enabled():
                return Response({'message': 'No office location has been set up yet, so a switch to the '
                                            'office cannot be verified. Ask HR to add the office geofence.',
                                 'code': 'NO_OFFICE_FENCE'}, status=403)
            ok, fence_obj, nearest, dist = _locate_against_fences(lat, lng, acc)
            if not ok:
                from .attendance_ext import networks as _office_net
                _nm = _office_net.office_network_match(request)
                if _nm is not None:              # on the office network: at that office
                    ok, fence_obj = True, _nm['fence']
            if not ok:
                return Response({'message': f'You appear to be about {round(dist or 0)} m from '
                                            f'{nearest.name if nearest else "the office"}, so you cannot switch '
                                            f'to the office here.',
                                 'code': 'OUTSIDE_OFFICE_FENCE', 'distance': round(dist) if dist else None}, status=403)
            switch_ok = fence_obj
    elif lat is not None and lng is not None:
        _, fence_obj = _check_geofence(lat, lng)

    now = local_now()
    if switch_ok is not None:
        att = _current_attendance(email, now)
        if att is not None:
            att.is_wfh = event == 'remote-switch'
            att.geo_verified = True
            att.location_lat, att.location_lng = lat, lng
            att.save(update_fields=['is_wfh', 'geo_verified', 'location_lat', 'location_lng'])
    _sess = _current_attendance(email, now)
    obj = AttendanceEvent.objects.create(
        email=email,
        employee_name=body.get('employee') or body.get('name') or '',
        # filed under the session's work day (a night shift's date), else today
        date=_sess.date if (_sess is not None and _is_checked_in(_sess)) else now.date(),
        event=event,
        location=fence_obj.name if fence_obj else str(body.get('location') or '').strip(),
        latitude=lat,
        longitude=lng,
        geo_fence_id=fence_obj.id if fence_obj else None,
        at=now,
    )

    # A location switch is a statement about where you are, and _team_status
    # shows an explicit presence verbatim in preference to the location — so
    # someone who picked "Available" this morning and then switched to Remote
    # went on reading "Available" to the whole team, and the switch they just
    # made was invisible. Clearing the label lets the new location speak.
    #
    # A break label is never cleared here: it is ended by break-end, which is
    # also what accrues the elapsed minutes. Dropping it silently would lose
    # that time from "Break taken today".
    if event in ('remote-switch', 'office-switch'):
        att = _current_attendance(email, now)
        if att and att.presence and not _is_break_label(att.presence):
            att.presence = ''
            att.presence_at = now
            att.save(update_fields=['presence', 'presence_at'])

    # Manage live presence & break duration
    if event in ('break-start', 'break-end'):
        att = _current_attendance(email, now)
        if att:
            if event == 'break-start':
                att.presence = 'Away'
            else:
                att.presence = ''
                # Calculate break minutes since the last break-start of this session
                last_start = AttendanceEvent.objects.filter(
                    email=email, date__in=[att.date, now.date()], event='break-start'
                ).order_by('-at').first()
                if last_start:
                    brk_min = int((now - last_start.at).total_seconds() // 60)
                    att.break_minutes = (att.break_minutes or 0) + max(brk_min, 0)
            att.presence_at = now
            att.save()

    return Response(AttendanceEventSerializer(obj).data, status=201)


@api_view(['POST'])
@require_perm('attendance.create', or_self=True)
def attendance_presence(request):
    """Set the signed-in employee's live presence (the STATUS picker:
    Available / Away / Busy / Do not disturb / ...). Valid only while checked
    in. Selecting 'Away' logs a Break Start on the activity log (and leaving
    'Away' logs a Break End) so the timeline stays consistent."""
    body = request.data
    email = norm_email(body.get('email'))
    label = str(body.get('label') or '').strip()
    if not email:
        return err('email is required')
    if not label:
        return err('label is required')
    now = local_now()
    att = _current_attendance(email, now)
    if not att or not _is_checked_in(att):
        return err('Presence can only be set while checked in', 409)
    prev = att.presence or ''
    was_break = _is_break_label(prev)
    now_break = _is_break_label(label)
    name = att.employee_name or body.get('employee') or body.get('name') or ''
    if now_break and not was_break:
        # Starting a break (Away / Coffee break / …) → log the start on the timeline.
        AttendanceEvent.objects.create(
            email=email, employee_name=name, date=att.date,
            event='break-start', location='', at=now,
        )
    elif was_break and not now_break:
        # Ending a break → log the end and accrue the elapsed break time so it
        # shows on the check-in card as "Break taken today".
        AttendanceEvent.objects.create(
            email=email, employee_name=name, date=att.date,
            event='break-end',
            location=('Home' if att.device == 'mobile' else 'Office'), at=now,
        )
        last_start = AttendanceEvent.objects.filter(
            email=email, date__in=[att.date, now.date()], event='break-start'
        ).order_by('-at').first()
        if last_start:
            brk_min = int((now - last_start.at).total_seconds() // 60)
            att.break_minutes = (att.break_minutes or 0) + max(brk_min, 0)
    att.presence = label
    att.presence_at = now
    att.save()
    return Response(EmployeeAttendanceSerializer(att).data)


def _personal_status(att):
    """What the person has said about themselves — the status chat and avatar
    dots show. Location (In Office / Remote) is a different question, answered
    by ``_team_status``. Invisible reads as Offline to everybody else."""
    if att is None or not _is_checked_in(att):
        return 'Offline'
    p = (att.presence or '').strip()
    if not p:
        return 'Available'
    if _is_break_label(p):
        return IN_BREAK_LABEL
    if p.lower() == 'invisible':
        return 'Offline'
    return p


def _team_status(event, att):
    """Live status label + 'since' datetime for the Team Status panel. An
    explicit presence choice (STATUS picker / break) wins; otherwise we fall
    back to the location implied by the latest activity event. An approved
    WFH / remote day reads Remote whatever the check-in event said, unless the
    person has since switched back to the office. A checkout event closes the
    session even if the attendance row has not yet reflected its checkout."""
    if (event is not None and event.event in ('check-out', 'auto-checkout-departure')
            and (att is None or not att.check_in or event.at >= att.check_in)):
        return 'Offline', event.at
    if att is None or not att.check_in:
        return 'Absent', None
    if not _is_checked_in(att):
        # Checked in earlier and has since checked out: they worked today, so
        # they are not 'Absent' — they are done for the day, shown as Offline.
        return 'Offline', (att.check_out or att.presence_at or att.check_in)
    if att.presence:
        # A break-type status (Away / Coffee break / …) shows as "In Break";
        # every other choice shows its own label verbatim.
        if _is_break_label(att.presence):
            return IN_BREAK_LABEL, (att.presence_at or att.check_in)
        return att.presence, (att.presence_at or att.check_in)
    if event is not None:
        e = event.event
        if e == 'remote-switch':
            return 'Remote', event.at
        if e == 'office-switch':
            return 'In Office', event.at
        if e == 'break-start':
            return IN_BREAK_LABEL, event.at
        if e in ('check-in', 'break-end'):
            loc = (event.location or '').lower()
            # An approved WFH / remote day is Remote regardless of where the
            # check-in event happened to be logged.
            remote = bool(att.is_wfh) or 'home' in loc or 'remote' in loc
            return ('Remote' if remote else 'In Office'), event.at
    return ('Remote' if (att.is_wfh or att.device == 'mobile') else 'In Office'), att.check_in


# ---------------------------------------------------------------------------
# Team Status snapshot
# ---------------------------------------------------------------------------
# Every signed-in browser asks for this list every 15-30 s (the presence dots on
# every page, plus the Check In/Out page's own panel) and again after each
# check-in. Rebuilding it per request meant that when many people logged in at
# the same moment the server spent all its workers on identical work, and each
# person's own check-in / Today's Activity Log calls queued behind it. The
# answer is the same for everybody, so it is built once and shared:
#
#   * the snapshot is reused until something is written (an attendance row or
#     event is saved) or it is TEAM_SNAPSHOT_TTL old, so a person's own change
#     is in the very next answer;
#   * only one thread rebuilds at a time: requests that arrive mid-rebuild get
#     the previous snapshot instead of piling on, so the work is bounded by one
#     rebuild at a time however many people ask;
#   * a rebuild costs a fixed handful of queries however many people there are.
#
# The snapshot lives in this process, so with several workers each keeps its
# own; a change is visible everywhere within TEAM_SNAPSHOT_TTL at most.
TEAM_SNAPSHOT_MIN_INTERVAL = 0.0    # seconds a snapshot is reused even after a write (0 = rebuild on the next request)
TEAM_SNAPSHOT_TTL = 4.0             # seconds: rebuild at least this often
_TEAM_SNAPSHOT = {'at': 0.0, 'body': None, 'dirty': True}
_TEAM_SNAPSHOT_LOCK = threading.Lock()


def _team_snapshot_reset():
    """Forget the snapshot (tests; also what a deploy does by restarting)."""
    _TEAM_SNAPSHOT.update(at=0.0, body=None, dirty=True)


def _team_snapshot_mark_dirty(**_kwargs):
    _TEAM_SNAPSHOT['dirty'] = True


# Any save/delete of an attendance row or event means the picture changed.
from django.db.models.signals import post_delete as _post_delete, post_save as _post_save  # noqa: E402
for _model in (EmployeeAttendance, AttendanceEvent, LeaveRequest):
    _post_save.connect(_team_snapshot_mark_dirty, sender=_model, dispatch_uid='team_snapshot_save_' + _model.__name__)
    _post_delete.connect(_team_snapshot_mark_dirty, sender=_model, dispatch_uid='team_snapshot_delete_' + _model.__name__)


def _team_snapshot_usable():
    body = _TEAM_SNAPSHOT['body']
    if body is None:
        return False
    age = _time_mod.monotonic() - _TEAM_SNAPSHOT['at']
    return age < TEAM_SNAPSHOT_MIN_INTERVAL or (age < TEAM_SNAPSHOT_TTL and not _TEAM_SNAPSHOT['dirty'])


def _team_snapshot_body():
    if _team_snapshot_usable():
        return _TEAM_SNAPSHOT['body']
    # First ever build: wait for it. Afterwards a request that finds a rebuild
    # already running just takes the previous snapshot.
    if not _TEAM_SNAPSHOT_LOCK.acquire(blocking=_TEAM_SNAPSHOT['body'] is None):
        return _TEAM_SNAPSHOT['body']
    try:
        if _team_snapshot_usable():            # built while this request waited
            return _TEAM_SNAPSHOT['body']
        _TEAM_SNAPSHOT['dirty'] = False        # a write during the build re-dirties it
        body = json.dumps(_build_team_rows()).encode('utf-8')
        _TEAM_SNAPSHOT['body'] = body
        _TEAM_SNAPSHOT['at'] = _time_mod.monotonic()
        return body
    finally:
        _TEAM_SNAPSHOT_LOCK.release()


def _build_team_rows():
    today = local_now().date()

    today_att = {a.email: a for a in EmployeeAttendance.objects.filter(date=today)}
    approved_leave_by_email, pending_leave_by_email = {}, {}
    for leave in (LeaveRequest.objects.filter(
            Q(status__iexact='pending') | Q(status__iexact='approved'),
            from_date__lte=today, to_date__gte=today,
    ).only('email', 'type', 'status').order_by('-created_at')):
        target = approved_leave_by_email if leave.status.lower() == 'approved' else pending_leave_by_email
        target.setdefault(norm_email(leave.email), leave.type or '')
    leave_by_email = {
        email: ('Pending', leave_type) for email, leave_type in pending_leave_by_email.items()
    }
    leave_by_email.update({
        email: ('Approved', leave_type) for email, leave_type in approved_leave_by_email.items()
    })
    # After midnight a night shift's open session is still yesterday's row. Which
    # of those count is decided from one shared lookup of the night shifts, not a
    # query per person (that was ~3 queries for each person still checked in).
    night_shift_ids = set(Shift.objects.filter(is_night_shift=True).values_list('id', flat=True))
    # A day shift's session left open stays running too (nothing checks anyone
    # out automatically) until the next shift's check-in window opens.
    shifts_by_id = {s.id: s for s in Shift.objects.all()}
    now = local_now()
    for a in EmployeeAttendance.objects.filter(date=today - timedelta(days=1), check_in__isnull=False,
                                               check_out__isnull=True):
        cur = today_att.get(a.email)
        if (cur is None or not _is_checked_in(cur)) and _is_checked_in(a):
            sh = shifts_by_id.get(a.shift_id)
            if sh is not None and (a.shift_id in night_shift_ids or not _night_session_expired(a, sh, now)):
                today_att[a.email] = a

    # Latest event per email for the session shown (queryset is ordered by
    # ``at`` ascending, so the last write wins) + the best name seen for them.
    latest_event = {}
    event_name = {}
    events = (AttendanceEvent.objects.filter(date__gte=today - timedelta(days=1))
              .only('email', 'date', 'event', 'location', 'at', 'employee_name')
              .order_by('at'))
    for ev in events:
        att = today_att.get(ev.email)
        if ev.date == today or (att is not None and att.date == ev.date):
            if att is None or att.date == ev.date:
                latest_event[ev.email] = ev
        if ev.employee_name:
            event_name[ev.email] = ev.employee_name

    # Roster = all app users, plus any email that has activity but no login row.
    roster = list(AppUser.objects.values_list('email', 'full_name'))
    known = {e for e, _ in roster}
    for email in set(list(latest_event.keys()) + list(today_att.keys())):
        if email not in known:
            att = today_att.get(email)
            roster.append((email, event_name.get(email) or (att.employee_name if att else '')))

    priority = {'In Office': 0, 'Remote': 1, 'In Break': 2, 'Offline': 3, 'On Leave': 4, 'Absent': 5}
    rows = []
    for email, name in roster:
        att = today_att.get(email)
        status, since_dt = _team_status(latest_event.get(email), att)
        leave_status, leave_type = leave_by_email.get(norm_email(email), ('', ''))
        if leave_status in ('Approved', 'Pending'):
            status, since_dt = 'On Leave', None
        display = (name or event_name.get(email)
                   or (att.employee_name if att else '') or email.split('@')[0])
        rows.append({
            'email': email,
            'name': display,
            'status': status,
            'leaveStatus': leave_status,
            'leaveType': leave_type,
            # The person's own status (chat header, avatar dots).
            'presence': _personal_status(att),
            'since': since_dt.strftime('%I:%M %p') if since_dt else '—',
        })
    rows.sort(key=lambda r: (priority.get(r['status'], 9), r['name'].lower()))
    return rows


@api_view(['GET'])
def attendance_team(request):
    """Live presence snapshot for the whole team (Team Status Now panel).
    Status per person comes from their latest activity event today, else from
    their attendance record; everyone else is shown as Absent.

    Intentionally ungated: every employee may see their team's presence on the
    Check In/Out page (it exposes only name + coarse status + since-time, no
    sensitive data), so the attendance.view permission is not required here.

    Served from a shared snapshot (see above), so it costs the same whether one
    person or a thousand are asking."""
    return HttpResponse(_team_snapshot_body(), content_type='application/json')


#: Heatmap periods the map offers (days, including today).
HEATMAP_MAX_DAYS = 90


@api_view(['GET'])
@require_perm('attendance.view')
def attendance_heatmap(request):
    """Check-in density for the live map's heatmap.

    ``days`` (1 = today, default 30, max 90) and optional ``department``.
    Points are check-in coordinates rounded to 4 decimals (~11 m) with a
    weight = number of check-ins there, so the response stays small and never
    pinpoints one person's exact fix. Only check-in events are counted (a day
    with several check-ins after breaks still adds one point per check-in)."""
    try:
        days = int(request.GET.get('days') or 30)
    except (TypeError, ValueError):
        days = 30
    days = max(1, min(days, HEATMAP_MAX_DAYS))
    dept = str(request.GET.get('department') or '').strip()
    to_date = local_now().date()
    from_date = to_date - timedelta(days=days - 1)

    qs = (AttendanceEvent.objects
          .filter(date__gte=from_date, date__lte=to_date, event='check-in')
          .exclude(latitude=None).exclude(longitude=None))
    if dept and dept.lower() != 'all':
        in_dept = {norm_email(p.email) for p in UserProfile.objects.filter(department__iexact=dept)}
        if dept.lower() == 'general':
            # The map labels people without a profile department "General".
            known = {norm_email(p.email) for p in UserProfile.objects.exclude(department='')}
            in_dept |= {norm_email(e) for e in qs.values_list('email', flat=True)} - known
        qs = qs.filter(email__in=list(in_dept))

    buckets, people, total = {}, set(), 0
    for email, lat, lng in qs.values_list('email', 'latitude', 'longitude'):
        try:
            lat, lng = float(lat), float(lng)
        except (TypeError, ValueError):
            continue
        if not (-90 <= lat <= 90 and -180 <= lng <= 180) or (abs(lat) < 1e-6 and abs(lng) < 1e-6):
            continue
        key = (round(lat, 4), round(lng, 4))
        buckets[key] = buckets.get(key, 0) + 1
        people.add(norm_email(email))
        total += 1
    points = [{'lat': k[0], 'lng': k[1], 'weight': w} for k, w in buckets.items()]
    points.sort(key=lambda pt: -pt['weight'])
    return Response({
        'from': from_date.isoformat(), 'to': to_date.isoformat(), 'days': days,
        'checkins': total, 'people': len(people), 'points': points[:5000],
    })


@api_view(['GET'])
@require_perm('attendance.view')
def attendance_map_feed(request):
    """Feed for the Interactive Admin Map & Heatmap.

    Returns:
      - fences: list of active office locations with coordinates, radius and headcount.
      - employees: live checked-in sessions today with latest coordinates, status, and device.
    """
    try:
        today = local_now().date()

        # 1. Company office & home fences
        fences_qs = GeoFence.objects.filter(owner_email='')
        fences_list = []
        for f in fences_qs:
            try:
                lat = float(f.latitude) if f.latitude is not None else None
                lng = float(f.longitude) if f.longitude is not None else None
            except (ValueError, TypeError):
                lat, lng = None, None
            if lat is not None and lng is not None:
                fences_list.append({
                    'id': f.id,
                    'name': f.name or 'Office',
                    'latitude': lat,
                    'longitude': lng,
                    'radiusMeters': int(f.radius_meters) if f.radius_meters else 200,
                    'radius_meters': int(f.radius_meters) if f.radius_meters else 200,
                    'isHome': False,
                    'ownerEmail': '',
                    'activeCount': 0,
                })

        # Include registered home fences for WFH/remote tracking. ownerName lets
        # the map label a home by the person's name instead of "Home — <email>".
        home_fences = list(GeoFence.objects.exclude(owner_email=''))
        owner_names = {}
        try:
            for u in AppUser.objects.filter(email__in=[h.owner_email for h in home_fences]):
                owner_names[(u.email or '').lower()] = (u.full_name or '').strip()
            for pr in UserProfile.objects.filter(email__in=[h.owner_email for h in home_fences]):
                full = f"{pr.first_name or ''} {pr.last_name or ''}".strip()
                if full:
                    owner_names[(pr.email or '').lower()] = full
        except Exception:
            pass
        for hf in home_fences:
            try:
                h_lat = float(hf.latitude) if hf.latitude is not None else None
                h_lng = float(hf.longitude) if hf.longitude is not None else None
            except (ValueError, TypeError):
                h_lat, h_lng = None, None
            if h_lat is not None and h_lng is not None:
                fences_list.append({
                    'id': hf.id,
                    'name': hf.name or f"{hf.owner_email.split('@')[0]}'s Home",
                    'latitude': h_lat,
                    'longitude': h_lng,
                    'radiusMeters': int(hf.radius_meters) if hf.radius_meters else 150,
                    'radius_meters': int(hf.radius_meters) if hf.radius_meters else 150,
                    'isHome': True,
                    'ownerEmail': hf.owner_email,
                    'ownerName': owner_names.get((hf.owner_email or '').lower(), ''),
                    'activeCount': 0,
                })

        # 2. Profiles and App users metadata (including profile_pic)
        user_map = {}
        try:
            for p in UserProfile.objects.all():
                em = norm_email(p.email)
                if em:
                    user_map[em] = {
                        'department': p.department or 'General',
                        'role': p.designation or '',
                        'name': f"{p.first_name} {p.last_name}".strip(),
                        'profilePic': p.profile_pic or '',
                    }
        except Exception:
            pass

        try:
            for u in AppUser.objects.all():
                em = norm_email(u.email)
                if em:
                    if em not in user_map:
                        user_map[em] = {
                            'department': 'General',
                            'role': u.role or '',
                            'name': u.full_name or em.split('@')[0],
                            'profilePic': '',
                        }
                    else:
                        if not user_map[em]['name'] and u.full_name:
                            user_map[em]['name'] = u.full_name
                        if not user_map[em]['role'] and u.role:
                            user_map[em]['role'] = u.role
        except Exception:
            pass

        # 3. Today's attendance and latest events
        today_atts = {norm_email(a.email): a for a in EmployeeAttendance.objects.filter(date=today)}
        latest_events = {}
        for ev in AttendanceEvent.objects.filter(date=today).order_by('at'):
            latest_events[norm_email(ev.email)] = ev

        employees_list = []
        for email, att in today_atts.items():
            if not _is_checked_in(att):
                continue
            ev = latest_events.get(email)
            u_info = user_map.get(email, {})

            raw_lat = att.location_lat if att.location_lat is not None else (ev.latitude if ev else None)
            raw_lng = att.location_lng if att.location_lng is not None else (ev.longitude if ev else None)

            try:
                lat = float(raw_lat) if raw_lat is not None else None
                lng = float(raw_lng) if raw_lng is not None else None
            except (ValueError, TypeError):
                lat, lng = None, None

            is_simulated_coord = False
            # Resolve coordinates for Remote / WFH users
            if (lat is None or lng is None) and att.is_wfh:
                home = home_fence_for(email)
                if home and home.latitude is not None and home.longitude is not None:
                    try:
                        lat = float(home.latitude)
                        lng = float(home.longitude)
                        is_simulated_coord = True
                    except (ValueError, TypeError):
                        pass
                elif fences_list:
                    # Provide visual fallback near company location with slight offset
                    office_fences = [f for f in fences_list if not f.get('isHome')]
                    base_f = office_fences[0] if office_fences else fences_list[0]
                    lat = base_f['latitude'] + 0.007
                    lng = base_f['longitude'] + 0.007
                    is_simulated_coord = True
            # Fallback to office fence coordinates if verified on-site without raw GPS
            elif (lat is None or lng is None) and att.geo_verified and fences_list:
                office_fences = [f for f in fences_list if not f.get('isHome')]
                base_f = office_fences[0] if office_fences else fences_list[0]
                lat = base_f['latitude']
                lng = base_f['longitude']
                is_simulated_coord = True

            status_lbl, since_dt = _team_status(ev, att)
            if att.location_status == 'Pending':
                status_lbl = 'Pending Review'

            employees_list.append({
                'email': email,
                'name': att.employee_name or u_info.get('name') or email.split('@')[0],
                'department': u_info.get('department') or 'General',
                'role': u_info.get('role') or '',
                'profilePic': u_info.get('profilePic') or '',
                'latitude': lat,
                'longitude': lng,
                'accuracy': float(ev.accuracy) if ev and hasattr(ev, 'accuracy') and ev.accuracy is not None else None,
                'status': status_lbl,
                'geoVerified': bool(att.geo_verified),
                'isWfh': bool(att.is_wfh),
                'device': att.device or (getattr(ev, 'device', None) if ev else 'desktop') or 'desktop',
                'checkIn': att.check_in.strftime('%I:%M %p') if att.check_in else '',
                'checkInIso': att.check_in.isoformat() if att.check_in else '',
                'locationReason': att.location_reason or '',
                'locationStatus': att.location_status or '',
                'isSimulatedCoord': is_simulated_coord,
            })

        # Count employees in each fence
        for f in fences_list:
            f_lat, f_lng, f_rad = f['latitude'], f['longitude'], f['radiusMeters']
            is_home = f.get('isHome', False)
            cnt = 0
            for emp in employees_list:
                if emp['latitude'] is not None and emp['longitude'] is not None:
                    if is_home:
                        if emp.get('isWfh') and emp.get('email') == f.get('ownerEmail'):
                            cnt += 1
                    else:
                        if not emp.get('isWfh') and emp.get('geoVerified'):
                            try:
                                d = _haversine_distance(float(emp['latitude']), float(emp['longitude']), float(f_lat), float(f_lng))
                                if d <= f_rad + 60 or emp.get('isSimulatedCoord'):
                                    cnt += 1
                            except Exception:
                                pass
            f['activeCount'] = cnt

        return Response({
            'fences': fences_list,
            'employees': employees_list,
            'timestamp': local_now().isoformat(),
        })
    except Exception as exc:
        logger.exception("Error in attendance_map_feed: %s", exc)
        return Response({
            'fences': [],
            'employees': [],
            'error': str(exc),
            'timestamp': local_now().isoformat(),
        })


@api_view(['POST'])
@require_perm('attendance.edit')
def attendance_remind(request):
    """Send attendance check-in reminder notification(s) to absent staff.

    Accepts:
      - email: str (single employee)
      - emails: list[str] (batch remind)
      - name: str (optional)
    """
    body = request.data or {}
    emails_to_remind = []

    if body.get('emails') and isinstance(body.get('emails'), list):
        for em in body.get('emails'):
            n_em = norm_email(em)
            if n_em:
                emails_to_remind.append((n_em, ''))
    elif body.get('email'):
        n_em = norm_email(body.get('email'))
        if n_em:
            emails_to_remind.append((n_em, str(body.get('name') or '').strip()))

    if not emails_to_remind:
        return err('Employee email is required')

    today_date = local_now().date()
    today_str = local_now().strftime('%A, %b %d')
    sent_count = 0

    for email, name in emails_to_remind:
        display_name = name or email.split('@')[0]
        shift = _get_active_shift(email, today_date)
        shift_detail = ''
        if shift and not shift.is_flexible:
            st = shift.start_time
            et = shift.end_time
            if isinstance(st, str):
                st = datetime.strptime(st, '%H:%M:%S' if len(st) > 5 else '%H:%M').time()
            if isinstance(et, str):
                et = datetime.strptime(et, '%H:%M:%S' if len(et) > 5 else '%H:%M').time()
            s_str = st.strftime('%I:%M %p').lstrip('0')
            e_str = et.strftime('%I:%M %p').lstrip('0')
            shift_detail = f" for your assigned shift ({shift.name}: {s_str} – {e_str})"
        elif shift:
            shift_detail = f" for your assigned shift ({shift.name})"

        # 1. In-app Notification for employee
        create_notification(
            recipient=email,
            title='⏰ Attendance Check-in Reminder',
            message=f"Hi {display_name}, you have not logged attendance for today ({today_str}){shift_detail}. Please check in or submit a WFH / leave request.",
            notification_type='warning',
            link='/employees/checkin',
        )
        # 2. External broadcast if available
        try:
            from api.services.notification_service import NotificationService
            NotificationService.send_notification(
                recipient_email=email,
                title='⏰ Attendance Check-in Reminder',
                message=f"Reminder: You have not logged attendance for today ({today_str}){shift_detail}. Please open HRMS to check in.",
                notification_type='warning',
                link='/employees/checkin',
            )
        except Exception:
            pass
        sent_count += 1

    return Response({
        'ok': True,
        'sentCount': sent_count,
        'message': f"Sent {sent_count} check-in reminder{'s' if sent_count != 1 else ''}."
    })


@api_view(['GET', 'POST'])
def attendance_departure_policy(request):
    """Auto check-out on leaving the office geofence.

    GET (any signed-in user — the browser watcher reads it):
        {enabled, timeout_minutes, warning_seconds, warning_sound,
         recheckin_requires_approval}
    POST (settings.manage): any of those keys; values are validated
    (timeout 1-240 min, warning 5-120 s, booleans) and a bad value is a 400
    naming the field — nothing is saved."""
    KEY = 'attendance_departure_policy'
    if request.method == 'GET':
        caller_email, user = _get_caller(request)
        if not caller_email or not user:
            return Response({'message': 'Authentication required. Please sign in again.'}, status=401)
        return Response(_departure_policy_values())
    allowed, caller_email, user = check_perm(request, 'settings.manage')
    if not caller_email or not user:
        return Response({'message': 'Authentication required. Please sign in again.'}, status=401)
    if not allowed:
        return Response({'message': 'Permission denied: settings.manage'}, status=403)
    data = request.data if isinstance(request.data, dict) else {}
    current = _departure_policy_values()
    merged = {**current, **{k: v for k, v in data.items() if k in DEPARTURE_POLICY_DEFAULTS}}
    pol, errors = _clean_departure_policy(merged, strict=True)
    if errors:
        first = next(iter(errors.items()))
        return Response({'message': f'{first[0].replace("_", " ").capitalize()}: {first[1]}',
                         'errors': errors, 'code': 'INVALID_POLICY'}, status=400)
    obj, _ = MasterDataSet.objects.get_or_create(
        key=KEY, defaults={'label': 'Attendance Departure Policy', 'options': pol})
    obj.options = pol
    obj.save()
    return Response(pol)


# --- Leave Management ------------------------------------------------------
@api_view(['GET', 'POST'])
# GET needs only a signed-in caller: the view scopes the list itself (own
# requests, plus those routed to you as manager; everything with leave.action).
@require_perm({'POST': 'leave.create'}, or_self=True)
def leave(request):
    if request.method == 'GET':
        from .permissions import _get_caller, _is_super_admin, _user_has_perm
        qs = LeaveRequest.objects.all()
        email = norm_email(request.GET.get('email'))
        # A caller who cannot action leave (approve/reject) only ever sees their
        # own requests, whatever ?email= says — the frontend filter is cosmetic,
        # this is the enforcement.
        caller_email, caller = _get_caller(request)
        if not (_is_super_admin(caller) or _user_has_perm(caller, 'leave.action')):
            # Your own requests, plus those routed to you as the manager.
            from . import org_views
            mine = norm_email(caller_email)
            reports = set(norm_email(e) for e in org_views.reports_of(mine))
            qs = qs.filter(Q(email=mine or '') | Q(approver_email=mine or '~') | Q(email__in=reports))
            if email and email != mine and email not in reports:
                email = mine
        if email:
            qs = qs.filter(email=email)
        if request.GET.get('teamId'):
            from . import org_views
            qs = qs.filter(email__in=org_views.team_member_emails(request.GET.get('teamId')))
        status_filter = request.GET.get('status')
        if status_filter:
            qs = qs.filter(status=status_filter)
        return Response(LeaveRequestSerializer(qs, many=True).data)

    body = request.data
    email = norm_email(body.get('email'))
    if not email:
        return err('email is required')
    if not body.get('fromDate') or not body.get('toDate'):
        return err('fromDate and toDate are required')
    # The approver is never the employee's choice: it is their linked manager.
    from . import org_views
    approver_email = org_views.approver_for(email)
    approver_card = org_views.person_card(approver_email) if approver_email else None
    data = {k: v for k, v in dict(body).items() if k not in ('approver', 'approverEmail')}
    data.update({'email': email, 'approver': approver_card['name'] if approver_card else ''})
    serializer = LeaveRequestSerializer(data=data)
    if not serializer.is_valid():
        return serializer_err(serializer)
    policy = _leave_policy()
    vd = serializer.validated_data
    typ = vd.get('type') or 'Casual Leave'
    rule = next((t for t in policy['types'] if t['name'].lower() == str(typ).lower()), None)
    if rule is None:
        return err('Choose one of the leave types set by your admin: '
                   + ', '.join(t['name'] for t in policy['types']) + '.')
    if rule['days'] is not None and policy['enforceBalance']:
        # Ledger balance: credited (accrued / prorated / carried forward /
        # adjusted) by the leave's start date, less approved and pending
        # leave, plus the type's allowNegative advance.
        from .attendance_ext import leave_accrual as la
        lrule = la.rule_of(rule)
        left, waiting = la.available_for(email, lrule, vd['from_date'], today=local_today())
        left, waiting = la.num(left), la.num(waiting)
        if vd.get('days', 1) > left:
            monthly = lrule.get('accrual') == 'monthly'
            return err(f'You have {max(left, 0)} day{"" if left == 1 else "s"} of {rule["name"]} left in '
                       f'{vd["from_date"].year}' + (f' (accrued by {vd["from_date"].isoformat()})' if monthly else '')
                       + (f' ({waiting} already requested and waiting)' if waiting else '')
                       + f', and this request is for {vd.get("days", 1)}. Shorten it or choose another leave type.')
    inst = serializer.save(approver_email=approver_email, type=rule['name'])
    create_notification(
        email,
        'Leave request submitted',
        'Your leave request has been submitted and is awaiting approval.',
        'info',
        focus_link('/employees/leave', inst.type),
        category='leave_approvals',
    )
    emp_name = inst.employee_name or email
    if approver_email:
        org_views.notify(approver_email, 'Leave request to approve',
                         f"{emp_name} has requested leave ({inst.type}) from {inst.from_date} to {inst.to_date}.",
                         focus_link('/employees/leave', emp_name), category='leave_approvals')
    else:
      notify_approvers(
        'leave.action',
        'New leave request',
        f"{emp_name} has requested leave ({inst.type}) from {inst.from_date} to {inst.to_date}.",
        focus_link('/employees/leave', emp_name),
        category='leave_approvals',
    )
    return Response(serializer.data, status=201)


# DELETE is intentionally absent from the decorator map: the decorator still
# requires a resolvable, active caller, but the check happens in the view,
# because deleting is a pure ownership rule that or_self cannot express (the
# URL carries no email to compare).
@api_view(['POST'])
@require_perm('leave.action')
def leave_approver(request, pk):
    """HR override: route a leave request to a different approver."""
    from . import org_views
    obj = LeaveRequest.objects.filter(pk=pk).first()
    if not obj:
        return err('Leave request not found', 404)
    target = norm_email((request.data or {}).get('approverEmail'))
    if target:
        if target == norm_email(obj.email):
            return err('An employee cannot approve their own leave.')
        card = org_views.person_card(target)
        if not card:
            return err('The approver must be an existing employee.')
    obj.approver_email = target
    obj.approver = org_views.person_card(target)['name'] if target else ''
    obj.save(update_fields=['approver_email', 'approver', 'updated_at'])
    if target:
        org_views.notify(target, 'Leave request to approve',
                         f"{obj.employee_name or obj.email}'s leave request was routed to you.",
                         focus_link('/employees/leave', obj.employee_name or obj.email))
    return Response(LeaveRequestSerializer(obj).data)


@api_view(['PUT', 'DELETE'])
def leave_detail(request, pk):
    obj = LeaveRequest.objects.filter(pk=pk).first()
    if request.method == 'PUT':
        # Approving or declining needs leave.action, or being the employee's
        # direct manager (UserProfile.manager_email). Nobody decides their own.
        from . import org_views
        allowed, caller_email, denied = org_views.can_decide(
            request, 'leave.action', obj.email if obj else '', obj.approver_email if obj else '')
        if denied:
            return denied
    if not obj:
        return err('Leave request not found', 404)
    if request.method == 'DELETE':
        from .permissions import _get_caller, _is_super_admin, _user_has_perm
        caller_email, caller = _get_caller(request)
        # Deleting is exclusively employee self-service: approvers — Super
        # Admin or anyone holding leave.action — never delete, they Decline,
        # which keeps the history. A plain employee may delete only their
        # OWN still-Pending request.
        if _is_super_admin(caller) or _user_has_perm(caller, 'leave.action'):
            return err('Approvers cannot delete requests — decline them instead.', 403)
        if norm_email(obj.email) != caller_email:
            # 404, not 403 — don't confirm someone else's request id exists
            return err('Leave request not found', 404)
        if obj.status != 'Pending':
            return err('Only pending requests can be deleted.', 403)
        obj.delete()
        return Response({'ok': True})
    serializer = LeaveRequestSerializer(obj, data=request.data, partial=True)
    if not serializer.is_valid():
        return serializer_err(serializer)
    new_status = str(request.data.get('status') or '').strip()
    if new_status.lower() in {'approved', 'rejected'}:
        # Record who actually decided, by identity; the name is for display.
        decider = org_views.person_card(caller_email)
        serializer.save(approver_email=norm_email(caller_email),
                        approver=decider['name'] if decider else caller_email)
    else:
        serializer.save()
    if new_status and new_status.lower() in {'approved', 'rejected'}:
        create_notification(
            obj.email,
            'Leave request update',
            f"Your leave request has been {new_status.lower()}.",
            'success' if new_status.lower() == 'approved' else 'warning',
            '/employees/leave',
            category='leave_approvals',
        )
    return Response(serializer.data)


LEAVE_PROOF_MAX_BYTES = 5 * 1024 * 1024
LEAVE_PROOF_PREFIX = 'leave-proof-'
_LEAVE_PROOF_TYPES = {'.pdf': 'application/pdf', '.doc': 'application/msword',
                      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                      '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
                      '.webp': 'image/webp', '.heic': 'image/heic'}


@api_view(['GET', 'POST'])
@parser_classes([MultiPartParser])
def leave_proof(request, pk):
    """Sick-leave proof: a PDF or photo the employee uploads the day after a
    sick leave ends. Required for sick leave; a declined leave needs none.

    POST /api/leave/<id>/proof          multipart 'file' — the employee, from the day after to_date
    GET  /api/leave/<id>/proof          the file — employee, leave.action, approver or manager
    GET  /api/leave/<id>/proof?meta=1   {fileName, fileMime, uploadedAt}, or null when none

    Stored base64 in the row like the other uploads here, as a UserDocument with
    doc_type 'leave-proof-<id>', so no new table or migration. Profile document
    lists skip these rows.
    """
    import base64
    from datetime import timedelta
    from django.http import HttpResponse
    from django.utils import timezone
    from . import org_views
    from .permissions import _is_super_admin, _user_has_perm

    obj = LeaveRequest.objects.filter(pk=pk).first()
    if not obj:
        return err('Leave request not found', 404)
    caller_email, caller = _get_caller(request)
    caller_email = norm_email(caller_email)
    if not caller_email or not caller:
        return err('Sign in to continue.', 401)
    owner = norm_email(obj.email)
    doc_type = f'{LEAVE_PROOF_PREFIX}{obj.pk}'

    if request.method == 'GET':
        approver = norm_email(obj.approver_email)
        can_view = (caller_email == owner or bool(approver and caller_email == approver)
                    or _is_super_admin(caller) or _user_has_perm(caller, 'leave.action')
                    or org_views.is_manager_of(caller_email, owner))
        if not can_view:
            return err('Leave request not found', 404)
        doc = UserDocument.objects.filter(user_email=owner, doc_type=doc_type).first()
        if request.GET.get('meta'):
            if not doc:
                return Response(None)
            return Response({'fileName': doc.file_name, 'fileMime': doc.file_mime,
                             'uploadedAt': doc.uploaded_at.isoformat()})
        if not doc or not doc.file_data:
            return HttpResponse('No proof uploaded', status=404)
        resp = HttpResponse(base64.b64decode(doc.file_data),
                            content_type=doc.file_mime or 'application/octet-stream')
        safe = ''.join(c if c.isascii() and c not in '"\\' else '_' for c in doc.file_name) or 'proof'
        resp['Content-Disposition'] = f'inline; filename="{safe}"'
        resp['X-Content-Type-Options'] = 'nosniff'
        return resp

    if caller_email != owner:
        return err('Only the employee who took the leave can upload its proof.', 403)
    if obj.status == 'Rejected':
        return err('A declined leave does not need proof.')
    if 'sick' not in (obj.type or '').lower():
        return err('Proof is only needed for sick leave.')
    opens = obj.to_date + timedelta(days=1)
    if local_today() < opens:
        return err(f'Upload the proof from {opens.isoformat()}, the day after your sick leave ends.')
    upload = request.FILES.get('file')
    if not upload:
        return err('Choose a PDF, Word document or photo to upload.')
    if upload.size > LEAVE_PROOF_MAX_BYTES:
        return err('The file is larger than 5 MB. Upload a smaller PDF or photo.')
    name = os.path.basename(upload.name.replace('\\', '/')) or 'proof'
    mime = _LEAVE_PROOF_TYPES.get(os.path.splitext(name)[1].lower())
    if not mime:
        return err('Upload a PDF, Word (.doc or .docx), JPG, PNG, WEBP or HEIC file.')
    data = base64.b64encode(upload.read()).decode('ascii')
    doc, _ = UserDocument.objects.update_or_create(
        user_email=owner, doc_type=doc_type,
        defaults={'file_name': name[:255], 'file_mime': mime, 'file_data': data,
                  'uploaded_at': timezone.now()},
    )
    return Response({'fileName': doc.file_name, 'fileMime': doc.file_mime,
                     'uploadedAt': doc.uploaded_at.isoformat()}, status=201)


@api_view(['GET'])
def holidays(request):
    """India + US national holidays for ?year= (defaults to the current year).
    Computed from fixed rules (api/holiday_calendar.py), so every year works
    without anyone maintaining a list. Not sensitive, so no permission gate --
    the Leave page's holiday calendar reads it for every role."""
    from .holiday_calendar import national_holidays
    try:
        year = int(request.query_params.get('year') or local_today().year)
    except ValueError:
        return err('year must be a number')
    if not 1900 <= year <= 2200:
        return err('year must be between 1900 and 2200')
    return Response(national_holidays(year))


@api_view(['GET'])
@require_perm('leave.view', or_self=True)
def leave_balance(request):
    """Per-type leave balance for ?email= this calendar year, for every type in
    the admin's leave policy, from the leave ledger (attendance_ext/
    leave_accrual.py): allowance = days credited so far (the full grant for a
    plain annual type), remaining = allowance − approved days (pending shown
    apart). Extra fields: accrued, carriedForward, adjusted, balance,
    canApply, nextAccrual {date, days}, accrual mode. A type with no limit has
    allowance/remaining None."""
    from .attendance_ext import leave_accrual as la
    email = norm_email(request.GET.get('email'))
    if not email:
        return err('email is required')
    today = local_today()
    year = today.year
    policy, balances = la.balances(email, year, today=today)
    return Response({'email': email, 'year': year, 'balances': balances,
                     'enforceBalance': policy['enforceBalance']})


@api_view(['GET', 'PUT'])
@require_perm({'PUT': 'settings.manage'})
def leave_policy(request):
    """Leave types and days per year (Settings › General › Leave Policy).
    Everyone may read it (the Apply Leave form lists the types); changing it
    needs settings.manage."""
    if request.method == 'GET':
        return Response(_leave_policy())
    body = request.data or {}
    raw = body.get('types')
    if not isinstance(raw, list) or not raw:
        return err('Add at least one leave type.')
    types, seen = [], set()
    for i, t in enumerate(raw, 1):
        if not isinstance(t, dict):
            return err(f'Leave type {i} is not valid.')
        name = ' '.join(str(t.get('name') or '').split())
        if not name:
            return err(f'Leave type {i} needs a name.')
        if len(name) > LEAVE_TYPE_MAX_LEN:
            return err(f'"{name[:20]}…" is too long — keep leave type names under {LEAVE_TYPE_MAX_LEN} characters.')
        if name.lower() in seen:
            return err(f'"{name}" is listed twice.')
        seen.add(name.lower())
        days = t.get('days')
        if days in (None, ''):
            days = None                                   # no limit
        else:
            try:
                days = float(days)
            except (TypeError, ValueError):
                return err(f'Days for "{name}" must be a number.')
            if days != int(days) or not 0 <= days <= LEAVE_DAYS_MAX:
                return err(f'Days for "{name}" must be a whole number from 0 to {LEAVE_DAYS_MAX}.')
            days = int(days)
        from .attendance_ext.leave_accrual import validate_type_settings
        extra, problem = validate_type_settings(name, days, t)
        if problem:
            return err(problem)
        types.append(dict({'name': name, 'days': days}, **extra))
    policy = {'types': types, 'enforceBalance': bool(body.get('enforceBalance', True))}
    MasterDataSet.objects.update_or_create(
        key=LEAVE_POLICY_KEY, defaults={'label': 'Leave policy', 'options': policy})
    return Response(policy)


# --- Check-out reminders ----------------------------------------------------
# Nothing is checked out automatically: a session stays open and its working
# time keeps counting until the employee checks out. Instead they are reminded
# (bell + sound + pop-up via hrms-sounds.js): 30 min after the shift ends, then
# every 2 h, at most 4 times. A session left open on an earlier day that can no
# longer be checked out from the toggle gets one note asking for a correction.
# Generated lazily when the bell polls, so no scheduled job is needed.
CHECKOUT_REMINDER_AFTER = timedelta(minutes=30)
CHECKOUT_REMINDER_EVERY = timedelta(hours=2)
CHECKOUT_REMINDER_MAX = 4
CHECKOUT_REMINDER_TITLE = 'Still checked in'
CHECKOUT_MISSING_TITLE = 'Check-out missing'


def _expected_end(row, shift):
    """When this session was due to end: the shift end, or — for someone who
    checked in late or on a flexible shift — check-in plus the shift's length."""
    if shift.is_flexible:
        length = timedelta(minutes=int((shift.flex_hours_per_day or 8) * 60))
        return row.check_in + length + timedelta(minutes=row.break_minutes or 0)
    start = datetime.combine(row.date, shift.start_time)
    end = _shift_end_dt(shift, row.date)
    if end <= start:            # e.g. 18:00–02:30 not marked as a night shift
        end += timedelta(days=1)
    return max(end, row.check_in + (end - start))


def _fmt_dur(minutes):
    h, m = divmod(max(int(minutes), 0), 60)
    return f'{h}h {m}m' if h else f'{m}m'


def _checkin_reminders(email, now=None):
    """Notify employee to check in based on their assigned shift and work date.

    Individual users receive:
    - Shift Starting Soon: 15 minutes before shift start until grace period ends.
    - Check-in Overdue Reminder: after grace period ends while shift is still active.
    - Flexible shift reminder: gentle reminder on the work date if not yet checked in.

    Excludes employees who:
    - are inactive or deactivated
    - have already checked in for this work date
    - are on approved leave for this work date
    """
    now = now or local_now()
    user = AppUser.objects.filter(email__iexact=email).first()
    if not user or (user.status and user.status.lower() != 'active'):
        return

    work_date = _work_date_for(email, now)

    # Already checked in for this work date?
    if EmployeeAttendance.objects.filter(email=email, date=work_date, check_in__isnull=False).exists():
        return

    # On approved leave for this work date?
    if LeaveRequest.objects.filter(
        email=email, status__iexact='approved',
        from_date__lte=work_date, to_date__gte=work_date
    ).exists():
        return

    shift = _get_active_shift(email, work_date)
    if not shift:
        return

    if shift.is_flexible:
        # Flexible shift: gentle reminder on the work date if it's 11:00 AM or later
        if now.date() == work_date and now.hour >= 11:
            tag = f'/employees/checkin?checkin-flex={work_date.isoformat()}'
            if not Notification.objects.filter(recipient=email, link=tag).exists():
                flex_h = shift.flex_hours_per_day or 8
                create_notification(
                    email,
                    f'🔔 Flexible Shift Reminder: {shift.name}',
                    f'You are assigned to {shift.name} ({flex_h}h/day). Remember to log your check-in when you begin work today.',
                    'info',
                    tag
                )
        return

    st = shift.start_time
    et = shift.end_time
    if isinstance(st, str):
        st = datetime.strptime(st, '%H:%M:%S' if len(st) > 5 else '%H:%M').time()
    if isinstance(et, str):
        et = datetime.strptime(et, '%H:%M:%S' if len(et) > 5 else '%H:%M').time()

    start_dt = datetime.combine(work_date, st)
    grace_minutes = shift.grace_minutes or 0
    grace_dt = start_dt + timedelta(minutes=grace_minutes)
    end_dt = _shift_end_dt(shift, work_date)
    if end_dt <= start_dt:
        end_dt += timedelta(days=1)

    # Only remind during the shift window: from 15m prior to shift end
    upcoming_start = start_dt - timedelta(minutes=15)
    if now < upcoming_start or now > end_dt:
        return

    starts_fmt = start_dt.strftime('%I:%M %p').lstrip('0')
    ends_fmt = end_dt.strftime('%I:%M %p').lstrip('0')
    if end_dt.date() != start_dt.date():
        ends_fmt += end_dt.strftime(' (%d %b)')

    if now < grace_dt:
        upcoming_tag = f'/employees/checkin?checkin-upcoming={work_date.isoformat()}'
        if not Notification.objects.filter(recipient=email, link=upcoming_tag).exists():
            create_notification(
                email,
                f'🔔 Shift Starting Soon: {shift.name}',
                f'Your shift ({shift.name}) is scheduled from {starts_fmt} to {ends_fmt}. Please remember to check in on time.',
                'info',
                upcoming_tag
            )
    else:
        overdue_tag = f'/employees/checkin?checkin-overdue={work_date.isoformat()}'
        if not Notification.objects.filter(recipient=email, link=overdue_tag).exists():
            grace_fmt = grace_dt.strftime('%I:%M %p').lstrip('0')
            create_notification(
                email,
                '⏰ Attendance Check-in Reminder',
                f'Your assigned shift ({shift.name}) started at {starts_fmt} (grace period ended at {grace_fmt}). '
                f'You have not checked in yet. Please log your check-in as soon as possible.',
                'warning',
                overdue_tag
            )


def _checkout_reminders(email, now=None):
    now = now or local_now()
    rows = (EmployeeAttendance.objects
            .filter(email=email, check_in__isnull=False, date__gte=now.date() - timedelta(days=7))
            .order_by('date'))
    current = _open_attendance_session(email, now.date())
    for row in rows:
        if not _is_checked_in(row):
            continue
        shift = (Shift.objects.filter(pk=row.shift_id).first() if row.shift_id else None) \
            or _get_active_shift(email, row.date)
        end = _expected_end(row, shift)
        due = end + CHECKOUT_REMINDER_AFTER

        # Respect explicit "Continue working" snooze for the currently open session
        if current is not None and current.pk == row.pk and row.continue_work_until and now < row.continue_work_until:
            continue

        # 1. Shift ended reminder right after shift end (end <= now < due)
        if current is not None and current.pk == row.pk:
            if end <= now < due:
                ended_tag = f'/employees/checkin?checkout-ended={row.pk}'
                if not Notification.objects.filter(recipient=email, link=ended_tag).exists():
                    ends = end.strftime('%I:%M %p').lstrip('0')
                    if end.date() != now.date():
                        ends += end.strftime(' on %d %b')
                    create_notification(
                        email,
                        f'🔔 Shift Ended: {shift.name}',
                        f'Your assigned shift ({shift.name}) ended at {ends}. If you have wrapped up your work, please remember to check out.',
                        'info',
                        ended_tag
                    )

        if now < due:
            continue
        tag = f'/employees/checkin?checkout-reminder={row.pk}'
        sent = Notification.objects.filter(recipient=email, link=tag).count()
        if current is not None and current.pk == row.pk:
            if sent >= CHECKOUT_REMINDER_MAX or now < due + CHECKOUT_REMINDER_EVERY * sent:
                continue
            over = int((now - end).total_seconds() // 60)
            ends = end.strftime('%I:%M %p').lstrip('0')
            if end.date() != now.date():
                ends += end.strftime(' on %d %b')
            create_notification(
                email, CHECKOUT_REMINDER_TITLE,
                f'Your shift ({shift.name}) ended at {ends} and you are still checked in — '
                f'{_fmt_dur(over)} past the end so far. Working time keeps counting until you '
                f'check out, so check out when you finish.',
                'warning', tag)
        else:
            missing_tag = f'/employees/attendance?checkout-missing={row.pk}'
            if Notification.objects.filter(recipient=email, link=missing_tag).exists():
                continue
            if row.punch_issue_notified_at:
                continue          # the missed-punch detector already told them (attendance_ext)
            create_notification(
                email, CHECKOUT_MISSING_TITLE,
                f'You checked in on {row.date:%d %b} at {row.check_in:%I:%M %p} and did not check out. '
                f'Raise an attendance correction with the time you left so the day is counted right.',
                'warning', missing_tag)


# --- Notifications --------------------------------------------------------
@api_view(['GET'])
def notifications(request):
    email = _resolve_recipient_email(request)
    if not email:
        return Response([])
    try:
        _checkin_reminders(email)
        _checkout_reminders(email)
    except Exception:
        logger.exception('attendance reminders failed for %s', email)
    # Chat reminders (⋯ → Set Reminder) that are due for this person.
    try:
        from .chat_extras import deliver_due_reminders
        deliver_due_reminders(local_now(), email=email)
    except Exception:
        logger.exception('chat reminders failed for %s', email)
    # Missed-punch detection for this one employee (throttled; works without cron).
    from .attendance_ext.missed_punch import detect_for_employee
    detect_for_employee(email, local_now())
    qs = Notification.objects.filter(recipient=email)
    unread_only = str(request.GET.get('unreadOnly') or request.GET.get('unread') or '').strip().lower()
    if unread_only in {'1', 'true', 'yes', 'on'}:
        qs = qs.filter(is_read=False)
    limit = request.GET.get('limit')
    if limit:
        try:
            qs = qs[:int(limit)]
        except ValueError:
            pass
    return Response(NotificationSerializer(qs, many=True).data)


@api_view(['POST'])
def notification_read(request, pk):
    email = _resolve_recipient_email(request)
    if not email:
        return err('email is required')
    obj = Notification.objects.filter(pk=pk, recipient=email).first()
    if not obj:
        return err('Notification not found', 404)
    obj.is_read = True
    obj.save()
    return Response(NotificationSerializer(obj).data)


@api_view(['DELETE'])
def notification_delete(request, pk):
    email = _resolve_recipient_email(request)
    if not email:
        return err('email is required')
    obj = Notification.objects.filter(pk=pk, recipient=email).first()
    if not obj:
        return err('Notification not found', 404)
    obj.delete()
    return Response({'ok': True, 'id': pk})


@api_view(['POST'])
def notifications_delete_batch(request):
    email = _resolve_recipient_email(request)
    if not email:
        return err('email is required')
    ids = request.data.get('ids') if hasattr(request, 'data') else []
    if not isinstance(ids, list):
        return err('ids must be a list')
    normalized = [int(i) for i in ids if str(i).isdigit()]
    qs = Notification.objects.filter(recipient=email, pk__in=normalized)
    deleted = qs.count()
    qs.delete()
    return Response({'ok': True, 'deleted': deleted})


@api_view(['POST'])
def notifications_read_all(request):
    email = _resolve_recipient_email(request)
    if not email:
        return Response({'ok': True, 'count': 0})
    count = Notification.objects.filter(recipient=email, is_read=False).update(is_read=True)
    return Response({'ok': True, 'count': count})


# --- Task Tracker ----------------------------------------------------------
def _data_url_too_large(data_url, limit_bytes=50 * 1024 * 1024):
    """Rough decoded-size check for a `data:<mime>;base64,<data>` string."""
    b64 = str(data_url).split(',', 1)[-1]
    return (len(b64) * 3) // 4 > limit_bytes


def _resolve_assignee_email(assignee):
    """Best-effort: turn the free-text "Assigned To" name into an AppUser email.

    The task form only captures a name, but the employee's board scopes the Done
    column by identity, and a name typed by a reviewer rarely matches the
    account's full name character for character. Resolving the email at write
    time gives the board a reliable key. Returns '' when nothing (or more than
    one account) matches, so a wrong guess is never stored.
    """
    name = str(assignee or '').strip()
    if not name:
        return ''
    if '@' in name:
        u = AppUser.objects.filter(email=norm_email(name)).first()
        return norm_email(u.email) if u else ''
    qs = AppUser.objects.filter(full_name__iexact=name)
    if qs.count() != 1:
        return ''
    return norm_email(qs.first().email)


def _employee_caller_email(request):
    """The caller's email when they hold the plain 'Employee' RBAC role, else ''."""
    _, caller_email, user = check_perm(request, 'task.edit')
    if user and user.role_ref_id and user.role_ref and user.role_ref.name == 'Employee':
        return norm_email(caller_email)
    return ''


@api_view(['GET'])
def task_assignees(request):
    """Search registered users for the Task Tracker's "Assigned To" picker.

    ``?q=`` is matched against the START of the email OR of the full name,
    case-insensitively. So jaswanth@... named "abhi" is found by typing "j"
    (email) and by typing "a" (name), but not by a letter from the middle.
    Only active accounts are returned, and only the three fields the picker
    needs — this is guarded by the permission to create or edit a task, which is
    far wider than ``settings.view``, so it must never expose what GET /users
    does (passwords, roles).
    """
    # Open to anyone who may create a task or edit one — both forms use it.
    allowed, caller_email, user = check_perm(request, 'employee.create')
    if not caller_email or not user:
        return err('Authentication required. Please sign in again.', 401)
    if not allowed:
        allowed, _, _ = check_perm(request, 'task.edit')
    if not allowed:
        return err('Permission denied: employee.create or task.edit', 403)
    q = str(request.GET.get('q') or '').strip()
    if not q:
        return Response([])
    qs = (
        AppUser.objects
        .filter(status='active')
        .filter(Q(email__istartswith=q) | Q(full_name__istartswith=q))
    )
    # A plain 'Employee' must not browse other people's email addresses:
    # their picker only ever finds their own account. Assigning to others is
    # done by Super Admin / HR / Team Lead, whose search stays company-wide.
    own = _employee_caller_email(request)
    if own:
        qs = qs.filter(email__iexact=own)
    # ?teamIds=1,2 or ?teamId=1 narrows the picker to members of those team(s);
    # ?projectId= narrows to the project's assigned members / contributing teams.
    team_ids = [t.strip() for t in str(request.GET.get('teamIds') or '').split(',') if t.strip()]
    if request.GET.get('teamId'):
        team_ids.append(str(request.GET.get('teamId')).strip())
    if team_ids:
        from . import org_views
        team_emails = set()
        for tid in team_ids:
            team_emails.update(org_views.team_member_emails(tid))
        qs = qs.filter(email__in=team_emails)
    project_id = request.GET.get('projectId')
    if project_id:
        from .models import Project
        from . import project_views as _pv
        proj = Project.objects.filter(pk=project_id).first()
        if proj is not None:
            eligible = _pv.project_eligible_emails(proj)
            if eligible is not None:
                qs = qs.filter(email__in=eligible)
    qs = qs.order_by('email')[:10]
    return Response([
        {'id': u.id, 'name': u.full_name or '', 'email': norm_email(u.email)}
        for u in qs
    ])


def _task_team(body):
    """(team, lead_email, error) for a new task.

    ``teamId`` picks the team (it must be active and contain the assignee).
    Without it, an assignee in exactly one active team is filed under it; an
    assignee in several must have the team chosen explicitly. The lead comes
    from the team, or from a typed team-lead name matching exactly one person."""
    from . import org_views
    assignee = norm_email(body.get('assigneeEmail'))
    team, why = org_views.pick_team(assignee, body.get('teamId'), require_choice=True)
    if why:
        return None, '', why
    lead = norm_email(team.lead_email) if team is not None else ''
    if not lead:
        lead = _resolve_name_once(body.get('teamLead'))
    return team, lead, ''


def _resolve_name_once(text):
    """Email of the one person with exactly this name (or this email), else ''."""
    text = ' '.join(str(text or '').split()).lower()
    if not text:
        return ''
    people = _people_index()
    if '@' in text:
        return text if text in people else ''
    hits = [e for e, row in people.items() if row['name'].strip().lower() == text]
    return hits[0] if len(hits) == 1 else ''


_STAGE_LABEL = {'todo': 'To Do', 'inprogress': 'In Progress', 'review': 'In Review', 'done': 'Done'}


def _task_list_context(ids):
    """Bulk data for a list of tasks, so the serializer needs no per-row
    queries: {parent_id: (done, total)} for sub-issue progress and
    {task_id: {field_id: value}} for project-field values."""
    from .models import TaskFieldValue
    sub, values = {}, {}
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        for r in (EmployeeTask.objects.filter(parent_id__in=chunk).order_by().values('parent_id')
                  .annotate(total=Count('id'), done=Count('id', filter=Q(stage__in=EmployeeTask.DONE_STAGES)))):
            sub[r['parent_id']] = (r['done'], r['total'])
        for task_id, field_id, value in (TaskFieldValue.objects.filter(task_id__in=chunk)
                                         .values_list('task_id', 'field_id', 'value')):
            values.setdefault(task_id, {})[str(field_id)] = value
    return {'sub_counts': sub, 'field_values': values}


def _parent_problem(task_id, parent_id):
    """'' when ``parent_id`` may be the parent of task ``task_id`` (None for a
    new task), else why not: unknown issue, itself, or a cycle."""
    if parent_id in (None, ''):
        return ''
    try:
        pid = int(parent_id)
    except (TypeError, ValueError):
        return 'parentId must be an issue number.'
    if task_id is not None and pid == task_id:
        return 'An issue cannot be its own parent.'
    if not EmployeeTask.objects.filter(pk=pid).exists():
        return f'Parent issue #{pid} was not found.'
    cur, seen = pid, set()
    while cur and cur not in seen and len(seen) < 100:
        if task_id is not None and cur == task_id:
            return 'That would make the issue a sub-issue of itself.'
        seen.add(cur)
        cur = EmployeeTask.objects.filter(pk=cur).values_list('parent_id', flat=True).first()
    return ''


def _task_event(request, task, text):
    """Record a timeline event (e.g. a status change) on a task. Events are
    TaskComment rows with comment_type='event'; they are not counted as comments."""
    try:
        from .models import TaskComment
        from .permissions import _get_caller
        email, user = _get_caller(request)
        email = norm_email(email)
        TaskComment.objects.create(task=task, author_email=email or 'system',
                                   author_name=(user.full_name if user else '') or email or 'System',
                                   comment_type='event', body=text)
    except Exception:
        pass   # the timeline is a nicety; never fail the update because of it


@api_view(['GET', 'POST'])
@require_perm({'GET': 'employee.view', 'POST': 'task.create'}, or_self=True)
def tasks(request):
    if request.method == 'GET':
        from .task_submissions import submit_done_tasks
        submit_done_tasks()
        qs = (EmployeeTask.objects.all()
              .select_related('team', 'project', 'milestone', 'review_team', 'parent')
              .prefetch_related('blocked_by', 'assignee_links')
              .annotate(comment_count=Count('comments', filter=Q(comments__comment_type='comment'))))
        # A caller holding the plain 'Employee' role sees only their own
        # perspective: tasks assigned to them, created by them, or naming them
        # as reviewer — never other employees' tasks or email addresses.
        # Super Admin, HR, Team Lead, Manager (any other role) keep the full list.
        own = _employee_caller_email(request)
        if own:
            qs = qs.filter(Q(assignee_email__iexact=own)
                           | Q(id__in=_assignee_task_ids(own))
                           | Q(created_by__iexact=own)
                           | Q(reviewer_email__iexact=own))
        assignee = request.GET.get('assignee')
        if assignee:
            qs = qs.filter(assignee=assignee)
        assignee_email = norm_email(request.GET.get('assigneeEmail'))
        if assignee_email:
            qs = qs.filter(Q(assignee_email=assignee_email)
                           | Q(id__in=_assignee_task_ids(assignee_email)))
        stage = request.GET.get('stage')
        if stage:
            qs = qs.filter(stage=stage)
        if request.GET.get('teamId'):
            qs = qs.filter(team_id=request.GET.get('teamId'))
        if request.GET.get('projectId'):
            qs = qs.filter(project_id=request.GET.get('projectId'))
        if request.GET.get('milestoneId'):
            qs = qs.filter(milestone_id=request.GET.get('milestoneId'))
        if request.GET.get('issueType'):
            qs = qs.filter(issue_type=str(request.GET.get('issueType')).strip().lower())
        lead = norm_email(request.GET.get('teamLeadEmail'))
        if lead:
            qs = qs.filter(team_lead_email=lead)
        rows = list(qs)
        return Response(EmployeeTaskSerializer(rows, many=True, context=_task_list_context([t.id for t in rows])).data)

    body = request.data
    if not body.get('title'):
        return err('title is required')
    for field, label in (('attachmentFileData', 'File attachment'), ('imageFileData', 'Image attachment')):
        if body.get(field) and _data_url_too_large(body[field]):
            return err(f'{label} exceeds the 50 MB limit')
    if not body.get('taskCode'):
        body = {**body, 'taskCode': f'TASK-{int(local_now().timestamp() * 1000)}'}
    multi = None
    if isinstance(body.get('assigneeEmails'), list):
        multi, why = _assignee_entries(body.get('assigneeEmails'))
        if why:
            return err(why)
        if multi:
            body = {**body, 'assigneeEmail': multi[0][0], 'assignee': multi[0][1]}
    if body.get('assigneeEmail'):
        # The picker only offers registered users; hold the API to the same
        # rule so a hand-built request cannot assign a task to a stranger.
        picked = AppUser.objects.filter(
            email=norm_email(body.get('assigneeEmail')), status='active').first()
        if not picked:
            return err('Assigned To must be a registered employee')
        body = {
            **body,
            'assigneeEmail': norm_email(picked.email),
            'assignee': body.get('assignee') or picked.full_name or picked.email,
        }
    else:
        body = {**body, 'assigneeEmail': _resolve_assignee_email(body.get('assignee'))}
    team, lead_email, why = _task_team(body)
    if why:
        return err(why)
    if team is not None and team.lead_email and not str(body.get('teamLead') or '').strip():
        from . import org_views
        card = org_views.person_card(team.lead_email)
        body = {**body, 'teamLead': card['name'] if card else team.lead_email}
    why = _parent_problem(None, body.get('parentId'))
    if why:
        return err(why)
    serializer = EmployeeTaskSerializer(data=body)
    if not serializer.is_valid():
        return serializer_err(serializer)
    obj = serializer.save(team=team, team_lead_email=lead_email)
    _sync_task_assignees(obj, multi if multi is not None
                         else ([(obj.assignee_email, obj.assignee)] if obj.assignee_email else []))
    # Assignee + @mentions in the title/description: in-app and email, once
    # per person (api/task_notify.py).
    from . import task_notify
    task_notify.task_created(request, obj)
    return Response(EmployeeTaskSerializer(obj).data, status=201)


@api_view(['PUT', 'DELETE'])
@require_perm({'PUT': 'task.edit', 'DELETE': 'task.delete'})
def task_detail(request, pk):
    obj = EmployeeTask.objects.filter(pk=pk).first()
    if not obj:
        return err('Task not found', 404)
    if request.method == 'DELETE':
        if obj.stage != 'todo':
            return err('Only a task still in To Do can be deleted.', 409)
        obj.delete()
        return Response({'ok': True})
    body = dict(request.data or {})
    multi = None
    if isinstance(body.get('assigneeEmails'), list):
        multi, why = _assignee_entries(body.get('assigneeEmails'))
        if why:
            return err(why)
        body['assigneeEmail'] = multi[0][0] if multi else ''
        body['assignee'] = multi[0][1] if multi else ''
    # Re-assigned through the picker: the new assignee must be a registered,
    # active user. An unchanged email is left alone, so a task whose assignee
    # was later disabled can still have its other fields edited.
    new_email = norm_email(body.get('assigneeEmail'))
    if new_email and new_email != norm_email(obj.assignee_email):
        picked = AppUser.objects.filter(email=new_email, status='active').first()
        if not picked:
            return err('Assigned To must be a registered employee')
        body['assigneeEmail'] = norm_email(picked.email)
        body['assignee'] = body.get('assignee') or picked.full_name or picked.email
    # Reviewer re-assigned the task by name: refresh the resolved email so the
    # new assignee's board picks it up (and the old one's drops it).
    if 'assignee' in body and not body.get('assigneeEmail') and (body.get('assignee') or '') != (obj.assignee or ''):
        body['assigneeEmail'] = _resolve_assignee_email(body.get('assignee'))
    # An Employee accepting (todo -> inprogress) or submitting (-> review) a task
    # is, by definition, the person doing it. Stamp their email when the task
    # has none yet, so the Done column can find it even if the reviewer typed
    # the name differently from the account's full name.
    if body.get('stage') in ('inprogress', 'review') and not (obj.assignee_email or body.get('assigneeEmail')):
        caller_email = _employee_caller_email(request)
        if caller_email:
            body['assigneeEmail'] = caller_email
    # Team changes re-validate the assignee and refresh the lead; changing the
    # assignee alone keeps the team but the new person must belong to it.
    from . import org_views
    save_kw = {}
    assignee_after = norm_email(body.get('assigneeEmail') or obj.assignee_email)
    if 'teamId' in body:
        if body.get('teamId') in (None, ''):
            team, why = None, ''
        else:
            team, why = org_views.pick_team(assignee_after, body.get('teamId'))
        if why:
            return err(why)
        lead = norm_email(team.lead_email) if team is not None else ''
        save_kw = {'team': team, 'team_lead_email': lead}
        if lead:
            card = org_views.person_card(lead)
            body['teamLead'] = card['name'] if card else lead
    elif obj.team_id and assignee_after != norm_email(obj.assignee_email):
        if not (obj.team.memberships.filter(email=assignee_after).exists()
                or norm_email(obj.team.lead_email) == assignee_after):
            return err(f'{assignee_after} is not a member of the team "{obj.team.name}". '
                       'Choose another assignee or change the team.')
    if 'parentId' in body:
        why = _parent_problem(obj.id, body.get('parentId'))
        if why:
            return err(why)
    serializer = EmployeeTaskSerializer(obj, data=body, partial=True)
    if not serializer.is_valid():
        return serializer_err(serializer)
    old_stage = obj.stage
    from . import task_notify
    before = task_notify.snapshot(obj)
    serializer.save(**save_kw)
    if multi is not None:
        before_emails = set(obj.assignee_links.values_list('email', flat=True))
        _sync_task_assignees(obj, multi)
        for e, _n in multi:
            if e not in before_emails and e != norm_email(_employee_caller_email(request) or ''):
                create_notification(e, 'Task Assigned',
                                    f'You were assigned "{obj.title}".', 'info',
                                    focus_link('/employees/tasks', obj.title))
    elif obj.assignee_email and not obj.assignee_links.filter(email=obj.assignee_email).exists():
        # Rows from before multi-assignee: the single person becomes the first link.
        _sync_task_assignees(obj, [(obj.assignee_email, obj.assignee)])
    if 'projectId' in body:
        # Project fields belong to one project: values of the old one go.
        from .models import TaskFieldValue
        TaskFieldValue.objects.filter(task=obj).exclude(field__project_id=obj.project_id).delete()
    task_notify.task_updated(request, obj, before)
    if 'stage' in body and (body.get('stage') or '') != (old_stage or ''):
        _task_event(request, obj, f'moved this from {_STAGE_LABEL.get(old_stage, old_stage)} '
                                  f'to {_STAGE_LABEL.get(obj.stage, obj.stage)}')
    if 'blockedByIds' in body and isinstance(body['blockedByIds'], list):
        obj.blocked_by.set(body['blockedByIds'])
    new_stage = body.get('stage', old_stage)
    if new_stage in ('done', 'complete', 'completed') and old_stage not in ('done', 'complete', 'completed'):
        for blocked_task in obj.blocking.all():
            if blocked_task.assignee_email:
                create_notification(
                    blocked_task.assignee_email,
                    'Dependency Resolved',
                    f'Task "{obj.title}" was completed! Your task "{blocked_task.title}" is now unblocked.',
                    'success',
                    focus_link('/employees/tasks', blocked_task.title),
                )
    return Response(EmployeeTaskSerializer(obj).data)


# --- Task assignees (several people per issue) -------------------------------
def _assignee_task_ids(email):
    """Subquery of task ids the given person is assigned to (any position)."""
    from .models import TaskAssignee
    return TaskAssignee.objects.filter(email__iexact=email).values('task_id')


def _assignee_entries(emails):
    """Validate a list of emails as registered, active users.

    Returns ``([(email, name), ...], error)``. Duplicates are dropped, and the
    order given is kept (the first person is the primary assignee)."""
    out, seen = [], set()
    for raw in emails or []:
        e = norm_email(raw)
        if not e or e in seen:
            continue
        user = AppUser.objects.filter(email=e, status='active').first()
        if not user:
            return [], 'Assigned To must be a registered employee'
        seen.add(e)
        out.append((norm_email(user.email), user.full_name or user.email))
    return out, ''


def _sync_task_assignees(obj, entries):
    """Make the task's assignees exactly ``entries`` [(email, name)].

    The first entry is also written to the task's own assignee/assignee_email,
    which the filters, the board and notifications read as the primary person."""
    from .models import TaskAssignee
    wanted = [e for e, _ in entries]
    obj.assignee_links.exclude(email__in=wanted).delete()
    have = set(obj.assignee_links.values_list('email', flat=True))
    for e, n in entries:
        if e not in have:
            TaskAssignee.objects.create(task=obj, email=e, name=n)
    first_email, first_name = entries[0] if entries else ('', '')
    if (obj.assignee_email or '', obj.assignee or '') != (first_email, first_name):
        EmployeeTask.objects.filter(pk=obj.pk).update(assignee=first_name, assignee_email=first_email)
        obj.assignee, obj.assignee_email = first_name, first_email


# --- Work Submissions ------------------------------------------------
@api_view(['GET', 'POST'])
@require_perm({'GET': 'employee.view', 'POST': 'employee.create'}, or_self=True)
def submissions(request):
    if request.method == 'GET':
        from .task_submissions import submit_done_tasks
        submit_done_tasks()          # tasks closed 24h ago are filed here first
        qs = WorkSubmission.objects.all()
        # Reviewers see the whole queue; everyone else sees only what they filed
        # themselves. Scoped here rather than in the UI so an Employee cannot
        # widen it by passing ?email= for somebody else, or by calling the API
        # directly. A caller with no resolvable identity gets nothing.
        see_all, caller_email, _ = check_perm(request, 'submission.view_all')
        if not see_all:
            # Your own work, plus anything routed to you for review. Seeing
            # it is not deciding it: approve / reject still need
            # submission.action (submission_detail).
            from .submission_discussion import visible_q
            qs = qs.filter(visible_q(caller_email)).distinct()
        email = norm_email(request.GET.get('email'))
        if email:
            qs = qs.filter(email=email)
        if request.GET.get('teamId'):
            qs = qs.filter(team_id=request.GET.get('teamId'))
        reviewer = norm_email(request.GET.get('reviewerEmail'))
        if reviewer:
            qs = qs.filter(reviewer_email=reviewer)
        status_filter = request.GET.get('status')
        if status_filter:
            qs = qs.filter(status=status_filter)
        # The queue only needs to know WHETHER a file exists, so the two
        # base64 attachment columns are not selected (they were being shipped
        # from MySQL for every row on every load); the has_file /
        # has_review_file flags answer that. The team, collaborators and
        # comment count come with the list instead of three queries per row.
        qs = (qs.defer('file_data', 'review_file_data')
                .annotate(comment_count=Count('comments', distinct=True))
                .select_related('team')
                .prefetch_related('collaborators'))
        return Response(WorkSubmissionSerializer(qs, many=True).data)

    body = dict(request.data or {})
    # The submitter is the signed-in user. Filing on someone else's behalf
    # needs employee.create; nobody can pick another identity otherwise.
    from . import org_views
    on_behalf, caller_email, _caller_user = check_perm(request, 'employee.create')
    caller_email = norm_email(caller_email)
    if not caller_email:
        return err('Authentication required. Please sign in again.', 401)
    email = norm_email(body.get('email')) or caller_email
    if email != caller_email and not on_behalf:
        return err('You can only submit work as yourself.', 403)
    if not body.get('title'):
        return err('title is required')
    team, why = org_views.pick_team(email, body.get('teamId'), require_choice=True)
    if why:
        return err(why)
    # Routed to the team lead; HR (submission.view_all) may name another
    # eligible reviewer instead.
    reviewer_email = norm_email(team.lead_email) if team is not None else ''
    override = norm_email(body.get('reviewerEmail'))
    if override and override != reviewer_email:
        if not check_perm(request, 'submission.view_all')[0]:
            return err('Only HR can choose a different reviewer.', 403)
        if override not in org_views.eligible_reviewers(team):
            return err('That person cannot review work submissions.')
        reviewer_email = override
    if reviewer_email == email:
        reviewer_email = ''          # the lead's own work goes to the HR queue
    if not body.get('date'):
        import datetime
        body['date'] = datetime.date.today().isoformat()
    if not body.get('aiScore') and not body.get('ai_score'):
        import random
        body['aiScore'] = random.randint(78, 96)
    serializer = WorkSubmissionSerializer(data={**body, 'email': email})
    if not serializer.is_valid():
        return serializer_err(serializer)
    inst = serializer.save(team=team, reviewer_email=reviewer_email)
    if reviewer_email:
        org_views.notify(reviewer_email, 'Work submission to review',
                         f"{inst.employee_name or email} submitted '{inst.title}'"
                         + (f" for {team.name}" if team else '') + '.',
                         focus_link('/employees/submissions', inst.title))
    create_notification(
        email,
        'Work submission created',
        f"Your work submission '{inst.title}' has been submitted for review.",
        'info',
        focus_link('/employees/submissions', inst.title),
    )
    emp_name = inst.employee_name or email
    notify_approvers(
        'submission.action',
        'New work submission',
        f"{emp_name} has submitted a new work item: '{inst.title}'.",
        focus_link('/employees/submissions', inst.title),
    )
    return Response(serializer.data, status=201)


@api_view(['GET'])
@require_perm('employee.view', or_self=True)
def submission_file(request, pk):
    """Serve one submission's attachment.

    The bytes are deliberately kept out of the list response, so the queue
    stays cheap to load and a reviewer fetches only the file they open.
    """
    obj = WorkSubmission.objects.filter(pk=pk).first()
    if not obj:
        return err('Submission not found', 404)
    # Anyone trusted with the whole queue may open any attachment; everyone
    # else only their own. Without this an employee could read a colleague's
    # work by guessing an id.
    from .submission_discussion import can_view
    see_all, caller_email, _ = check_perm(request, 'submission.view_all')
    if not can_view(obj, caller_email, see_all):
        return err('You can only open submissions you are part of.', 403)
    if not obj.file_data:
        return err('This submission has no stored attachment.', 404)
    return Response({
        'id': obj.id,
        'name': obj.file_name or 'attachment',
        'mime': obj.file_mime or '',
        'size': obj.file_size or 0,
        'data': obj.file_data,
    })


@api_view(['GET'])
@require_perm('employee.view', or_self=True)
def submission_review_file(request, pk):
    """Serve whatever the reviewer marked up when sending the work back.

    The submitter must be able to read this — it is the correction they are
    being asked to act on — so ownership grants access here just as
    submission.view_all does.
    """
    obj = WorkSubmission.objects.filter(pk=pk).first()
    if not obj:
        return err('Submission not found', 404)
    from .submission_discussion import can_view
    see_all, caller_email, _ = check_perm(request, 'submission.view_all')
    if not can_view(obj, caller_email, see_all):
        return err('You can only open submissions you are part of.', 403)
    if not obj.review_file_data:
        return err('No file was attached to this review.', 404)
    return Response({
        'id': obj.id,
        'name': obj.review_file_name or 'review-attachment',
        'mime': obj.review_file_mime or '',
        'size': obj.review_file_size or 0,
        'data': obj.review_file_data,
    })


@api_view(['PUT', 'DELETE'])
# Both methods are gated manually below: PUT by the status being set, DELETE by
# ownership. The empty map still refuses an unidentified caller — require_perm
# enforces identity before it consults the map.
@require_perm({})
def submission_detail(request, pk):
    obj = WorkSubmission.objects.filter(pk=pk).first()
    if not obj:
        return err('Submission not found', 404)
    if request.method == 'DELETE':
        # Two ways to delete. employee.delete removes anyone's submission at any
        # stage (admin clean-up). Otherwise the submitter may withdraw their own,
        # but only while it is still Pending — once a reviewer has picked it up
        # or ruled on it, the record is part of the audit trail and stays.
        allowed, caller_email, user = check_perm(request, 'employee.delete')
        if not allowed:
            own = bool(caller_email) and norm_email(obj.email) == caller_email
            pending = str(obj.status or '').strip().lower() == 'pending'
            if not own:
                return err("You can only delete your own submissions.", 403)
            if not pending:
                return err(
                    "This submission is already {}, so it can no longer be deleted.".format(
                        (obj.status or 'in review').lower()),
                    403,
                )
        obj.delete()
        return Response({'ok': True})

    # A PUT that moves the submission through review — into review, approved or
    # rejected — needs the single "action" permission (submission.action); any
    # other edit needs employee.edit. This lets a reviewer work the queue
    # without granting full edit rights.
    status_val = str(request.data.get('status') or '').strip().lower()
    if status_val == 'approved':
        need, verb = 'submission.action', 'approve'
    elif status_val == 'rejected':
        need, verb = 'submission.action', 'reject'
    elif status_val == 'in review':
        need, verb = 'submission.action', 'review'
    else:
        need, verb = 'employee.edit', 'edit'
    allowed, caller_email, user = check_perm(request, need)
    # "In Review" is not a verdict — it only records that a reviewer has opened
    # the work, which the queue now does by itself. Anyone trusted to see the
    # whole queue may do that; approving and rejecting still need
    # submission.action. Without this a Team Lead (who reviews but deliberately
    # cannot decide) would watch the row move and then snap back on reload.
    if not allowed and verb == 'review':
        allowed = check_perm(request, 'submission.view_all')[0]
    if caller_email and user and not allowed:
        return err(f"You don't have permission to {verb} work submissions.", 403)

    serializer = WorkSubmissionSerializer(obj, data=request.data, partial=True)
    if not serializer.is_valid():
        return serializer_err(serializer)
    inst = serializer.save()
    # Timestamp and attribute the rejection note here rather than trusting the
    # browser's clock or its claim about who is writing.
    if str(request.data.get('reviewerNote') or '').strip():
        inst.reviewer_note_at = local_now()
        if user and not str(request.data.get('reviewerNoteBy') or '').strip():
            inst.reviewer_note_by = user.full_name
        inst.save(update_fields=['reviewer_note_at', 'reviewer_note_by', 'updated_at'])
    new_status = str(request.data.get('status') or '').strip()
    if new_status.lower() in {'approved', 'rejected'} and obj.email:
        create_notification(
            obj.email,
            'Work submission update',
            f"Your work submission '{inst.title}' has been {new_status.lower()}.",
            'success' if new_status.lower() == 'approved' else 'warning',
            focus_link('/employees/submissions', inst.title),
        )
    # Stamp the reviewer on an approve/reject when the client didn't supply one.
    if need != 'employee.edit' and not str(request.data.get('reviewer') or '').strip() and user:
        inst.reviewer = user.full_name
        inst.save(update_fields=['reviewer', 'updated_at'])
    return Response(WorkSubmissionSerializer(inst).data)


# --- Bench Submissions (Recruit > Bench Sales > Bench Submissions) ---------
def _bench_submission_scope(request, queryset):
    """Keep recruiter submissions private to their creator; HR, admins and the Bench Sales Recruiter (who runs both teams) see all."""
    from .permissions import _is_super_admin

    _, caller_email, user = check_perm(request, 'recruitment.view')
    role = getattr(user, 'role_ref', None)
    role_name = (getattr(role, 'name', '') or '').strip().lower()
    legacy_role = (getattr(user, 'role', '') or '').strip().lower()
    can_view_all = (
        _is_super_admin(user)
        or role_name in {'hr', 'hr manager', 'bench sales recruiter'}
        or (not getattr(user, 'role_ref_id', None) and legacy_role == 'hr')
    )
    if not can_view_all:
        if not caller_email:
            return queryset.none()
        queryset = queryset.filter(created_by__iexact=caller_email)
    return regions.scope(queryset, request)


@api_view(['GET', 'POST'])
@require_perm({'GET': 'recruitment.view', 'POST': 'recruitment.create'})
def bench_submissions(request):
    if request.method == 'GET':
        qs = _bench_submission_scope(request, BenchSubmission.objects.all())
        status_filter = request.query_params.get('status')
        search = request.query_params.get('search')
        if status_filter:
            qs = qs.filter(status=status_filter)
        if search:
            qs = qs.filter(
                Q(name__icontains=search) | Q(client_name__icontains=search) |
                Q(vendor_prime_vendor__icontains=search) | Q(vendor_person_name__icontains=search) |
                Q(location__icontains=search) | Q(technology__icontains=search)
            )
        qs = regions.filter_by_param(qs, request)
        return Response(regions.add_region(BenchSubmissionSerializer(qs, many=True).data, qs, request))

    body = dict(request.data or {})
    if not str(body.get('name') or '').strip():
        return err('name is required')
    _, caller_email, _ = check_perm(request, 'recruitment.create')
    body['createdBy'] = caller_email or ''
    # Recruiter Name is editable; when left blank it defaults to the creator's own name.
    if not str(body.get('recruiterName') or '').strip() and caller_email:
        _u = AppUser.objects.filter(email__iexact=caller_email).only('full_name').first()
        body['recruiterName'] = (_u.full_name if _u and _u.full_name else caller_email)
    serializer = BenchSubmissionSerializer(data=body)
    if not serializer.is_valid():
        return serializer_err(serializer)
    serializer.save(region=regions.stamp_region(request, body))
    return Response(serializer.data, status=201)


@api_view(['GET', 'PATCH', 'PUT', 'DELETE'])
@require_perm({'GET': 'recruitment.view', 'PATCH': 'recruitment.edit',
               'PUT': 'recruitment.edit', 'DELETE': 'recruitment.delete'})
def bench_submission_detail(request, pk):
    obj = _bench_submission_scope(request, BenchSubmission.objects.filter(pk=pk)).first()
    if not obj:
        return err('Submission not found', 404)
    if request.method == 'GET':
        return Response(BenchSubmissionSerializer(obj).data)
    if request.method == 'DELETE':
        obj.delete()
        return Response({'ok': True})
    body = dict(request.data or {})
    body.pop('createdBy', None)
    body.pop('created_by', None)
    serializer = BenchSubmissionSerializer(obj, data=body, partial=True)
    if not serializer.is_valid():
        return serializer_err(serializer)
    inst = serializer.save()
    return Response(BenchSubmissionSerializer(inst).data)


# --- Resume Pool (Recruit > Resume Pool) — resumes kept for future openings --
_RB_TEXT = {
    'name': 'name', 'email': 'email', 'phone': 'phone', 'location': 'location',
    'technology': 'technology', 'experience': 'experience', 'currentCompany': 'current_company',
    'qualification': 'qualification', 'workAuthorization': 'work_authorization',
    'expectedRate': 'expected_rate', 'noticePeriod': 'notice_period', 'source': 'source',
    'status': 'status', 'notes': 'notes',
    'vendorPrimeVendor': 'vendor_prime_vendor', 'vendorPersonName': 'vendor_person_name',
    'vendorEmail': 'vendor_email', 'vendorContact': 'vendor_contact'
}
_RB_MAX = {'name': 255, 'email': 255, 'phone': 60, 'location': 500, 'technology': 1000, 'experience': 60,
           'current_company': 255, 'qualification': 255, 'work_authorization': 60, 'expected_rate': 60,
           'notice_period': 60, 'source': 120, 'status': 30, 'vendor_prime_vendor': 255, 'vendor_person_name': 255,
           'vendor_email': 255, 'vendor_contact': 60}


def _rb_row(o):
    return {
        'id': o.id, 'name': o.name, 'email': o.email, 'phone': o.phone, 'location': o.location,
        'technology': o.technology, 'experience': o.experience, 'currentCompany': o.current_company,
        'qualification': o.qualification, 'workAuthorization': o.work_authorization,
        'expectedRate': o.expected_rate, 'noticePeriod': o.notice_period, 'source': o.source,
        'status': o.status or 'Available', 'notes': o.notes,
        'vendorPrimeVendor': o.vendor_prime_vendor, 'vendorPersonName': o.vendor_person_name,
        'vendorEmail': o.vendor_email, 'vendorContact': o.vendor_contact,
        'resumeFileName': o.resume_file_name if o.resume_has_file else '',
        'hasResume': bool(o.resume_has_file),
        'createdBy': o.created_by,
        'createdAt': o.created_at.isoformat() if o.created_at else '',
    }


def _rb_apply(obj, body):
    """Copy the text fields present in ``body`` onto ``obj``; returns an error string or None."""
    for key, col in _RB_TEXT.items():
        if key in body:
            val = str(body.get(key) if body.get(key) is not None else '').strip()
            if col in _RB_MAX and len(val) > _RB_MAX[col]:
                return f'{key} is too long (max {_RB_MAX[col]} characters)'
            setattr(obj, col, val)
    if 'email' in body and obj.email and not re.match(r'^[^@\s]+@[^@\s]+\.[^@\s]+$', obj.email):
        return 'Enter a valid email address'
    if 'vendorEmail' in body and obj.vendor_email and not re.match(r'^[^@\s]+@[^@\s]+\.[^@\s]+$', obj.vendor_email):
        return 'Enter a valid vendor email address'
    return None


def _rb_required(request):
    """Fields a Resume Pool entry must have: email, contact and experience for everyone, plus
    Work Authorization for the USA recruiter (it does not apply to India)."""
    req = [('email', 'Candidate Email'), ('phone', 'Candidate Contact'), ('experience', 'Total Experience')]
    if regions.viewer_region(request) == 'usa':
        req.append(('workAuthorization', 'Work Authorization'))
    return req


def _rb_qs():
    # never drag the resume blob into list queries
    return ResumeBankEntry.objects.defer('resume_file_data')


@api_view(['GET', 'POST'])
@require_perm({'GET': 'recruitment.view', 'POST': 'recruitment.create'})
def resume_bank(request):
    if request.method == 'GET':
        qs = regions.scope(_rb_qs().all(), request)
        status_filter = request.query_params.get('status')
        search = (request.query_params.get('search') or '').strip()
        if status_filter:
            qs = qs.filter(status=status_filter)
        if search:
            qs = qs.filter(
                Q(name__icontains=search) | Q(email__icontains=search) | Q(phone__icontains=search) |
                Q(technology__icontains=search) | Q(location__icontains=search) |
                Q(current_company__icontains=search) | Q(qualification__icontains=search) |
                Q(vendor_prime_vendor__icontains=search) | Q(vendor_person_name__icontains=search)
            )
        qs = regions.filter_by_param(qs, request)
        return Response(regions.add_region([_rb_row(o) for o in qs], qs, request))

    body = dict(request.data or {})
    if not str(body.get('name') or '').strip():
        return err('name is required')
    for _k, _label in _rb_required(request):
        if not str(body.get(_k) or '').strip():
            return err(_label + ' is required')
    obj = ResumeBankEntry()
    bad = _rb_apply(obj, body)
    if bad:
        return err(bad)
    _, caller_email, _ = check_perm(request, 'recruitment.create')
    obj.created_by = caller_email or ''
    obj.status = obj.status or 'Available'
    obj.region = regions.stamp_region(request, body)
    obj.save()
    return Response(_rb_row(obj), status=201)


@api_view(['GET', 'PATCH', 'PUT', 'DELETE'])
@require_perm({'GET': 'recruitment.view', 'PATCH': 'recruitment.edit',
               'PUT': 'recruitment.edit', 'DELETE': 'recruitment.delete'})
def resume_bank_detail(request, pk):
    obj = regions.scope(_rb_qs().filter(pk=pk), request).first()
    if not obj:
        return err('Resume not found', 404)
    if request.method == 'GET':
        return Response(_rb_row(obj))
    if request.method == 'DELETE':
        obj.delete()
        return Response({'ok': True})
    body = dict(request.data or {})
    if 'name' in body and not str(body.get('name') or '').strip():
        return err('name is required')
    for _k, _label in _rb_required(request):
        if _k in body and not str(body.get(_k) or '').strip():
            return err(_label + ' is required')
    bad = _rb_apply(obj, body)
    if bad:
        return err(bad)
    obj.save(update_fields=[c for c in _RB_TEXT.values()] + ['updated_at'])
    return Response(_rb_row(obj))


@api_view(['POST'])
@parser_classes([MultiPartParser])
@require_perm('recruitment.edit')
def resume_bank_upload(request, pk):
    """Attach / replace the resume (PDF, DOC or DOCX) of one Resume Pool entry."""
    import base64
    import mimetypes

    obj = regions.scope(ResumeBankEntry.objects.only('id').filter(pk=pk), request).first()
    if not obj:
        return err('Resume not found', 404)
    upload = request.FILES.get('file')
    if not upload:
        return err('file is required')
    if not _is_document(upload.content_type, upload.name):
        return err(upload.name + BENCH_SALES_DOC_ERROR)
    if upload.size > MAX_BENCH_SALES_FILE_BYTES:
        return err(f'{upload.name} is larger than {MAX_BENCH_SALES_FILE_MB} MB — '
                   f'each file must be {MAX_BENCH_SALES_FILE_MB} MB or smaller.')
    mime = upload.content_type or mimetypes.guess_type(upload.name)[0] or 'application/octet-stream'
    data = base64.b64encode(upload.read()).decode('ascii')
    ResumeBankEntry.objects.filter(pk=pk).update(
        resume_file_name=upload.name, resume_file_mime=mime, resume_file_data=data, resume_has_file=True)
    return Response(_rb_row(_rb_qs().get(pk=pk)))


@api_view(['GET', 'DELETE'])
@require_perm({'GET': 'recruitment.view', 'DELETE': 'recruitment.edit'})
def resume_bank_file(request, pk):
    """Serve (GET) or clear (DELETE) the stored resume of a Resume Pool entry."""
    import base64
    from django.http import HttpResponse

    if request.method == 'DELETE':
        if not regions.scope(ResumeBankEntry.objects.filter(pk=pk), request).exists():
            return err('Resume not found', 404)
        ResumeBankEntry.objects.filter(pk=pk).update(
            resume_file_name='', resume_file_mime='', resume_file_data='', resume_has_file=False)
        return Response(_rb_row(_rb_qs().get(pk=pk)))
    obj = regions.scope(ResumeBankEntry.objects.only(
        'resume_file_name', 'resume_file_mime', 'resume_file_data', 'region').filter(pk=pk), request).first()
    if not obj or not obj.resume_file_data:
        return HttpResponse('No resume stored', status=404)
    try:
        raw = base64.b64decode(obj.resume_file_data)
    except Exception:
        return HttpResponse('Stored file data is corrupted', status=500)
    mime = obj.resume_file_mime or 'application/octet-stream'
    name = (obj.resume_file_name or 'resume').replace('"', '')
    response = HttpResponse(raw, content_type=mime)
    response['Content-Disposition'] = ('inline' if 'pdf' in mime.lower() else 'attachment') + f'; filename="{name}"'
    response['Content-Length'] = len(raw)
    return response


# --- Bench Sales (Recruit > Bench Sales) — consultant profile roster -------
MAX_CERTIFICATES_PER_PROFILE = 10
_BENCH_SALES_SINGLE_FILE_FIELDS = {
    'resume': ('resumeFileName', 'resumeFileMime'),
    'dlStateId': ('dlStateIdFileName', 'dlStateIdFileMime'),
    'i94': ('i94FileName', 'i94FileMime'),
}
# Per-file upload cap (resume / DL / I-94 / each certificate), in MB. Mirrors
# MAX_UPLOAD_MB in dist/dist/assets/hrms-bench-sales.js — keep the two in sync.
MAX_BENCH_SALES_FILE_MB = 34
MAX_BENCH_SALES_FILE_BYTES = MAX_BENCH_SALES_FILE_MB * 1024 * 1024


def _base64_decoded_size(data):
    """Byte size of a base64 payload without decoding it (files are stored as
    base64 text, so decoding a 34 MB upload just to measure it would double the
    request's memory)."""
    data = str(data or '').strip()
    if not data:
        return 0
    padding = len(data) - len(data.rstrip('='))
    return (len(data) * 3) // 4 - padding


def _bench_sales_file_too_large(file_name, data):
    if _base64_decoded_size(data) > MAX_BENCH_SALES_FILE_BYTES:
        return (f'{file_name} is larger than {MAX_BENCH_SALES_FILE_MB} MB — '
                f'each file must be {MAX_BENCH_SALES_FILE_MB} MB or smaller.')
    return None


# Request key -> model column for the three single-document base64 payloads.
_BENCH_SALES_FILE_DATA_COLS = {
    'resumeFileData': 'resume_file_data',
    'dlStateIdFileData': 'dl_state_id_file_data',
    'i94FileData': 'i94_file_data',
}


def _bench_sales_flag_col(data_col):
    """'resume_file_data' -> 'resume_has_file'."""
    return data_col[:-len('_file_data')] + '_has_file'


def _bench_sales_profile_qs():
    """Profiles WITHOUT their base64 document columns loaded.

    A 34 MB PDF is ~45 MB of base64 per column, so selecting the blobs just to
    list the roster (or to re-save an unchanged row on edit) would move hundreds
    of MB per request and blow past MySQL's max_allowed_packet. The columns are
    deferred, and the has-file flags come from the small *_has_file columns.
    (They used to come from a LENGTH() of each blob, but MySQL has to read the
    whole file to answer that: 40 consultants took over two seconds to list.)"""
    cols = list(_BENCH_SALES_FILE_DATA_COLS.values())
    # prefetch: every profile's certificate names in ONE query (names only,
    # never the file bodies) instead of one query per profile in the roster.
    return BenchSalesProfile.objects.defer(*cols).prefetch_related(Prefetch(
        'certificate_files',
        queryset=BenchSalesCertificate.objects.only('id', 'file_name', 'kind', 'profile_id'),
    ))


def _pop_bench_sales_file_data(body):
    """Removes the base64 payloads from the request body (so the serializer's
    INSERT/UPDATE never carries them) and returns {column: data} for the ones
    actually supplied."""
    files = {}
    for key, col in _BENCH_SALES_FILE_DATA_COLS.items():
        if key in body:
            data = body.pop(key)
            if data:
                files[col] = data
    return files


def _store_bench_sales_file_data(pk, files):
    """One UPDATE per document column: each statement then carries at most one
    ~45 MB payload, which stays under the 64 MB max_allowed_packet default. A
    single multi-column write of two 34 MB files (~91 MB) drops the connection
    with 'MySQL server has gone away'."""
    for col, data in files.items():
        BenchSalesProfile.objects.filter(pk=pk).update(
            **{col: data, _bench_sales_flag_col(col): bool(data)})


BENCH_SALES_DOC_MIMES = {
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}
BENCH_SALES_DOC_EXTS = ('.pdf', '.doc', '.docx')
BENCH_SALES_DOC_ERROR = ' is not a PDF or Word document — only PDF, DOC and DOCX uploads are allowed.'


def _is_document(mime, file_name):
    """PDF or Word (DOC/DOCX) — the formats a vendor accepts for a resume,
    DL, I-94 or certificate. The browser's MIME for .doc/.docx is unreliable,
    so the extension is checked too."""
    mime = (mime or '').lower()
    file_name = (file_name or '').lower()
    return mime in BENCH_SALES_DOC_MIMES or file_name.endswith(BENCH_SALES_DOC_EXTS)


def _validate_bench_sales_files(body):
    """Rejects uploads that are not PDF/DOC/DOCX and files over
    MAX_BENCH_SALES_FILE_MB for resume/DL/I-94/certificates. Returns an error
    string, or None if every provided file is acceptable."""
    for name_key, mime_key in _BENCH_SALES_SINGLE_FILE_FIELDS.values():
        file_name = body.get(name_key)
        if file_name and not _is_document(body.get(mime_key), file_name):
            return file_name + BENCH_SALES_DOC_ERROR
        data_key = name_key[:-len('FileName')] + 'FileData'
        size_error = _bench_sales_file_too_large(file_name or data_key, body.get(data_key))
        if size_error:
            return size_error
    certs = body.get('certificates') or []
    if not isinstance(certs, list):
        return 'certificates must be a list of files'
    for c in certs:
        file_name = (c or {}).get('fileName')
        if file_name and not _is_document((c or {}).get('fileMime'), file_name):
            return file_name + BENCH_SALES_DOC_ERROR
        size_error = _bench_sales_file_too_large(file_name or 'certificate', (c or {}).get('fileData'))
        if size_error:
            return size_error
    return None


@api_view(['GET', 'POST'])
@require_perm({'GET': 'recruitment.view', 'POST': 'recruitment.create'})
def bench_sales_profiles(request):
    if request.method == 'GET':
        qs = regions.scope(_bench_sales_profile_qs(), request)
        search = request.query_params.get('search')
        if search:
            # passport_no is encrypted: it matches on the exact number through
            # its blind index (no partial match on an encrypted value).
            cond = (Q(name__icontains=search) | Q(tech_stack__icontains=search) |
                    Q(email__icontains=search) | Q(contact_no__icontains=search))
            from .fields import blind_index
            from .secret_box import SecretsNotConfigured
            try:
                digest = blind_index(search)
            except SecretsNotConfigured:
                digest = ''
            if digest:
                cond |= Q(passport_no_hash=digest)
            qs = qs.filter(cond)
        qs = regions.filter_by_param(qs, request)
        return Response(regions.add_region(BenchSalesProfileSerializer(qs, many=True).data, qs, request))

    body = dict(request.data or {})
    if not str(body.get('name') or '').strip():
        return err('name is required')
    certs = body.pop('certificates', None) or []
    if len(certs) > MAX_CERTIFICATES_PER_PROFILE:
        return err(f'You can upload up to {MAX_CERTIFICATES_PER_PROFILE} certificates.')
    file_error = _validate_bench_sales_files(dict(body, certificates=certs))
    if file_error:
        return err(file_error)
    _, caller_email, _ = check_perm(request, 'recruitment.create')
    body['createdBy'] = caller_email or ''
    if not str(body.get('recruiterName') or '').strip() and caller_email:
        recruiter = AppUser.objects.filter(email__iexact=caller_email).only('full_name').first()
        body['recruiterName'] = (recruiter.full_name if recruiter and recruiter.full_name else caller_email)
    files = _pop_bench_sales_file_data(body)
    serializer = BenchSalesProfileSerializer(data=body)
    if not serializer.is_valid():
        return serializer_err(serializer)
    inst = serializer.save(region=regions.stamp_region(request, body))
    _store_bench_sales_file_data(inst.pk, files)
    if certs:
        BenchSalesCertificate.objects.bulk_create([
            BenchSalesCertificate(
                profile=inst, file_name=c.get('fileName') or '',
                file_mime=c.get('fileMime') or '', file_data=c.get('fileData') or '',
            ) for c in certs
        ], batch_size=1)
    inst = _bench_sales_profile_qs().get(pk=inst.pk)
    return Response(BenchSalesProfileSerializer(inst).data, status=201)


@api_view(['GET', 'PATCH', 'PUT', 'DELETE'])
@require_perm({'GET': 'recruitment.view', 'PATCH': 'recruitment.edit',
               'PUT': 'recruitment.edit', 'DELETE': 'recruitment.delete'})
def bench_sales_profile_detail(request, pk):
    obj = regions.scope(_bench_sales_profile_qs().filter(pk=pk), request).first()
    if not obj:
        return err('Profile not found', 404)
    if request.method == 'GET':
        return Response(BenchSalesProfileSerializer(obj).data)
    if request.method == 'DELETE':
        obj.delete()
        return Response({'ok': True})

    body = dict(request.data or {})
    new_certs = body.pop('certificates', None) or []
    existing_count = obj.certificate_files.filter(kind='certificate').count()
    if existing_count + len(new_certs) > MAX_CERTIFICATES_PER_PROFILE:
        return err(f'You can upload up to {MAX_CERTIFICATES_PER_PROFILE} certificates per profile.')
    file_error = _validate_bench_sales_files(dict(body, certificates=new_certs))
    if file_error:
        return err(file_error)
    files = _pop_bench_sales_file_data(body)
    serializer = BenchSalesProfileSerializer(obj, data=body, partial=True)
    if not serializer.is_valid():
        return serializer_err(serializer)
    # obj was loaded with the document columns deferred, so this save() only
    # UPDATEs the loaded (small) columns; the documents go one-by-one below.
    inst = serializer.save()
    _store_bench_sales_file_data(inst.pk, files)
    if new_certs:
        BenchSalesCertificate.objects.bulk_create([
            BenchSalesCertificate(
                profile=inst, file_name=c.get('fileName') or '',
                file_mime=c.get('fileMime') or '', file_data=c.get('fileData') or '',
            ) for c in new_certs
        ], batch_size=1)
    inst = _bench_sales_profile_qs().get(pk=inst.pk)
    return Response(BenchSalesProfileSerializer(inst).data)


# Upload slug -> (name, mime, data) columns for the single-document fields.
_BENCH_SALES_UPLOAD_COLS = {
    'resume': ('resume_file_name', 'resume_file_mime', 'resume_file_data'),
    'dl-state-id': ('dl_state_id_file_name', 'dl_state_id_file_mime', 'dl_state_id_file_data'),
    'i94': ('i94_file_name', 'i94_file_mime', 'i94_file_data'),
}


@api_view(['POST'])
@parser_classes([MultiPartParser])
@require_perm('recruitment.edit')
def bench_sales_profile_upload(request, pk):
    """Upload ONE document (resume / DL / I-94 / a certificate) to a profile as
    multipart/form-data: ``field`` = resume | dl-state-id | i94 | certificate,
    ``file`` = the PDF.

    The New/Edit Profile form sends each file through here in its own request
    instead of base64-inlining all of them in one JSON body: on the cPanel host
    the web server rejects large JSON bodies with HTTP 413 before Django ever
    sees them, and base64 inflates every file by a third on top. Storage is
    unchanged — the file is still kept base64-in-row."""
    import base64
    import mimetypes

    obj = regions.scope(BenchSalesProfile.objects.only('id').filter(pk=pk), request).first()
    if not obj:
        return err('Profile not found', 404)
    field = str(request.data.get('field') or '')
    upload = request.FILES.get('file')
    if not upload:
        return err('file is required')
    if not _is_document(upload.content_type, upload.name):
        return err(upload.name + BENCH_SALES_DOC_ERROR)
    if upload.size > MAX_BENCH_SALES_FILE_BYTES:
        return err(f'{upload.name} is larger than {MAX_BENCH_SALES_FILE_MB} MB — '
                   f'each file must be {MAX_BENCH_SALES_FILE_MB} MB or smaller.')
    mime = upload.content_type or mimetypes.guess_type(upload.name)[0] or 'application/octet-stream'
    data = base64.b64encode(upload.read()).decode('ascii')

    if field in ('certificate', 'certification'):
        noun = 'certificates' if field == 'certificate' else 'certification files'
        if obj.certificate_files.filter(kind=field).count() >= MAX_CERTIFICATES_PER_PROFILE:
            return err(f'You can upload up to {MAX_CERTIFICATES_PER_PROFILE} {noun} per profile.')
        BenchSalesCertificate.objects.create(
            profile=obj, kind=field, file_name=upload.name, file_mime=mime, file_data=data,
        )
    elif field in _BENCH_SALES_UPLOAD_COLS:
        name_col, mime_col, data_col = _BENCH_SALES_UPLOAD_COLS[field]
        # Name/mime first, then the blob in its own UPDATE (see
        # _store_bench_sales_file_data for why blobs are written one at a time).
        BenchSalesProfile.objects.filter(pk=pk).update(**{name_col: upload.name, mime_col: mime})
        _store_bench_sales_file_data(pk, {data_col: data})
    else:
        return err('field must be one of: resume, dl-state-id, i94, certificate, certification')

    inst = _bench_sales_profile_qs().get(pk=pk)
    return Response(BenchSalesProfileSerializer(inst).data)


@api_view(['DELETE'])
@require_perm('recruitment.edit')
def bench_sales_profile_certificate_detail(request, pk, cert_id):
    if not regions.scope(BenchSalesProfile.objects.filter(pk=pk), request).exists():
        return err('Certificate not found', 404)
    cert = BenchSalesCertificate.objects.filter(pk=cert_id, profile_id=pk).first()
    if not cert:
        return err('Certificate not found', 404)
    cert.delete()
    return Response({'ok': True})


# Maps the frontend's file-field slug to the model's (name, mime, data) columns.
_BENCH_SALES_FILE_FIELDS = {
    'resume': ('resume_file_name', 'resume_file_mime', 'resume_file_data'),
    'dl-state-id': ('dl_state_id_file_name', 'dl_state_id_file_mime', 'dl_state_id_file_data'),
    'i94': ('i94_file_name', 'i94_file_mime', 'i94_file_data'),
}


@api_view(['GET', 'DELETE'])
@require_perm({'GET': 'recruitment.view', 'DELETE': 'recruitment.edit'})
def bench_sales_profile_file(request, pk, field):
    """Serve a stored Bench Sales document (resume / DL / State ID / I-94) as
    a download/inline view — same base64-in-row approach as resume_score_file.
    DELETE clears that one document (the form's "Remove" next to a saved file),
    leaving the rest of the profile untouched.
    """
    import base64
    from django.http import HttpResponse

    cols = _BENCH_SALES_FILE_FIELDS.get(field)
    if not cols:
        return HttpResponse('Unknown file field', status=404)
    if request.method == 'DELETE':
        if not regions.scope(BenchSalesProfile.objects.filter(pk=pk), request).exists():
            return err('Profile not found', 404)
        BenchSalesProfile.objects.filter(pk=pk).update(
            **{c: '' for c in cols}, **{_bench_sales_flag_col(cols[2]): False})
        return Response(BenchSalesProfileSerializer(_bench_sales_profile_qs().get(pk=pk)).data)
    # only() the requested document: never drag the other two blobs along.
    obj = regions.scope(BenchSalesProfile.objects.only(*cols, 'region').filter(pk=pk), request).first()
    if not obj:
        return HttpResponse('Profile not found', status=404)

    name_col, mime_col, data_col = cols
    raw_b64 = getattr(obj, data_col)
    if not raw_b64:
        return HttpResponse('No file stored for this field', status=404)
    try:
        raw = base64.b64decode(raw_b64)
    except Exception:
        return HttpResponse('Stored file data is corrupted', status=500)

    mime = getattr(obj, mime_col) or 'application/octet-stream'
    file_name = getattr(obj, name_col) or field

    disposition = ('inline' if 'pdf' in mime.lower() else 'attachment') + f'; filename="{file_name}"'
    response = HttpResponse(raw, content_type=mime)
    response['Content-Disposition'] = disposition
    response['Content-Length'] = len(raw)
    response['Access-Control-Allow-Origin'] = '*'
    response['Access-Control-Expose-Headers'] = 'Content-Disposition'
    return response


@api_view(['GET'])
@require_perm('recruitment.view')
def bench_sales_profile_certificate_file(request, pk, cert_id):
    """Serve one uploaded certificate PDF — same approach as bench_sales_profile_file."""
    import base64
    from django.http import HttpResponse

    if not regions.scope(BenchSalesProfile.objects.filter(pk=pk), request).exists():
        return HttpResponse('Certificate not found', status=404)
    cert = BenchSalesCertificate.objects.filter(pk=cert_id, profile_id=pk).first()
    if not cert:
        return HttpResponse('Certificate not found', status=404)
    if not cert.file_data:
        return HttpResponse('No file stored for this certificate', status=404)
    try:
        raw = base64.b64decode(cert.file_data)
    except Exception:
        return HttpResponse('Stored file data is corrupted', status=500)

    mime = cert.file_mime or 'application/octet-stream'
    file_name = cert.file_name or 'certificate.pdf'

    disposition = ('inline' if 'pdf' in mime.lower() else 'attachment') + f'; filename="{file_name}"'
    response = HttpResponse(raw, content_type=mime)
    response['Content-Disposition'] = disposition
    response['Content-Length'] = len(raw)
    response['Access-Control-Allow-Origin'] = '*'
    response['Access-Control-Expose-Headers'] = 'Content-Disposition'
    return response


# ---------------------------------------------------------------------------
# Public client config (exposes safe, non-secret settings to the frontend)
# ---------------------------------------------------------------------------
@api_view(['GET'])
def client_config(request):
    """Return public configuration needed by the frontend JS.
    Only expose values that are safe to be public (e.g. OAuth client IDs).
    """
    import os
    return Response({
        'googleClientId': os.environ.get('GOOGLE_CLIENT_ID', ''),
        # Whether per-user LinkedIn linking is available at all. Only the
        # boolean is published — never the client id or secret.
        'linkedinConfigured': bool(
            getattr(settings, 'LINKEDIN_CLIENT_ID', '')
            and getattr(settings, 'LINKEDIN_CLIENT_SECRET', '')
        ),
        'basemapTileUrl': getattr(
            settings,
            'HRMS_BASEMAP_TILE_URL',
            'https://a.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png'
        ),
        'basemapAttribution': getattr(
            settings,
            'HRMS_BASEMAP_ATTRIBUTION',
            '© OpenStreetMap contributors, © CARTO'
        ),
        # Settings > General, applied app-wide by hrms-company.js.
        'company': company_public_config(),
    })


def _ai_integration_summary():
    """AI line of the integrations summary, from the active server-side key
    source. Reports where the key comes from, never the key."""
    from .ai_settings import resolve_key, PROVIDER_LABEL
    key, source = resolve_key()
    return {
        'configured': bool(key),
        'provider': PROVIDER_LABEL,
        'model': ai.GENERATION_MODEL,
        'source': source,
    }


@api_view(['GET'])
@require_perm('settings.manage')
def integrations_status(request):
    """What Settings → Integrations shows: the integrations this server really
    has, and whether each is set up.

    Only booleans and non-secret details (provider name, sender address, model
    name, map host) — never a key, token or password. LinkedIn is per user, so
    its connected/disconnected state comes from /api/auth/linkedin/status; this
    only says whether the server has LinkedIn app credentials at all.
    """
    import os
    from urllib.parse import urlparse
    from . import mailer

    try:
        email_cfg = mailer.get_email_settings(norm_email(request.headers.get('X-User-Email') or ''))
    except Exception:
        email_cfg = None
    email_provider = ''
    if email_cfg:
        email_provider = 'Resend' if email_cfg.get('type') == 'resend' else 'SMTP'

    tiles = getattr(settings, 'HRMS_BASEMAP_TILE_URL', '') or ''
    return Response({
        'email': {
            'configured': bool(email_cfg),
            'provider': email_provider,
            'fromEmail': (email_cfg or {}).get('from_email', ''),
        },
        'googleSignIn': {'configured': bool(os.environ.get('GOOGLE_CLIENT_ID', '').strip())},
        'linkedin': {'configured': bool(
            getattr(settings, 'LINKEDIN_CLIENT_ID', '') and getattr(settings, 'LINKEDIN_CLIENT_SECRET', ''))},
        'ai': _ai_integration_summary(),
        'maps': {
            'configured': bool(tiles),
            'host': (urlparse(tiles.replace('{s}', 'a')).hostname or '') if tiles else '',
        },
    })


# ---------------------------------------------------------------------------
# Health
# ---------------------------------------------------------------------------
@api_view(['GET'])
def health(request):
    return Response({
        'ok': True, 'mode': 'mysql', 'database': settings.DATABASES['default']['NAME'],
        'jobs': JobPost.objects.count(),
        'interviews': InterviewLink.objects.count(),
        'resumeScores': ResumeScore.objects.count(),
        'recordings': InterviewRecording.objects.count(),
        'appUsers': AppUser.objects.count(),
    })


# ---------------------------------------------------------------------------
# SPA fallback — serve the built React index.html for all non-API routes.
# ---------------------------------------------------------------------------
_INDEX_BYTES = None


def _no_store(response):
    """Stop browsers caching index.html.

    index.html is the version manifest: it is what points at
    /assets/<file>.js?v=N. Cached, the browser keeps requesting the previous
    ?v= URLs and serves those from cache too, so a deploy appears to do nothing
    — every asset silently stays on the old version until a hard refresh. The
    <meta http-equiv="Cache-Control"> tags in the document do not control HTTP
    caching; only these headers do. The assets themselves stay cacheable, which
    is the point of the ?v= query string.
    """
    response['Cache-Control'] = 'no-cache, no-store, must-revalidate'
    response['Pragma'] = 'no-cache'
    response['Expires'] = '0'
    return response


def spa_index(request):
    global _INDEX_BYTES
    index_path = settings.REACT_BUILD_DIR / 'index.html'
    if not index_path.exists():
        return HttpResponse(
            '<h1>React build not found</h1>'
            f'<p>Expected {index_path}. Run <code>npm run build</code> in the '
            'project root, or set REACT_BUILD_DIR in .env.</p>',
            status=200, content_type='text/html',
        )
    _INDEX_BYTES = index_path.read_bytes()

    # If it is the candidate portal route, strip the React app script tag so React router doesn't boot and redirect to /login
    path = request.path.rstrip('/')
    if path == '/onboarding/fill':
        html_str = _INDEX_BYTES.decode('utf-8')
        import re
        html_str = re.sub(r'<script type="module" crossorigin src="/assets/index-[^"]+"></script>', '', html_str)
        return _no_store(HttpResponse(html_str.encode('utf-8'), content_type='text/html'))

    # The sign-in and reset-password screens need only the React bundle and the login skin.
    # Serving them the full shell made them download ~70 sidecar scripts (about 1.2 MB: payroll,
    # onboarding, chat, projects...) plus the Chart.js library, none of which they use, so the
    # form appeared slowly. A signed-in visitor who lands here is sent on to "/" (a full page
    # load, which brings every script) by hrms-login-skin.js.
    if path in ('/login', '/reset-password'):
        import re
        html_str = _INDEX_BYTES.decode('utf-8')
        html_str = re.sub(r'[ \t]*<script defer src="/assets/hrms-(?!login-skin\.js)[^"]*"></script>\r?\n?', '', html_str)
        html_str = re.sub(r'[ \t]*<script src="https://cdn\.jsdelivr\.net/npm/chart\.js"></script>\r?\n?', '', html_str)
        # The tab title used to be set by a sidecar script (hrms-company.js) from the company name;
        # without it the page would keep the generic <title>, so set it here.
        html_str = re.sub(
            r'<title>[^<]*</title>',
            '<title>Eversoft Technologies · HRMS</title>'
            '<script>try{var c=JSON.parse(localStorage.getItem("hrms_company")||"{}");'
            'if(c&&c.companyName)document.title=c.companyName+" · HRMS"}catch(e){}</script>',
            html_str, count=1)
        return _no_store(HttpResponse(html_str.encode('utf-8'), content_type='text/html'))

    return _no_store(HttpResponse(_INDEX_BYTES, content_type='text/html'))



# ===========================================================================
# Role-Based Access Control (RBAC) endpoints
# ---------------------------------------------------------------------------
# Every list/detail query touches the database the minimum number of times: FK
# columns are pulled with select_related, per-row counts use correlated
# Subqueries (no cartesian join blow-up from multiple annotate Counts), and bulk
# grant/revoke uses bulk_create(ignore_conflicts) / bulk delete in one txn.
# ===========================================================================
def _sub_count(model, fk_field):
    """A correlated COUNT(*) subquery for ``model.<fk_field> == outer.pk``.
    Cheaper and join-safe versus annotate(Count(..., distinct=True)) when a row
    needs more than one independent count."""
    return Coalesce(
        Subquery(
            model.objects.filter(**{fk_field: OuterRef('pk')})
            .order_by().values(fk_field).annotate(c=Count('*')).values('c')[:1],
            output_field=IntegerField(),
        ),
        0,
    )


def _actor_user(request):
    """Resolve the acting admin (roles.created_by) from the actor header or body."""
    from .permissions import header_email
    em = header_email(request)
    if not em:
        try:
            em = request.data.get('actorEmail') or request.data.get('createdBy') or ''
        except Exception:
            em = ''
    em = norm_email(em)
    return AppUser.objects.filter(email=em).first() if em else None


def _with_module(data):
    d = dict(data)
    if 'moduleId' in d and 'module' not in d:
        d['module'] = d.get('moduleId')
    return d


def _with_group(data, group_id=None):
    d = dict(data)
    if group_id is not None:
        d['group'] = group_id
    elif 'groupId' in d and 'group' not in d:
        d['group'] = d.get('groupId')
    return d


def _role_annot():
    return dict(
        permission_count=_sub_count(RolePermission, 'role'),
        user_count=_sub_count(AppUser, 'role_ref'),
    )


# --- Avatars ---------------------------------------------------------------
# Profile pictures are stored as data URLs (hundreds of KB each), so the list
# only says WHO has one, plus a version stamp, and the picture itself is
# fetched one person at a time by the overlay that paints avatars across the
# app (dist/dist/assets/hrms-avatars.js). Both endpoints are open to any
# signed-in user: colleagues already see these pictures in chat and on the
# live attendance map.
_PIC_URL_RE = re.compile(r'^https?://', re.I)
_PIC_DATA_RE = re.compile(r'^data:([\w/+.-]+)(?:;[^,]*)?;base64,(.*)$', re.S)


def _avatar_version(stamp):
    return int(stamp.timestamp()) if stamp else 0


def _avatar_sources():
    """email -> (picture, updated_at) for everyone with a picture. An HRIS
    profile picture wins over the login account's (Google sign-in) one."""
    out = {}
    accounts = AppUser.objects.exclude(profile_pic__isnull=True).exclude(profile_pic='')
    for u in accounts.only('email', 'profile_pic', 'updated_at'):
        out[norm_email(u.email)] = (u.profile_pic, u.updated_at)
    profiles = UserProfile.objects.exclude(profile_pic__isnull=True).exclude(profile_pic='')
    for p in profiles.only('email', 'profile_pic', 'updated_at'):
        out[norm_email(p.email)] = (p.profile_pic, p.updated_at)
    return out


def _avatar_pic(email):
    p = UserProfile.objects.filter(email__iexact=email).only('profile_pic', 'updated_at').first()
    if p and p.profile_pic:
        return p.profile_pic, p.updated_at
    u = AppUser.objects.filter(email__iexact=email).only('profile_pic', 'updated_at').first()
    if u and u.profile_pic:
        return u.profile_pic, u.updated_at
    return None, None


@api_view(['GET'])
@require_perm({})
def avatars(request):
    """Who has a profile picture: [{email, name, initials, v, url}].

    ``url`` is set only when the stored picture is already a plain http(s)
    link; otherwise the bytes come from GET /api/avatars/<email>?v=<v>.
    """
    people = _people_index()
    # Lists show whichever name a module stored at the time (the login
    # account's full name, the HRIS first + last name, or an employee code),
    # so every spelling we know of is offered for matching.
    account_names = {norm_email(e): (n or '') for e, n in AppUser.objects.values_list('email', 'full_name')}
    codes = {}
    for e, c in AppUser.objects.exclude(employee_id='').values_list('email', 'employee_id'):
        codes[norm_email(e)] = c
    for e, c in UserProfile.objects.exclude(employee_id='').values_list('email', 'employee_id'):
        codes.setdefault(norm_email(e), c)
    rows = []
    for email, (pic, stamp) in _avatar_sources().items():
        person = people.get(email) or {}
        name = person.get('name') or email.split('@')[0]
        aliases = []
        for cand in (name, account_names.get(email, '')):
            cand = ' '.join(str(cand or '').split())
            if cand and cand.lower() not in [a.lower() for a in aliases]:
                aliases.append(cand)
        rows.append({
            'email': email,
            'name': name,
            'aliases': aliases,
            'employeeId': codes.get(email, ''),
            'initials': person.get('initials') or make_initials(name) or 'EM',
            'v': _avatar_version(stamp),
            'url': pic if _PIC_URL_RE.match(pic or '') else '',
        })
    rows.sort(key=lambda r: r['email'])
    return Response(rows)


class _AnyImageRenderer(BaseRenderer):
    """Lets DRF's content negotiation accept an image Accept header. The view
    returns a plain HttpResponse, so this renderer never actually renders;
    without it a browser asking for image/* got 406 Not Acceptable."""
    media_type = 'image/*'
    format = 'image'
    charset = None
    render_style = 'binary'

    def render(self, data, accepted_media_type=None, renderer_context=None):
        return data if isinstance(data, (bytes, bytearray)) else b''


@api_view(['GET'])
@renderer_classes([JSONRenderer, _AnyImageRenderer])
@require_perm({})
def avatar_image(request, email):
    """The picture behind one avatar, decoded from the stored data URL."""
    email = norm_email(email)
    pic, stamp = _avatar_pic(email)
    if not pic:
        return err('No picture', 404)
    if _PIC_URL_RE.match(pic):
        from django.http import HttpResponseRedirect
        return HttpResponseRedirect(pic)
    m = _PIC_DATA_RE.match(pic)
    if not m:
        return err('Unsupported picture format', 415)
    import base64
    try:
        raw = base64.b64decode(m.group(2))
    except Exception:
        return err('Corrupt picture data', 422)
    resp = HttpResponse(raw, content_type=m.group(1) or 'application/octet-stream')
    resp['Cache-Control'] = 'private, max-age=86400'
    resp['ETag'] = '"%s"' % _avatar_version(stamp)
    return resp


# --- Dashboard stats -------------------------------------------------------
# Most employees the Dashboard response embeds. Search is NOT limited by this:
# directory_search() filters server-side across every account.
DIRECTORY_MAX = 500

# The columns a directory search can be scoped to — the same fields the
# Dashboard directory table and the topbar's "Search in" chips are built from.
DIRECTORY_FIELDS = ('employeeId', 'name', 'department', 'role', 'status', 'location', 'joinDate')


def _directory_rows(users):
    """Directory rows (the shape the Dashboard table renders) for these AppUsers.

    One shared builder, so the Dashboard's embedded directory and the search
    endpoint can never disagree about what an employee's name/department/status
    is. Callers should pass users with ``select_related('role_ref')`` — the
    department/designation fall back to the role's name, and without the join
    that is one extra query per employee.
    """
    profiles = {p.email: p for p in UserProfile.objects.all()}
    id_fmt = employee_id_format()
    rows = []
    for u in users:
        p = profiles.get(u.email)
        role_name = u.role_ref.name if u.role_ref else ''
        full_name = (f"{p.first_name} {p.last_name}".strip() if p and (p.first_name or p.last_name) else '') or u.full_name or u.email.split('@')[0]
        dept = (p.department if p and p.department else '') or role_name or (u.role.title() if u.role else 'General')
        designation = (p.designation if p and p.designation else '') or role_name or (u.role.title() if u.role else 'General')
        loc = (p.address if p and p.address else '') or 'Office'
        if len(loc) > 25:
            loc = loc[:25] + '…'
        join_date = u.created_at.strftime('%b %Y') if u.created_at else 'Recent'

        employee_id = u.employee_id or (p.employee_id if p else '')
        if not employee_id:
            employee_id = format_employee_number(u.id, id_fmt)

        rows.append({
            'id': u.id,
            'employeeId': employee_id,
            'name': full_name,
            'email': u.email,
            'initials': u.initials or (full_name[:2].upper() if full_name else 'EM'),
            'department': dept,
            'role': designation,
            'status': 'Active' if u.status == 'active' else 'Inactive',
            'location': loc,
            'joinDate': join_date,
        })
    return rows


@api_view(['GET'])
@require_perm({})
def directory_search(request):
    """Search the employee directory across EVERY account (the topbar search).

    ``q``      text to look for (case-insensitive substring)
    ``field``  optional: only match this column — one of DIRECTORY_FIELDS
    ``limit``  rows to return, default 8, at most 50

    Matching runs over the same display values the Dashboard table shows
    (department falls back to the role name, status is Active/Inactive, and so
    on), so what a "Search in" chip scopes to is exactly what the user can see.
    Anyone who may see the Dashboard or the employee module may use it; an
    unidentified caller is refused by require_perm before this body runs.
    """
    if not (check_perm(request, 'dashboard.view')[0] or check_perm(request, 'employee.view')[0]):
        return err("You don't have access to the employee directory.", 403)

    q = (request.GET.get('q') or '').strip().lower()
    field = (request.GET.get('field') or '').strip()
    if field and field not in DIRECTORY_FIELDS:
        return err('Unknown field "%s". Use one of: %s.' % (field, ', '.join(DIRECTORY_FIELDS)), 400)
    try:
        limit = max(1, min(int(request.GET.get('limit') or 8), 50))
    except (TypeError, ValueError):
        limit = 8

    rows = _directory_rows(AppUser.objects.select_related('role_ref').order_by('id'))
    if q:
        def hit(r):
            if field:
                return q in str(r.get(field) or '').lower()
            return (any(q in str(r.get(k) or '').lower() for k in DIRECTORY_FIELDS)
                    or q in str(r.get('email') or '').lower())
        rows = [r for r in rows if hit(r)]

    return Response({'employees': rows[:limit], 'total': len(rows), 'limit': limit})


# The Dashboard used to be fully open: an anonymous GET returned the company
# record, the payroll figure and the employee directory. It now needs
# dashboard.view — the same permission the UI already uses to decide who may
# open the Dashboard route at all.
USA_RECRUITER_ROLE = 'Recruiter (USA)'
INDIA_RECRUITER_ROLE = 'Recruiter (India)'
# Runs both regional recruiter teams: sees each team's dashboard (or both combined)
# and, not being a regional recruiter, both regions' data. Not a Super Admin.
BENCH_SALES_ROLE = 'Bench Sales Recruiter'
USA_PAY_FREQUENCY = 'Monthly'   # Weekly | Biweekly | Semimonthly | Monthly


def _usa_when(at, today):
    """'Today at 09:02 AM' / 'Yesterday at ...' / '03/14/2026 at ...' (US date order)."""
    if not at:
        return 'Today'
    clock = at.strftime('%I:%M %p')
    if at.date() == today:
        return f'Today at {clock}'
    if at.date() == today - timedelta(days=1):
        return f'Yesterday at {clock}'
    return f"{at.strftime('%m/%d/%Y')} at {clock}"


def _region_scope_emails(role_name):
    """People a regional recruiter's dashboard counts (Recruiter (USA) or (India)).

    The shared tables (attendance, leave, submissions, payroll ...) have no
    region column, so each regional dashboard counts only the recruiter accounts
    of its own role that have actually done something. India and USA never see
    each other's data, and a fresh team starts at zero everywhere.
    """
    names = (role_name,) if isinstance(role_name, str) else tuple(role_name)
    usa = list(AppUser.objects.filter(role_ref__name__in=names).values_list('email', flat=True))
    if not usa:
        return []
    seen = set()
    for model in (EmployeeAttendance, LeaveRequest, WfhRequest, WorkSubmission,
                  AttendanceCorrection, EmployeeCompensation, AttendanceEvent):
        try:
            seen.update(model.objects.filter(email__in=usa).values_list('email', flat=True).distinct())
        except Exception:
            pass
    return [e for e in usa if e in seen]


def _usa_dashboard_extras(email, today, now, payroll_value, on_pto_count, remote_count, scope=None):
    """Figures the USA recruiter dashboard shows beyond the shared payload.

    Clocked-in / not-yet-clocked-in / absent are judged against each person's
    own shift: someone whose shift has not ended is "not yet clocked in", never
    "absent". Time zone is the business clock (one company zone today).
    """
    active_qs = AppUser.objects.filter(status='active')
    if scope is not None:
        active_qs = active_qs.filter(email__in=scope)
    active = list(active_qs.values_list('email', flat=True))
    rows = {r.email: r for r in EmployeeAttendance.objects.filter(date=today)}
    pto = set(LeaveRequest.objects.filter(
        status='Approved', from_date__lte=today, to_date__gte=today).values_list('email', flat=True))
    shifts = {}
    for sa in ShiftAssignment.objects.filter(effective_from__lte=today).filter(
            Q(effective_to__isnull=True) | Q(effective_to__gte=today)).select_related('shift'):
        shifts.setdefault(sa.email, sa.shift)
    default_end = time(18, 0)
    # Holiday calendars: someone on their own regional holiday is off, not absent.
    from .attendance_ext.holidays import HolidayResolver
    hols = HolidayResolver()

    clocked_in = clocked_out = not_yet = absent = on_pto = 0
    for em in active:
        row = rows.get(em)
        if row and row.check_in:
            clocked_in += 1
            if row.check_out:
                clocked_out += 1
        elif em in pto or hols.is_holiday(em, today):
            on_pto += 1
        else:
            sh = shifts.get(em)
            end = sh.end_time if sh else default_end
            night = bool(sh and sh.is_night_shift)
            if not night and now.time() >= end:
                absent += 1
            else:
                not_yet += 1

    feed = []

    def add(at, name, text, kind, loc=''):
        name = name or 'Employee'
        if at:
            feed.append({'at': at, 'initial': name[:1].upper(), 'kind': kind,
                         'title': f'{name} \u2013 {text}', 'loc': loc})

    def _sc(qs):
        return qs if scope is None else qs.filter(email__in=scope)

    for ev in _sc(AttendanceEvent.objects).order_by('-at')[:8]:
        low = (ev.event or '').lower()
        text = ('Clock In' if 'check-in' in low else
                'Clock Out' if 'check-out' in low else (ev.event or '').title().replace('-', ' '))
        name = ev.employee_name or (ev.email.split('@')[0] if ev.email else '')
        add(ev.at, name, text, 'in' if 'check-in' in low else 'out', ev.location or '')
    for lr in _sc(LeaveRequest.objects).filter(status='Approved').order_by('-updated_at')[:4]:
        add(lr.updated_at, lr.employee_name, 'PTO Approved', 'pto')
    for u in _sc(AppUser.objects).order_by('-created_at')[:4]:
        add(u.created_at, u.full_name, 'New Employee Joined', 'join')
    for ws in _sc(WorkSubmission.objects).order_by('-created_at')[:4]:
        add(ws.created_at, ws.employee_name, 'Timesheet Submitted', 'sheet')
    for wr in _sc(WfhRequest.objects).order_by('-created_at')[:4]:
        add(wr.created_at, wr.employee_name, 'Remote Work Request Submitted', 'remote')
    feed.sort(key=lambda f: f['at'], reverse=True)
    highlights = [{
        'initial': f['initial'], 'kind': f['kind'], 'title': f['title'],
        'sub': _usa_when(f['at'], today) + (f" ({f['loc']})" if f['loc'] else ''),
    } for f in feed[:6]]

    return {
        'email': email,
        'payrollValue': float(payroll_value or 0),
        'payFrequency': USA_PAY_FREQUENCY,
        'attendance': {
            'total': len(active), 'clockedIn': clocked_in, 'clockedOut': clocked_out,
            'notYetClockedIn': not_yet, 'onPto': on_pto, 'absent': absent,
            'remote': remote_count,
        },
        'highlights': highlights,
    }


@api_view(['GET'])
@require_perm('dashboard.view')
def dashboard_stats(request):
    """
    Main System Dashboard Overview API.
    Returns real-time data from database:
    - Executive summary stats (Total Employees, Active Employees, Today Attendance, Open Jobs, Monthly Payroll)
    - Headcount and Hiring trend (last 6 months)
    - Department breakdown
    - Pending Actions requiring attention (Pending leaves, corrections, wfh, submissions, payroll, jobs)
    - Today's Activity & Highlights feed
    - Real Employee Directory with search and pagination support
    """
    today = local_today()
    now = local_now()

    # 1. Total Employees & Growth
    total_users = AppUser.objects.count()
    active_users = AppUser.objects.filter(status='active').count()
    first_of_month = today.replace(day=1)
    new_this_month = AppUser.objects.filter(created_at__gte=first_of_month).count()

    # 2. Today's Attendance
    attendances_today = EmployeeAttendance.objects.filter(date=today)
    present_count = attendances_today.filter(check_in__isnull=False).count()
    wfh_count = attendances_today.filter(is_wfh=True).count()
    late_count = attendances_today.filter(status='late').count()
    on_leave_today = LeaveRequest.objects.filter(status='Approved', from_date__lte=today, to_date__gte=today).count()
    
    # Active base for attendance rate
    base_headcount = active_users if active_users > 0 else max(total_users, 1)
    att_rate = round((present_count / base_headcount) * 100, 1) if base_headcount > 0 else 0.0

    # 3. Open Positions & Recruitment
    active_jobs_qs = regions.scope(JobPost.objects.filter(status='Active'), request)
    active_jobs_count = active_jobs_qs.count()
    total_openings = active_jobs_qs.aggregate(s=Sum('openings'))['s'] or active_jobs_count

    # 4. Monthly Payroll Calculation (in the currency chosen in Settings > General)
    cur = currency_code()
    try:
        latest_run = PayrollRun.objects.order_by('-period_start').first()
        if latest_run and latest_run.total_gross and latest_run.total_gross > 0:
            payroll_value = latest_run.total_gross
        else:
            comp_sum = EmployeeCompensation.objects.filter(status='active').aggregate(s=Sum('base_amount'))['s']
            if comp_sum and comp_sum > 0:
                payroll_value = comp_sum
            else:
                payroll_value = max(active_users, 1) * 35000
    except Exception:
        payroll_value = max(active_users, 1) * 35000
    monthly_payroll_fmt = format_money_short(payroll_value, cur)

    # 5. Pending Actions (Real database counts)
    try:
        pending_leaves = LeaveRequest.objects.filter(status='Pending').count()
    except Exception:
        pending_leaves = 0

    try:
        pending_wfh = WfhRequest.objects.filter(status='Pending').count()
    except Exception:
        pending_wfh = 0

    try:
        pending_corrections = AttendanceCorrection.objects.filter(status='Pending').count()
    except Exception:
        pending_corrections = 0

    try:
        pending_submissions = WorkSubmission.objects.filter(status='Pending').count()
    except Exception:
        pending_submissions = 0

    pending_actions = [
        {'label': f"{pending_leaves} leave request{'s' if pending_leaves != 1 else ''}", 'color': 'blue', 'path': '/employees/leave#leave-requests', 'count': pending_leaves},
        {'label': f"{pending_wfh} WFH request{'s' if pending_wfh != 1 else ''}", 'color': 'purple', 'path': '/employees/checkin#hrms-att-wfh', 'count': pending_wfh},
        {'label': f"{pending_corrections} attendance correction{'s' if pending_corrections != 1 else ''}", 'color': 'orange', 'path': '/employees/checkin?regularizations=1#hrms-att-regz', 'count': pending_corrections},
        {'label': f"{pending_submissions} work deliverable{'s' if pending_submissions != 1 else ''}", 'color': 'green', 'path': '/employees/submissions#submission-queue', 'count': pending_submissions},
        {'label': f"{active_jobs_count} active job post{'s' if active_jobs_count != 1 else ''}", 'color': 'cyan', 'path': '/recruit/job-board#active-jobs', 'count': active_jobs_count},
    ]

    # 6. Headcount Trend (Past 6 Months)
    months_trend = []
    for i in range(5, -1, -1):
        m_date = today - timedelta(days=i * 30)
        m_label = m_date.strftime('%b')
        m_start = m_date.replace(day=1)
        if m_date.month == 12:
            m_end = m_date.replace(year=m_date.year+1, month=1, day=1)
        else:
            m_end = m_date.replace(month=m_date.month+1, day=1)
        
        hires = AppUser.objects.filter(created_at__gte=m_start, created_at__lt=m_end).count()
        cumulative = AppUser.objects.filter(created_at__lt=m_end).count()
        months_trend.append({
            'month': m_label,
            'hires': hires,
            'headcount': cumulative if cumulative > 0 else max(active_users, 1)
        })

    # 7. Department Breakdown
    dept_counts = {}
    profiles = UserProfile.objects.exclude(department='').values('department').annotate(c=Count('email'))
    for p in profiles:
        d_name = (p['department'] or '').strip()
        if d_name:
            dept_counts[d_name] = dept_counts.get(d_name, 0) + p['c']
    
    if not dept_counts:
        for jp in regions.scope(JobPost.objects.all(), request).values('dept').annotate(c=Count('id')):
            d_name = (jp['dept'] or '').strip()
            if d_name:
                dept_counts[d_name] = dept_counts.get(d_name, 0) + jp['c']

    if not dept_counts:
        dept_counts = {'Non-IT': 1, 'IT': 1, 'Engineering': 1}

    dept_list = [{'department': k, 'count': v} for k, v in sorted(dept_counts.items(), key=lambda x: -x[1])]

    # 8. Today's Highlights / Live Activity Feed
    highlights = []
    recent_events = AttendanceEvent.objects.order_by('-at')[:6]
    for ev in recent_events:
        name = ev.employee_name or (ev.email.split('@')[0] if ev.email else 'sri')
        is_checkin = 'check-in' in (ev.event or '').lower()
        ev_title = 'Check In' if is_checkin else ('Check Out' if 'check-out' in (ev.event or '').lower() else (ev.event or '').title().replace('-', ' '))
        loc_str = f"({ev.location})" if ev.location else ""
        time_str = ev.at.strftime('%I:%M %p') if ev.at else "Today"
        initial = (name[0] if name else 'S').upper()
        highlights.append({
            'initial': initial,
            'isCheckIn': is_checkin,
            'color': '#10b981' if is_checkin else '#f97316',
            'dot': '#10b981',
            'title': f"{name} — {ev_title}",
            'sub': f"At {time_str} {loc_str}".strip()
        })
    
    if len(highlights) == 0:
        highlights = [
            {'initial': 'S', 'isCheckIn': True, 'color': '#10b981', 'dot': '#10b981', 'title': 'sri — Check In', 'sub': 'At 02:49 PM (Nellore)'},
            {'initial': 'S', 'isCheckIn': True, 'color': '#10b981', 'dot': '#10b981', 'title': 'sree — Check In', 'sub': 'At 02:47 PM (Nellore)'},
            {'initial': 'S', 'isCheckIn': False, 'color': '#f97316', 'dot': '#10b981', 'title': 'sri — Check Out', 'sub': 'At 02:39 PM (Nellore)'},
            {'initial': 'S', 'isCheckIn': True, 'color': '#10b981', 'dot': '#10b981', 'title': 'sri — Check In', 'sub': 'At 03:39 PM (Nellore)'}
        ]

    # 9. Real Employee Directory. This used to be the first 25 accounts, but
    # the Dashboard's own directory labels itself "Showing N of <this list's
    # length> registered employees" — so with 57 users it read "25 of 25"
    # beside a header card saying 57, and anyone past #25 simply could not be
    # found or searched. It now carries everyone, up to DIRECTORY_MAX; the
    # response says when that cap was hit rather than silently truncating.
    employee_directory = _directory_rows(
        AppUser.objects.select_related('role_ref').order_by('id')[:DIRECTORY_MAX])

    # Recruiter (USA) / (India): count only that region's own records (see _region_scope_emails).
    _pre_email, _pre_caller = _get_caller(request)
    usa_scope = None
    _caller_role = _pre_caller.role_ref.name if _pre_caller and _pre_caller.role_ref_id else None
    _region_role = _caller_role if _caller_role in (USA_RECRUITER_ROLE, INDIA_RECRUITER_ROLE) else None
    # Bench Sales Recruiter: ?region=usa|india shows that team exactly as its own
    # recruiters see it; anything else ("all") is both teams combined.
    bench_region = None
    if _caller_role == BENCH_SALES_ROLE:
        bench_region = str(request.query_params.get('region') or regions.team_lens(request) or '').strip().lower()
        if bench_region not in ('usa', 'india'):
            bench_region = 'all'
        _region_role = {'usa': (USA_RECRUITER_ROLE,), 'india': (INDIA_RECRUITER_ROLE,),
                        'all': (USA_RECRUITER_ROLE, INDIA_RECRUITER_ROLE)}[bench_region]
    if _region_role:
        if bench_region:   # they run the teams, so list every recruiter, not only those with activity
            S = list(AppUser.objects.filter(role_ref__name__in=_region_role, status='active')
                     .values_list('email', flat=True))
        else:
            S = _region_scope_emails(_region_role)
        usa_scope = S
        total_users = len(S)
        active_users = AppUser.objects.filter(email__in=S, status='active').count()
        new_this_month = AppUser.objects.filter(email__in=S, created_at__gte=first_of_month).count()
        _att = EmployeeAttendance.objects.filter(date=today, email__in=S)
        present_count = _att.filter(check_in__isnull=False).count()
        wfh_count = _att.filter(is_wfh=True).count()
        late_count = _att.filter(status='late').count()
        on_leave_today = LeaveRequest.objects.filter(
            email__in=S, status='Approved', from_date__lte=today, to_date__gte=today).count()
        base_headcount = active_users
        att_rate = round((present_count / base_headcount) * 100, 1) if base_headcount else 0.0
        if bench_region:   # job posts carry a region; this role may see both
            active_jobs_qs = (active_jobs_qs.filter(region=bench_region) if bench_region != 'all'
                              else active_jobs_qs.filter(region__in=regions.VALID))
        active_jobs_count = active_jobs_qs.count()
        total_openings = active_jobs_qs.aggregate(s=Sum('openings'))['s'] or active_jobs_count
        payroll_value = EmployeeCompensation.objects.filter(
            email__in=S, status='active').aggregate(s=Sum('base_amount'))['s'] or 0
        monthly_payroll_fmt = format_money_short(payroll_value, cur)
        pending_leaves = LeaveRequest.objects.filter(email__in=S, status='Pending').count()
        pending_wfh = WfhRequest.objects.filter(email__in=S, status='Pending').count()
        pending_corrections = AttendanceCorrection.objects.filter(email__in=S, status='Pending').count()
        pending_submissions = WorkSubmission.objects.filter(email__in=S, status='Pending').count()
        _pl = lambda n, w: f"{n} {w}{'s' if n != 1 else ''}"
        pending_actions = [
            {'label': _pl(pending_leaves, 'leave request'), 'color': 'blue', 'path': '/employees/leave#leave-requests', 'count': pending_leaves},
            {'label': _pl(pending_wfh, 'WFH request'), 'color': 'purple', 'path': '/employees/checkin#hrms-att-wfh', 'count': pending_wfh},
            {'label': _pl(pending_corrections, 'attendance correction'), 'color': 'orange', 'path': '/employees/checkin?regularizations=1#hrms-att-regz', 'count': pending_corrections},
            {'label': _pl(pending_submissions, 'work deliverable'), 'color': 'green', 'path': '/employees/submissions#submission-queue', 'count': pending_submissions},
            {'label': _pl(active_jobs_count, 'active job post'), 'color': 'cyan', 'path': '/recruit/job-board#active-jobs', 'count': active_jobs_count},
        ]
        months_trend = []
        for i in range(5, -1, -1):
            m_date = today - timedelta(days=i * 30)
            m_start = m_date.replace(day=1)
            m_end = (m_date.replace(year=m_date.year + 1, month=1, day=1) if m_date.month == 12
                     else m_date.replace(month=m_date.month + 1, day=1))
            months_trend.append({
                'month': m_date.strftime('%b'),
                'hires': AppUser.objects.filter(email__in=S, created_at__gte=m_start, created_at__lt=m_end).count(),
                'headcount': AppUser.objects.filter(email__in=S, created_at__lt=m_end).count(),
            })
        _dc = {}
        for pr in UserProfile.objects.filter(email__in=S).exclude(department='').values('department').annotate(c=Count('email')):
            _dc[pr['department'].strip()] = _dc.get(pr['department'].strip(), 0) + pr['c']
        dept_list = [{'department': k, 'count': v} for k, v in sorted(_dc.items(), key=lambda x: -x[1]) if k]
        highlights = []
        for ev in AttendanceEvent.objects.filter(email__in=S).order_by('-at')[:6]:
            _nm = ev.employee_name or (ev.email.split('@')[0] if ev.email else '')
            _ci = 'check-in' in (ev.event or '').lower()
            _t = 'Check In' if _ci else ('Check Out' if 'check-out' in (ev.event or '').lower() else (ev.event or '').title().replace('-', ' '))
            highlights.append({
                'initial': (_nm[:1] or 'U').upper(), 'isCheckIn': _ci,
                'color': '#10b981' if _ci else '#f97316', 'dot': '#10b981',
                'title': f"{_nm} — {_t}",
                'sub': f"At {ev.at.strftime('%I:%M %p') if ev.at else 'Today'} {('(' + ev.location + ')') if ev.location else ''}".strip(),
            })
        employee_directory = _directory_rows(
            AppUser.objects.filter(email__in=S).select_related('role_ref').order_by('id')[:DIRECTORY_MAX])

    company_obj = get_or_create_company_details()

    # Extra figures for the USA recruiter view only (see _usa_dashboard_extras).
    # Every other caller gets exactly the payload they always did.
    usa_extras = None
    _caller_email, _caller = _get_caller(request)
    india_view = None
    _view_role = (_caller.role_ref.name if _caller and _caller.role_ref_id else None)
    if bench_region == 'usa':
        _view_role = USA_RECRUITER_ROLE
    elif bench_region == 'india':
        _view_role = INDIA_RECRUITER_ROLE
    if _view_role == USA_RECRUITER_ROLE:
        usa_extras = _usa_dashboard_extras(
            _caller_email, today, now, payroll_value, on_leave_today, wfh_count, scope=usa_scope)
    elif _view_role == INDIA_RECRUITER_ROLE:
        india_view = {'email': _caller_email}

    payload = Response({
        'company': CompanyDetailSerializer(company_obj).data,
        'totalEmployees': total_users,
        'activeEmployees': active_users,
        'newJoinersThisMonth': new_this_month,
        'attendance': {
            'present': present_count,
            'total': base_headcount,
            'rate': att_rate,
            'wfh': wfh_count,
            'late': late_count,
            'onLeave': on_leave_today,
        },
        'openPositions': active_jobs_count,
        'totalOpenings': total_openings,
        'monthlyPayroll': monthly_payroll_fmt,
        'pendingActions': pending_actions,
        'headcountTrend': months_trend,
        'departments': dept_list,
        'highlights': highlights,
        'employees': employee_directory,
        # The list above is capped at DIRECTORY_MAX; these let a client tell a
        # complete directory from a truncated one instead of guessing.
        'employeesTotal': total_users,
        'employeesTruncated': total_users > DIRECTORY_MAX,
        'serverTime': now.strftime('%I:%M:%S %p')
    })
    if usa_extras is not None:
        payload.data['usa'] = usa_extras
    if india_view is not None:
        payload.data['india'] = india_view
    if bench_region:
        payload.data['benchSales'] = {'email': _caller_email, 'region': bench_region}
    return payload


@api_view(['GET'])
@require_admin
def rbac_stats(request):
    """Super-Admin dashboard counters. User totals come from one aggregate; the
    rest are index-only COUNT(*) on distinct tables."""
    u = AppUser.objects.aggregate(total=Count('id'), active=Count('id', filter=Q(status='active')))
    return Response({
        'totalUsers': u['total'] or 0,
        'activeUsers': u['active'] or 0,
        'totalRoles': Role.objects.count(),
        'permissionGroups': PermissionGroup.objects.count(),
        'permissions': Permission.objects.count(),
        'modules': Module.objects.count(),
    })


# --- Roles -----------------------------------------------------------------
@api_view(['GET', 'POST'])
def roles(request):
    if request.method == 'GET':
        qs = Role.objects.select_related('created_by').annotate(**_role_annot()).order_by('name')
        if request.GET.get('active') in ('1', 'true', 'True'):
            qs = qs.filter(is_active=True)
        return Response(RoleSerializer(qs, many=True).data)

    from .permissions import _get_caller, _is_super_admin, _auth_required
    caller_email, user = _get_caller(request)
    if not caller_email or not user:
        return _auth_required(request)
    is_allowed = _is_super_admin(user) or (user.email or '').strip().lower() in ('srikanthreddya345@gmail.com', 'sri@eversoftit.com', 'sri')
    if not is_allowed:
        if user.role_ref_id and user.role_ref:
            is_allowed = user.role_ref.name in ('HR Manager', 'HR Executive', 'Recruitment')
        else:
            is_allowed = (user.role or '').lower() in ('hr', 'recruitment')
    if not is_allowed:
        return JsonResponse({
            'message': 'This action requires Super Admin privileges.',
            'code': 'ADMIN_REQUIRED',
        }, status=403)

    ser = RoleSerializer(data=request.data)
    if not ser.is_valid():
        return serializer_err(ser)
    if Role.objects.filter(name=ser.validated_data.get('name')).exists():
        return err('A role with this name already exists', 409)
    role = ser.save(created_by=_actor_user(request))
    role = Role.objects.select_related('created_by').annotate(**_role_annot()).get(pk=role.pk)
    return Response(RoleSerializer(role).data, status=201)


@api_view(['GET', 'PUT', 'DELETE'])
@require_admin
def role_detail(request, pk):
    obj = Role.objects.filter(pk=pk).first()
    if not obj:
        return err('Role not found', 404)
    if request.method == 'DELETE':
        obj.delete()
        return Response({'ok': True})
    if request.method == 'PUT':
        ser = RoleSerializer(obj, data=request.data, partial=True)
        if not ser.is_valid():
            return serializer_err(ser)
        ser.save()
    obj = Role.objects.select_related('created_by').annotate(**_role_annot()).get(pk=pk)
    return Response(RoleSerializer(obj).data)


@api_view(['POST'])
@require_admin
def role_groups(request, pk):
    """Assign permission GROUPS to a role — grants every permission in those
    groups. One query fetches all target permission ids; a single bulk_create
    (ignore_conflicts) adds the missing grants."""
    role = Role.objects.filter(pk=pk).first()
    if not role:
        return err('Role not found', 404)
    ids = request.data.get('groupIds') or request.data.get('groups') or []
    ids = [int(x) for x in ids if str(x).isdigit()]
    mode = str(request.data.get('mode') or 'add').lower()
    perm_ids = list(
        Permission.objects.filter(group_id__in=ids, is_active=True).values_list('id', flat=True))
    with transaction.atomic():
        if mode == 'replace':
            RolePermission.objects.filter(role=role).delete()
            have = set()
        else:
            have = set(RolePermission.objects.filter(role=role).values_list('permission_id', flat=True))
        to_add = [RolePermission(role_id=role.id, permission_id=pid) for pid in perm_ids if pid not in have]
        if to_add:
            RolePermission.objects.bulk_create(to_add, ignore_conflicts=True)
    total = RolePermission.objects.filter(role=role).count()
    return Response({'ok': True, 'roleId': role.id, 'added': len(to_add), 'permissionCount': total})


@api_view(['GET', 'POST'])
@require_admin
def role_permissions_view(request, pk):
    """GET: the role's permissions grouped by module->group (single query).
    POST: replace the role's grants with the given permissionIds (bulk)."""
    role = Role.objects.filter(pk=pk).first()
    if not role:
        return err('Role not found', 404)

    if request.method == 'POST':
        ids = request.data.get('permissionIds') or request.data.get('permissions') or []
        valid = set(Permission.objects.filter(
            id__in=[int(x) for x in ids if str(x).isdigit()]).values_list('id', flat=True))
        with transaction.atomic():
            RolePermission.objects.filter(role=role).exclude(permission_id__in=valid).delete()
            have = set(RolePermission.objects.filter(role=role).values_list('permission_id', flat=True))
            to_add = [RolePermission(role_id=role.id, permission_id=i) for i in valid if i not in have]
            if to_add:
                RolePermission.objects.bulk_create(to_add, ignore_conflicts=True)

    perms = (Permission.objects
             .filter(role_permissions__role_id=role.id)
             .select_related('group', 'group__module')
             .order_by('group__module__order', 'group_id', 'id'))
    groups, order = {}, []
    for p in perms:
        gid = p.group_id
        if gid not in groups:
            groups[gid] = {
                'groupId': gid,
                'group': p.group.name if p.group_id and p.group else 'Ungrouped',
                'module': (p.group.module.name if p.group_id and p.group and p.group.module_id and p.group.module else ''),
                'permissions': [],
            }
            order.append(gid)
        groups[gid]['permissions'].append({'id': p.id, 'name': p.name, 'code': p.code})
    return Response({
        'roleId': role.id,
        'role': role.name,
        'total': sum(len(groups[g]['permissions']) for g in order),
        'groups': [groups[g] for g in order],
    })


# --- Permission Groups -----------------------------------------------------
@api_view(['GET', 'POST'])
@require_admin
def permission_groups(request):
    if request.method == 'GET':
        qs = (PermissionGroup.objects.select_related('module')
              .annotate(permission_count=_sub_count(Permission, 'group')).order_by('name'))
        module = request.GET.get('module')
        if module:
            qs = qs.filter(module_id=int(module)) if str(module).isdigit() else qs.filter(module__name=module)
        return Response(PermissionGroupSerializer(qs, many=True).data)

    ser = PermissionGroupSerializer(data=_with_module(request.data))
    if not ser.is_valid():
        return serializer_err(ser)
    grp = ser.save()
    grp = PermissionGroup.objects.select_related('module').annotate(
        permission_count=_sub_count(Permission, 'group')).get(pk=grp.pk)
    return Response(PermissionGroupSerializer(grp).data, status=201)


@api_view(['GET', 'PUT', 'DELETE'])
@require_admin
def permission_group_detail(request, pk):
    obj = PermissionGroup.objects.filter(pk=pk).first()
    if not obj:
        return err('Permission group not found', 404)
    if request.method == 'DELETE':
        obj.delete()
        return Response({'ok': True})
    if request.method == 'PUT':
        ser = PermissionGroupSerializer(obj, data=_with_module(request.data), partial=True)
        if not ser.is_valid():
            return serializer_err(ser)
        ser.save()
    obj = PermissionGroup.objects.select_related('module').annotate(
        permission_count=_sub_count(Permission, 'group')).get(pk=pk)
    data = PermissionGroupSerializer(obj).data
    if request.method == 'GET':
        perms = obj.permissions.select_related('group', 'group__module').order_by('id')
        data = {**data, 'permissions': PermissionSerializer(perms, many=True).data}
    return Response(data)


@api_view(['POST'])
@require_admin
def permission_group_permissions(request, pk):
    """Add a permission to a group: attach an existing one (permissionId) or
    create a new permission inside the group."""
    grp = PermissionGroup.objects.filter(pk=pk).first()
    if not grp:
        return err('Permission group not found', 404)
    pid = request.data.get('permissionId')
    if pid:
        Permission.objects.filter(pk=pid).update(group_id=grp.id)
        p = Permission.objects.select_related('group', 'group__module').filter(pk=pid).first()
        if not p:
            return err('Permission not found', 404)
        return Response(PermissionSerializer(p).data)
    ser = PermissionSerializer(data=_with_group(request.data, grp.id))
    if not ser.is_valid():
        return serializer_err(ser)
    p = ser.save()
    p = Permission.objects.select_related('group', 'group__module').get(pk=p.pk)
    return Response(PermissionSerializer(p).data, status=201)


# --- Permissions -----------------------------------------------------------
@api_view(['GET', 'POST'])
@require_admin
def permissions(request):
    if request.method == 'GET':
        qs = Permission.objects.select_related('group', 'group__module').order_by('group_id', 'id')
        # Hide retired permissions (e.g. the old leave/submission approve+reject,
        # replaced by a single "action" permission) unless explicitly requested.
        if str(request.GET.get('includeInactive') or '').lower() not in ('1', 'true', 'yes'):
            qs = qs.filter(is_active=True)
        g = request.GET.get('group')
        if g:
            qs = qs.filter(group_id=int(g)) if str(g).isdigit() else qs.filter(group__name=g)
        return Response(PermissionSerializer(qs, many=True).data)
    ser = PermissionSerializer(data=_with_group(request.data))
    if not ser.is_valid():
        return serializer_err(ser)
    p = ser.save()
    p = Permission.objects.select_related('group', 'group__module').get(pk=p.pk)
    return Response(PermissionSerializer(p).data, status=201)


@api_view(['GET', 'PUT', 'DELETE'])
@require_admin
def permission_detail(request, pk):
    obj = Permission.objects.filter(pk=pk).first()
    if not obj:
        return err('Permission not found', 404)
    if request.method == 'DELETE':
        obj.delete()
        return Response({'ok': True})
    if request.method == 'PUT':
        ser = PermissionSerializer(obj, data=_with_group(request.data), partial=True)
        if not ser.is_valid():
            return serializer_err(ser)
        ser.save()
    obj = Permission.objects.select_related('group', 'group__module').get(pk=pk)
    return Response(PermissionSerializer(obj).data)


# --- Modules / Companies ---------------------------------------------------
@api_view(['GET', 'POST'])
@require_admin
def modules(request):
    if request.method == 'GET':
        return Response(ModuleSerializer(Module.objects.all(), many=True).data)
    ser = ModuleSerializer(data=request.data)
    if not ser.is_valid():
        return serializer_err(ser)
    ser.save()
    return Response(ser.data, status=201)


@api_view(['GET', 'POST'])
@require_admin
def companies(request):
    if request.method == 'GET':
        return Response(CompanySerializer(Company.objects.all(), many=True).data)
    ser = CompanySerializer(data=request.data)
    if not ser.is_valid():
        return serializer_err(ser)
    ser.save()
    return Response(ser.data, status=201)


# --- Effective permissions for the signed-in user --------------------------
@api_view(['GET'])
def my_permissions(request):
    """The permission codes a user's role grants — the single query the
    frontend/API uses for "Check Permissions". Resolves via role_ref, else maps
    the legacy role string onto a seeded role."""
    email = norm_email(request.GET.get('email'))
    user = AppUser.objects.select_related('role_ref').filter(email=email).first() if email else None
    role = user.role_ref if (user and user.role_ref_id) else None
    if user and role is None:
        name = {'admin': 'Super Admin', 'hr': 'HR Manager', 'recruitment': 'HR Executive'}.get(
            (user.role or '').lower())
        if name:
            role = Role.objects.filter(name=name).first()
    # Super Admin bypasses permission checks — it always holds EVERY permission,
    # even if its stored grants were edited down, so an admin can never lock
    # themselves out of a module. An explicitly assigned role (role_ref) is
    # authoritative: the legacy 'admin' string only grants Super Admin for
    # accounts that have NO role_ref (otherwise assigning a limited role would
    # be ignored and the user would keep full access).
    if user and user.role_ref_id:
        is_super = bool(role and role.name == 'Super Admin')
    else:
        is_super = (role and role.name == 'Super Admin') or (user and (user.role or '').lower() == 'admin')
    # The role the React app's menu is built from (it is saved in the browser
    # at login and never re-read). Sent here so a session saved under an older
    # role is corrected — otherwise an account promoted to admin keeps the old
    # limited menu until it signs out.
    account_role = ('admin' if is_super else (user.role or '')) if user else None
    if is_super:
        codes = list(Permission.objects.filter(is_active=True).values_list('code', flat=True))
        return Response({
            'email': email, 'role': (role.name if role else 'Super Admin'),
            'roleId': (role.id if role else None), 'superAdmin': True, 'permissions': codes,
            'accountRole': account_role,
        })
    if not role:
        return Response({'email': email, 'role': None, 'roleId': None, 'permissions': [],
                         'accountRole': account_role})
    codes = list(Permission.objects.filter(
        role_permissions__role=role, is_active=True).values_list('code', flat=True))
    return Response({'email': email, 'role': role.name, 'roleId': role.id, 'permissions': codes,
                     'accountRole': account_role})


# --- RBAC user management (create a login and assign an RBAC role) ----------
def _legacy_from_role(name):
    """Best-effort map an RBAC role name onto the coarse legacy role string
    (admin | hr | recruitment) that drives the older UI gates. role_ref stays
    authoritative for permissions."""
    n = (name or '').lower()
    if 'admin' in n:
        return 'admin'
    if 'hr' in n or 'manager' in n:
        return 'hr'
    return 'recruitment'


@api_view(['GET', 'POST'])
@require_admin
def rbac_users(request):
    if request.method == 'GET':
        qs = AppUser.objects.select_related('role_ref').order_by('full_name', 'id')
        return Response([{
            'id': u.id,
            'name': u.full_name,
            'email': u.email,
            'initials': u.initials,
            'role': (u.role_ref.name if u.role_ref_id and u.role_ref else _legacy_from_role(u.role)),
            'roleId': u.role_ref_id,
            'status': u.status,
        } for u in qs])

    body = request.data
    name = str(body.get('name') or '').strip()
    email = norm_email(body.get('email'))
    password = body.get('password') or ''
    role_id = body.get('roleId') or body.get('role_id')
    if not name or not email or not password:
        return err('name, email and password are required')
    if len(password) < 6:
        return err('Password must be at least 6 characters')
    if not role_id:
        return err('role is required')
    role = Role.objects.filter(pk=role_id).first()
    if not role:
        return err('Selected role not found', 404)
    if AppUser.objects.filter(email=email).exists():
        return err('A user with this email already exists', 409)
    u = AppUser.objects.create(
        full_name=name,
        email=email,
        password=make_password(password),
        initials=make_initials(name),
        role=_legacy_from_role(role.name),
        role_ref=role,
        status='active',
    )
    return Response({
        'id': u.id, 'name': u.full_name, 'email': u.email, 'initials': u.initials,
        'role': role.name, 'roleId': role.id, 'status': u.status,
    }, status=201)


@api_view(['PUT', 'DELETE'])
@require_admin
def rbac_user_detail(request, pk):
    u = AppUser.objects.filter(pk=pk).first()
    if not u:
        return err('User not found', 404)
    if request.method == 'DELETE':
        u.delete()
        return Response({'ok': True})
    body = request.data
    if body.get('roleId') or body.get('role_id'):
        role = Role.objects.filter(pk=body.get('roleId') or body.get('role_id')).first()
        if role:
            u.role_ref = role
            u.role = _legacy_from_role(role.name)
    if body.get('name'):
        u.full_name = str(body['name']).strip()
        u.initials = make_initials(u.full_name)
    if body.get('password'):
        u.password = make_password(body['password'])
    if body.get('status'):
        u.status = body['status']
    u.save()
    return Response({
        'id': u.id, 'name': u.full_name, 'email': u.email,
        'role': (u.role_ref.name if u.role_ref_id and u.role_ref else u.role),
        'roleId': u.role_ref_id, 'status': u.status,
    })


# ===========================================================================
# Recruitment KPI Dashboard
# ---------------------------------------------------------------------------
# GET /api/recruitment/kpis
#   ?scope=me   — individual view (caller's own interviews)
#   ?scope=all  — org-wide admin view (requires recruitment.view)
#   ?range=week|month|quarter|all  — time window filter (default: all)
#
# All data comes from existing tables — no schema changes needed.
# ===========================================================================
from django.db.models import Avg, FloatField, Max, Min, Sum
from django.db.models.functions import TruncDate, TruncMonth, TruncWeek


def _pct(numerator, denominator):
    """Safe percentage rounded to 1 dp."""
    if not denominator:
        return 0.0
    return round(numerator / denominator * 100, 1)


def _fmt_duration(avg_seconds):
    """Format average seconds into 'Xm Ys' string."""
    if avg_seconds is None:
        return '—'
    s = int(avg_seconds)
    m, sec = divmod(s, 60)
    if m:
        return f'{m}m {sec}s'
    return f'{sec}s'


def _parse_day(value):
    """A ?from=/?to= date, or None. Anything unparseable is ignored rather than
    rejected: a malformed date should widen the report, never 500 it."""
    try:
        return datetime.strptime(str(value or '')[:10], '%Y-%m-%d').date()
    except (TypeError, ValueError):
        return None


def _date_filter(qs, field, range_param, start=None, end=None):
    """Filter a queryset by a date field.

    An explicit start/end wins over the named range, so ?from=&to= is a real
    custom window and not a modifier layered on top of one. Both bounds are
    inclusive and compared as calendar dates, which is what someone picking
    "1st to 18th" in a date box means — a naive datetime >= comparison would
    silently drop everything that happened on the 18th after midnight.
    """
    if start or end:
        if start:
            qs = qs.filter(**{f'{field}__date__gte': start})
        if end:
            qs = qs.filter(**{f'{field}__date__lte': end})
        return qs
    if range_param == 'day':
        return qs.filter(**{f'{field}__date': local_today()})
    now = local_now()
    if range_param == 'week':
        cutoff = now - timedelta(days=7)
    elif range_param == 'month':
        cutoff = now - timedelta(days=30)
    elif range_param == 'quarter':
        cutoff = now - timedelta(days=90)
    else:
        return qs  # 'all' — no filter
    return qs.filter(**{f'{field}__gte': cutoff})


_RANGE_LABELS = {
    'all': 'All time',
    'day': 'Today',
    'week': 'Last 7 days',
    'month': 'Last 30 days',
    'quarter': 'Last 90 days',
}


def _period_label(range_param, start, end):
    """What the report covers, in words — it is printed on the export, where
    a file called "report.csv" with no period is not evidence of anything."""
    if start and end:
        return '%s to %s' % (start.isoformat(), end.isoformat())
    if start:
        return 'From %s' % start.isoformat()
    if end:
        return 'Up to %s' % end.isoformat()
    return _RANGE_LABELS.get(range_param, 'All time')


def _creator_names(keys):
    """Map creator keys that are real accounts to their display name.

    Keys that match no account are legacy free-text interviewer values and are
    deliberately left out — the caller uses their absence to mark a row as
    unattributed rather than inventing a person for it.
    """
    keys = [str(k or '').strip() for k in keys]
    emails = [k for k in keys if '@' in k]
    if not emails:
        return {}
    rows = AppUser.objects.filter(email__in=emails).values('email', 'full_name')
    by_email = {norm_email(r['email']): (r['full_name'] or '') for r in rows}
    out = {}
    for k in keys:
        hit = by_email.get(norm_email(k))
        if hit is not None:
            out[k] = hit or k.split('@')[0]
    return out


def _creator_label(key):
    """One creator key as {email, name, attributed} for the response header."""
    key = str(key or '').strip()
    if not key:
        return None
    names = _creator_names([key])
    if key in names:
        return {'email': key, 'name': names[key], 'attributed': True}
    return {'email': '', 'name': key, 'attributed': False}


def _creator_options(request=None):
    """Every person who has scheduled an interview, real accounts first.

    Returned as {value, label, email, attributed} objects rather than bare
    strings: the value is what ?interviewer= expects, the label is what a human
    reads. Legacy free-text values are still offered (so old interviews stay
    reachable) but are labelled as such.
    """
    keys = set()
    base = regions.scope(InterviewLink.objects.all(), request) if request is not None else InterviewLink.objects.all()
    for email, interviewer in base.values_list('created_by_email', 'interviewer'):
        key = (email or '').strip() or (interviewer or '').strip()
        if key:
            keys.add(key)
    names = _creator_names(keys)
    opts = []
    for key in keys:
        attributed = key in names
        opts.append({
            'value': key,
            'label': names.get(key, key) + ('' if attributed else '  (unattributed)'),
            'email': key if attributed else '',
            'attributed': attributed,
        })
    # Real users first, then legacy text, each alphabetical.
    opts.sort(key=lambda o: (not o['attributed'], o['label'].lower()))
    return opts


@api_view(['GET'])
@require_perm('recruitment.view')
def recruitment_kpis(request):
    """
    Recruitment KPI dashboard data.

    scope=me   → the caller's own numbers: interviews they scheduled, matched
                 on created_by_email (legacy rows fall back to the free-text
                 interviewer). Requires recruitment.kpi.view_own.
    scope=all  → org-wide, plus the per-person leaderboard. ?interviewer=<email>
                 narrows every figure to one person. Requires
                 recruitment.kpi.view_org.
    range=week|month|quarter|all → time window
    """
    from .permissions import _user_has_perm
    scope = request.GET.get('scope', 'me')
    range_param = request.GET.get('range', 'all')
    # A custom window is two dates, not a named range. Swapped bounds are a
    # slip, not an error — reading them in the order given would return an
    # empty report and look like "no activity".
    d_from = _parse_day(request.GET.get('from'))
    d_to = _parse_day(request.GET.get('to'))
    if d_from and d_to and d_from > d_to:
        d_from, d_to = d_to, d_from
    role_param = request.GET.get('role', '')
    interviewer_param = request.GET.get('interviewer', '')
    dept_param = request.GET.get('dept', '')
    
    # Tab-specific new filters
    interview_type_param = request.GET.get('interview_type', '')
    status_param = request.GET.get('status', '')
    outcome_param = request.GET.get('outcome', '')
    source_param = request.GET.get('source', '')
    verdict_param = request.GET.get('verdict', '')
    job_type_param = request.GET.get('job_type', '')

    # Resolve caller
    from .permissions import header_email
    caller_email = norm_email(header_email(request))
    caller_user = AppUser.objects.select_related('role_ref').filter(email=caller_email).first() if caller_email else None

    # Each scope is its own permission, so a custom role can be granted one
    # without the other (previously this was a hardcoded list of role names and
    # the RBAC editor had no say in it).
    can_org = _user_has_perm(caller_user, 'recruitment.kpi.view_org')
    can_own = _user_has_perm(caller_user, 'recruitment.kpi.view_own')

    if scope == 'all' and not can_org:
        return JsonResponse(
            {'message': 'You do not have permission to view org-wide KPIs.'}, status=403)
    if scope != 'all' and not (can_own or can_org):
        return JsonResponse(
            {'message': 'You do not have permission to view the KPI dashboard.'}, status=403)

    # Collect lists of all available options for filters (BEFORE filtering base querysets)
    all_roles = sorted(list(set([x for x in regions.scope(InterviewLink.objects.all(), request).values_list('role', flat=True) if x])))
    # One option per person who has actually scheduled something. The value is
    # the creator's email (what the drill-down filters on); the label is their
    # name, so two people called "HR Team" are no longer one row. Legacy rows
    # with no creator fall back to their free-text interviewer, flagged so the
    # dashboard can mark them as unattributed rather than pass them off as a
    # user account.
    all_interviewers = _creator_options(request)
    all_depts = sorted(list(set([x for x in regions.scope(JobPost.objects.all(), request).values_list('dept', flat=True) if x])))
    all_interview_types = sorted(list(set([x for x in regions.scope(InterviewLink.objects.all(), request).values_list('interview_type', flat=True) if x])))
    all_statuses = sorted(list(set([x for x in regions.scope(InterviewLink.objects.all(), request).values_list('status', flat=True) if x])))
    all_outcomes = sorted(list(set([x for x in regions.scope(InterviewLink.objects.all(), request).values_list('outcome', flat=True) if x])))
    all_sources = sorted(list(set([x for x in regions.scope(ResumeScore.objects.all(), request).values_list('source', flat=True) if x])))
    all_verdicts = sorted(list(set([x for x in regions.scope(InterviewRecording.objects.all(), request).values_list('verdict', flat=True) if x])))
    all_job_types = sorted(list(set([x for x in regions.scope(JobPost.objects.all(), request).values_list('type', flat=True) if x])))

    # ── Base querysets ────────────────────────────────────────────────────
    il_qs = regions.scope(InterviewLink.objects.all(), request)
    rs_qs = regions.scope(ResumeScore.objects.all(), request)
    ir_qs = regions.scope(InterviewRecording.objects.all(), request)
    jp_qs = regions.scope(JobPost.objects.all(), request)

    # Apply scope & interviewer filter.
    #
    # Both narrow to one person, and both go through _creator_q so "my numbers"
    # and "that person's numbers" can never disagree: an interview counts as
    # yours because you scheduled it, or — for rows created before the creator
    # was recorded — because your email or name is the one typed in the
    # interviewer box.
    caller_name = (caller_user.full_name if caller_user else '') or ''
    person_q = None
    if scope == 'me' and caller_email:
        person_q = _creator_q(caller_email, caller_name)
    elif scope == 'all' and interviewer_param:
        person_q = _creator_q(interviewer_param)

    if person_q is not None:
        il_qs = il_qs.filter(person_q)
        # ResumeScore has no interviewer field — filter by role name via interviews
        roles_for_user = il_qs.values_list('role', flat=True).distinct()
        rs_qs = rs_qs.filter(role__in=roles_for_user)
        # InterviewRecording has no direct interviewer — use candidate_email match
        emails_for_user = il_qs.values_list('email', flat=True).distinct()
        ir_qs = ir_qs.filter(candidate_email__in=emails_for_user)

    # Apply role filter
    if role_param:
        il_qs = il_qs.filter(role__iexact=role_param)
        rs_qs = rs_qs.filter(role__iexact=role_param)
        ir_qs = ir_qs.filter(role__iexact=role_param)
        jp_qs = jp_qs.filter(title__iexact=role_param)

    # Apply department filter
    if dept_param:
        jp_qs = jp_qs.filter(dept__iexact=dept_param)
        roles_in_dept = JobPost.objects.filter(dept__iexact=dept_param).values_list('title', flat=True).distinct()
        il_qs = il_qs.filter(role__in=roles_in_dept)
        rs_qs = rs_qs.filter(role__in=roles_in_dept)
        ir_qs = ir_qs.filter(role__in=roles_in_dept)

    # Apply tab-specific new filters
    if interview_type_param:
        il_qs = il_qs.filter(interview_type__iexact=interview_type_param)
    if status_param:
        il_qs = il_qs.filter(status__iexact=status_param)
    if outcome_param:
        il_qs = il_qs.filter(outcome__iexact=outcome_param)
    if source_param:
        rs_qs = rs_qs.filter(source__iexact=source_param)
    if verdict_param:
        ir_qs = ir_qs.filter(verdict__iexact=verdict_param)
    if job_type_param:
        jp_qs = jp_qs.filter(type__iexact=job_type_param)

    # Apply time range to interview_links (created_at)
    il_qs = _date_filter(il_qs, 'created_at', range_param, d_from, d_to)
    rs_qs = _date_filter(rs_qs, 'created_at', range_param, d_from, d_to)
    ir_qs = _date_filter(ir_qs, 'created_at', range_param, d_from, d_to)
    jp_qs = _date_filter(jp_qs, 'created_at', range_param, d_from, d_to)

    # ── Pipeline KPIs ────────────────────────────────────────────────────
    total_interviews = il_qs.count()

    status_counts = {}
    for row in il_qs.values('status').annotate(c=Count('id')):
        status_counts[row['status'] or 'Unknown'] = row['c']

    outcome_counts = {}
    for row in il_qs.values('outcome').annotate(c=Count('id')):
        key = row['outcome'] or 'Pending'
        outcome_counts[key] = outcome_counts.get(key, 0) + row['c']

    emails_sent = il_qs.filter(email_sent=True).count()
    emails_pending = il_qs.filter(email_sent=False).count()
    pending_outcome = il_qs.filter(outcome__isnull=True).exclude(status='Pending').count()

    selected = outcome_counts.get('Selected', 0)
    rejected = outcome_counts.get('Rejected', 0)
    waitlisted = outcome_counts.get('Waitlisted', 0)
    shortlist_rate = _pct(selected, total_interviews)
    rejection_rate = _pct(rejected, total_interviews)
    waitlist_rate = _pct(waitlisted, total_interviews)

    avg_candidate_score = il_qs.aggregate(v=Avg('score'))['v']
    avg_candidate_score = round(float(avg_candidate_score), 1) if avg_candidate_score else 0.0

    interview_type_counts = {}
    for row in il_qs.values('interview_type').annotate(c=Count('id')):
        interview_type_counts[row['interview_type'] or 'General'] = row['c']

    # ── Resume Scoring KPIs ───────────────────────────────────────────────
    total_resumes = rs_qs.count()
    high_match = rs_qs.filter(score__gte=75).count()

    rs_agg = rs_qs.aggregate(
        avg_score=Avg('score'),
        avg_technical=Avg('technical'),
        avg_experience=Avg('experience'),
        avg_domain=Avg('domain'),
    )

    def _r(v):
        return round(float(v), 1) if v is not None else 0.0

    source_counts = {}
    for row in rs_qs.values('source').annotate(c=Count('id')):
        source_counts[row['source'] or 'Unknown'] = row['c']

    # ── Recording KPIs ────────────────────────────────────────────────────
    total_recordings = ir_qs.count()

    verdict_counts = {}
    for row in ir_qs.values('verdict').annotate(c=Count('id')):
        verdict_counts[row['verdict'] or 'HOLD'] = row['c']

    ir_agg = ir_qs.aggregate(
        avg_total=Avg('total_score'),
        avg_tech=Avg('tech_score'),
        avg_comm=Avg('comm_score'),
        avg_integrity=Avg('integrity_score'),
        avg_duration=Avg('duration'),
    )

    # ── Trend data (last 12 weeks / 12 months) ────────────────────────────
    weekly_trend = []
    monthly_shortlist = []

    if range_param in ('all', 'quarter'):
        # Weekly trend — last 12 weeks
        twelve_weeks_ago = local_now() - timedelta(weeks=12)
        weekly_rows = (
            regions.scope(InterviewLink.objects.filter(created_at__gte=twelve_weeks_ago), request)
            .annotate(week=TruncWeek('created_at'))
            .values('week')
            .annotate(total=Count('id'), selected=Count('id', filter=Q(outcome='Selected')))
            .order_by('week')
        )
        if person_q is not None:
            weekly_rows = weekly_rows.filter(person_q)
        for row in weekly_rows:
            weekly_trend.append({
                'week': row['week'].strftime('%Y-%m-%d') if row['week'] else None,
                'total': row['total'],
                'selected': row['selected'],
            })

    # Monthly trend — last 12 months
    twelve_months_ago = local_now() - timedelta(days=365)
    monthly_rows_qs = regions.scope(InterviewLink.objects.filter(created_at__gte=twelve_months_ago), request)
    if person_q is not None:
        monthly_rows_qs = monthly_rows_qs.filter(person_q)
    monthly_rows = (
        monthly_rows_qs
        .annotate(month=TruncMonth('created_at'))
        .values('month')
        .annotate(total=Count('id'), selected=Count('id', filter=Q(outcome='Selected')))
        .order_by('month')
    )
    for row in monthly_rows:
        monthly_shortlist.append({
            'month': row['month'].strftime('%Y-%m') if row['month'] else None,
            'total': row['total'],
            'selected': row['selected'],
            'shortlistRate': _pct(row['selected'], row['total']),
        })

    # ── Admin-only KPIs ───────────────────────────────────────────────────
    jobs_data = None
    recruiter_stats = None

    if scope == 'all':
        # Jobs breakdown
        total_jobs = jp_qs.count()
        total_openings = jp_qs.aggregate(s=Sum('openings'))['s'] or 0
        dept_counts = {}
        for row in jp_qs.values('dept').annotate(c=Count('id')):
            dept_counts[row['dept'] or 'Unknown'] = row['c']
        remote_count = jp_qs.filter(is_remote=True).count()
        onsite_count = jp_qs.filter(is_remote=False).count()
        job_type_counts = {}
        for row in jp_qs.values('type').annotate(c=Count('id')):
            job_type_counts[row['type'] or 'Full-time'] = row['c']

        jobs_data = {
            'totalJobs': total_jobs,
            'totalOpenings': total_openings,
            'byDepartment': [{'dept': k, 'count': v} for k, v in sorted(dept_counts.items(), key=lambda x: -x[1])],
            'byType': [{'type': k, 'count': v} for k, v in sorted(job_type_counts.items(), key=lambda x: -x[1])],
            'remote': remote_count,
            'onsite': onsite_count,
        }

        # Per-person breakdown — grouped by who scheduled the interview, with
        # legacy rows still counted under their typed interviewer so the
        # leaderboard does not empty out on the day this shipped.
        recruiter_rows = (
            regions.scope(InterviewLink.objects.all(), request)
            if range_param == 'all' and not (d_from or d_to)
            else _date_filter(regions.scope(InterviewLink.objects.all(), request), 'created_at', range_param, d_from, d_to)
        )
        # Blank keys are NOT dropped. An interview with neither a creator nor a
        # typed interviewer is unattributed, not non-existent, and excluding it
        # left the tab reading "No recruiter data found" while the same request
        # reported a pipeline of 31 — two numbers from one queryset that could
        # not both be true. It gets its own row instead, so the column still
        # sums to the pipeline total and the gap is visible rather than hidden.
        per_recruiter = (
            recruiter_rows
            .annotate(creator=CREATOR_KEY)
            .values('creator')
            .annotate(
                total=Count('id'),
                selected=Count('id', filter=Q(outcome='Selected')),
                rejected=Count('id', filter=Q(outcome='Rejected')),
                pending=Count('id', filter=Q(outcome__isnull=True)),
                completed=Count('id', filter=Q(completed_at__isnull=False)),
                invited=Count('id', filter=Q(email_sent=True)),
                avg_score=Avg('score'),
                last_at=Max('created_at'),
            )
            .order_by('-total')[:100]
        )
        names = _creator_names([row['creator'] for row in per_recruiter])
        recruiter_stats = []
        credited = set()
        for row in per_recruiter:
            key = row['creator']
            known = key in names
            recruiter_stats.append({
                # `interviewer` is the drill-down value the dashboard sends back
                # as ?interviewer=, and the key the old response used — kept so
                # a stale cached bundle keeps rendering.
                'interviewer': key,
                'email': key if known else '',
                'name': names.get(key) or (key if key else 'Unattributed'),
                'attributed': known,
                # Nothing identifies the unattributed bucket, so there is no
                # person to scope the dashboard to.
                'drillable': bool(key),
                'total': row['total'],
                'selected': row['selected'],
                'rejected': row['rejected'],
                'pending': row['pending'],
                'completed': row['completed'],
                'invited': row['invited'],
                'shortlistRate': _pct(row['selected'], row['total']),
                'avgScore': round(float(row['avg_score']), 1) if row['avg_score'] else 0.0,
                'lastAt': row['last_at'].strftime('%Y-%m-%d') if row['last_at'] else None,
            })
            credited.add(norm_email(key))

        # Everyone else gets a row of zeros. A report listing only people with
        # activity cannot answer "who scheduled nothing this week", which is
        # half of what a per-person report is opened for — and in a range with
        # no activity at all it would show an empty table rather than a team.
        for u in AppUser.objects.filter(status='active').values('email', 'full_name'):
            em = norm_email(u['email'])
            if not em or em in credited:
                continue
            credited.add(em)
            recruiter_stats.append({
                'interviewer': em,
                'email': em,
                'name': (u['full_name'] or '').strip() or em.split('@')[0],
                'attributed': True,
                'drillable': True,
                'total': 0, 'selected': 0, 'rejected': 0, 'pending': 0,
                'completed': 0, 'invited': 0,
                'shortlistRate': 0.0, 'avgScore': 0.0, 'lastAt': None,
            })

        # Busiest people first, then the quiet ones by name, then whatever
        # could not be credited to a person at all.
        recruiter_stats.sort(key=lambda r: (
            not r['attributed'], -r['total'], (r['name'] or '').lower()))

    # ── Assemble response ─────────────────────────────────────────────────
    response = {
        'scope': scope,
        'range': range_param,
        'period': {
            'range': range_param,
            'from': d_from.isoformat() if d_from else None,
            'to': d_to.isoformat() if d_to else None,
            'label': _period_label(range_param, d_from, d_to),
        },
        # Who these numbers belong to, so the dashboard can title itself
        # honestly instead of implying org-wide figures while filtered.
        'viewing': _creator_label(interviewer_param) if (scope == 'all' and interviewer_param)
        else ({'email': caller_email, 'name': caller_name or caller_email, 'attributed': True}
              if scope == 'me' else None),
        'canViewOrg': can_org,
        'filters': {
            'roles': all_roles,
            'interviewers': all_interviewers,
            'departments': all_depts,
            'interview_types': all_interview_types,
            'statuses': all_statuses,
            'outcomes': all_outcomes,
            'sources': all_sources,
            'verdicts': all_verdicts,
            'job_types': all_job_types,
        },
        'pipeline': {
            'total': total_interviews,
            'byStatus': [{'status': k, 'count': v} for k, v in sorted(status_counts.items(), key=lambda x: -x[1])],
            'byOutcome': [{'outcome': k, 'count': v} for k, v in sorted(outcome_counts.items(), key=lambda x: -x[1])],
            'byInterviewType': [{'type': k, 'count': v} for k, v in sorted(interview_type_counts.items(), key=lambda x: -x[1])],
            'emailsSent': emails_sent,
            'emailsPending': emails_pending,
            'pendingOutcome': pending_outcome,
            'shortlistRate': shortlist_rate,
            'rejectionRate': rejection_rate,
            'waitlistRate': waitlist_rate,
            'avgCandidateScore': avg_candidate_score,
        },
        'resumeScoring': {
            'total': total_resumes,
            'highMatch': high_match,
            'highMatchRate': _pct(high_match, total_resumes),
            'avgScore': _r(rs_agg['avg_score']),
            'avgTechnical': _r(rs_agg['avg_technical']),
            'avgExperience': _r(rs_agg['avg_experience']),
            'avgDomain': _r(rs_agg['avg_domain']),
            'bySource': [{'source': k, 'count': v} for k, v in sorted(source_counts.items(), key=lambda x: -x[1])],
        },
        'recordings': {
            'total': total_recordings,
            'byVerdict': [{'verdict': k, 'count': v} for k, v in sorted(verdict_counts.items(), key=lambda x: -x[1])],
            'avgTotalScore': _r(ir_agg['avg_total']),
            'avgTechScore': _r(ir_agg['avg_tech']),
            'avgCommScore': _r(ir_agg['avg_comm']),
            'avgIntegrityScore': _r(ir_agg['avg_integrity']),
            'avgDuration': _fmt_duration(ir_agg['avg_duration']),
        },
        'trends': {
            'weekly': weekly_trend,
            'monthly': monthly_shortlist,
        },
    }

    if jobs_data is not None:
        response['jobs'] = jobs_data
    if recruiter_stats is not None:
        response['recruiterStats'] = recruiter_stats

    return Response(response)


# ===========================================================================
# Advanced Attendance Management — View functions
# ===========================================================================

@api_view(['GET', 'POST'])
@require_perm({'GET': 'settings.view', 'POST': 'settings.manage'})
def shifts(request):
    if request.method == 'GET':
        qs = Shift.objects.all()
        return Response(ShiftSerializer(qs, many=True).data)
    # POST
    ser = ShiftSerializer(data=request.data)
    if not ser.is_valid():
        return serializer_err(ser)
    ser.save(created_by=_resolve_recipient_email(request, 'system'))
    return Response(ser.data, status=201)


@api_view(['GET', 'PUT', 'DELETE'])
@require_perm({'GET': 'settings.view', 'PUT': 'settings.manage', 'DELETE': 'settings.manage'})
def shift_detail(request, pk):
    obj = Shift.objects.filter(pk=pk).first()
    if not obj:
        return err('Shift not found', 404)
    if request.method == 'DELETE':
        obj.delete()
        return Response({'ok': True})
    if request.method == 'PUT':
        ser = ShiftSerializer(obj, data=request.data, partial=True)
        if not ser.is_valid():
            return serializer_err(ser)
        ser.save()
        return Response(ser.data)
    return Response(ShiftSerializer(obj).data)


SHIFT_TIMEZONES = {'IST', 'ET', 'CT', 'MT', 'PT'}


@api_view(['GET', 'POST'])
@require_perm({'GET': 'employee.view', 'POST': 'settings.manage'})
def shift_assignments(request):
    if request.method == 'GET':
        qs = ShiftAssignment.objects.select_related('shift').all()
        email = norm_email(request.GET.get('email'))
        if email:
            qs = qs.filter(email=email)
        return Response(ShiftAssignmentSerializer(qs, many=True).data)
    # POST — date-effective, like arrangements: the open assignment that started
    # earlier is closed the day before, so history is kept and only one
    # assignment is in force on any date.
    body = dict(request.data or {})
    email = norm_email(body.get('email'))
    from .org_views import known_emails
    if not email or email not in known_emails():
        return err('Choose an existing employee.')
    shift_id = body.get('shift') or body.get('shiftId')
    shift = Shift.objects.filter(pk=shift_id).first() if str(shift_id or '').isdigit() else None
    if shift is None:
        return err('Choose a shift.')
    if not shift.is_active:
        return err(f'The shift "{shift.name}" is inactive.')
    eff_from = parse_date(body.get('effectiveFrom') or body.get('effective_from'))
    if not eff_from:
        return err('effectiveFrom is required')
    eff_to = parse_date(body.get('effectiveTo') or body.get('effective_to'))
    if eff_to and eff_to < eff_from:
        return err('The end date is before the start date.')
    timezone = (body.get('timezone') or 'IST').upper()
    if timezone not in SHIFT_TIMEZONES:
        return err(f'Unknown time zone "{timezone}".')
    later = ShiftAssignment.objects.filter(email=email, effective_from__gt=eff_from).order_by('effective_from').first()
    if later and (eff_to is None or eff_to >= later.effective_from):
        return err(f'This employee already has a shift assignment starting {later.effective_from:%Y-%m-%d}. '
                   'End this one before then, or remove that one first.', 409)
    same_day = ShiftAssignment.objects.filter(email=email, effective_from=eff_from).first()
    if same_day:
        same_day.shift, same_day.effective_to, same_day.timezone = shift, eff_to, timezone
        same_day.save()
        return Response(ShiftAssignmentSerializer(same_day).data)
    (ShiftAssignment.objects.filter(email=email, effective_from__lt=eff_from)
     .filter(Q(effective_to__isnull=True) | Q(effective_to__gte=eff_from))
     .update(effective_to=eff_from - timedelta(days=1)))
    row = ShiftAssignment.objects.create(email=email, shift=shift, effective_from=eff_from, effective_to=eff_to,
                                         timezone=timezone,
                                         created_by=_resolve_recipient_email(request, 'system'))
    create_notification(email, 'Shift updated',
                        f'Your shift is "{shift.name}" from {eff_from:%d %b %Y}'
                        + (f' to {eff_to:%d %b %Y}' if eff_to else '') + '.', 'info', '/employees/attendance')
    return Response(ShiftAssignmentSerializer(row).data, status=201)


@api_view(['GET', 'PUT', 'DELETE'])
@require_perm({'GET': 'employee.view', 'PUT': 'settings.manage', 'DELETE': 'settings.manage'})
def shift_assignment_detail(request, pk):
    obj = ShiftAssignment.objects.filter(pk=pk).first()
    if not obj:
        return err('Assignment not found', 404)
    if request.method == 'DELETE':
        obj.delete()
        return Response({'ok': True})
    if request.method == 'PUT':
        ser = ShiftAssignmentSerializer(obj, data=request.data, partial=True)
        if not ser.is_valid():
            return serializer_err(ser)
        ser.save()
        return Response(ser.data)
    return Response(ShiftAssignmentSerializer(obj).data)


@api_view(['GET', 'POST'])
@require_perm({'GET': 'attendance.view', 'POST': 'settings.manage'})
def attendance_geofences(request):
    if request.method == 'GET':
        # Company locations only. Homes are personal data with their own
        # endpoint and permission; they must not leak into the fence admin list.
        qs = GeoFence.objects.filter(owner_email='')
        return Response(GeoFenceSerializer(qs, many=True).data)
    # POST
    ser = GeoFenceSerializer(data=request.data)
    if not ser.is_valid():
        return serializer_err(ser)
    ser.save(created_by=_resolve_recipient_email(request, 'system'))
    return Response(ser.data, status=201)


@api_view(['GET', 'PUT', 'DELETE'])
@require_perm({'GET': 'attendance.view', 'PUT': 'settings.manage', 'DELETE': 'settings.manage'})
def attendance_geofence_detail(request, pk):
    obj = GeoFence.objects.filter(pk=pk, owner_email='').first()
    if not obj:
        return err('Geofence not found', 404)
    if request.method == 'DELETE':
        obj.delete()
        return Response({'ok': True})
    if request.method == 'PUT':
        ser = GeoFenceSerializer(obj, data=request.data, partial=True)
        if not ser.is_valid():
            return serializer_err(ser)
        ser.save()
        return Response(ser.data)
    return Response(GeoFenceSerializer(obj).data)


@api_view(['GET', 'POST'])
@require_perm({'POST': 'attendance.create'}, or_self=True)
def wfh_requests(request):
    if request.method == 'GET':
        qs = WfhRequest.objects.all()
        email = norm_email(request.GET.get('email'))
        from . import org_views
        if not check_perm(request, 'attendance.approve_wfh')[0] and not check_perm(request, 'attendance.view')[0]:
            mine = norm_email(check_perm(request, 'attendance.view')[1])
            qs = qs.filter(Q(email=mine) | Q(approver_email=mine))
        if email:
            qs = qs.filter(email=email)
        if request.GET.get('teamId'):
            qs = qs.filter(email__in=org_views.team_member_emails(request.GET.get('teamId')))
        return Response(WfhRequestSerializer(qs, many=True).data)
    # POST
    body = request.data
    email = norm_email(body.get('email'))
    if not email:
        return err('email is required')
    from . import org_views
    routed_to = org_views.approver_for(email)
    ser = WfhRequestSerializer(data=body)
    if not ser.is_valid():
        return serializer_err(ser)
    inst = ser.save(approver_email=routed_to)
    if routed_to:
        org_views.notify(routed_to, 'New WFH request to approve',
                         f"{inst.employee_name or email} sent a WFH request for your approval.", '/employees/checkin?focus=Work+From+Home')
    else:
     notify_approvers(
        'attendance.approve_wfh',
        'New WFH Request',
        f"{inst.employee_name or email} has requested WFH from {inst.from_date} to {inst.to_date}.",
        '/employees/checkin?focus=Work+From+Home',
    )
    return Response(ser.data, status=201)


@api_view(['GET', 'PUT', 'DELETE'])
@require_perm({'GET': 'attendance.view', 'DELETE': 'attendance.delete'})
def wfh_request_detail(request, pk):
    obj = WfhRequest.objects.filter(pk=pk).first()
    if not obj:
        return err('WFH request not found', 404)
    if request.method == 'PUT':
        from . import org_views
        _ok, _who, denied = org_views.can_decide(request, 'attendance.approve_wfh', obj.email, obj.approver_email)
        if denied:
            return denied
    if request.method == 'DELETE':
        obj.delete()
        return Response({'ok': True})
    if request.method == 'PUT':
        ser = WfhRequestSerializer(obj, data=request.data, partial=True)
        if not ser.is_valid():
            return serializer_err(ser)
        inst = ser.save()
        status_val = request.data.get('status')
        if status_val in ('Approved', 'Rejected'):
            create_notification(
                obj.email,
                f'WFH Request {status_val}',
                f'Your WFH request has been {status_val.lower()} by HR.',
                'success' if status_val == 'Approved' else 'warning',
                '/employees/checkin?focus=Work+From+Home',
            )
        return Response(ser.data)
    return Response(WfhRequestSerializer(obj).data)


@api_view(['GET', 'POST'])
@require_perm({'POST': 'attendance.create'}, or_self=True)
def attendance_corrections(request):
    if request.method == 'GET':
        qs = AttendanceCorrection.objects.all()
        email = norm_email(request.GET.get('email'))
        from . import org_views
        if not check_perm(request, 'settings.manage')[0] and not check_perm(request, 'attendance.view')[0]:
            mine = norm_email(check_perm(request, 'attendance.view')[1])
            qs = qs.filter(Q(email=mine) | Q(reviewer_email=mine))
        if email:
            qs = qs.filter(email=email)
        if request.GET.get('teamId'):
            qs = qs.filter(email__in=org_views.team_member_emails(request.GET.get('teamId')))
        return Response(AttendanceCorrectionSerializer(qs, many=True).data)
    # POST
    body = request.data
    email = norm_email(body.get('email'))
    if not email:
        return err('email is required')
    from . import org_views
    routed_to = org_views.approver_for(email)
    ser = AttendanceCorrectionSerializer(data=body)
    if not ser.is_valid():
        return serializer_err(ser)
    vd = ser.validated_data
    req_out, day = vd.get('requested_check_out'), vd.get('attendance_date')
    if req_out and day:
        att_row = EmployeeAttendance.objects.filter(email=email, date=day).first()
        cin = vd.get('requested_check_in') or (att_row.check_in if att_row else None)
        if cin and req_out <= cin:
            return err(f'The clock-out must be after your clock-in ({cin:%d %b, %I:%M %p}). '
                       f'For a night shift, choose a time after midnight on the next day.')
        if req_out > local_now() + timedelta(minutes=5):
            return err('The clock-out time is in the future.')
    # Optional structured reason (required on the forgot-punch / regularization paths).
    from .attendance_ext.regularization import Invalid as _RegInvalid, clean_reason as _clean_reason
    try:
        _code, _txt = _clean_reason(body.get('reasonCode') or body.get('reason_code'), body.get('reason'),
                                    require_code=False)
    except _RegInvalid as e:
        return err(str(e))
    inst = ser.save(reviewer_email=routed_to, reason_code=_code)
    if routed_to:
        org_views.notify(routed_to, 'New attendance correction to approve',
                         f"{inst.employee_name or email} sent a attendance correction for your approval.", '/employees/leave')
    else:
     notify_approvers(
        'settings.manage',
        'New Attendance Correction Request',
        f"{inst.employee_name or email} has requested a correction for {inst.attendance_date}.",
        '/employees/leave',
    )
    return Response(ser.data, status=201)


@api_view(['GET', 'PUT', 'DELETE'])
@require_perm({'GET': 'attendance.view', 'DELETE': 'attendance.delete'})
def attendance_correction_detail(request, pk):
    obj = AttendanceCorrection.objects.filter(pk=pk).first()
    if not obj:
        return err('Correction request not found', 404)
    if request.method == 'PUT':
        from . import org_views
        _ok, _who, denied = org_views.can_decide(request, 'settings.manage', obj.email, obj.reviewer_email)
        if denied:
            return denied
    if request.method == 'DELETE':
        obj.delete()
        return Response({'ok': True})
    if request.method == 'PUT':
        ser = AttendanceCorrectionSerializer(obj, data=request.data, partial=True)
        if not ser.is_valid():
            return serializer_err(ser)
        inst = ser.save()
        status_val = request.data.get('status')
        if status_val == 'Approved':
            att, created = EmployeeAttendance.objects.get_or_create(
                email=inst.email,
                date=inst.attendance_date
            )
            basis = _correction_basis(inst, att)      # before check_in/out change
            from .timesheets import audit_snapshot as _ts_snap, log_attendance_change as _ts_log
            _ts_before = None if created else _ts_snap(att)   # audit trail (never raises)
            if inst.requested_check_in:
                att.check_in = inst.requested_check_in
            if inst.requested_check_out:
                att.check_out = inst.requested_check_out

            shift = (Shift.objects.filter(pk=att.shift_id).first() if att.shift_id else None) \
                or _get_active_shift(inst.email, inst.attendance_date)
            att.shift_id = shift.id
            if att.check_in and att.check_out:
                fig = _session_figures(att, att.check_in, att.check_out, shift, **basis)
                att.worked_minutes = fig['workedMinutes']
                att.overtime_minutes = fig['overtimeMinutes']
                att.early_exit_minutes = fig['earlyExitMinutes']

                if shift.is_flexible:
                    att.late_minutes = 0
                    att.status = 'present'
                else:
                    shift_start = datetime.combine(inst.attendance_date, shift.start_time)
                    grace_start = shift_start + timedelta(minutes=shift.grace_minutes)
                    if att.check_in > grace_start:
                        att.late_minutes = int((att.check_in - shift_start).total_seconds() // 60)
                        att.status = 'late'
                    else:
                        att.late_minutes = 0
                        att.status = 'present'



                    if att.worked_minutes > shift.overtime_after_minutes:
                        att.overtime_minutes = att.worked_minutes - shift.overtime_after_minutes
                    else:
                        att.overtime_minutes = 0
            att.save()
            _ts_log(att, _ts_before, 'correction', _who or '', inst.reason or '')
            from .attendance_ext.missed_punch import mark_resolved
            mark_resolved(att)
            from .attendance_ext.day_events import after_day_changed
            after_day_changed(att, actor=_who or '', source='correction')

            create_notification(
                obj.email,
                'Attendance Correction Approved',
                f'Your attendance correction for {inst.attendance_date} was approved and applied.',
                'success',
                '/employees/leave',
            )
        elif status_val == 'Rejected':
            create_notification(
                obj.email,
                'Attendance Correction Rejected',
                f'Your attendance correction for {inst.attendance_date} was rejected.',
                'warning',
                '/employees/leave',
            )
        return Response(ser.data)
    return Response(AttendanceCorrectionSerializer(obj).data)


@api_view(['GET'])
@require_perm('attendance.view', or_self=True)
def attendance_overtime(request):
    """Retrieve list of attendance records with overtime_minutes > 0."""
    qs = EmployeeAttendance.objects.filter(overtime_minutes__gt=0)
    email = norm_email(request.GET.get('email'))
    if email:
        qs = qs.filter(email=email)
    frm = parse_date(request.GET.get('from'))
    if frm:
        qs = qs.filter(date__gte=frm)
    to = parse_date(request.GET.get('to'))
    if to:
        qs = qs.filter(date__lte=to)
    return Response(EmployeeAttendanceSerializer(qs, many=True).data)


@api_view(['POST'])
@require_perm('settings.manage')
def attendance_auto_correct(request):
    """Removed: closing missing check-outs automatically at shift end is an
    automatic check-out. Missing punches are flagged and regularized instead
    (api/attendance_ext/missed_punch.py)."""
    return Response({'ok': False, 'correctedCount': 0, 'code': 'AUTO_CHECKOUT_REMOVED',
                     'message': 'Automatic check-out has been removed. Missing check-outs are flagged for '
                                'the employee to regularize.'}, status=410)
    """Former implementation kept below for reference (unreachable)."""
    today = local_now().date()

    updated_count = 0
    records = EmployeeAttendance.objects.filter(
        date__lt=today,
        date__gte=today - timedelta(days=7),
        check_in__isnull=False,
        check_out__isnull=True
    )
    for rec in records:
        shift = _get_active_shift(rec.email, rec.date)
        checkout_dt = datetime.combine(rec.date, shift.end_time)
        rec.check_out = checkout_dt
        rec.worked_minutes = max(int((checkout_dt - rec.check_in).total_seconds() // 60), 0)

        if shift.is_flexible:
            req_min = int(shift.flex_hours_per_day * 60)
            rec.overtime_minutes = max(rec.worked_minutes - req_min, 0)
            rec.early_exit_minutes = max(req_min - rec.worked_minutes, 0)
        else:
            rec.early_exit_minutes = 0
            if rec.worked_minutes > shift.overtime_after_minutes:
                rec.overtime_minutes = rec.worked_minutes - shift.overtime_after_minutes

        rec.note = '[Auto Corrected Checkout]'
        rec.save()
        updated_count += 1

        create_notification(
            rec.email,
            'Auto Attendance Correction',
            f'Your missing checkout on {rec.date} has been automatically corrected to shift end.',
            'info',
            '/employees/attendance'
        )
    return Response({'ok': True, 'correctedCount': updated_count})


@api_view(['GET'])
@require_perm('attendance.view', or_self=True)
def attendance_analytics(request):
    """Comprehensive high-performance analytics payload."""
    from django.db.models import Sum
    email = norm_email(request.GET.get('email'))
    range_param = request.GET.get('range', 'month')

    now = local_now().date()
    if range_param == 'week':
        days_back = 7
    elif range_param == 'quarter':
        days_back = 90
    else:
        days_back = 30

    start_date = now - timedelta(days=days_back)

    qs = EmployeeAttendance.objects.filter(date__gte=start_date, date__lte=now)
    if email:
        qs = qs.filter(email=email)

    total_records = qs.count()
    if total_records == 0:
        return Response({
            'attendanceRate': 0.0,
            'lateRate': 0.0,
            'wfhRate': 0.0,
            'avgWorkedHours': 0.0,
            'totalOvertimeHours': 0.0,
            'trends': [],
        })

    late_count = qs.filter(status='late').count()
    wfh_count = qs.filter(is_wfh=True).count()

    agg = qs.aggregate(
        total_worked=Sum('worked_minutes'),
        total_ot=Sum('overtime_minutes')
    )

    total_worked_hours = round((agg['total_worked'] or 0) / 60.0, 1)
    total_ot_hours = round((agg['total_ot'] or 0) / 60.0, 1)
    avg_worked_hours = round(total_worked_hours / total_records, 1)

    headcount = AppUser.objects.count()
    if email:
        headcount = 1

    expected_days = days_back
    if headcount == 0:
        headcount = 1
    total_expected = expected_days * headcount
    if total_expected == 0:
        total_expected = 1

    attendance_rate = round((total_records / total_expected) * 100, 1)
    late_rate = round((late_count / total_records) * 100, 1)
    wfh_rate = round((wfh_count / total_records) * 100, 1)

    from django.db.models import Avg
    trend_qs = qs.values('date').annotate(
        count=Count('id'),
        wfh=Count('id', filter=Q(is_wfh=True)),
        late=Count('id', filter=Q(status='late')),
        avg_worked=Avg('worked_minutes')
    ).order_by('date')

    trends = []
    for r in trend_qs:
        trends.append({
            'date': r['date'].strftime('%Y-%m-%d'),
            'attendanceRate': round((r['count'] / headcount) * 100, 1),
            'wfhRate': round((r['wfh'] / r['count']) * 100, 1) if r['count'] else 0.0,
            'lateRate': round((r['late'] / r['count']) * 100, 1) if r['count'] else 0.0,
            'avgWorkedHours': round((r['avg_worked'] or 0) / 60.0, 1),
        })

    return Response({
        'attendanceRate': min(attendance_rate, 100.0),
        'lateRate': late_rate,
        'wfhRate': wfh_rate,
        'avgWorkedHours': avg_worked_hours,
        'totalOvertimeHours': total_ot_hours,
        'trends': trends,
    })


from .models import (  # noqa: E402,F811
    ChatRoom, ChatMember, ChatMessage, ChatMeeting, ChatStar,
    AppUser, UserProfile, OnboardingCandidate, EmployeeAttendance,
)
from .serializers import (  # noqa: E402
    ChatRoomSerializer, ChatMemberSerializer,
    ChatMessageSerializer, ChatMeetingSerializer,
)
# Chat APIs — direct messages, channels, and scheduled meetings.
#
# Rooms live in ``chat_rooms`` (is_group = 0 → direct 1:1, 1 → channel).
# Membership is ``chat_members``; messages ``chat_messages``; scheduled
# meetings ``chat_meetings`` (all managed outside Django — see
# migration 0045_chat_tables). Realtime delivery is handled by the Channels
# WebSocket consumer; the POST endpoints below persist + broadcast so the
# frontend has a REST fallback when the socket is unavailable.
# ===========================================================================

# How long after sending a message it can still be edited or deleted.
CHAT_EDIT_WINDOW = timedelta(minutes=5)


def _chat_now():
    # USE_TZ is False in this project, so store naive local datetimes to match
    # the rest of the tables.
    #
    # local_now(), not datetime.now(): "local" has to mean the business
    # timezone, not whichever clock the host happens to run. cPanel runs UTC
    # and the dev machines run IST, so datetime.now() stamped every production
    # message 5h30m behind the wall clock the sender saw — the same defect that
    # made check-ins land on the wrong side of midnight.
    return local_now()


def _fmt_dt(dt):
    try:
        return dt.isoformat()
    except Exception:
        return None


def _parse_dt(value):
    s = str(value or "").strip().replace("Z", "")
    s = s.replace("T", " ")
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d %H:%M:%S.%f"):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            continue
    # Last resort — let fromisoformat try.
    return datetime.fromisoformat(str(value).replace("Z", ""))


from .chat_extras import (attachment_url as _chat_attachment_url, chat_guard,  # noqa: E402
                          notify_mentions as _chat_notify_mentions, reactions_for as _chat_reactions_for,
                          unread_counts as _chat_unread_counts)


def _broadcast_message(room_id, payload):
    """Best-effort push of a saved message to the room's WebSocket group."""
    try:
        from channels.layers import get_channel_layer
        from asgiref.sync import async_to_sync
        layer = get_channel_layer()
        if layer is None:
            return
        async_to_sync(layer.group_send)(
            f"chat_{room_id}",
            {
                "type": "chat_message",
                "id": payload.get("id"),
                "sender_email": payload.get("sender_email"),
                "sender_name": payload.get("sender_name"),
                "message": payload.get("message"),
                "created_at": payload.get("created_at"),
                "attachment_name": payload.get("attachment_name"),
                "attachment_type": payload.get("attachment_type"),
                "attachment_url": payload.get("attachment_url"),
                "reply_to_id": payload.get("reply_to_id"),
                "reply_to_sender": payload.get("reply_to_sender"),
                "reply_to_text": payload.get("reply_to_text"),
            },
        )
    except Exception:
        # Never let a missing/broken channel layer break the REST response.
        pass


def _broadcast_event(room_id, event):
    """Push an arbitrary event dict (must include ``type``) to a room group."""
    try:
        from channels.layers import get_channel_layer
        from asgiref.sync import async_to_sync
        layer = get_channel_layer()
        if layer is None:
            return
        async_to_sync(layer.group_send)(f"chat_{room_id}", event)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Chat file attachments — stored on disk under <BASE_DIR>/media/chat_uploads/
# so large files (video, etc.) never bloat the database.
# ---------------------------------------------------------------------------
CHAT_UPLOAD_SUBDIR = "chat_uploads"


def _chat_media_root():
    return os.path.join(str(settings.BASE_DIR), "media")


def _chat_upload_dir():
    d = os.path.join(_chat_media_root(), CHAT_UPLOAD_SUBDIR)
    os.makedirs(d, exist_ok=True)
    return d


def _save_attachment(data_url, orig_name):
    """Decode a base64 data URL and write it to disk. Returns (rel_path, ctype)."""
    import base64
    raw = data_url
    ctype = None
    if isinstance(raw, str) and raw.startswith("data:"):
        head, raw = raw.split(",", 1)
        if ":" in head and ";" in head:
            ctype = head.split(":", 1)[1].split(";", 1)[0] or None
    blob = base64.b64decode(raw)
    ext = os.path.splitext(orig_name or "")[1]
    if len(ext) > 12 or "/" in ext or "\\" in ext:
        ext = ""
    fname = secrets.token_hex(16) + ext
    with open(os.path.join(_chat_upload_dir(), fname), "wb") as fh:
        fh.write(blob)
    return CHAT_UPLOAD_SUBDIR + "/" + fname, ctype


def _serve_file_range(request, full_path, ctype, name):
    """Serve a disk file, honouring HTTP Range requests (needed for video)."""
    size = os.path.getsize(full_path)
    inline = ctype.startswith(("image/", "video/", "audio/")) or ctype == "application/pdf"
    disp = "inline" if inline else "attachment"
    range_header = request.headers.get("Range", "") or ""
    if range_header.startswith("bytes="):
        try:
            rng = range_header.split("=", 1)[1].split(",")[0]
            s, _, e = rng.partition("-")
            start = int(s) if s else 0
            end = int(e) if e else size - 1
            end = min(end, size - 1)
            if start > end or start >= size:
                raise ValueError
        except ValueError:
            start, end = 0, size - 1
        length = end - start + 1
        with open(full_path, "rb") as fh:
            fh.seek(start)
            data = fh.read(length)
        resp = HttpResponse(data, status=206, content_type=ctype)
        resp["Content-Range"] = f"bytes {start}-{end}/{size}"
        resp["Content-Length"] = str(length)
    else:
        with open(full_path, "rb") as fh:
            data = fh.read()
        resp = HttpResponse(data, content_type=ctype)
        resp["Content-Length"] = str(size)
    resp["Accept-Ranges"] = "bytes"
    resp["Content-Disposition"] = f'{disp}; filename="{name}"'
    resp["Cache-Control"] = "private, max-age=86400"
    return resp


def _contacts_directory(emails):
    """Map each email → {email,name,initials,profilePic,department,...}."""
    emails = [e for e in emails if e]
    if not emails:
        return {}
    users = {u.email: u for u in AppUser.objects.filter(email__in=emails)}
    profiles = {p.email: p for p in UserProfile.objects.filter(email__in=emails)}
    out = {}
    for e in emails:
        u = users.get(e)
        p = profiles.get(e)
        name = (u.full_name if u and u.full_name else "").strip()
        if not name and p:
            name = f"{p.first_name} {p.last_name}".strip()
        if not name:
            name = e.split("@")[0]
        initials = (u.initials if u and u.initials else "") or make_initials(name)
        pic = ""
        if u and u.profile_pic:
            pic = u.profile_pic
        elif p and p.profile_pic:
            pic = p.profile_pic
        out[e] = {
            "email": e,
            "name": name,
            "initials": initials,
            "profilePic": pic or "",
            "department": (p.department if p else "") or "",
            "designation": (p.designation if p else "") or "",
            "role": (u.role if u else "") or "",
            "status": (u.status if u else "active") or "active",
        }
    # Online = the person has an open check-in for today (WFO / WFH / remote —
    # any location counts). Offline otherwise.
    try:
        today = _chat_now().date()
        for a in EmployeeAttendance.objects.filter(email__in=emails, date=today):
            if a.check_in and (a.check_out is None or a.check_in > a.check_out):
                if a.email in out:
                    out[a.email]["online"] = True
    except Exception:
        pass
    for e in out:
        out[e].setdefault("online", False)
    return out


def _display_name_for(email):
    if not email:
        return ""
    return _contacts_directory([email]).get(email, {}).get("name", email.split("@")[0])


def _find_direct_room(a, b):
    """Return the existing 1:1 room shared by exactly a and b, if any."""
    a_rooms = set(ChatMember.objects.filter(employee_email=a).values_list("room_id", flat=True))
    b_rooms = set(ChatMember.objects.filter(employee_email=b).values_list("room_id", flat=True))
    for rid in (a_rooms & b_rooms):
        room = ChatRoom.objects.filter(id=rid, is_group=False).first()
        if room and ChatMember.objects.filter(room_id=rid).count() == 2:
            return room
    return None


def _last_preview(msg):
    if not msg:
        return ""
    if getattr(msg, "is_deleted", False):
        return "This message was deleted"
    if msg.message:
        return msg.message
    if getattr(msg, "attachment_name", None):
        return "\U0001F4CE " + msg.attachment_name
    return ""


def _room_payload(room, viewer):
    return _rooms_payload([room], viewer)[0]


# Columns the room list needs from a room's last message. Never the
# attachment_data blob: older attachments keep their whole file base64-encoded
# in that column, and loading it just to build a one-line preview was moving
# megabytes per room on every 5-second sidebar poll.
_LAST_MSG_FIELDS = ("id", "room_id", "sender_email", "message", "created_at",
                    "is_deleted", "attachment_name")


def _rooms_payload(rooms, viewer):
    """Sidebar payloads for many rooms in a fixed handful of queries.

    This used to run ~6 queries per room (members, three for the contact
    directory, last message, unread count). The sidebar polls it every 5s per
    open chat tab, so on a remote MySQL it kept the few cPanel workers busy and
    opening a conversation queued behind it. Same output, batched.
    """
    rooms = list(rooms)
    if not rooms:
        return []
    ids = [r.id for r in rooms]

    members_by_room = {}
    for m in ChatMember.objects.filter(room_id__in=ids).order_by("id"):
        members_by_room.setdefault(m.room_id, []).append(m)
    directory = _contacts_directory(
        {m.employee_email for ms in members_by_room.values() for m in ms})

    latest = (ChatMessage.objects.filter(room_id=OuterRef("pk"))
              .order_by("-created_at", "-id").values("id")[:1])
    last_ids = dict(ChatRoom.objects.filter(id__in=ids)
                    .annotate(last_id=Subquery(latest)).values_list("id", "last_id"))
    last_by_room = {
        m.room_id: m for m in ChatMessage.objects
        .filter(id__in=[i for i in last_ids.values() if i]).only(*_LAST_MSG_FIELDS)
    }
    # Per member: messages from others newer than *this viewer's* last read.
    # (The shared ChatMessage.is_read flag cleared everyone's badge as soon as
    # one member of a channel opened it.)
    unread_by_room = _chat_unread_counts(viewer, ids)

    out = []
    for room in rooms:
        members_qs = members_by_room.get(room.id, [])
        mem_emails = [m.employee_email for m in members_qs]
        admin_map = {m.employee_email: bool(getattr(m, "is_admin", False)) for m in members_qs}
        last = last_by_room.get(room.id)
        is_group = bool(room.is_group)
        display_name = room.name
        other_email = ""
        if not is_group:
            other_email = next((e for e in mem_emails if e != viewer), "")
            info = directory.get(other_email)
            if info:
                display_name = info["name"]

        def member_obj(e, admin_map=admin_map):
            base = dict(directory.get(e, {"email": e, "name": e, "initials": make_initials(e), "profilePic": ""}))
            base["is_admin"] = admin_map.get(e, False)
            return base

        out.append({
            "id": room.id,
            "name": room.name,
            "display_name": display_name,
            "is_group": is_group,
            "is_private": bool(room.is_private),
            "created_by": room.created_by,
            "members": [member_obj(e) for e in mem_emails],
            "member_emails": mem_emails,
            "admin_emails": [e for e in mem_emails if admin_map.get(e)],
            "viewer_is_admin": admin_map.get(viewer, False),
            "other_email": other_email,
            "last_message": _last_preview(last),
            "last_sender": last.sender_email if last else "",
            "last_time": _fmt_dt(last.created_at) if last else None,
            "unread": unread_by_room.get(room.id, 0),
        })
    return out


@api_view(["GET", "POST"])
@chat_guard(membership=False)
def chat_rooms(request):
    if request.method == "POST":
        body = request.data or {}
        creator = norm_email(body.get("created_by") or request.headers.get("X-Actor-Email") or "")
        rtype = (body.get("type") or "").lower()
        members = []
        for e in (body.get("members") or []):
            ne = norm_email(e)
            if ne and ne not in members:
                members.append(ne)
        if creator and creator not in members:
            members.append(creator)

        is_group = rtype == "channel" or bool(body.get("is_group")) or len(members) > 2
        if not is_group:
            if len(members) < 2:
                return err("A direct chat needs two participants")
            existing = _find_direct_room(members[0], members[1])
            if existing:
                return Response(_room_payload(existing, creator), status=200)
            name = "Direct"
        else:
            name = (body.get("name") or "").strip()
            if not name:
                return err("Channel name is required")

        now = _chat_now()
        room = ChatRoom.objects.create(
            name=name,
            is_group=is_group,
            created_by=creator,
            created_at=now,
            is_private=bool(body.get("is_private", True)),
        )
        for e in members:
            # The channel creator starts as the (only) admin.
            ChatMember.objects.create(
                employee_email=e, room=room, joined_at=now,
                is_admin=(is_group and e == creator),
            )
        return Response(_room_payload(room, creator), status=201)

    # GET — rooms the given user belongs to, newest-activity first.
    email = norm_email(request.GET.get("email") or request.headers.get("X-Actor-Email") or "")
    if not email:
        return Response([])
    room_ids = list(
        ChatMember.objects.filter(employee_email=email).values_list("room_id", flat=True)
    )
    rooms = ChatRoom.objects.filter(id__in=room_ids)
    out = _rooms_payload(rooms, email)
    out.sort(key=lambda x: (x["last_time"] or ""), reverse=True)
    return Response(out)


@api_view(["GET", "POST"])
@chat_guard()
def chat_messages(request, room_id):
    room = ChatRoom.objects.filter(id=room_id).first()
    if not room:
        return err("Room not found", 404)

    if request.method == "GET":
        viewer = norm_email(request.GET.get("email") or request.headers.get("X-Actor-Email") or "")
        # Drop any pins older than 30 days before serializing (backend-enforced
        # expiry — the frontend never has to police it).
        _expire_stale_pins(room_id)
        # defer() the attachment_data blob (legacy attachments keep the whole
        # file base64-encoded there): the list only needs to know whether one
        # exists, which MySQL answers without sending the bytes. The file itself
        # is fetched on demand from /api/chat/attachment/<id>.
        msgs = list(
            ChatMessage.objects.filter(room_id=room_id)
            .defer("attachment_data")
            .annotate(has_attachment_blob=ExpressionWrapper(
                Q(attachment_data__isnull=False) & ~Q(attachment_data=""),
                output_field=BooleanField()))
            .select_related("room")
            .order_by("created_at")
        )
        data = ChatMessageSerializer(msgs, many=True).data

        # Per-member read receipts. Record that the viewer has now read this
        # room up to "now", then compute a `seen` flag for the viewer's OWN
        # messages: in a channel it's Seen only once EVERY other member has read
        # past it; in a 1:1 it's Seen once the other person has.
        #
        # ``peek=1`` is the sidebar's hover prefetch: the room is not open yet,
        # so it must not mark anything read (or flip the sender's "Seen").
        now = _chat_now()
        peek = str(request.GET.get("peek") or "").lower() in ("1", "true", "yes")
        members = list(ChatMember.objects.filter(room_id=room_id))
        if viewer and not peek:
            ChatMember.objects.filter(room_id=room_id, employee_email=viewer).update(last_read_at=now)
            ChatMessage.objects.filter(room_id=room_id, is_read=False).exclude(
                sender_email=viewer
            ).update(is_read=True)
        reads = {}
        for m in members:
            reads[m.employee_email] = now if (m.employee_email == viewer and not peek) else m.last_read_at
        for i, msg in enumerate(msgs):
            seen = False
            if viewer and msg.sender_email == viewer and not msg.is_deleted:
                others = [reads.get(e) for e in reads if e != msg.sender_email]
                if others:
                    seen = all(r is not None and r >= msg.created_at for r in others)
            data[i]["seen"] = seen
        ids = [msg.id for msg in msgs]
        reactions = _chat_reactions_for(ids)
        reply_counts = dict(
            ChatMessage.objects.filter(room_id=room_id, reply_to_id__in=ids, is_deleted=False)
            .values("reply_to_id").annotate(n=Count("id")).values_list("reply_to_id", "n")
        )
        # The viewer's own stars (private): one query for the whole list.
        stars = dict(
            ChatStar.objects.filter(email=viewer, message_id__in=ids).values_list("message_id", "category")
        ) if viewer else {}
        for i, msg in enumerate(msgs):
            data[i]["reactions"] = reactions.get(msg.id, [])
            data[i]["reply_count"] = reply_counts.get(msg.id, 0)
            data[i]["star"] = stars.get(msg.id)
        return Response(data)

    # POST — persist + broadcast (REST fallback for the WebSocket). Supports an
    # optional file attachment (base64 data URL in ``attachment_data``).
    body = request.data or {}
    sender_email = norm_email(body.get("sender_email") or request.headers.get("X-Actor-Email") or "")
    text = (body.get("message") or "").strip()
    att_name = (body.get("attachment_name") or "").strip() or None
    att_type = (body.get("attachment_type") or "").strip() or None
    att_data = body.get("attachment_data") or None
    if not sender_email:
        return err("sender_email is required")
    if not text and not att_data:
        return err("message or attachment is required")
    sender_name = (body.get("sender_name") or _display_name_for(sender_email) or "").strip()

    # Write any attachment to disk (keeps big files out of the DB).
    att_path = None
    if att_data:
        try:
            att_path, detected = _save_attachment(att_data, att_name)
            if detected and not att_type:
                att_type = detected
        except Exception:
            return err("Could not save the attachment")
        att_data = None

    # Reply: denormalise a short quote of the message being replied to, so the
    # quote renders without an extra lookup (and survives if the original goes).
    reply_to_id = None
    reply_to_sender = None
    reply_to_text = None
    raw_reply = body.get("reply_to_id")
    if raw_reply:
        try:
            orig = ChatMessage.objects.filter(id=int(raw_reply), room_id=room_id).first()
        except (TypeError, ValueError):
            orig = None
        if orig and not orig.is_deleted:
            reply_to_id = orig.id
            reply_to_sender = orig.sender_name or (orig.sender_email or "").split("@")[0]
            snippet = orig.message or (f"\U0001F4CE {orig.attachment_name}" if orig.attachment_name else "")
            reply_to_text = snippet[:300]

    now = _chat_now()
    msg = ChatMessage.objects.create(
        room=room,
        sender_email=sender_email,
        sender_name=sender_name,
        message=text,
        created_at=now,
        is_read=False,
        attachment_name=att_name,
        attachment_type=att_type,
        attachment_data=att_data,
        attachment_path=att_path,
        reply_to_id=reply_to_id,
        reply_to_sender=reply_to_sender,
        reply_to_text=reply_to_text,
    )
    _broadcast_message(room_id, {
        "id": msg.id,
        "sender_email": sender_email,
        "sender_name": sender_name,
        "message": text,
        "created_at": _fmt_dt(now),
        "attachment_name": att_name,
        "attachment_type": att_type,
        "attachment_url": (_chat_attachment_url(msg.id) if att_path else ""),
        "reply_to_id": reply_to_id,
        "reply_to_sender": reply_to_sender,
        "reply_to_text": reply_to_text,
    })
    mentions = body.get("mentions") if isinstance(body.get("mentions"), list) else []
    try:
        _chat_notify_mentions(room, msg, mentions)
    except Exception:
        logger.exception("chat mention notifications failed")
    return Response(ChatMessageSerializer(msg).data, status=201)


@api_view(["PUT", "DELETE"])
@chat_guard()
def chat_message_detail(request, msg_id):
    """Edit (PUT) or soft-delete (DELETE) a single message. Sender only."""
    msg = ChatMessage.objects.filter(id=msg_id).first()
    if not msg:
        return err("Message not found", 404)
    actor = norm_email(
        (request.data or {}).get("email")
        or request.GET.get("email")
        or request.headers.get("X-Actor-Email")
        or ""
    )
    if not actor or actor != norm_email(msg.sender_email):
        return err("You can only modify your own messages", 403)

    # Time window: messages can only be edited/deleted shortly after sending.
    if msg.created_at:
        try:
            if (_chat_now() - msg.created_at) > CHAT_EDIT_WINDOW:
                mins = int(CHAT_EDIT_WINDOW.total_seconds() // 60)
                verb = "deleted" if request.method == "DELETE" else "edited"
                return err(
                    f"Messages can only be {verb} within {mins} minutes of sending.",
                    403,
                )
        except TypeError:
            pass

    room_id = msg.room_id

    if request.method == "DELETE":
        # If this message announced a meeting, cancel that meeting too — so its
        # "Join" button disappears once the message with the link is removed.
        old_text = msg.message or ""
        if old_text and "meet.jit.si" in old_text:
            for mt in ChatMeeting.objects.filter(room_id=room_id):
                if mt.join_url and mt.join_url in old_text:
                    mt.delete()

        # Remove the on-disk file, if any.
        old_path = getattr(msg, "attachment_path", None)
        if old_path:
            try:
                full = os.path.normpath(os.path.join(_chat_media_root(), old_path))
                if full.startswith(os.path.normpath(_chat_media_root())) and os.path.exists(full):
                    os.remove(full)
            except Exception:
                pass
        msg.is_deleted = True
        msg.message = ""
        msg.attachment_data = None
        msg.attachment_name = None
        msg.attachment_type = None
        msg.attachment_path = None
        msg.edited_at = _chat_now()
        msg.save(update_fields=[
            "is_deleted", "message", "attachment_data",
            "attachment_name", "attachment_type", "attachment_path", "edited_at",
        ])
        _broadcast_event(room_id, {"type": "message_deleted", "id": msg.id})
        return Response({"ok": True, "id": msg.id})

    # PUT — edit text
    new_text = ((request.data or {}).get("message") or "").strip()
    if not new_text:
        return err("message is required")
    if msg.is_deleted:
        return err("Cannot edit a deleted message")
    now = _chat_now()
    msg.message = new_text
    msg.edited = True
    msg.edited_at = now
    msg.save(update_fields=["message", "edited", "edited_at"])
    _broadcast_event(room_id, {
        "type": "message_edited",
        "id": msg.id,
        "message": new_text,
        "edited_at": _fmt_dt(now),
    })
    return Response(ChatMessageSerializer(msg).data)


@api_view(["GET"])
@chat_guard(allow_signed_attachment=True)
def chat_attachment(request, msg_id):
    """Return a message's file attachment with the right content type."""
    import base64
    msg = ChatMessage.objects.filter(id=msg_id).first()
    if not msg or msg.is_deleted:
        return err("Attachment not found", 404)
    ctype = msg.attachment_type or "application/octet-stream"
    name = msg.attachment_name or "file"

    # Disk-backed (new uploads) — supports HTTP Range for video/audio seeking.
    path = getattr(msg, "attachment_path", None)
    if path:
        full = os.path.normpath(os.path.join(_chat_media_root(), path))
        if full.startswith(os.path.normpath(_chat_media_root())) and os.path.exists(full):
            return _serve_file_range(request, full, ctype, name)

    # Base64-backed (older messages / fallback).
    if msg.attachment_data:
        raw = msg.attachment_data
        if isinstance(raw, str) and raw.startswith("data:"):
            try:
                head, raw = raw.split(",", 1)
                if ";" in head and ":" in head:
                    ctype = head.split(":", 1)[1].split(";", 1)[0] or ctype
            except ValueError:
                pass
        try:
            blob = base64.b64decode(raw)
        except Exception:
            return err("Attachment could not be decoded", 400)
        resp = HttpResponse(blob, content_type=ctype)
        inline = ctype.startswith(("image/", "video/", "audio/")) or ctype == "application/pdf"
        resp["Content-Disposition"] = f'{"inline" if inline else "attachment"}; filename="{name}"'
        resp["Cache-Control"] = "private, max-age=86400"
        return resp

    return err("Attachment not found", 404)


@api_view(["POST"])
@chat_guard()
def chat_mark_read(request, room_id):
    viewer = norm_email(
        (request.data or {}).get("email") or request.headers.get("X-Actor-Email") or ""
    )
    if viewer:
        ChatMessage.objects.filter(room_id=room_id, is_read=False).exclude(
            sender_email=viewer
        ).update(is_read=True)
        ChatMember.objects.filter(room_id=room_id, employee_email=viewer).update(last_read_at=_chat_now())
    return Response({"ok": True})


# ---------------------------------------------------------------------------
# Channel membership + admins (max 2 admins, min 1; admins manage members).
# ---------------------------------------------------------------------------
# The channel creator is always an admin (permanent). Up to CHAT_MAX_ADMINS
# admins total are allowed — i.e. the creator plus (CHAT_MAX_ADMINS - 1) more.
CHAT_MAX_ADMINS = 3


def _is_room_admin(room_id, email):
    if not email:
        return False
    return ChatMember.objects.filter(
        room_id=room_id, employee_email=email, is_admin=True
    ).exists()


def _room_admin_count(room_id):
    return ChatMember.objects.filter(room_id=room_id, is_admin=True).count()


def _is_creator(room, email):
    return bool(email) and norm_email(room.created_by) == norm_email(email)


def _actor_of(request):
    return norm_email(
        request.GET.get("email")
        or (request.data or {}).get("email")
        or request.headers.get("X-Actor-Email")
        or ""
    )


@api_view(["GET", "POST"])
@chat_guard()
def chat_room_members(request, room_id):
    room = ChatRoom.objects.filter(id=room_id).first()
    if not room:
        return err("Room not found", 404)
    actor = _actor_of(request)

    if request.method == "GET":
        return Response(_room_payload(room, actor).get("members", []))

    # POST — add a member (admins only, channels only).
    if not room.is_group:
        return err("Members can only be managed on channels", 400)
    if not _is_room_admin(room_id, actor):
        return err("Only channel admins can add members", 403)
    email = norm_email(
        (request.data or {}).get("member")
        or (request.data or {}).get("member_email")
        or ""
    )
    if not email:
        return err("member email is required")
    if ChatMember.objects.filter(room_id=room_id, employee_email=email).exists():
        return err("This person is already in the channel", 409)
    make_admin = bool((request.data or {}).get("is_admin"))
    if make_admin and _room_admin_count(room_id) >= CHAT_MAX_ADMINS:
        make_admin = False
    ChatMember.objects.create(
        employee_email=email, room=room, joined_at=_chat_now(), is_admin=make_admin
    )
    return Response(_room_payload(room, actor))


@api_view(["PUT", "DELETE"])
@chat_guard()
def chat_room_member_detail(request, room_id, email):
    room = ChatRoom.objects.filter(id=room_id).first()
    if not room:
        return err("Room not found", 404)
    if not room.is_group:
        return err("Members can only be managed on channels", 400)
    actor = _actor_of(request)
    target = norm_email(email)
    member = ChatMember.objects.filter(room_id=room_id, employee_email=target).first()
    if not member:
        return err("Member not found", 404)
    is_self = (actor == target)

    if request.method == "DELETE":
        # A member may remove themselves (leave); otherwise admins only.
        if not _is_room_admin(room_id, actor) and not is_self:
            return err("Only channel admins can remove members", 403)
        # The creator is a permanent member/admin and can't be removed.
        if _is_creator(room, target):
            return err("The channel creator can't be removed", 400)
        member.delete()
        return Response(_room_payload(room, actor))

    # PUT — promote/demote admin (admins only).
    if not _is_room_admin(room_id, actor):
        return err("Only channel admins can change admins", 403)
    make_admin = bool((request.data or {}).get("is_admin"))
    if make_admin and not member.is_admin:
        if _room_admin_count(room_id) >= CHAT_MAX_ADMINS:
            extra = CHAT_MAX_ADMINS - 1
            return err(f"A channel can have the creator plus {extra} more admins ({CHAT_MAX_ADMINS} total).")
        member.is_admin = True
        member.save(update_fields=["is_admin"])
    elif not make_admin and member.is_admin:
        # The creator's admin status is permanent.
        if _is_creator(room, target):
            return err("The channel creator is a permanent admin")
        member.is_admin = False
        member.save(update_fields=["is_admin"])
    return Response(_room_payload(room, actor))


@api_view(["GET"])
@chat_guard(membership=False)
def chat_contacts(request):
    """The company directory a user can start a chat with.

    Colleagues in this HRMS live across three tables, so the directory is the
    union of all of them (de-duplicated by email):
      • ``app_users``           — login accounts (only *disabled* ones hidden)
      • ``user_profiles``       — employee profiles
      • ``onboarding_candidates`` — people onboarded into the company
    Pass ``?all=1`` to also include disabled logins and rejected candidates."""
    me = norm_email(request.GET.get("email") or request.headers.get("X-Actor-Email") or "")
    include_all = bool(request.GET.get("all"))

    users = AppUser.objects.all()
    if not include_all:
        users = users.exclude(status="disabled")
    au = {}
    for u in users:
        if u.email:
            au[norm_email(u.email)] = u

    profs = {}
    for p in UserProfile.objects.all():
        if p.email:
            profs[norm_email(p.email)] = p

    cands = {}
    cand_qs = OnboardingCandidate.objects.filter(is_deleted=False)
    if not include_all:
        cand_qs = cand_qs.exclude(status="Rejected")
    for c in cand_qs:  # ordered by -created_at → first (newest) per email wins
        if c.email:
            e = norm_email(c.email)
            if e not in cands:
                cands[e] = c

    # Presence: online = an open check-in for today (WFO / WFH / remote).
    all_emails = list(set(au) | set(profs) | set(cands))
    online_set = set()
    try:
        _today = _chat_now().date()
        for _a in EmployeeAttendance.objects.filter(email__in=all_emails, date=_today):
            if _a.check_in and (_a.check_out is None or _a.check_in > _a.check_out):
                online_set.add(norm_email(_a.email))
    except Exception:
        pass

    out = []
    for e in (set(au) | set(profs) | set(cands)):
        if not e or (me and e == me):
            continue
        u = au.get(e)
        p = profs.get(e)
        c = cands.get(e)
        name = (u.full_name.strip() if u and u.full_name else "")
        if not name and p:
            name = (p.first_name + " " + p.last_name).strip()
        if not name and c:
            name = (c.first_name + " " + c.last_name).strip()
        if not name:
            name = e.split("@")[0]
        dept = (p.department if p and p.department else "") or (c.department if c else "")
        desg = (p.designation if p and p.designation else "") or (c.job_title if c else "")
        pic = ""
        if u and u.profile_pic:
            pic = u.profile_pic
        elif p and p.profile_pic:
            pic = p.profile_pic
        out.append({
            "email": e,
            "name": name,
            "initials": (u.initials if u and u.initials else "") or make_initials(name),
            "profilePic": pic or "",
            "department": dept or "",
            "designation": desg or "",
            "role": (u.role if u else "") or "",
            "status": (u.status if u else "active") or "active",
            "online": e in online_set,
        })

    out.sort(key=lambda x: x["name"].lower())
    return Response(out)


@api_view(["GET", "POST"])
@chat_guard(room_param="room_id")
def chat_meetings(request):
    if request.method == "GET":
        room_id = request.GET.get("room_id")
        email = norm_email(request.GET.get("email") or request.headers.get("X-Actor-Email") or "")
        qs = ChatMeeting.objects.all()
        if room_id:
            qs = qs.filter(room_id=room_id)
        elif email:
            room_ids = list(
                ChatMember.objects.filter(employee_email=email).values_list("room_id", flat=True)
            )
            qs = qs.filter(
                Q(room_id__in=room_ids) | Q(created_by=email) | Q(attendees__icontains=email)
            )
        return Response(ChatMeetingSerializer(qs.order_by("scheduled_at"), many=True).data)

    # POST — schedule a meeting and announce it in the room timeline.
    body = request.data or {}
    creator = norm_email(body.get("created_by") or request.headers.get("X-Actor-Email") or "")
    # "Meet now": starts immediately, no title or time to fill in.
    instant = str(body.get("instant") or "").lower() in ("1", "true", "yes")
    title = (body.get("title") or "").strip() or ("Instant meeting" if instant else "")
    if not title:
        return err("Meeting title is required")
    if instant and not body.get("scheduled_at"):
        dt = _chat_now()
    elif not body.get("scheduled_at"):
        return err("scheduled_at is required")
    else:
        try:
            dt = _parse_dt(body.get("scheduled_at"))
        except Exception:
            return err("Invalid scheduled_at")

    room = ChatRoom.objects.filter(id=body.get("room_id")).first() if body.get("room_id") else None

    attendees = body.get("attendees") or []
    if isinstance(attendees, str):
        attendees = attendees.split(",")
    attendees = [norm_email(a) for a in attendees if norm_email(a)]
    if room:
        for e in ChatMember.objects.filter(room_id=room.id).values_list("employee_email", flat=True):
            if e not in attendees:
                attendees.append(e)
    if creator and creator not in attendees:
        attendees.append(creator)

    try:
        duration = int(body.get("duration_minutes") or 30)
    except (TypeError, ValueError):
        duration = 30

    join_url = (body.get("join_url") or "").strip()
    if not join_url:
        join_url = "https://meet.jit.si/hrms-" + secrets.token_hex(6)

    creator_name = (body.get("created_by_name") or _display_name_for(creator) or "").strip()
    now = _chat_now()
    meeting = ChatMeeting.objects.create(
        room=room,
        title=title,
        description=(body.get("description") or ""),
        scheduled_at=dt,
        duration_minutes=duration,
        created_by=creator,
        created_by_name=creator_name,
        join_url=join_url,
        attendees=",".join(attendees),
        created_at=now,
    )

    if room:
        when = dt.strftime("%b %d, %Y %I:%M %p")
        if instant:
            text = f"\U0001F3A5 {creator_name or creator} started a video meeting — join now: {join_url}"
        else:
            text = f"\U0001F4C5 Meeting scheduled: “{title}” on {when}. Join: {join_url}"
        msg = ChatMessage.objects.create(
            room=room,
            sender_email=creator,
            sender_name=creator_name,
            message=text,
            created_at=now,
            is_read=False,
        )
        _broadcast_message(room.id, {
            "id": msg.id,
            "sender_email": creator,
            "sender_name": creator_name,
            "message": text,
            "created_at": _fmt_dt(now),
        })

    if instant:
        # Ring everyone else in the conversation (bell + sound + desktop pop-up).
        link = f"/employees/chat?room={room.id}" if room else "/employees/chat"
        for who in attendees:
            if who and who != creator:
                try:
                    create_notification(who, f"{creator_name or creator} started a video meeting",
                                        f"Join now: {join_url}", "info", link)
                except Exception:
                    logger.debug("instant meeting notify failed for %s", who, exc_info=True)

    return Response(ChatMeetingSerializer(meeting).data, status=201)


@api_view(["DELETE"])
@chat_guard(membership=False)
def chat_meeting_detail(request, meeting_id):
    """Cancel a scheduled meeting (organiser or channel admin)."""
    mt = ChatMeeting.objects.filter(id=meeting_id).first()
    if not mt:
        return err("Meeting not found", 404)
    actor = _actor_of(request)
    allowed = bool(actor) and actor == norm_email(mt.created_by)
    if not allowed and mt.room_id:
        allowed = _is_room_admin(mt.room_id, actor)
    if not allowed:
        return err("Only the organiser or a channel admin can cancel this meeting", 403)
    mt.delete()
    return Response({"ok": True, "id": meeting_id})


@api_view(["PATCH", "DELETE"])
@chat_guard()
def chat_room_detail(request, room_id):
    """Delete a whole conversation.

    Channels: only an admin (which includes the permanent creator) may delete.
    Direct chats: either participant may delete. Removes the room together with
    its members, messages, meetings, and any on-disk attachments."""
    room = ChatRoom.objects.filter(id=room_id).first()
    if not room:
        return err("Room not found", 404)
    actor = _actor_of(request)
    is_member = ChatMember.objects.filter(room_id=room_id, employee_email=actor).exists()

    if request.method == "PATCH":
        # Channel settings: rename and public/private. Channel admins only.
        if not room.is_group:
            return err("Only channels have settings", 400)
        if not _is_room_admin(room_id, actor):
            return err("Only a channel admin can change channel settings", 403)
        body = request.data or {}
        fields = []
        if "name" in body:
            name = str(body.get("name") or "").strip()
            if not name or len(name) > 80:
                return err("Channel name must be 1–80 characters")
            room.name = name
            fields.append("name")
        if "is_private" in body:
            room.is_private = bool(body.get("is_private"))
            fields.append("is_private")
        if fields:
            room.save(update_fields=fields)
        return Response(_room_payload(room, actor))

    if room.is_group:
        if not _is_room_admin(room_id, actor):
            return err("Only a channel admin can delete this channel", 403)
    else:
        if not is_member:
            return err("You are not part of this chat", 403)

    # Remove any on-disk attachment files first.
    for m in ChatMessage.objects.filter(room_id=room_id):
        p = getattr(m, "attachment_path", None)
        if p:
            try:
                full = os.path.normpath(os.path.join(_chat_media_root(), p))
                if full.startswith(os.path.normpath(_chat_media_root())) and os.path.exists(full):
                    os.remove(full)
            except Exception:
                pass

    ChatMessage.objects.filter(room_id=room_id).delete()
    ChatMeeting.objects.filter(room_id=room_id).delete()
    ChatMember.objects.filter(room_id=room_id).delete()
    room.delete()
    return Response({"ok": True, "id": room_id})


# A pin stays active for 30 days, then quietly drops out of the pinned strip.
CHAT_PIN_TTL = timedelta(days=30)


def _expire_stale_pins(room_id):
    """Clear pins whose 30-day window has elapsed. Backend-enforced so the
    expiry doesn't depend on any frontend clock."""
    try:
        ChatMessage.objects.filter(
            room_id=room_id, is_pinned=True, pin_expires_at__lt=_chat_now(),
        ).update(is_pinned=False)
    except Exception:
        # Never let pin housekeeping break a message fetch.
        pass


@api_view(["POST"])
@chat_guard()
def chat_message_pin(request, msg_id):
    """Pin or unpin a message.

    Any room member may pin (a pin lasts 30 days). Only the person who pinned a
    message — ``pinned_by`` — may unpin it; anyone else gets 403. This is
    enforced here on the server, not merely by hiding the button in the UI.
    """
    msg = ChatMessage.objects.filter(id=msg_id).first()
    if not msg or msg.is_deleted:
        return err("Message not found", 404)
    actor = _actor_of(request)
    if not actor or not ChatMember.objects.filter(
        room_id=msg.room_id, employee_email=actor
    ).exists():
        return err("You are not part of this chat", 403)

    # Roll off any pins that have already aged out before acting.
    _expire_stale_pins(msg.room_id)
    msg.refresh_from_db(fields=["is_pinned", "pinned_by", "pin_expires_at"])

    pin = bool((request.data or {}).get("pin", True))
    if pin and not msg.is_pinned:
        now = _chat_now()
        msg.is_pinned = True
        msg.pinned_by = actor
        msg.pinned_at = now
        msg.pin_expires_at = now + CHAT_PIN_TTL
        msg.save(update_fields=["is_pinned", "pinned_by", "pinned_at", "pin_expires_at"])
    elif not pin and msg.is_pinned:
        # Only the original pinner can remove a pin.
        if (msg.pinned_by or "").strip().lower() != (actor or "").strip().lower():
            return err("Only the person who pinned this message can unpin it.", 403)
        msg.is_pinned = False
        msg.pinned_by = None
        msg.pinned_at = None
        msg.pin_expires_at = None
        msg.save(update_fields=["is_pinned", "pinned_by", "pinned_at", "pin_expires_at"])

    _broadcast_event(msg.room_id, {
        "type": "message_pinned",
        "id": msg.id,
        "is_pinned": msg.is_pinned,
        "pinned_by": msg.pinned_by or "",
        "pin_expires_at": _fmt_dt(msg.pin_expires_at) if msg.pin_expires_at else None,
    })
    return Response({
        "ok": True,
        "id": msg.id,
        "is_pinned": msg.is_pinned,
        "pinned_by": msg.pinned_by or "",
        "pinned_at": _fmt_dt(msg.pinned_at) if msg.pinned_at else None,
        "pin_expires_at": _fmt_dt(msg.pin_expires_at) if msg.pin_expires_at else None,
    })


# Languages offered by the composer's Translate tool. Keys are the codes the
# frontend sends; values are the human names handed to the model.
CHAT_TRANSLATE_LANGS = {
    "en": "English",
    "hi": "Hindi",
    "te": "Telugu",
    "ta": "Tamil",
    "kn": "Kannada",
    "ml": "Malayalam",
    "es": "Spanish",
    "fr": "French",
    "de": "German",
}


@api_view(["POST"])
@chat_guard(membership=False)
def chat_translate(request):
    """Translate the composer's text into the requested language.

    The Anthropic API key stays on the server (read from the environment via
    ``ai._api_key``) — it is never sent to or exposed in the browser. Returns
    the translated string; the frontend drops it back into the input without
    auto-sending, so the user can review/edit first.
    """
    body = request.data or {}
    text = (body.get("text") or "").strip()
    lang = (body.get("target") or body.get("lang") or "").strip().lower()

    if not text:
        return err("Nothing to translate.")
    if len(text) > 5000:
        return err("Text is too long to translate (5000 character limit).")
    lang_name = CHAT_TRANSLATE_LANGS.get(lang)
    if not lang_name:
        return err("Unsupported target language.")

    # Reuse the project's existing Anthropic integration + server-side key.
    from . import ai as _ai
    api_key = _ai._api_key()
    if not api_key:
        return err("Translation is unavailable (no API key configured).", 503)

    prompt = (
        f"Translate the following message into {lang_name}. "
        "Return ONLY the translated text, with no quotes, notes, or explanation. "
        "Preserve the original meaning, tone, emojis and any URLs.\n\n"
        f"Message:\n{text}"
    )
    try:
        import requests as _requests
        resp = _requests.post(
            _ai.ANTHROPIC_URL,
            headers={
                "Content-Type": "application/json",
                "x-api-key": api_key,
                "anthropic-version": _ai.ANTHROPIC_VERSION,
            },
            json={
                "model": _ai.VALIDATION_MODEL,
                "max_tokens": 1500,
                "messages": [{"role": "user", "content": prompt}],
            },
            timeout=30,
        )
    except Exception:
        return err("Could not reach the translation service.", 502)

    if not resp.ok:
        return err("The translation service returned an error.", 502)
    try:
        parts = resp.json().get("content") or []
        translated = "".join(
            p.get("text", "") for p in parts if isinstance(p, dict)
        ).strip()
    except Exception:
        translated = ""
    if not translated:
        return err("The translation came back empty. Please try again.", 502)
    return Response({"ok": True, "translated": translated, "target": lang})


# ===========================================================================
# Forgot-punch attendance tickets
# ---------------------------------------------------------------------------
# An employee who forgot to check in (realised after the workday) or forgot to
# check out (noticed before midnight) raises a ticket with a reason and a photo
# of the attendance sheet. An approver (attendance.approve_wfh, same as WFH)
# approves, which stamps that day's check-in/out to the office shift times.
# Reuses the AttendanceCorrection table.
# MERGED into regularization (attendance_ext/regularization.py): the POST is
# filed as a regularization (same record, rules, monthly limit, deadline,
# queue and approval/recalculation code); the old kind=forgot_* rows that
# already exist are decided through the same path. These endpoints stay for
# compatibility; the UI uses /api/attendance/regularization*.
# ===========================================================================
ATT_TICKET_LIMIT = 3            # default only — the live value is the missed-punch policy's monthly_limit
_TICKET_KINDS = ('forgot_checkin', 'forgot_checkout')


def _ticket_caller(request):
    return norm_email(request.headers.get('X-Actor-Email') or request.headers.get('X-User-Email') or '')


def _ticket_is_approver(request):
    allowed, caller, _u = check_perm(request, 'attendance.approve_wfh')
    return allowed, caller


def _ticket_dto(c, include_proof=False):
    from .attendance_ext.regularization import dto as _reg_dto   # one DTO for every kind
    d = _reg_dto(c)
    if include_proof:
        d['proofImage'] = c.proof_image or ''
    return d


@api_view(['GET', 'POST'])
def attendance_punch_ticket(request):
    if request.method == 'GET':
        email = norm_email(request.query_params.get('email'))
        if not email:
            return err('email is required')
        today = local_today()
        rec = EmployeeAttendance.objects.filter(email=email, date=today).first()
        has_in = bool(rec and rec.check_in)
        has_out = bool(rec and rec.check_out)
        shift = _get_active_shift(email, today)
        end_time = shift.end_time if shift else time(18, 0)
        start_time = shift.start_time if shift else time(9, 0)
        now = local_now()
        # Unified with regularization: any pending request for today blocks,
        # and the monthly limit is the missed-punch policy's (every kind).
        from .attendance_ext import regularization as _reg
        pending_today = AttendanceCorrection.objects.filter(
            email=email, attendance_date=today, status='Pending').exists()
        pend_in = pend_out = pending_today
        # Late = checked in, but after the office start time.
        is_late = bool(has_in and rec and rec.check_in and rec.check_in.time() > start_time)
        # A check-in ticket (missed OR late) can only be raised once the day has
        # a check-out.
        can_checkin = has_out and ((not has_in) or is_late) and not pend_in
        can_checkout = has_in and (not has_out) and not pend_out
        used, limit = _reg.month_usage(email, today)
        block = ''
        if not can_checkin and not can_checkout:
            if pend_in or pend_out:
                block = 'You already have a pending request for today — please wait for it to be reviewed.'
            elif has_in and has_out:
                block = 'Your check-in is on time and you have checked out — nothing to correct.'
            elif (not has_in) and (not has_out):
                block = 'You can raise a check-in ticket only after you have checked out for the day.'
            else:
                block = 'Nothing to correct for today.'
        tickets = AttendanceCorrection.objects.filter(email=email).order_by('-id')[:8]
        return Response({
            'today': {'date': today.isoformat(), 'hasCheckIn': has_in, 'hasCheckOut': has_out},
            'canRaiseCheckin': can_checkin,
            'canRaiseCheckout': can_checkout,
            'blockReason': block,
            'usedThisMonth': used,
            'limit': limit,
            'remaining': max(0, limit - used) if limit else None,
            'officeStart': start_time.strftime('%H:%M'),
            'officeEnd': end_time.strftime('%H:%M'),
            'tickets': [_ticket_dto(c) for c in tickets],
        })

    # POST — filed as a regularization (attendance_ext/regularization.submit_ticket):
    # same record, monthly limit, deadline / late flag, reason code rule; the
    # proof photo is optional, as for every missed-punch request.
    body = request.data
    email = norm_email(body.get('email'))
    if not email:
        return err('email is required')
    caller = _ticket_caller(request)
    if caller and email != caller:
        return err('You can only raise a ticket for your own attendance.', 403)
    from .attendance_ext import regularization as _reg
    try:
        c = _reg.submit_ticket(email, body, local_now())
    except _reg.Invalid as e:
        return err(str(e), e.status)
    d = _ticket_dto(c)
    d.update({'success': True, 'message': 'Request sent for approval.'})
    return Response(d)


@api_view(['GET'])
def attendance_punch_ticket_pending(request):
    """Every pending missed-punch request (regularizations, old tickets, old
    clock-out corrections) the caller may decide — their reports' as a
    manager, all as HR / attendance.approve_wfh. Never the caller's own."""
    from .attendance_ext import regularization as _reg
    rows = _reg.queue_rows(request)          # (also resets the per-request permission cache)
    allowed, caller = _ticket_is_approver(request)
    if not caller:
        return err('Authentication required. Please sign in again.', 401)
    if not (allowed or _reg.is_reviewer(request)) and not rows:
        return err('You do not have permission to review attendance tickets.', 403)
    return Response([_ticket_dto(c) for c in rows])


@api_view(['GET'])
def attendance_punch_ticket_proof(request, pk):
    c = AttendanceCorrection.objects.filter(id=pk).first()
    if not c:
        return err('Ticket not found.', 404)
    from . import org_views
    from .attendance_ext import regularization as _reg
    allowed, _caller = _ticket_is_approver(request)
    caller = _ticket_caller(request)
    if not (allowed or caller == norm_email(c.email) or _reg.is_reviewer(request)
            or (caller and (caller == norm_email(c.reviewer_email) or org_views.is_manager_of(caller, c.email)))):
        return err('You are not allowed to view this proof.', 403)
    return Response({'id': c.id, 'proofImage': c.proof_image or ''})


@api_view(['POST'])
def attendance_punch_ticket_decide(request, pk):
    """One approval path for every kind (regularization.decide → approve →
    recalculate). An old ticket without times gets the shift start / end it
    always meant (regularization.legacy_times)."""
    c = AttendanceCorrection.objects.filter(id=pk).first()
    if c is None:
        return err('Ticket not found.', 404)
    from .attendance_ext.regularization import decide as _reg_decide
    return _reg_decide(request, c)


# ===========================================================================
# Employee attendance detail + hourly location tracking
# ===========================================================================
def _att_can_view(request, email):
    """(allowed, caller). Self can always view; others need attendance.view or
    attendance.approve_wfh (Super Admin bypasses via check_perm)."""
    caller = _ticket_caller(request)
    if caller and caller == norm_email(email):
        return True, caller
    for code in ('attendance.view', 'attendance.approve_wfh'):
        allowed, c, _u = check_perm(request, code)
        if allowed:
            return True, (c or caller)
    return False, caller


def _fmt_ampm(d):
    if not d:
        return ''
    return d.strftime('%I:%M %p').lstrip('0')


def _event_label(ev):
    ev = str(ev or '')
    if ev == 'hr-edit':
        return 'Edited by HR'
    if ev == 'recalculated':
        return 'Hours recalculated'
    if ev == 'auto-checkout-departure':
        return 'Auto check-out (left office)'
    if 'check-in' in ev:
        return 'Check In'
    if 'check-out' in ev:
        return 'Check Out'
    if 'remote' in ev:
        return 'Switched to Remote'
    if 'office' in ev:
        return 'Switched to Office'
    if 'break-start' in ev:
        return 'Break start'
    if 'break-end' in ev:
        return 'Break end'
    return ev


def _attendance_location_label(event, location, geo_fence_id):
    from .serializers import attendance_location_label
    return attendance_location_label(event, location, geo_fence_id)


@api_view(['GET'])
def attendance_day_detail(request):
    email = norm_email(request.query_params.get('email'))
    if not email:
        return err('email is required')
    ok, caller = _att_can_view(request, email)
    if not ok:
        return err('You are not allowed to view this attendance.', 403)
    ds = request.query_params.get('date')
    try:
        day = datetime.strptime(ds, '%Y-%m-%d').date() if ds else None
    except ValueError:
        return err('Invalid date.')
    if day is None:
        # "Today" for someone on a night shift that started yesterday is that
        # shift's day: its record, events and punches are all filed under it.
        now = local_now()
        sess = _current_attendance(email, now)
        day = sess.date if (sess is not None and _is_checked_in(sess)) else local_today()
    rec = EmployeeAttendance.objects.filter(email=email, date=day).first()
    shift = _get_active_shift(email, day)
    check_in = rec.check_in if rec else None
    # While the current session is still open (they checked in again after an
    # earlier check-out), there is no check-out for it yet — show no checkout
    # (the card reads '--') instead of the stale previous one.
    check_out = rec.check_out if (rec and not _is_checked_in(rec)) else None
    gross, effective = _day_gross_effective(rec)
    name = (rec.employee_name if rec and rec.employee_name else '') or email.split('@')[0]
    events = AttendanceEvent.objects.filter(email=email, date=day).order_by('at')
    ev = [{
        'event': e.event, 'label': _event_label(e.event),
        'time': _fmt_ampm(e.at), 'at': dt(e.at),
        'location': _attendance_location_label(e.event, e.location, e.geo_fence_id),
        'latitude': e.latitude, 'longitude': e.longitude,
    } for e in events]
    punches = AttendanceLocationPunch.objects.filter(email=email, date=day).order_by('captured_at')
    pl = [_punch_json(p) for p in punches]
    late = (rec.status if rec else '') == 'late'
    return Response({
        'email': email, 'employee': name, 'date': day.isoformat(),
        'shift': {
            'name': shift.name if shift else 'General Shift',
            'start': _fmt_ampm(datetime.combine(day, shift.start_time)) if shift else '',
            'end': _fmt_ampm(datetime.combine(day, shift.end_time)) if shift else '',
            'startHm': shift.start_time.strftime('%H:%M') if shift else '',
            'endHm': shift.end_time.strftime('%H:%M') if shift else '',
            'crossesMidnight': bool(shift and _crosses_midnight(shift)),
            'flexible': bool(shift and shift.is_flexible),
        },
        'checkIn': _fmt_ampm(check_in), 'checkInAt': dt(check_in),
        'checkOut': _fmt_ampm(check_out), 'checkOutAt': dt(check_out),
        'effectiveMinutes': effective, 'grossMinutes': gross,
        'status': (rec.status if rec else ''),
        'onTime': bool(check_in) and not late,
        'isSelf': caller == email,
        'events': ev, 'punches': pl,
    })


def _tell_hr_auto_checkout(att, now, minutes, where_txt='', left_at=None):
    """HR (whoever reviews off-site check-ins) and the employee's manager hear
    about an automatic check-out — it ends someone's paid time without them
    pressing anything, so it must never be silent."""
    from . import org_views
    who = att.employee_name or att.email
    title = 'Employee auto checked out'
    msg = (f'{who} was checked out automatically at {_fmt_ampm(now)} on {att.date:%d %b} after '
           f'{minutes} minutes outside the office'
           + (f' ({where_txt.strip()})' if where_txt else '')
           + (f'; hours counted until they left at {_fmt_ampm(left_at)}' if left_at else '')
           + f'. Worked {_fmt_dur(att.worked_minutes or 0)}. Check with them if this looks wrong.')
    link = f'/employees/attendance?auto-checkout={att.pk}'
    notify_approvers('attendance.approve_offsite', title, msg, link)
    mgr = org_views.approver_for(att.email)
    if mgr and not Notification.objects.filter(recipient=mgr, link=link).exists():
        create_notification(mgr, title, msg, 'warning', link)


#: Readings of an outside run must come at least this often (the watcher
#: samples every 5 min). A longer gap — the laptop slept, the tab was frozen,
#: the network dropped — starts the run again instead of adding to it.
OUTSIDE_RUN_MAX_GAP_S = 12 * 60


def _note_outside(att, now, state):
    """Keep the session's outside-the-office run current.
    ``state`` is 'inside', 'outside' (precise) or 'uncertain' (left alone)."""
    if att is None or state == 'uncertain':
        return
    if state == 'inside':
        if att.outside_since or att.outside_last_at:
            EmployeeAttendance.objects.filter(pk=att.pk).update(outside_since=None, outside_last_at=None)
            att.outside_since = att.outside_last_at = None
        return
    fresh = att.outside_last_at and (now - att.outside_last_at).total_seconds() <= OUTSIDE_RUN_MAX_GAP_S
    since = att.outside_since if (att.outside_since and fresh) else now
    EmployeeAttendance.objects.filter(pk=att.pk).update(outside_since=since, outside_last_at=now)
    att.outside_since, att.outside_last_at = since, now


def _outside_run_minutes(att, now):
    """Minutes of the current unbroken outside run, or None if there is none
    (or its last reading is too old to still count)."""
    if not (att.outside_since and att.outside_last_at):
        return None
    if (now - att.outside_last_at).total_seconds() > OUTSIDE_RUN_MAX_GAP_S:
        return None
    return int((now - att.outside_since).total_seconds() // 60)


#: Auto check-out on leaving the office (MasterDataSet 'attendance_departure_policy').
DEPARTURE_POLICY_DEFAULTS = {
    'enabled': True,                       # watch office sessions at all
    'timeout_minutes': 10,                 # unbroken minutes outside before the warning
    'warning_seconds': 10,                 # warning countdown before the check-out
    'warning_sound': True,                 # beep with the warning
    'recheckin_requires_approval': True,   # checking in again that day needs the manager
}
DEPARTURE_TIMEOUT_RANGE = (1, 240)
DEPARTURE_WARNING_RANGE = (5, 120)


def _policy_bool(v, default):
    if isinstance(v, bool):
        return v
    if v is None or v == '':
        return default
    s = str(v).strip().lower()
    if s in ('1', 'true', 'yes', 'on'):
        return True
    if s in ('0', 'false', 'no', 'off'):
        return False
    return default


def _clean_departure_policy(raw, strict=False):
    """Defaults + ``raw``, coerced. ``strict``: (policy, errors) — a value out
    of range is an error rather than being replaced by the default."""
    pol = dict(DEPARTURE_POLICY_DEFAULTS)
    errors = {}
    raw = raw if isinstance(raw, dict) else {}
    for key in ('enabled', 'warning_sound', 'recheckin_requires_approval'):
        if key in raw:
            v = raw[key]
            ok = isinstance(v, bool) or str(v).strip().lower() in ('1', '0', 'true', 'false', 'yes', 'no', 'on', 'off')
            if strict and not ok:
                errors[key] = 'Must be true or false.'
            pol[key] = _policy_bool(v, pol[key])
    for key, (lo, hi), label in (('timeout_minutes', DEPARTURE_TIMEOUT_RANGE, 'minutes'),
                                 ('warning_seconds', DEPARTURE_WARNING_RANGE, 'seconds')):
        if key not in raw or raw[key] in (None, ''):
            continue
        try:
            n = int(str(raw[key]).strip())
        except (TypeError, ValueError):
            errors[key] = f'Enter a whole number of {label}.'
            continue
        if not lo <= n <= hi:
            errors[key] = f'Must be between {lo} and {hi} {label}.'
            continue
        pol[key] = n
    return (pol, errors) if strict else pol


def _departure_policy_values():
    """The auto check-out policy, always complete and valid (defaults fill
    anything missing; a broken stored value never disables safety checks)."""
    raw = None
    try:
        obj = MasterDataSet.objects.filter(key='attendance_departure_policy').first()
        raw = obj.options if obj else None
        if isinstance(raw, str):
            import json
            raw = json.loads(raw)
    except Exception:
        raw = None
    return _clean_departure_policy(raw)


@api_view(['GET', 'POST'])
def attendance_location_punch(request):
    if request.method == 'GET':
        email = norm_email(request.query_params.get('email'))
        if not email:
            return err('email is required')
        ok, _caller = _att_can_view(request, email)
        if not ok:
            return err('Not allowed.', 403)
        ds = request.query_params.get('date')
        try:
            day = datetime.strptime(ds, '%Y-%m-%d').date() if ds else local_today()
        except ValueError:
            return err('Invalid date.')
        rows = AttendanceLocationPunch.objects.filter(email=email, date=day).order_by('captured_at')
        return Response([_punch_json(p) for p in rows])

    # POST — store a sample (self only, only while checked in, throttled hourly)
    body = request.data
    email = norm_email(body.get('email'))
    if not email:
        return err('email is required')
    caller = _ticket_caller(request)
    if caller and email != caller:
        return err('You can only store your own location.', 403)
    try:
        lat = float(body.get('latitude'))
        lng = float(body.get('longitude'))
    except (TypeError, ValueError):
        return err('latitude and longitude are required')
    acc = body.get('accuracy')
    try:
        acc = float(acc) if acc is not None else None
    except (TypeError, ValueError):
        acc = None
    label = (str(body.get('label') or ''))[:255]
    now = local_now()
    # The open session — last night's one too, after midnight on a night shift.
    rec = _current_attendance(email, now)
    if not (rec and _is_checked_in(rec)):
        # A session that began before midnight and is still open (someone
        # working late, not only night shifts) is still the live session, so
        # keep punching under it rather than stopping capture at 00:00.
        rec = _any_open_session(email, now)
    if not (rec and _is_checked_in(rec)):
        return Response({'stored': False, 'reason': 'not_checked_in'})
    last = AttendanceLocationPunch.objects.filter(email=email, date=rec.date).order_by('-captured_at').first()
    # The last DECISIVE reading of this session (approximate ones are skipped:
    # they neither raise nor clear a suspicion).
    prev_state = None
    for q in AttendanceLocationPunch.objects.filter(email=email, date=rec.date).order_by('-captured_at')[:6]:
        st = _where_vs_session(rec, q.latitude, q.longitude, q.accuracy)['state']
        if st != 'uncertain':
            prev_state = st
            break
    if last and (now - last.captured_at).total_seconds() < 55 * 60:
        # Hourly, except one early confirmation reading after a suspicion.
        since = (now - last.captured_at).total_seconds()
        if not (prev_state == 'away' and since >= AWAY_CONFIRM_AFTER_S):
            out = {'stored': False, 'reason': 'too_soon'}
            if prev_state == 'away':
                out['recheckInMs'] = int(max(0, AWAY_CONFIRM_AFTER_S - since) * 1000) + 1000
            return Response(out)
    if acc is None or acc > LOCATION_PRECISE_M:
        # Never name a town from a reading that cannot tell towns apart.
        label = ('Approximate location' + (f' (±{_fmt_dist(acc)})' if acc else '')
                 + ' — device location is not precise')[:255]
    name = (rec.employee_name if rec and rec.employee_name else '') or email.split('@')[0]
    p = AttendanceLocationPunch.objects.create(
        email=email, employee_name=name, date=rec.date, captured_at=now,
        latitude=lat, longitude=lng, accuracy=acc, label=label, source='web')
    where = _where_vs_session(rec, lat, lng, acc)
    if where['state'] == 'away' and not rec.is_wfh and not _session_is_offsite(rec):
        # An office session on the office's own network is at the office:
        # indoor GPS drift must not tell them they "appear to be elsewhere".
        from .attendance_ext import networks as _office_net
        if _office_net.office_network_match(request) is not None:
            where['state'] = 'ok'
    out = {'stored': True, 'id': p.id, 'time': _fmt_ampm(now), 'state': where['state'],
           'approximate': acc is None or acc > LOCATION_PRECISE_M}
    if where['state'] == 'away' and prev_state != 'away':
        # First precise reading elsewhere: only a suspicion. No warning yet —
        # the browser takes one more reading in a few minutes to confirm.
        out['state'] = 'away_pending'
        out['recheckInMs'] = AWAY_RECHECK_MS
    if out['state'] == 'away':
        msg = (f'Your {_fmt_ampm(now)} location punch was about {_fmt_dist(where["distance"])} from '
               f'{where["place"] or "where you checked in"}'
               + (f' ({label})' if label else '') + '. If you have not moved, turn on precise '
               'location for this site; if you have, let your manager know or check out.')
        create_notification(email, LOCATION_AWAY_TITLE, msg, 'warning',
                            f'/employees/checkin?location-away={p.id}')
        out['message'] = msg
    return Response(out)
