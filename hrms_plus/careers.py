"""Careers: public job board, embeddable widget and the recruiter inbox.

Public (no sign-in, mounted under /api/ by hrms_plus/urls_careers.py):
  GET     /api/public/careers/jobs              Active jobs + facets (search, department, location, type, remote)
  GET     /api/public/careers/jobs/<id|code>    one job + its application questions + a signed form token
  POST    /api/public/careers/apply             submit an application (JSON, resume as base64)

Recruiters (recruitment.view / recruitment.edit):
  GET     /api/recruit/applications                    list (never carries the resume body)
  GET     /api/recruit/applications/meta               jobs / statuses / sources / permissions
  GET     /api/recruit/applications/<id>               detail + history
  PATCH   /api/recruit/applications/<id>               {status, note}  pipeline move
  GET     /api/recruit/applications/<id>/resume        the resume file (audited)
  POST    /api/recruit/applications/<id>/score         score the resume with the Resume Scoring engine
  POST    /api/recruit/applications/<id>/onboard       create an onboarding candidate (hired only)
  GET/PUT /api/recruit/careers/settings                careers page settings (MasterDataSet 'careers_settings')

Public-endpoint protections: Active jobs only and no internal fields; strict
input validation; resume checked by its bytes (PDF / DOCX, 5 MB); honeypot
field; signed form token enforcing a minimum fill time; per-IP rate limits on a
keyed hash of the IP (the raw IP is never stored); duplicate detection (same
email or same resume for the same job within 30 days); consent required;
cross-origin calls only from the configured allowed origins (never ``*``,
never with credentials).
"""
import base64
import csv
import hashlib
import hmac
import html
import io
import json
import logging
import re
import secrets
import threading
import time
import zipfile
from datetime import datetime, timedelta
from urllib.parse import parse_qs, urlencode, urlsplit

from django.conf import settings
from django.core import signing
from django.core.cache import cache
from django.core.exceptions import ValidationError
from django.core.validators import validate_email
from django.db import transaction
from django.db.models import Count, F, OuterRef, Q, Subquery
from django.http import HttpResponse
from django.utils.cache import patch_vary_headers
from rest_framework.decorators import api_view
from rest_framework.response import Response

from api.models import AppUser, CompanyDetail, JobFormTemplate, JobPost, MasterDataSet, ResumeBankEntry
from api.timeutil import local_now
from hrms_plus.models import ApplicationNote, JobApplication, JobHiringPlan

logger = logging.getLogger(__name__)

SETTINGS_KEY = 'careers_settings'
DEFAULT_SETTINGS = {
    'enabled': True,
    'allowedOrigins': [],        # sites allowed to embed the widget / call the public API cross-origin
    'showSalary': False,
    'showApplicants': False,
    'privacyUrl': '',
    'intro': '',                 # short line under the careers page heading
    'publicFields': [],          # Job Form Builder custom field keys shown publicly
    'questions': [],             # default application questions (a job may override)
    'notifyEmails': [],          # extra recruiter mailboxes told about each application
    'rateLimitPerHour': 5,       # stored applications per IP hash per hour
    'minFillSeconds': 3,         # a human needs at least this long to fill the form
}
STATUSES = list(JobApplication.STATUSES)
SOURCES = ('careers', 'widget', 'referral', 'manual')
OPEN_STATUSES = ('new', 'screening', 'interview', 'offer')
APPLICATION_CUSTOM_FILTER_FIELDS = {
    'fullName': 'full_name', 'email': 'email', 'phone': 'phone',
    'jobTitle': 'job__title', 'sourceDetail': 'source_detail',
    'status': 'status', 'location': 'location',
}
STAGE_LABELS = {                    # what a candidate sees on the status tracker
    'new': 'Received', 'screening': 'Under review', 'interview': 'Interview stage', 'offer': 'Offer stage',
    'hired': 'Hired', 'rejected': 'Not moving forward', 'withdrawn': 'Withdrawn',
}
EXPORT_MAX = 5000
TRANSITIONS = {
    'new': ['screening', 'rejected', 'withdrawn'],
    'screening': ['interview', 'rejected', 'withdrawn'],
    'interview': ['offer', 'rejected', 'withdrawn'],
    'offer': ['hired', 'rejected', 'withdrawn'],
    'hired': [],
    'rejected': ['screening'],      # re-open
    'withdrawn': ['screening'],
}
RESUME_MAX_MB = 5
MAX_BODY_BYTES = 8 * 1024 * 1024    # 5 MB file as base64 + the form
DUPLICATE_DAYS = 30
ATTEMPTS_PER_HOUR = 30              # any POST, valid or not, per IP hash
TOKEN_SALT = 'hrms_plus.careers.form'
TOKEN_MAX_AGE = 24 * 3600
QUESTION_TYPES = ('text', 'textarea', 'select', 'boolean', 'number', 'url', 'email')
ASYNC_SIDE_EFFECTS = True           # tests switch this off to run mail/notify inline
VIEW = 'recruitment.view'
EDIT = 'recruitment.edit'
EMPLOYMENT_TYPES = {
    'full-time': 'FULL_TIME', 'full time': 'FULL_TIME', 'part-time': 'PART_TIME', 'part time': 'PART_TIME',
    'contract': 'CONTRACTOR', 'contractor': 'CONTRACTOR', 'internship': 'INTERN', 'intern': 'INTERN',
    'temporary': 'TEMPORARY', 'freelance': 'CONTRACTOR',
}


# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------
def _msg(message, status=400, code=None, **extra):
    body = {'ok': False, 'message': message}
    if code:
        body['code'] = code
    body.update(extra)
    return Response(body, status=status)


_CTRL = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')


def clean_text(value, max_len, multiline=False):
    s = '' if value is None else str(value)
    s = _CTRL.sub('', s)
    if not multiline:
        s = re.sub(r'\s+', ' ', s)
    return s.strip()[:max_len + 1]    # one extra char so callers can detect "too long"


def _to_int(v, default=0):
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


def _bool(v):
    if isinstance(v, str):
        return v.strip().lower() in ('1', 'true', 'yes', 'on')
    return bool(v)


def _iso(v):
    if not v:
        return None
    try:
        return v.isoformat()
    except AttributeError:
        return str(v)


def _norm_origin(o):
    """'https://Example.com/' -> 'https://example.com'; None when it is not a bare http(s) origin."""
    s = str(o or '').strip().rstrip('/')
    if not s or s == '*':
        return None
    try:
        u = urlsplit(s)
    except ValueError:
        return None
    if u.scheme not in ('http', 'https') or not u.netloc or u.path or u.query or u.fragment or '@' in u.netloc:
        return None
    return f'{u.scheme}://{u.netloc.lower()}'


def _safe_url(v, max_len=300):
    s = clean_text(v, max_len)
    if not s:
        return ''
    try:
        u = urlsplit(s)
    except ValueError:
        return None
    if u.scheme not in ('http', 'https') or not u.netloc or len(s) > max_len:
        return None
    return s


def _hostname(v):
    s = str(v or '').strip().lower()[:255]
    if '://' in s:
        try:
            s = urlsplit(s).netloc
        except ValueError:
            return ''
    return s if re.fullmatch(r'[a-z0-9.\-:]{1,255}', s or '') else ''


# ---------------------------------------------------------------------------
# settings
# ---------------------------------------------------------------------------
def _slug(s):
    return re.sub(r'[^a-z0-9]+', '_', str(s or '').lower()).strip('_')[:40]


def normalize_questions(raw):
    out, seen = [], set()
    for q in (raw if isinstance(raw, list) else [])[:20]:
        if not isinstance(q, dict):
            continue
        label = clean_text(q.get('label'), 200)[:200]
        if not label:
            continue
        key = _slug(q.get('key') or label) or f'q{len(out) + 1}'
        while key in seen:
            key = key + '_'
        seen.add(key)
        qtype = str(q.get('type') or 'text').lower()
        if qtype not in QUESTION_TYPES:
            qtype = 'text'
        item = {'key': key, 'label': label, 'type': qtype, 'required': _bool(q.get('required'))}
        if qtype == 'select':
            opts = q.get('options')
            if isinstance(opts, str):
                opts = [o for o in re.split(r'[\n;,]', opts)]
            opts = [clean_text(o.get('label', o.get('value')) if isinstance(o, dict) else o, 120)[:120]
                    for o in (opts or [])]
            item['options'] = [o for o in opts if o][:30]
            if not item['options']:
                item['type'] = 'text'
                item.pop('options')
        if q.get('knockout'):
            from .ats import clean_knockout
            ko = clean_knockout(q.get('knockout'), item['type'], item.get('options'))
            if ko:
                item['knockout'] = ko
        out.append(item)
    return out


def get_settings():
    s = dict(DEFAULT_SETTINGS)
    try:
        obj = MasterDataSet.objects.filter(key=SETTINGS_KEY).first()
        raw = obj.options if obj else None
        if isinstance(raw, list) and raw and isinstance(raw[0], dict):
            raw = raw[0]
        if isinstance(raw, dict):
            s.update(_clean_settings(raw, partial=True))
    except Exception:
        logger.exception('careers settings unreadable; using defaults')
    return s


def _clean_settings(values, partial=False):
    out = {}
    if 'enabled' in values:
        out['enabled'] = _bool(values['enabled'])
    for k in ('showSalary', 'showApplicants'):
        if k in values:
            out[k] = _bool(values[k])
    if 'allowedOrigins' in values:
        raw = values['allowedOrigins']
        if isinstance(raw, str):
            raw = re.split(r'[\s,]+', raw)
        origins = []
        for o in (raw or [])[:30]:
            n = _norm_origin(o)
            if n and n not in origins:
                origins.append(n)
        out['allowedOrigins'] = origins
    if 'privacyUrl' in values:
        out['privacyUrl'] = _safe_url(values['privacyUrl'], 500) or ''
    if 'intro' in values:
        out['intro'] = clean_text(values['intro'], 300)[:300]
    if 'publicFields' in values:
        out['publicFields'] = [k.strip()[:60] for k in (values['publicFields'] or [])
                               if isinstance(k, str) and k.strip()][:40]
    if 'questions' in values:
        out['questions'] = normalize_questions(values['questions'])
    if 'notifyEmails' in values:
        raw = values['notifyEmails']
        if isinstance(raw, str):
            raw = re.split(r'[\s,;]+', raw)
        emails = []
        for e in (raw or [])[:10]:
            e = str(e or '').strip().lower()
            try:
                validate_email(e)
            except ValidationError:
                continue
            if e not in emails:
                emails.append(e)
        out['notifyEmails'] = emails
    if 'rateLimitPerHour' in values:
        out['rateLimitPerHour'] = min(max(_to_int(values['rateLimitPerHour'], 5), 1), 100)
    if 'minFillSeconds' in values:
        out['minFillSeconds'] = min(max(_to_int(values['minFillSeconds'], 3), 0), 120)
    return out


def save_settings(values):
    s = get_settings()
    s.update(_clean_settings(values or {}))
    MasterDataSet.objects.update_or_create(key=SETTINGS_KEY, defaults={'label': 'Careers settings', 'options': s})
    return s


def public_base(request=None):
    base = (getattr(settings, 'HRMS_PUBLIC_URL', '') or '').rstrip('/')
    if base:
        return base
    if request is not None:
        return f'{request.scheme}://{request.get_host()}'
    return ''


# ---------------------------------------------------------------------------
# company + jobs (public view)
# ---------------------------------------------------------------------------
def company_info():
    c = CompanyDetail.objects.order_by('id').first()
    name = ((c.company_name or c.brand_name) if c else '') or 'Our company'
    return {
        'name': name,
        'website': _safe_url(c.website, 255) or '' if c else '',
        'hasLogo': True,
        'logoUrl': '/careers/logo',
    }


def public_jobs_qs():
    return JobPost.objects.filter(status__iexact='Active')


def find_public_job(ident):
    ident = str(ident or '').strip()
    if not ident or len(ident) > 40:
        return None
    qs = public_jobs_qs()
    if ident.isdigit():
        job = qs.filter(pk=int(ident)).first()
        if job:
            return job
    return qs.filter(code__iexact=ident).first()


def _template_fields():
    t = JobFormTemplate.objects.filter(is_active=True).first() or JobFormTemplate.objects.filter(name='Default').first()
    out = []
    for sec in (t.schema if t and isinstance(t.schema, list) else []):
        if isinstance(sec, dict) and isinstance(sec.get('fields'), list):
            out.extend(f for f in sec['fields'] if isinstance(f, dict))
        elif isinstance(sec, dict) and sec.get('key'):
            out.append(sec)
    return out


def custom_field_options():
    """Non-core Job Form Builder fields a recruiter may publish."""
    return [{'key': f.get('key'), 'label': f.get('label') or f.get('key'), 'public': bool(f.get('public'))}
            for f in _template_fields() if f.get('key') and not f.get('core')]


def _display_value(v):
    if v is None or v == '':
        return ''
    if isinstance(v, bool):
        return 'Yes' if v else 'No'
    if isinstance(v, (list, tuple)):
        return ', '.join(str(x.get('label', x.get('value', '')) if isinstance(x, dict) else x) for x in v if x not in (None, ''))
    if isinstance(v, dict):
        return str(v.get('display') or v.get('label') or '')
    return str(v)


def public_fields(job, s):
    allowed = set(s.get('publicFields') or [])
    values = job.custom_fields if isinstance(job.custom_fields, dict) else {}
    out = []
    for f in _template_fields():
        key = f.get('key')
        if not key or f.get('core') or key == 'applicationQuestions':
            continue
        if not (f.get('public') or key in allowed):
            continue
        val = _display_value(values.get(key))[:1000]
        if val:
            out.append({'label': str(f.get('label') or key)[:120], 'value': val})
    return out


def public_questions(questions):
    """Questions as the public form sees them: without the knockout rules."""
    return [{k: v for k, v in q.items() if k != 'knockout'} for q in questions]


def job_questions(job, s):
    cf = job.custom_fields if isinstance(job.custom_fields, dict) else {}
    if isinstance(cf.get('applicationQuestions'), list):
        return normalize_questions(cf['applicationQuestions'])
    return normalize_questions(s.get('questions') or [])


def job_url(job):
    return '/careers/' + (job.code or str(job.id))


def job_public(job, s, full=False):
    d = {
        'id': job.id,
        'code': job.code or '',
        'title': job.title,
        'department': job.dept or '',
        'location': job.location or '',
        'type': job.type or '',
        'remote': bool(job.is_remote),
        'openings': max(job.openings or 1, 1),
        'postedAt': _iso(job.created_at.date() if job.created_at else None),
        'url': job_url(job),
    }
    if s.get('showSalary') and job.salary:
        d['salary'] = job.salary
    if s.get('showApplicants'):
        d['applicants'] = job.applicants or 0
    if full:
        d['description'] = job.description or ''
        d['fields'] = public_fields(job, s)
        d['questions'] = public_questions(job_questions(job, s))
    else:
        desc = re.sub(r'\s+', ' ', job.description or '').strip()
        d['summary'] = (desc[:180] + '…') if len(desc) > 180 else desc
    return d


def filter_jobs(params):
    qs = public_jobs_qs()
    q = clean_text(params.get('q') or params.get('search'), 100)
    if q:
        qs = qs.filter(Q(title__icontains=q) | Q(description__icontains=q) | Q(dept__icontains=q)
                       | Q(code__iexact=q) | Q(location__icontains=q))
    for param, field in (('department', 'dept'), ('location', 'location'), ('type', 'type')):
        v = clean_text(params.get(param), 120)
        if v:
            qs = qs.filter(**{f'{field}__iexact': v})
    remote = str(params.get('remote') or '').lower()
    if remote in ('1', 'true', 'yes', 'remote'):
        qs = qs.filter(is_remote=True)
    elif remote in ('0', 'false', 'no', 'onsite'):
        qs = qs.filter(is_remote=False)
    return qs.order_by('-created_at', '-id')


def facets():
    qs = public_jobs_qs()

    def vals(field):
        return sorted({v.strip() for v in qs.values_list(field, flat=True) if v and v.strip()}, key=str.lower)
    return {'departments': vals('dept'), 'locations': vals('location'), 'types': vals('type'),
            'hasRemote': qs.filter(is_remote=True).exists()}


def json_ld(job, company, base):
    """schema.org JobPosting for search engines."""
    data = {
        '@context': 'https://schema.org/',
        '@type': 'JobPosting',
        'title': job.title,
        'description': html.escape(job.description or job.title).replace('\n', '<br>'),
        'datePosted': _iso(job.created_at.date() if job.created_at else None),
        'hiringOrganization': {'@type': 'Organization', 'name': company['name']},
        'identifier': {'@type': 'PropertyValue', 'name': company['name'], 'value': job.code or str(job.id)},
        'directApply': True,
    }
    if company.get('website'):
        data['hiringOrganization']['sameAs'] = company['website']
    if base:
        data['hiringOrganization']['logo'] = base + '/careers/logo'
        data['url'] = base + job_url(job)
    et = EMPLOYMENT_TYPES.get((job.type or '').strip().lower())
    if et:
        data['employmentType'] = et
    if job.location:
        data['jobLocation'] = {'@type': 'Place', 'address': {'@type': 'PostalAddress', 'addressLocality': job.location}}
    if job.is_remote:
        data['jobLocationType'] = 'TELECOMMUTE'
    # Escape '<' so a description can never close the <script> element.
    return json.dumps(data, ensure_ascii=False).replace('<', '\\u003c').replace('>', '\\u003e').replace('&', '\\u0026')


# ---------------------------------------------------------------------------
# origins / CORS
# ---------------------------------------------------------------------------
def origin_status(request, s=None):
    """('none' | 'self' | 'allowed' | 'denied', origin)."""
    origin = (request.headers.get('Origin') or '').strip()
    if not origin:
        return 'none', ''
    n = _norm_origin(origin)
    if not n:
        return 'denied', origin           # 'null', file://, garbage
    netloc = urlsplit(n).netloc
    if netloc == request.get_host().lower():
        return 'self', n
    pub = public_base()
    if pub and netloc == urlsplit(pub).netloc.lower():
        return 'self', n
    s = s or get_settings()
    if n in (s.get('allowedOrigins') or []):
        return 'allowed', n
    return 'denied', n


def with_cors(response, request, s=None):
    st, origin = origin_status(request, s)
    if st == 'allowed':
        response['Access-Control-Allow-Origin'] = origin
        response['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
        response['Access-Control-Allow-Headers'] = 'Content-Type'
        response['Access-Control-Max-Age'] = '600'
    patch_vary_headers(response, ('Origin',))
    return response


def _cors_signal(sender, request, **kwargs):
    """django-cors-headers hook: enable CORS on the public careers API only,
    and only for the configured origins (preflight answered by the middleware)."""
    try:
        if not request.path_info.startswith('/api/public/careers/'):
            return False
        return origin_status(request)[0] == 'allowed'
    except Exception:
        return False


try:
    from corsheaders.signals import check_request_enabled
    check_request_enabled.connect(_cors_signal, dispatch_uid='hrms_plus.careers.cors')
except Exception:  # pragma: no cover - corsheaders missing
    pass


def frame_ancestors(s):
    return "frame-ancestors 'self'" + ''.join(' ' + o for o in (s.get('allowedOrigins') or []))


# ---------------------------------------------------------------------------
# spam protection
# ---------------------------------------------------------------------------
def client_ip(request):
    fwd = request.META.get('HTTP_X_FORWARDED_FOR', '')
    return (fwd.split(',')[0].strip() if fwd else request.META.get('REMOTE_ADDR', ''))[:60]


def ip_hash(request):
    key = (settings.SECRET_KEY or 'careers').encode('utf-8')
    return hmac.new(key, ('careers-ip:' + client_ip(request)).encode('utf-8'), hashlib.sha256).hexdigest()


def form_token(job_id, issued=None):
    return signing.dumps({'j': int(job_id), 't': int(time.time() if issued is None else issued)}, salt=TOKEN_SALT)


def check_form_token(token, job_id, min_seconds):
    """'' when fine, else 'bad' | 'expired' | 'fast'."""
    if not token or not isinstance(token, str) or len(token) > 300:
        return 'bad'
    try:
        d = signing.loads(token, salt=TOKEN_SALT, max_age=TOKEN_MAX_AGE)
    except signing.SignatureExpired:
        return 'expired'
    except signing.BadSignature:
        return 'bad'
    if not isinstance(d, dict) or d.get('j') != job_id:
        return 'bad'
    if time.time() - _to_int(d.get('t')) < min_seconds:
        return 'fast'
    return ''


def _attempt(iph):
    """Counts every POST per IP hash; True when over the hourly cap."""
    key = 'careers:att:' + iph[:32]
    try:
        n = cache.get(key)
        if n is None:
            cache.set(key, 1, 3600)
            return False
        n = cache.incr(key)
        return n > ATTEMPTS_PER_HOUR
    except Exception:
        return False


# ---------------------------------------------------------------------------
# resume validation + text extraction
# ---------------------------------------------------------------------------
RESUME_TYPES = {
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}


def _is_docx(raw):
    if not raw.startswith(b'PK\x03\x04'):
        return False
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            names = z.namelist()
    except (zipfile.BadZipFile, ValueError, OSError):
        return False
    return '[Content_Types].xml' in names and any(n.startswith('word/') for n in names)


def check_resume(obj):
    """(raw_bytes, mime, safe_name, '') or (None, '', '', error)."""
    if not isinstance(obj, dict):
        return None, '', '', 'Please attach your resume (PDF or DOCX).'
    name = clean_text(obj.get('name'), 255).replace('\\', '/').split('/')[-1]
    name = re.sub(r'[^\w.\- ()]+', '_', name)[:150] or 'resume'
    ext = ('.' + name.rsplit('.', 1)[-1].lower()) if '.' in name else ''
    if ext not in RESUME_TYPES:
        return None, '', '', 'Only PDF or DOCX resumes are accepted.'
    data = str(obj.get('data') or '')
    if data.startswith('data:') and ',' in data[:200]:
        data = data.split(',', 1)[1]
    if not data:
        return None, '', '', 'Please attach your resume (PDF or DOCX).'
    if len(data) > (RESUME_MAX_MB * 1024 * 1024 * 4) // 3 + 16:
        return None, '', '', f'Resumes must be {RESUME_MAX_MB} MB or smaller.'
    if ext == '.pdf':
        from api.payroll_ext.security import check_upload
        raw, error = check_upload(data, 'application/pdf', RESUME_MAX_MB)
        if error:
            return None, '', '', ('The file is not a valid PDF.' if 'match' in error else error)
        return raw, RESUME_TYPES[ext], name, ''
    try:
        raw = base64.b64decode(data, validate=True)
    except Exception:
        return None, '', '', 'The file could not be read.'
    if not raw:
        return None, '', '', 'The file is empty.'
    if len(raw) > RESUME_MAX_MB * 1024 * 1024:
        return None, '', '', f'Resumes must be {RESUME_MAX_MB} MB or smaller.'
    if not _is_docx(raw):
        return None, '', '', 'The file is not a valid DOCX document.'
    return raw, RESUME_TYPES[ext], name, ''


def extract_text(raw, mime):
    """Plain text of a PDF / DOCX resume ('' when unreadable). Bounded work."""
    try:
        if mime == 'application/pdf':
            from pypdf import PdfReader
            reader = PdfReader(io.BytesIO(raw))
            parts = []
            for page in reader.pages[:15]:
                parts.append(page.extract_text() or '')
            return '\n'.join(parts)[:60000]
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            info = z.getinfo('word/document.xml')
            if info.file_size > 20 * 1024 * 1024:
                return ''
            xml = z.read(info).decode('utf-8', 'ignore')
        xml = re.sub(r'</w:p>', '\n', xml)
        xml = re.sub(r'<w:tab/>', '\t', xml)
        text = re.sub(r'<[^>]+>', '', xml)
        return html.unescape(text)[:60000]
    except Exception:
        logger.info('careers: resume text extraction failed', exc_info=True)
        return ''


# ---------------------------------------------------------------------------
# application validation
# ---------------------------------------------------------------------------
def validate_application(body, questions, require_phone=False):
    """(clean_dict, errors_dict)."""
    errors, out = {}, {}
    name = clean_text(body.get('fullName') or body.get('name'), 200)
    if len(name) < 2:
        errors['fullName'] = 'Please enter your full name.'
    elif len(name) > 200:
        errors['fullName'] = 'Name is too long.'
    out['full_name'] = name[:200]

    email = clean_text(body.get('email'), 255).lower()
    try:
        if len(email) > 254:
            raise ValidationError('long')
        validate_email(email)
    except ValidationError:
        errors['email'] = 'Please enter a valid email address.'
    out['email'] = email[:255]

    phone = clean_text(body.get('phone'), 40)
    if require_phone and not phone:
        errors['phone'] = 'Please enter your phone number.'
    elif phone and not re.fullmatch(r'[0-9+()\-. ]{5,40}', phone):
        errors['phone'] = 'Please enter a valid phone number.'
    out['phone'] = phone[:40]

    loc = clean_text(body.get('location'), 200)
    if len(loc) > 200:
        errors['location'] = 'Location is too long.'
    out['location'] = loc[:200]

    li = _safe_url(body.get('linkedinUrl') or body.get('linkedin'), 300)
    if li is None:
        errors['linkedinUrl'] = 'Please enter a full link starting with https://'
    out['linkedin_url'] = li or ''

    cover = clean_text(body.get('coverLetter'), 10000, multiline=True)
    if len(cover) > 10000:
        errors['coverLetter'] = 'Cover letter must be 10,000 characters or fewer.'
    out['cover_letter'] = cover[:10000]

    raw_answers = body.get('answers') if isinstance(body.get('answers'), dict) else {}
    answers = {}
    for q in questions:
        k = q['key']
        v = raw_answers.get(k)
        if q['type'] == 'boolean':
            v = 'Yes' if _bool(v) else ('No' if v not in (None, '') else '')
        else:
            v = clean_text(v, 2000, multiline=q['type'] == 'textarea')
        if not v:
            if q['required']:
                errors['answers.' + k] = 'This question is required.'
            continue
        if len(v) > 2000:
            errors['answers.' + k] = 'Answer is too long.'
        elif q['type'] == 'select' and v not in q.get('options', []):
            errors['answers.' + k] = 'Please choose one of the options.'
        elif q['type'] == 'number' and not re.fullmatch(r'-?\d+(\.\d+)?', v):
            errors['answers.' + k] = 'Please enter a number.'
        elif q['type'] == 'url' and not _safe_url(v, 2000):
            errors['answers.' + k] = 'Please enter a full link starting with https://'
        elif q['type'] == 'email':
            try:
                validate_email(v)
            except ValidationError:
                errors['answers.' + k] = 'Please enter a valid email address.'
        answers[k] = {'label': q['label'], 'value': v[:2000]}
    out['answers'] = answers
    return out, errors


# ---------------------------------------------------------------------------
# side effects: mail + in-app notifications
# ---------------------------------------------------------------------------
def _recruiter_emails(cap=25, region=None):
    from api.payroll_ext.security import has_perm
    from api.permissions import _CACHE
    _CACHE.clear()
    out = []
    for u in AppUser.objects.select_related('role_ref').filter(status='active').order_by('id'):
        try:
            if has_perm(u, EDIT):
                # A regional recruiter is only told about their own region's jobs.
                from api.region import user_region
                ur = user_region(u)
                if region is not None and ur and ur != region:
                    continue
                out.append(u.email.lower())
        except Exception:
            continue
        if len(out) >= cap:
            break
    return out


# ---------------------------------------------------------------------------
# applicant confirmation email (recorded, so failures are visible + resendable)
# ---------------------------------------------------------------------------
CONFIRM_PURPOSE = 'application_ack'


def send_confirmation(app, actor=''):
    """Email the applicant their confirmation and record the outcome as a
    ChannelDelivery row (channel 'email', purpose 'application_ack', ref = id).

    mailer.send_email reports failure in its return value instead of raising,
    so the result is checked here: a failed send is logged with the
    provider's reason and shown to recruiters, who can resend it.
    Returns {'ok': bool, 'error': str}."""
    from api import mailer
    from api.models import ChannelDelivery
    company = company_info()['name']
    job = app.job
    e = html.escape
    base = public_base()
    jobs_link = (f'<p style="margin:12px 0 0;"><a href="{e(base)}/careers">See other open roles</a></p>' if base else '')
    status_link = ''
    if base:
        tok = ensure_status_token(app)
        status_link = (f'<p style="margin:12px 0 0;"><a href="{e(base)}/careers/status/{e(tok)}">'
                       'Track your application status</a></p>')
    try:
        body = mailer.render_branded(
            title='Application received',
            intro=(f'Hi {e(app.full_name)}, thank you for applying for <b>{e(job.title)}</b> at {e(company)}. '
                   'Our recruiting team will review your application and get back to you if your profile is a match.'),
            highlight_html=(f'<p style="font-size:13px;color:#64748b;margin:0;">Reference: APP-{app.id:06d}</p>'
                            + status_link + jobs_link),
            company=company, signoff=True)
        res = mailer.send_email(app.email, f'We received your application: {job.title}', html=body) or {}
    except Exception as exc:                                   # never let mail break the flow
        logger.exception('careers: applicant confirmation crashed for %s', app.id)
        res = {'ok': False, 'error': f'{type(exc).__name__}: {exc}'}
    ok = bool(res.get('ok'))
    error = '' if ok else str(res.get('error') or 'Unknown email error')[:250]
    if not ok:
        logger.warning('careers: applicant confirmation NOT sent for APP-%06d: %s', app.id, error)
    try:
        ChannelDelivery.objects.create(channel='email', recipient=app.email, email=app.email, purpose=CONFIRM_PURPOSE,
                                       ref=str(app.id), status='sent' if ok else 'failed',
                                       provider_ref=(actor or 'system')[:100], error=error)
    except Exception:
        logger.exception('careers: could not record confirmation delivery for %s', app.id)
    return {'ok': ok, 'error': error}


def confirmation_status(app):
    from api.models import ChannelDelivery
    rows = list(ChannelDelivery.objects.filter(channel='email', purpose=CONFIRM_PURPOSE, ref=str(app.id))
                .order_by('-id')[:5])
    if not rows:
        return {'status': 'unknown', 'attempts': 0}
    last = rows[0]
    return {'status': last.status, 'at': last.created_at.isoformat() if last.created_at else None,
            'error': last.error, 'by': '' if last.provider_ref == 'system' else last.provider_ref,
            'attempts': len(rows)}


def _after_apply(app_id):
    from api import mailer
    from api.views import create_notification
    app = JobApplication.objects.select_related('job').filter(pk=app_id).first()
    if not app:
        return
    company = company_info()['name']
    job = app.job
    e = html.escape
    send_confirmation(app)
    from .ats import get_settings as ats_settings
    if ats_settings().get('autoScoreResumes') and app.resume_data:
        try:
            score_application(app, 'system')
        except ScoringError as exc:                 # no text, AI down, ...: logged, never blocks anything
            logger.info('careers: auto-score skipped for APP-%06d (%s)', app.id, exc.code)
        except Exception:
            logger.exception('careers: auto-score failed for APP-%06d', app.id)
    title = 'New job application'
    message = f'{app.full_name} applied for {job.title} ({job.code or job.id}) via {app.source}.'
    link = f'/recruit/applications/{app.id}'
    for em in _recruiter_emails(region=getattr(job, 'region', '') or ''):
        try:
            create_notification(em, title, message, 'info', link)
        except Exception:
            pass
    extra = get_settings().get('notifyEmails') or []
    if extra:
        try:
            base = public_base()
            body = mailer.render_branded(
                title=title,
                intro=f'{e(app.full_name)} ({e(app.email)}) applied for <b>{e(job.title)}</b> via {e(app.source)}.',
                highlight_html=(f'<p><a href="{e(base + link)}">Open the application</a></p>' if base else ''),
                company=company)
            for em in extra:
                mailer.send_email(em, f'New application: {job.title}', html=body)
        except Exception:
            logger.exception('careers: recruiter email failed for %s', app_id)


def _run_side_effects(app_id):
    if not ASYNC_SIDE_EFFECTS:
        _after_apply(app_id)
        return

    def run():
        try:
            _after_apply(app_id)
        finally:
            from django.db import connection
            connection.close()
    threading.Thread(target=run, daemon=True, name='careers-apply-mail').start()


# ---------------------------------------------------------------------------
# public API
# ---------------------------------------------------------------------------
def _disabled(request, s):
    return with_cors(_msg('The careers page is not available.', 404, 'CAREERS_DISABLED'), request, s)


def _origin_refused(request):
    return _msg('This website is not allowed to load these jobs.', 403, 'ORIGIN_NOT_ALLOWED')


@api_view(['GET', 'OPTIONS'])
def public_jobs(request):
    s = get_settings()
    st, _ = origin_status(request, s)
    if st == 'denied':
        return _origin_refused(request)
    if request.method == 'OPTIONS':
        return with_cors(Response(status=204), request, s)
    if not s['enabled']:
        return _disabled(request, s)
    qs = filter_jobs(request.query_params)
    total = qs.count()
    limit = min(max(_to_int(request.query_params.get('limit'), 50), 1), 100)
    offset = max(_to_int(request.query_params.get('offset'), 0), 0)
    resp = Response({
        'ok': True,
        'company': company_info(),
        'total': total,
        'jobs': [job_public(j, s) for j in qs[offset:offset + limit]],
        'facets': facets(),
        'privacyUrl': s.get('privacyUrl') or '',
    })
    resp['Cache-Control'] = 'public, max-age=60'
    return with_cors(resp, request, s)


@api_view(['GET', 'OPTIONS'])
def public_job_detail(request, ident):
    s = get_settings()
    st, _ = origin_status(request, s)
    if st == 'denied':
        return _origin_refused(request)
    if request.method == 'OPTIONS':
        return with_cors(Response(status=204), request, s)
    if not s['enabled']:
        return _disabled(request, s)
    job = find_public_job(ident)
    if not job:
        return with_cors(_msg('This job is no longer open.', 404, 'JOB_NOT_FOUND'), request, s)
    resp = Response({
        'ok': True,
        'company': company_info(),
        'job': job_public(job, s, full=True),
        'formToken': form_token(job.id),
        'privacyUrl': s.get('privacyUrl') or '',
        'maxResumeMb': RESUME_MAX_MB,
    })
    resp['Cache-Control'] = 'no-store'
    return with_cors(resp, request, s)


@api_view(['POST', 'OPTIONS'])
def public_apply(request):
    s = get_settings()
    st, origin = origin_status(request, s)
    if st == 'denied':
        return _origin_refused(request)

    def reply(r):
        r['Cache-Control'] = 'no-store'
        return with_cors(r, request, s)
    if request.method == 'OPTIONS':
        return reply(Response(status=204))
    if not s['enabled']:
        return _disabled(request, s)
    if _to_int(request.META.get('CONTENT_LENGTH'), 0) > MAX_BODY_BYTES:
        return reply(_msg('The application is too large. Resumes must be 5 MB or smaller.', 413, 'TOO_LARGE'))
    iph = ip_hash(request)
    if _attempt(iph):
        return reply(_msg('Too many attempts. Please try again in an hour.', 429, 'RATE_LIMITED'))
    try:
        body = request.data
    except Exception:
        return reply(_msg('Send the application as JSON.', 400, 'BAD_REQUEST'))
    if not isinstance(body, dict):
        return reply(_msg('Send the application as JSON.', 400, 'BAD_REQUEST'))

    # Honeypot: a field people never see. Bots fill every input.
    if str(body.get('website') or body.get('hp') or '').strip():
        return reply(_msg('Your application could not be submitted.', 400, 'SPAM_SUSPECTED'))

    job = find_public_job(body.get('jobId') or body.get('job'))
    if not job:
        return reply(_msg('This job is no longer open.', 404, 'JOB_NOT_FOUND'))

    tok = check_form_token(body.get('formToken'), job.id, s['minFillSeconds'])
    if tok == 'fast':
        return reply(_msg('That was quick! Please take a moment to review your application, then submit again.',
                          400, 'TOO_FAST'))
    if tok:
        return reply(_msg('This form has expired. Please reload the page and try again.', 400, 'FORM_EXPIRED'))

    since_hour = local_now() - timedelta(hours=1)
    if JobApplication.objects.filter(ip_hash=iph, created_at__gte=since_hour).count() >= s['rateLimitPerHour']:
        return reply(_msg('You have sent several applications in a short time. Please try again later.',
                          429, 'RATE_LIMITED'))

    questions = job_questions(job, s)
    clean, errors = validate_application(body, questions, require_phone=True)
    if not _bool(body.get('consent')):
        errors['consent'] = 'Please agree to the privacy notice so we can process your application.'
    raw, mime, rname, rerr = check_resume(body.get('resume'))
    if rerr:
        errors['resume'] = rerr
    if errors:
        code = 'CONSENT_REQUIRED' if list(errors) == ['consent'] else 'VALIDATION_FAILED'
        first = next(iter(errors.values()))
        return reply(_msg(first if len(errors) == 1 else 'Please fix the highlighted fields.', 400, code,
                          errors=errors))

    sha = hashlib.sha256(raw).hexdigest()
    since = local_now() - timedelta(days=DUPLICATE_DAYS)
    dup = JobApplication.objects.filter(job=job, created_at__gte=since).filter(
        Q(email=clean['email']) | Q(resume_sha256=sha)).exclude(status='withdrawn').exists()
    if dup:
        return reply(_msg("You've already applied for this job. Our team will be in touch — there's no need to "
                          'apply again.', 409, 'ALREADY_APPLIED'))

    source = str(body.get('source') or 'careers').lower()
    if source not in ('careers', 'widget', 'referral'):
        source = 'careers'
    if st == 'allowed':
        source = 'widget' if source == 'careers' else source
    detail = urlsplit(origin).netloc if st == 'allowed' else _hostname(body.get('sourceDetail'))
    # Campaign + referral attribution. Read from the apply body, falling back to the
    # query string of the page the form was on, so the existing pages need no change.
    page_q = _referer_query(request)
    code = str(body.get('ref') or body.get('sourceDetail') or page_q.get('ref') or '').strip().lower()
    utm = _UTM_STRIP.sub('', str(body.get('utmSource') or page_q.get('utm_source') or ''))[:255]
    # A referral code (new links) or a legacy referrer email; only an active employee counts.
    if (REF_RE.match(code) or '@' in code) and resolve_referrer(code):
        source, detail = 'referral', code      # unknown codes are ignored, never an error
    elif utm:
        detail = utm
    elif REF_RE.match(detail or ''):
        detail = ''                                       # an unknown referral code is ignored

    with transaction.atomic():
        app = JobApplication.objects.create(
            job=job, resume_name=rname, resume_mime=mime, resume_data=base64.b64encode(raw).decode('ascii'),
            resume_sha256=sha, source=source, source_detail=detail, status='new', consent=True, ip_hash=iph,
            status_token=new_status_token(), **clean)
        JobPost.objects.filter(pk=job.pk).update(applicants=F('applicants') + 1)
        from .ats import apply_screening
        apply_screening(app, questions)
        transaction.on_commit(lambda: _run_side_effects(app.id))
    return reply(Response({
        'ok': True, 'id': app.id, 'reference': f'APP-{app.id:06d}',
        'message': f'Thank you, {clean["full_name"].split(" ")[0]}! Your application for {job.title} has been received.',
        'email': clean['email'],
    }, status=201))


# ---------------------------------------------------------------------------
# resume parsing: pre-fill the apply form (nothing is stored)
# ---------------------------------------------------------------------------
PARSES_PER_HOUR = 20


def _parse_attempt(iph):
    """True when this IP hash has parsed too many resumes this hour."""
    key = 'careers:parse:' + iph[:32]
    try:
        n = cache.get(key)
        if n is None:
            cache.set(key, 1, 3600)
            return False
        return cache.incr(key) > PARSES_PER_HOUR
    except Exception:
        return False


@api_view(['POST', 'OPTIONS'])
def public_parse_resume(request):
    """Read contact details out of a resume so the form can pre-fill them.

    Same gates as applying (careers enabled, widget origin allowed, size cap,
    real PDF / DOCX by content) plus its own hourly rate limit. The file is
    parsed in memory and discarded: no row, no log of its contents."""
    s = get_settings()
    st, _origin = origin_status(request, s)
    if st == 'denied':
        return _origin_refused(request)

    def reply(r):
        r['Cache-Control'] = 'no-store'
        return with_cors(r, request, s)
    if request.method == 'OPTIONS':
        return reply(Response(status=204))
    if not s['enabled']:
        return _disabled(request, s)
    if _to_int(request.META.get('CONTENT_LENGTH'), 0) > MAX_BODY_BYTES:
        return reply(_msg('Resumes must be 5 MB or smaller.', 413, 'TOO_LARGE'))
    if _parse_attempt(ip_hash(request)):
        return reply(_msg('Too many resumes read from this network. Please fill the form in by hand.',
                          429, 'RATE_LIMITED'))
    try:
        body = request.data
    except Exception:
        body = None
    if not isinstance(body, dict):
        return reply(_msg('Send the resume as JSON.', 400, 'BAD_REQUEST'))
    raw, mime, _name, rerr = check_resume(body.get('resume'))
    if rerr:
        return reply(_msg(rerr, 400, 'BAD_RESUME', errors={'resume': rerr}))
    from .resume_parser import parse_resume_text
    text = extract_text(raw, mime)
    if not text.strip():
        return reply(Response({'ok': True, 'fields': {}, 'readable': False,
                               'message': "We couldn't read text from this file (it may be a scanned image). "
                                          'Please fill in your details.'}))
    fields = parse_resume_text(text)
    fields = {k: v for k, v in fields.items() if v not in ('', None, [])}
    return reply(Response({'ok': True, 'fields': fields, 'readable': True}))


# ---------------------------------------------------------------------------
# recruiter API
# ---------------------------------------------------------------------------
def _require(request, perm):
    from api.payroll_ext.security import require
    return require(request, perm)


def _can(user, perm):
    from api.payroll_ext.security import has_perm
    return has_perm(user, perm)


def _audit(action, app, request, email, changes=None, notes=''):
    from api.payroll_ext.security import audit
    audit(action, 'job_application', app.id, request=request, email=email, changes=changes or {}, notes=notes)


def app_row(a):
    return {
        'id': a.id,
        'reference': f'APP-{a.id:06d}',
        'jobId': a.job_id,
        'jobCode': a.job.code if a.job_id else '',
        'jobTitle': a.job.title if a.job_id else '',
        'fullName': a.full_name,
        'email': a.email,
        'phone': a.phone,
        'location': a.location,
        'source': a.source,
        'sourceDetail': a.source_detail,
        'status': a.status,
        'resumeName': a.resume_name,
        'hasResume': bool(a.resume_sha256),
        'resumeScoreId': a.resume_score_id,
        'knockedOut': bool(a.knockouts),
        'createdAt': _iso(a.created_at),
        'updatedAt': _iso(a.updated_at),
    }


def _hiring_manager_job_ids(email):
    """Job ids whose hiring plan names this email as hiring manager ([] when none)."""
    em = str(email or '').strip().lower()
    if not em:
        return []
    return list(JobHiringPlan.objects.filter(hiring_manager_email__iexact=em).values_list('job_id', flat=True))


def _view_access(request):
    """(email, user, job_ids, err). job_ids is None for full recruitment.view;
    a list when the caller has no recruitment.view but is the hiring manager of
    those jobs (read-only, their own jobs). Anyone else gets the usual 401/403."""
    email, user, err = _require(request, VIEW)
    if not err:
        return email, user, None, None
    from api.payroll_ext.security import caller
    cur_email, cur_user = caller(request)
    if cur_email:
        ids = _hiring_manager_job_ids(cur_email)
        if ids:
            return cur_email, cur_user, ids, None
    return None, None, None, err


def _score_map(rows):
    """{resume_score_id: score} for these applications, in one query."""
    from api.models import ResumeScore
    ids = {a.resume_score_id for a in rows if a.resume_score_id}
    if not ids:
        return {}
    return dict(ResumeScore.objects.filter(pk__in=ids).values_list('id', 'score'))


def _query_values(params, key):
    getlist = getattr(params, 'getlist', None)
    if callable(getlist):
        return getlist(key)
    value = params.get(key)
    if isinstance(value, (list, tuple)):
        return value
    return [] if value is None else [value]


def _list_qs(params, request=None, job_ids=None):
    qs = JobApplication.objects.select_related('job').defer('resume_data', 'cover_letter', 'answers')
    if request is not None:
        from api import region as regions
        qs = regions.scope(qs, request, 'job__region')   # a recruiter sees only their region's applications
    if job_ids is not None:
        qs = qs.filter(job_id__in=job_ids)               # hiring manager: their own jobs only
    jobs = [str(v).strip() for v in _query_values(params, 'job') if str(v).strip()]
    if jobs:
        if any(v.lower() == 'none' for v in jobs):
            qs = qs.none()
        elif len(jobs) > 1:
            job_ids = [_to_int(v, 0) for v in jobs]
            job_ids = [v for v in job_ids if v]
            qs = qs.filter(job_id__in=job_ids) if job_ids else qs.none()
        else:
            job = _to_int(jobs[0], 0)
            if job:
                qs = qs.filter(job_id=job)
    sources = [str(v).strip().lower() for v in _query_values(params, 'source') if str(v).strip()]
    if sources:
        if any(v == 'none' for v in sources):
            qs = qs.none()
        elif len(sources) > 1:
            qs = qs.filter(source__in=sources)
        else:
            qs = qs.filter(source=sources[0])
    q = clean_text(params.get('q'), 100)
    if q:
        text = Q(full_name__icontains=q) | Q(email__icontains=q) | Q(phone__icontains=q)
        # A referral keeps the referrer's email in source_detail. An email is matched exactly, so
        # alice@x.com does not also return the referrals of malice@x.com.
        if '@' in q:
            text |= Q(source_detail__iexact=q) | Q(source_detail__iexact=referral_code(q))
        else:
            text |= Q(source_detail__icontains=q)
        qs = qs.filter(text)
    for param, op in (('from', 'gte'), ('to', 'lte')):
        v = str(params.get(param) or '').strip()
        if v:
            try:
                d = datetime.strptime(v[:10], '%Y-%m-%d').date()
            except ValueError:
                continue
            qs = qs.filter(**{f'created_at__date__{op}': d})
    for field, value in zip(_query_values(params, 'customField'), _query_values(params, 'customValue')):
        model_field = APPLICATION_CUSTOM_FILTER_FIELDS.get(str(field or '').strip())
        term = clean_text(value, 100)
        if model_field and term:
            qs = qs.filter(**{f'{model_field}__icontains': term})
    raw_min = str(params.get('minScore') or '').strip()
    if raw_min:
        # Only applications whose resume has been scored at or above the minimum.
        from api.models import ResumeScore
        m = min(max(_to_int(raw_min, 0), 0), 100)
        qs = qs.filter(resume_score_id__in=ResumeScore.objects.filter(score__gte=m).values('id'))
    if _bool(params.get('hideKnockedOut')):
        qs = qs.filter(Q(knockouts=[]) | Q(knockouts__isnull=True))
    return qs


# ---------------------------------------------------------------------------
# referrals, job-link attribution, duplicates, resume bank -> job
# ---------------------------------------------------------------------------
# A referral's source_detail is the referrer's referral code (referral_code), so no employee email appears
# in public URLs. Older rows may hold the referrer's email; resolve_referrer accepts both.
ATTRIBUTION_RULES = (
    ('src', re.compile(r'[a-z]{1,20}')),
    ('ref', re.compile(r'[A-Za-z0-9._@+\-]{1,255}')),
    ('utm_source', re.compile(r'[A-Za-z0-9._\-]{1,60}')),
)
REFERRAL_NOTIFY = ('interview', 'hired')

def new_status_token():
    return secrets.token_urlsafe(24)[:64]


def ensure_status_token(app):
    if not app.status_token:
        app.status_token = new_status_token()
        app.save(update_fields=['status_token'])
    return app.status_token


def attribution_qs(params, embed=False):
    """Query string for the job links on the list page. Keeps ?src, ?ref and ?utm_source (only well-formed
    values) and the embed flag, so the attribution survives the click through to the job detail page."""
    pairs = [('embed', '1')] if embed else []
    for key, rx in ATTRIBUTION_RULES:
        value = str(params.get(key) or '').strip()
        if value and rx.fullmatch(value):
            pairs.append((key, value))
    return ('?' + urlencode(pairs)) if pairs else ''


REFERRAL_CODE_RE = re.compile(r'r[0-9a-f]{10}')


def referral_code(email):
    """Stable referral code for an employee: 'r' + 10 hex chars of HMAC-SHA256(email, SECRET_KEY).
    It is what the employee's referral link carries, so their email stays out of public URLs."""
    key = str(settings.SECRET_KEY).encode('utf-8')
    msg = ('referral:' + str(email or '').strip().lower()).encode('utf-8')
    return 'r' + hmac.new(key, msg, hashlib.sha256).hexdigest()[:10]


def resolve_referrer(value):
    """The active employee (AppUser) a referral points at, or None. Accepts a referral code (scans the
    active employees) or a legacy email. Computed on every call, not cached."""
    v = str(value or '').strip()
    if not v or len(v) > 255:
        return None
    if REFERRAL_CODE_RE.fullmatch(v):
        for u in AppUser.objects.filter(status='active').only('email', 'full_name'):
            if referral_code(u.email) == v:
                return u
        return None
    if '@' not in v:
        return None
    return AppUser.objects.filter(email__iexact=v, status='active').first()


def referrer_label(user):
    """'Priya K.' for a known referrer (first name and last initial only), else 'an employee'."""
    parts = str(getattr(user, 'full_name', '') or '').split()
    if not parts:
        return 'an employee'
    if len(parts) == 1:
        return parts[0][:40]
    return f'{parts[0][:40]} {parts[-1][0].upper()}.'


def referral_label(params):
    """The detail page's "Referred by" label, or None when the visit is not a referral. Mirrors the apply
    form script: src is kept when it is widget or referral, otherwise a ?ref= means referral."""
    ref = str(params.get('ref') or '').strip()[:255]
    src = str(params.get('src') or '')
    if src not in ('widget', 'referral'):
        src = 'referral' if ref else 'careers'
    if src != 'referral' or not ref:
        return None
    return referrer_label(resolve_referrer(ref))


def notify_referrer(app, new_status):
    """Tell the referrer that a referral reached interview or hired. The message names neither the candidate
    nor their contact details. Skipped when the referrer cannot be resolved to an active employee."""
    if app.source != 'referral' or new_status not in REFERRAL_NOTIFY:
        return
    referrer = resolve_referrer(app.source_detail)
    if not referrer:
        return
    from api.views import create_notification
    try:
        create_notification(referrer.email, f'Your referral reached {new_status}',
                            f'A candidate you referred for {app.job.title} moved to {new_status}.',
                            'info', '/dashboard')
    except Exception:
        logger.exception('careers: referrer notification failed for APP-%06d', app.id)


def _status_qs(qs, params):
    status = str(params.get('status') or '').strip().lower()
    if status == 'open':
        return qs.filter(status__in=OPEN_STATUSES)
    if status:
        return qs.filter(status=status)
    return qs


SORTS = ('newest', 'oldest', 'score_desc', 'score_asc')


def _sorted_qs(qs, sort):
    """newest (default) | oldest | score_desc | score_asc; unscored rows sort last."""
    if sort == 'oldest':
        return qs.order_by('created_at', 'id')
    if sort in ('score_desc', 'score_asc'):
        from api.models import ResumeScore
        qs = qs.annotate(score_sort=Subquery(
            ResumeScore.objects.filter(pk=OuterRef('resume_score_id')).values('score')[:1]))
        order = F('score_sort').desc(nulls_last=True) if sort == 'score_desc' else F('score_sort').asc(nulls_last=True)
        return qs.order_by(order, '-created_at', '-id')
    return qs.order_by('-created_at', '-id')


@api_view(['GET'])
def recruit_referral_link(request, job_id):
    """GET recruit/jobs/<id>/referral-link -> {url, code}. Any signed-in user. The link carries the caller's
    referral code, not their email; only open job postings get a link."""
    email, user, err = _require(request, None)
    if err:
        return err
    job = public_jobs_qs().filter(pk=job_id).first()
    if not job:
        return _msg('This job is not open for applications.', 404, 'NOT_FOUND')
    code = referral_code(email)
    return Response({'url': f'{public_base(request)}{job_url(job)}?src=referral&ref={code}', 'code': code})


def _open_duplicates(job, email='', phone=''):
    """Open applications for this job that share the email (any case) or the normalised phone."""
    from .ats import norm_phone
    em = str(email or '').strip()
    ph = norm_phone(phone)
    cond = Q(email__iexact=em) if em else None
    if ph:
        cond = (cond | Q(phone_norm=ph)) if cond is not None else Q(phone_norm=ph)
    if cond is None:
        return []
    return list(JobApplication.objects.filter(job=job, status__in=OPEN_STATUSES).filter(cond)
                .order_by('-created_at', '-id')[:20])


def _dup_rows(job, email='', phone='', blind=False):
    return [{'id': a.id, 'reference': f'APP-{a.id:06d}', 'status': a.status,
             'fullName': f'Candidate #{a.id}' if blind else a.full_name, 'source': a.source}
            for a in _open_duplicates(job, email, phone)]


def _status_choice(body):
    """Starting status for a recruiter-created application: 'new' (default) or 'screening'; None if invalid."""
    status = str(body.get('status') or 'new').strip().lower()
    return status if status in ('new', 'screening') else None


@api_view(['POST'])
def recruit_duplicate_check(request):
    """POST recruit/applications/duplicate-check  body {jobId, email, phone}
    -> {matches: [{id, reference, status, fullName, source}]} (open applications for that job)."""
    email, user, err = _require(request, EDIT)
    if err:
        return err
    body = request.data if isinstance(request.data, dict) else {}
    from api import region as regions
    job_id = _to_int(body.get('jobId'), 0)
    job = regions.scope(JobPost.objects.filter(pk=job_id), request).first() if job_id else None
    if not job:
        return _msg('Please choose a valid job posting.', 400, 'JOB_REQUIRED')
    blind = request.query_params.get('blind') == '1' or _bool(body.get('blind'))
    return Response({'matches': _dup_rows(job, body.get('email'), body.get('phone'), blind)})


def _manual_create(request):
    """Recruiter-initiated manual / referral application creation (`POST /api/recruit/applications`).

    Optional body fields: status ('new' | 'screening'); sendAck (email the applicant their confirmation and
    return it as 'ack': {ok, error}); createAnyway (create even when an open application for the same job
    and email/phone exists. Without it such a request gets 409 DUPLICATE_APPLICATION with the matches)."""
    email, user, err = _require(request, EDIT)
    if err:
        return err
    body = request.data if isinstance(request.data, dict) else {}
    job_id = _to_int(body.get('jobId'), 0)
    from api import region as regions
    job = regions.scope(JobPost.objects.filter(pk=job_id), request).first() if job_id else None
    if not job:
        return _msg('Please choose a valid job posting.', 400, 'JOB_REQUIRED', errors={'jobId': 'Select a job.'})
    status = _status_choice(body)
    if status is None:
        return _msg('Choose "new" or "screening" as the starting status.', 400, 'INVALID_STATUS')

    s = get_settings()
    questions = job_questions(job, s)
    optional_qs = [dict(q, required=False) for q in questions]
    clean, errors = validate_application(body, optional_qs)

    raw_resume = body.get('resume')
    raw_bytes, mime, rname = b'', '', ''
    if isinstance(raw_resume, dict) and raw_resume.get('data'):
        raw_bytes, mime, rname, rerr = check_resume(raw_resume)
        if rerr:
            errors['resume'] = rerr

    if errors:
        first = next(iter(errors.values()))
        return _msg(first if len(errors) == 1 else 'Please fix the highlighted fields.',
                    400, 'VALIDATION_FAILED', errors=errors)

    if not _bool(body.get('createAnyway')):
        dups = _dup_rows(job, clean.get('email'), clean.get('phone'))
        if dups:
            return _msg('This candidate already has an open application for this job.', 409,
                        'DUPLICATE_APPLICATION', matches=dups)

    src = str(body.get('source') or 'manual').strip().lower()
    if src not in ('manual', 'referral'):
        src = 'manual'
    detail = clean_text(body.get('sourceDetail'), 255)[:255]
    sha = hashlib.sha256(raw_bytes).hexdigest() if raw_bytes else ''
    b64_data = base64.b64encode(raw_bytes).decode('ascii') if raw_bytes else ''

    with transaction.atomic():
        app = JobApplication.objects.create(
            job=job,
            resume_name=rname,
            resume_mime=mime,
            resume_data=b64_data,
            resume_sha256=sha,
            source=src,
            source_detail=detail,
            status=status,
            consent=bool(body.get('consent', True)),
            reviewed_by=email,
            **clean,
        )
        JobPost.objects.filter(pk=job.pk).update(applicants=F('applicants') + 1)
        from .ats import apply_screening
        apply_screening(app, questions)
    ack = send_confirmation(app, actor=email) if _bool(body.get('sendAck')) else None
    _audit('careers.manual_add', app, request, email, {'source': src, 'sourceDetail': detail, 'status': status})
    d = app_detail(app, user)
    d['ack'] = ack
    return Response(d, status=201)


@api_view(['POST'])
def recruit_resume_bank_send_to_job(request, pk):
    """POST recruit/resume-bank/<pk>/send-to-job  body {jobId, status ('new' | 'screening'), createAnyway}.
    Creates a manual application (source_detail 'Resume Bank') from a Resume Bank entry. The entry is not changed.
    Same duplicate rule as manual create. Returns 201 {ok, id, reference, status, jobId}."""
    email, user, err = _require(request, EDIT)
    if err:
        return err
    from api import region as regions
    entry = regions.scope(ResumeBankEntry.objects.filter(pk=pk), request).first()
    if not entry:
        return _msg('Resume not found.', 404, 'NOT_FOUND')
    body = request.data if isinstance(request.data, dict) else {}
    job_id = _to_int(body.get('jobId'), 0)
    job = regions.scope(JobPost.objects.filter(pk=job_id), request).first() if job_id else None
    if not job:
        return _msg('Please choose a valid job posting.', 400, 'JOB_REQUIRED')
    status = _status_choice(body)
    if status is None:
        return _msg('Choose "new" or "screening" as the starting status.', 400, 'INVALID_STATUS')
    addr = (entry.email or '').strip()
    if not addr:
        return _msg('This resume has no email address, so it cannot be sent to a job.', 400, 'EMAIL_REQUIRED')
    if not _bool(body.get('createAnyway')):
        dups = _dup_rows(job, addr, entry.phone)
        if dups:
            return _msg('This candidate already has an open application for this job.', 409,
                        'DUPLICATE_APPLICATION', matches=dups)

    resume_data, sha = '', ''
    if entry.resume_has_file and entry.resume_file_data:
        try:
            sha = hashlib.sha256(base64.b64decode(entry.resume_file_data)).hexdigest()
            resume_data = entry.resume_file_data
        except (ValueError, TypeError):
            pass
    has_file = bool(resume_data)
    s = get_settings()
    questions = job_questions(job, s)
    with transaction.atomic():
        app = JobApplication.objects.create(
            job=job,
            full_name=((entry.name or '').strip() or addr)[:200],
            email=addr[:255],
            phone=(entry.phone or '')[:40],
            location=(entry.location or '')[:200],
            linkedin_url='',
            resume_name=(entry.resume_file_name or '')[:255] if has_file else '',
            resume_mime=(entry.resume_file_mime or '')[:100] if has_file else '',
            resume_data=resume_data,
            resume_sha256=sha,
            source='manual',
            source_detail='Resume Bank',
            status=status,
            consent=False,            # no privacy consent is recorded for bank entries
            reviewed_by=email,
        )
        JobPost.objects.filter(pk=job.pk).update(applicants=F('applicants') + 1)
        from .ats import apply_screening
        apply_screening(app, questions)
    _audit('careers.resume_bank_send', app, request, email,
           {'source': 'manual', 'sourceDetail': 'Resume Bank', 'status': status, 'resumeBankId': entry.id})
    return Response({'ok': True, 'id': app.id, 'reference': f'APP-{app.id:06d}', 'status': status,
                     'jobId': job.id}, status=201)


@api_view(['GET', 'POST'])
def recruit_applications(request):
    if request.method == 'POST':
        return _manual_create(request)
    email, user, job_ids, err = _view_access(request)
    if err:
        return err
    base = _list_qs(request.query_params, request, job_ids)
    counts = {r['status']: r['n'] for r in base.values('status').annotate(n=Count('id'))}
    qs = _status_qs(base, request.query_params)
    total = qs.count()
    page = max(_to_int(request.query_params.get('page'), 1), 1)
    size = min(max(_to_int(request.query_params.get('pageSize'), 50), 1), 200)
    sort = str(request.query_params.get('sort') or 'newest').strip().lower()
    if sort not in SORTS:
        sort = 'newest'
    rows = list(_sorted_qs(qs, sort)[(page - 1) * size: page * size])
    scores = _score_map(rows)
    from . import ats
    blind = request.query_params.get('blind') == '1'
    dups = {} if blind else ats.duplicate_summary(rows)
    items = []
    for a in rows:
        d = app_row(a)
        d['score'] = scores.get(a.resume_score_id) if a.resume_score_id else None
        info = dups.get(a.id, {'total': 0, 'sameJob': 0, 'otherJobs': 0})
        d['duplicates'] = info['total']
        d['duplicateSameJob'] = info['sameJob']
        d['duplicateOtherJobs'] = info['otherJobs']
        items.append(ats.mask_row(d) if blind else d)
    return Response({'items': items, 'total': total, 'page': page, 'pageSize': size, 'blind': blind, 'sort': sort,
                     'canEdit': False if job_ids is not None else _can(user, EDIT),
                     'counts': {k: counts.get(k, 0) for k in STATUSES}})


# ---------------------------------------------------------------------------
# referrals, status tokens, mentions
# ---------------------------------------------------------------------------
REF_RE = re.compile(r'^r[0-9a-f]{10}$')
_UTM_STRIP = re.compile(r'[^A-Za-z0-9_.\-]')


MENTION_RE = re.compile(r'(?<![\w@.])@([A-Za-z0-9._+\-]+(?:@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+)?)')


def _resolve_mentions(text):
    """Recruiter emails named in the text as @name or @name@domain (case-insensitive)."""
    from api.payroll_ext.security import has_perm
    out = []
    for t in sorted({m.lower() for m in MENTION_RE.findall(text or '')}):
        if '@' in t:
            cands = AppUser.objects.filter(status='active', email__iexact=t)
        else:
            cands = AppUser.objects.filter(status='active', email__istartswith=t + '@')
        for u in cands[:5]:
            em = u.email.lower()
            if ('@' in t and em != t) or ('@' not in t and em.split('@')[0] != t):
                continue
            if has_perm(u, VIEW) and em not in out:
                out.append(em)
            break
    return out


def _notes_payload(app, limit=50):
    rows = ApplicationNote.objects.filter(application=app).order_by('-created_at', '-id')[:limit]
    return [{'id': n.id, 'author': n.author_email, 'body': n.body, 'mentions': n.mentions or [],
             'createdAt': _iso(n.created_at)} for n in rows]


def _referrer_name(source_detail):
    if str(source_detail or '').startswith('ref:'):
        u = resolve_referrer(str(source_detail)[4:])
        return (u.full_name or u.email) if u else ''
    return ''


def _referer_query(request):
    """Query-string values of the page the form was on (Referer), e.g. utm_source / ref."""
    try:
        ref = request.META.get('HTTP_REFERER', '')
        q = urlsplit(ref).query if ref else ''
        return {k: v[0] for k, v in parse_qs(q).items() if v}
    except ValueError:
        return {}


@api_view(['GET'])
def recruit_applications_export(request):
    """CSV of the applications matching the list filters (max 5000 rows).
    Cells that start with = + - @ are prefixed with ' (spreadsheet formula injection)."""
    email, user, job_ids, err = _view_access(request)
    if err:
        return err
    qs = _status_qs(_list_qs(request.query_params, request, job_ids), request.query_params)
    rows = list(qs.order_by('-created_at', '-id')[:EXPORT_MAX])
    scores = _score_map(rows)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(EXPORT_COLUMNS)
    for a in rows:
        cells = [f'APP-{a.id:06d}', a.full_name, a.email, a.phone, a.job.code if a.job_id else '',
                 a.job.title if a.job_id else '', a.status, a.source, a.source_detail,
                 scores.get(a.resume_score_id) if a.resume_score_id else '',
                 'yes' if a.knockouts else 'no', _iso(a.created_at) or '']
        w.writerow([_csv_cell(c) for c in cells])
    from api.payroll_ext.security import audit
    audit('careers.export', 'job_application', 'export', request=request, email=email,
          changes={'rows': len(rows), 'capped': len(rows) >= EXPORT_MAX})
    resp = HttpResponse(buf.getvalue(), content_type='text/csv; charset=utf-8')
    resp['Content-Disposition'] = f'attachment; filename="applications-{local_now().strftime("%Y%m%d")}.csv"'
    resp['Cache-Control'] = 'no-store'
    resp['X-Content-Type-Options'] = 'nosniff'
    return resp


EXPORT_COLUMNS =['reference', 'full_name', 'email', 'phone', 'job_code', 'job_title', 'status', 'source',
                  'source_detail', 'score', 'knocked_out', 'created_at']


def _csv_cell(v):
    s = '' if v is None else str(v)
    if s[:1] in ('=', '+', '-', '@', '\t', '\r'):
        return "'" + s
    return s


@api_view(['GET'])
def recruit_meta(request):
    email, user, job_ids, err = _view_access(request)
    if err:
        return err
    from api import region as regions
    full = job_ids is None
    if full:
        app_job_ids = set(regions.scope(JobApplication.objects.all(), request, 'job__region')
                          .values_list('job_id', flat=True).distinct())
        jobs = regions.scope(JobPost.objects.filter(Q(status__iexact='Active') | Q(pk__in=app_job_ids)), request).order_by('title')
    else:
        jobs = JobPost.objects.filter(pk__in=job_ids).order_by('title')
    return Response({
        'jobs': [{'id': j.id, 'code': j.code, 'title': j.title, 'status': j.status} for j in jobs],
        'statuses': STATUSES, 'sources': list(SOURCES), 'transitions': TRANSITIONS,
        'canEdit': full and _can(user, EDIT), 'canOnboard': full and _can(user, EDIT) and _can(user, 'onboarding.create'),
        'canOffer': full and _can(user, 'offer.manage'), 'hiringManagerOnly': not full,
        'blindByDefault': __import__('hrms_plus.ats', fromlist=['get_settings']).get_settings()['blindByDefault'],
        'publicBase': public_base(request),
    })


def _history(app):
    try:
        from api.models import PayrollAuditLog
        rows = PayrollAuditLog.objects.filter(entity_type='job_application', entity_id=str(app.id)).order_by('-created_at')[:50]
        return [{'action': r.action, 'by': r.actor_email, 'at': _iso(r.created_at), 'changes': r.changes,
                 'note': r.notes} for r in rows]
    except Exception:
        return []


def app_detail(app, user=None):
    from api.models import OnboardingCandidate, ResumeScore
    d = app_row(app)
    d.update({
        'linkedinUrl': app.linkedin_url,
        'coverLetter': app.cover_letter,
        'answers': app.answers or {},
        'stageNote': app.stage_note,
        'reviewedBy': app.reviewed_by,
        'consent': app.consent,
        'resumeMime': app.resume_mime,
        'resumeSize': (len(app.resume_data) * 3) // 4 if app.resume_data else 0,
        'next': TRANSITIONS.get(app.status, []),
        'history': _history(app),
    })
    d['score'] = None
    if app.resume_score_id:
        rs = ResumeScore.objects.filter(pk=app.resume_score_id).defer('file_data', 'resume_text', 'jd_text').first()
        if rs:
            d['score'] = {'id': rs.id, 'score': rs.score, 'technical': rs.technical, 'experience': rs.experience,
                          'domain': rs.domain, 'gap': rs.gap or '', 'skills': rs.skills or [],
                          'missing': rs.missing or [], 'aiEvaluated': bool(getattr(rs, 'ai_evaluated', False))}
    oc = OnboardingCandidate.objects.filter(email__iexact=app.email, is_deleted=False).first()
    d['onboarding'] = {'id': oc.id, 'code': oc.candidate_code, 'status': oc.status} if oc else None
    d['confirmation'] = confirmation_status(app)
    d['notes'] = _notes_payload(app)
    d['statusPath'] = f'/careers/status/{app.status_token}' if app.status_token else ''
    d['referrerName'] = _referrer_name(app.source_detail)
    return d


def _get_app(pk, request=None):
    qs = JobApplication.objects.select_related('job').filter(pk=pk)
    if request is not None:
        from api import region as regions
        qs = regions.scope(qs, request, 'job__region')
    return qs.first()


@api_view(['GET', 'PATCH'])
def recruit_application_detail(request, pk):
    if request.method == 'GET':
        email, user, job_ids, err = _view_access(request)
        if err:
            return err
        app = _get_app(pk, request)
        if not app or (job_ids is not None and app.job_id not in job_ids):
            return _msg('Application not found.', 404, 'NOT_FOUND')
        ensure_status_token(app)                       # legacy rows get their tracker link on first read
        d = app_detail(app, user)
        d['canEdit'] = job_ids is None and _can(user, EDIT)
        if job_ids is not None:
            d['notes'] = []                            # internal recruiter notes stay with recruiters
        if request.query_params.get('blind') == '1':
            from .ats import mask_row
            d = mask_row(d)
        elif job_ids is not None:
            # A hiring manager sees the application itself, not other candidates' records.
            d.update({'duplicates': 0, 'duplicateSameJob': 0, 'duplicateOtherJobs': 0, 'duplicateMatches': []})
        else:
            from .ats import duplicate_matches
            matches = duplicate_matches(app)
            same_cnt = sum(1 for m in matches if m['sameJob'])
            d['duplicates'] = len(matches)
            d['duplicateSameJob'] = same_cnt
            d['duplicateOtherJobs'] = len(matches) - same_cnt
            d['duplicateMatches'] = matches
        return Response(d)

    email, user, err = _require(request, EDIT)
    if err:
        return err
    app = _get_app(pk, request)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')
    body = request.data if isinstance(request.data, dict) else {}
    new = str(body.get('status') or '').strip().lower()
    note = clean_text(body.get('note'), 2000, multiline=True)[:2000]
    if new not in STATUSES:
        return _msg('Choose a valid status.', 400, 'INVALID_STATUS')
    if new not in TRANSITIONS.get(app.status, []):
        return _msg(f'An application in "{app.status}" cannot move to "{new}".', 400, 'INVALID_TRANSITION',
                    allowed=TRANSITIONS.get(app.status, []))
    if new == 'rejected' and len(note) < 3:
        return _msg('Add a short note explaining the rejection.', 400, 'NOTE_REQUIRED')
    old = app.status
    app.status = new
    if note:
        app.stage_note = note
    app.reviewed_by = email
    app.save(update_fields=['status', 'stage_note', 'reviewed_by', 'updated_at'])
    _audit('careers.status', app, request, email, {'from': old, 'to': new}, note)
    notify_referrer(app, new)
    return Response(app_detail(app, user))


@api_view(['GET'])
def recruit_application_resume(request, pk):
    email, user, job_ids, err = _view_access(request)
    if err:
        return err
    app = _get_app(pk, request)
    if not app or not app.resume_data or (job_ids is not None and app.job_id not in job_ids):
        return _msg('Resume not found.', 404, 'NOT_FOUND')
    try:
        raw = base64.b64decode(app.resume_data)
    except Exception:
        return _msg('The stored resume is unreadable.', 500, 'CORRUPT')
    _audit('careers.resume_download', app, request, email, {'file': app.resume_name})
    name = re.sub(r'[^\w.\- ()]+', '_', app.resume_name or 'resume')[:150]
    mime = app.resume_mime if app.resume_mime in RESUME_TYPES.values() else 'application/octet-stream'
    resp = HttpResponse(raw, content_type=mime)
    inline = request.query_params.get('inline') == '1' and mime == 'application/pdf'
    resp['Content-Disposition'] = ('inline' if inline else 'attachment') + f'; filename="{name}"'
    resp['X-Content-Type-Options'] = 'nosniff'
    resp['Cache-Control'] = 'no-store'
    resp['Content-Security-Policy'] = "default-src 'none'; sandbox"
    return resp


@api_view(['POST'])
def recruit_application_resend_confirmation(request, pk):
    """Send the applicant's confirmation email again (e.g. after fixing the
    mail settings). recruitment.edit; the outcome is recorded and returned."""
    email, user, err = _require(request, 'recruitment.edit')
    if err:
        return err
    app = _get_app(pk, request)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')
    res = send_confirmation(app, actor=email)
    _audit('confirmation_resent', app, request, email, notes='sent' if res['ok'] else 'failed: ' + res['error'][:120])
    if not res['ok']:
        return _msg('The confirmation email could not be sent: ' + res['error'], 502, 'EMAIL_FAILED',
                    confirmation=confirmation_status(app))
    return Response({'ok': True, 'confirmation': confirmation_status(app)})


class ScoringError(Exception):
    """A scoring outcome the caller maps to an HTTP answer (or logs, for auto-scoring)."""

    def __init__(self, code, message, status, **extra):
        super().__init__(message)
        self.code, self.message, self.status, self.extra = code, message, status, extra


def score_application(app, actor=''):
    """Score the resume against the job with the Resume Scoring engine
    (api.ai.score_resume_ai; keyword heuristic if the model is down) and save it
    as an api.ResumeScore row, like the Resume Scoring page does. Used by the
    recruiter endpoint and by the background auto-score after an apply.
    Returns the saved score dict; raises ScoringError."""
    if not app.resume_data:
        raise ScoringError('NOT_FOUND', 'This application has no resume to score.', 404)
    from api import ai
    from api.serializers import ResumeScoreSerializer
    from api.views import _save_resume
    raw = base64.b64decode(app.resume_data)
    text = extract_text(raw, app.resume_mime).strip()
    if len(text) < 20:
        raise ScoringError('NO_TEXT', 'No readable text was found in this resume (it may be a scanned image).', 422)
    job = app.job
    try:
        result = ai.score_resume_ai(resume_text=text, jd_text=job.description or '', candidate_name=app.full_name,
                                    role=job.title)
    except ai.AIUnavailable as exc:
        raise ScoringError('AI_UNAVAILABLE', exc.message, 503)
    except Exception as exc:
        logger.exception('careers: scoring failed for APP-%06d', app.id)
        raise ScoringError('SCORING_FAILED', f'Scoring failed: {exc}', 502)
    initials = ''.join(p[0] for p in app.full_name.split()[:2]).upper()[:10]
    payload = {
        'name': app.full_name, 'initials': initials, 'role': job.title,
        'score': _to_int(result.get('score')), 'technical': _to_int(result.get('technical')),
        'experience': _to_int(result.get('experience')), 'domain': _to_int(result.get('domain')),
        'gap': result.get('gap') or '', 'skills': result.get('skills') or [], 'missing': result.get('missing') or [],
        'source': 'Careers', 'fileName': app.resume_name, 'fileMime': app.resume_mime, 'fileData': app.resume_data,
        'resumeText': text, 'jdText': job.description or '', 'aiSummary': result.get('executiveSummary') or '',
        'aiStrengths': result.get('strengths') or [], 'aiGaps': result.get('redFlags') or [],
        'aiEvaluated': not result.get('aiFallback'), 'jobCode': job.code or '',
    }
    ser = ResumeScoreSerializer(data=payload)
    if not ser.is_valid():
        raise ScoringError('SCORE_INVALID', 'The score could not be saved.', 400, errors=ser.errors)
    data, _created = _save_resume(ser, getattr(job, 'region', '') or '', actor or '')
    app.resume_score_id = data.get('id')
    app.save(update_fields=['resume_score_id', 'updated_at'])
    return {'score': payload['score'], 'resumeScoreId': app.resume_score_id}


@api_view(['POST'])
def recruit_application_score(request, pk):
    """Score the resume (see score_application) and audit it."""
    email, user, err = _require(request, EDIT)
    if err:
        return err
    app = _get_app(pk, request)
    if not app:
        return _msg('This application has no resume to score.', 404, 'NOT_FOUND')
    try:
        res = score_application(app, email or '')
    except ScoringError as exc:
        return _msg(exc.message, exc.status, exc.code, **exc.extra)
    _audit('careers.score', app, request, email, {'score': res['score'], 'resumeScoreId': res['resumeScoreId']})
    return Response(app_detail(app, user))


DEFAULT_REQUESTED_DOCS = [  # mirrors onboarding_views.candidates (a local constant there)
    {'type': 'ssn', 'label': 'SSN', 'required': True, 'sendToCandidate': True},
    {'type': 'driver_license', 'label': 'Driver License', 'required': False, 'sendToCandidate': True},
    {'type': 'state_id', 'label': 'State ID', 'required': False, 'sendToCandidate': False},
    {'type': 'visa', 'label': 'Visa (Work Authorization)', 'required': False, 'sendToCandidate': True},
    {'type': 'i94', 'label': 'I-94', 'required': False, 'sendToCandidate': True},
    {'type': 'passport', 'label': 'Passport', 'required': False, 'sendToCandidate': True},
]


@api_view(['POST'])
def recruit_application_onboard(request, pk):
    """Create the onboarding candidate for a hired applicant, with the same
    helpers onboarding_views.candidates uses (serializer, CAN-code sequence,
    stage seeding, activity log)."""
    email, user, err = _require(request, EDIT)
    if err:
        return err
    if not _can(user, 'onboarding.create'):
        return _msg("You don't have permission to do this. Required: onboarding.create", 403, 'PERMISSION_DENIED')
    app = _get_app(pk, request)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')
    if app.status != 'hired':
        return _msg('Only hired applicants can be moved to onboarding.', 400, 'NOT_HIRED')
    from api import onboarding_views as ob
    from api.models import OnboardingCandidate
    from api.serializers import OnboardingCandidateSerializer
    existing = OnboardingCandidate.objects.filter(email__iexact=app.email, is_deleted=False).first()
    if existing:
        return _msg(f'{app.full_name} is already in onboarding ({existing.candidate_code}).', 409, 'ALREADY_ONBOARDING',
                    candidateId=existing.id, candidateCode=existing.candidate_code)
    parts = app.full_name.split(' ', 1)
    payload = {'firstName': parts[0][:120], 'lastName': (parts[1] if len(parts) > 1 else '')[:120],
               'email': app.email.lower(), 'phone': app.phone, 'jobTitle': app.job.title,
               'department': app.job.dept or '', 'workLocation': app.job.location or '', 'recruiter': email,
               'address': app.location or ''}
    ser = OnboardingCandidateSerializer(data=payload)
    if not ser.is_valid():
        return _msg('The onboarding candidate could not be created.', 400, 'INVALID', errors=ser.errors)
    with transaction.atomic():
        cand = ser.save(created_by=email, region=getattr(app.job, 'region', '') or '', custom_fields={}, requested_docs=DEFAULT_REQUESTED_DOCS)
        if not cand.candidate_code:
            cand.candidate_code = ob._next_candidate_code()
            cand.save(update_fields=['candidate_code'])
        ob.seed_stages(cand)
        ob.set_stage(cand, 'candidate_created', 'Completed', email)
        ob.set_stage(cand, 'work_authorization', 'In Progress', email)
        ob.log_activity(cand, 'Candidate Created', email,
                        comments=f'From job application APP-{app.id:06d} ({app.job.title})',
                        new_value={'email': cand.email, 'status': cand.status})
    _audit('careers.onboard', app, request, email, {'candidateId': cand.id, 'candidateCode': cand.candidate_code})
    return Response({'ok': True, 'candidateId': cand.id, 'candidateCode': cand.candidate_code,
                     'link': '/onboarding', 'application': app_detail(app, user)}, status=201)


@api_view(['GET', 'PUT'])
def recruit_careers_settings(request):
    if request.method == 'GET':
        email, user, err = _require(request, VIEW)
    else:
        email, user, err = _require(request, EDIT)
    if err:
        return err
    if request.method == 'PUT':
        body = request.data if isinstance(request.data, dict) else {}
        before = get_settings()
        s = save_settings(body)
        changed = {k: s[k] for k in s if s.get(k) != before.get(k)}
        try:
            from api.payroll_ext.security import audit
            audit('careers.settings', 'careers_settings', 'careers', request=request, email=email, changes=changed)
        except Exception:
            pass
    else:
        s = get_settings()
    base = public_base(request)
    return Response({'settings': s, 'customFields': custom_field_options(), 'canEdit': _can(user, EDIT),
                     'urls': {'base': base, 'careers': base + '/careers', 'widget': base + '/careers/widget.js'}})


# ---------------------------------------------------------------------------
# bulk moves, internal notes, resume bank, requisition matches, referral links
# ---------------------------------------------------------------------------
BULK_MAX = 200
BULK_ACTIONS = {'screening': 'screening', 'reject': 'rejected'}


@api_view(['POST'])
def recruit_applications_bulk(request):
    """{ids, action: 'screening' | 'reject', note}. Same TRANSITIONS rules as the
    detail PATCH; one shared note for every rejected row. Rows outside the
    caller's region (or in a state that cannot move) are reported as errors."""
    email, user, err = _require(request, EDIT)
    if err:
        return err
    body = request.data if isinstance(request.data, dict) else {}
    ids = []
    for v in (body.get('ids') if isinstance(body.get('ids'), list) else []):
        i = _to_int(v, 0)
        if i > 0 and i not in ids:
            ids.append(i)
    if not ids:
        return _msg('Select at least one application.', 400, 'NO_IDS')
    if len(ids) > BULK_MAX:
        return _msg(f'Select at most {BULK_MAX} applications at a time.', 400, 'TOO_MANY')
    action = str(body.get('action') or '').strip().lower()
    if action not in BULK_ACTIONS:
        return _msg('Choose a valid bulk action.', 400, 'INVALID_ACTION')
    new = BULK_ACTIONS[action]
    note = clean_text(body.get('note'), 2000, multiline=True)[:2000]
    if new == 'rejected' and len(note) < 3:
        return _msg('Add a short note explaining the rejection.', 400, 'NOTE_REQUIRED')
    results, updated = [], 0
    for pk in ids:
        app = _get_app(pk, request)
        if not app:
            results.append({'id': pk, 'ok': False, 'error': 'Application not found or outside your region.'})
            continue
        if new not in TRANSITIONS.get(app.status, []):
            results.append({'id': pk, 'ok': False,
                            'error': f'An application in "{app.status}" cannot move to "{new}".'})
            continue
        old = app.status
        app.status = new
        if note:
            app.stage_note = note
        app.reviewed_by = email
        app.save(update_fields=['status', 'stage_note', 'reviewed_by', 'updated_at'])
        _audit('careers.status', app, request, email, {'from': old, 'to': new, 'bulk': True}, note)
        results.append({'id': pk, 'ok': True})
        updated += 1
    return Response({'results': results, 'updated': updated, 'status': new})


MENTION_LIMIT = 2000


@api_view(['GET', 'POST'])
def recruit_application_notes(request, pk):
    """Internal notes on an application (never change its status). @mentions of
    recruiters get an in-app notification with a link to the application."""
    email, user, err = _require(request, EDIT)
    if err:
        return err
    app = _get_app(pk, request)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')
    if request.method == 'GET':
        return Response({'notes': _notes_payload(app)})
    body = request.data if isinstance(request.data, dict) else {}
    text = clean_text(body.get('body'), MENTION_LIMIT, multiline=True)
    if not text:
        return _msg('Write a note first.', 400, 'NOTE_REQUIRED')
    if len(text) > MENTION_LIMIT:
        return _msg(f'Notes must be {MENTION_LIMIT:,} characters or fewer.', 400, 'NOTE_TOO_LONG')
    mentions = _resolve_mentions(text)
    note = ApplicationNote.objects.create(application=app, author_email=email or '', body=text, mentions=mentions)
    from api.views import create_notification
    ref = f'APP-{app.id:06d}'
    for em in mentions:
        if em == (email or '').lower():
            continue
        try:
            create_notification(em, f'{email} mentioned you on {ref}', text[:200], 'info',
                                f'/recruit/applications/{app.id}')
        except Exception:
            logger.exception('careers: mention notification failed for %s', ref)
    _audit('careers.note', app, request, email, {'mentions': len(mentions)})
    return Response({'ok': True, 'notes': _notes_payload(app),
                      'note': {'id': note.id, 'author': note.author_email, 'body': note.body,
                               'mentions': mentions, 'createdAt': _iso(note.created_at)}}, status=201)


@api_view(['POST'])
def recruit_application_resume_bank(request, pk):
    """Copy an applicant's resume into the Resume Bank. Idempotent per application."""
    email, user, err = _require(request, EDIT)
    if err:
        return err
    app = _get_app(pk, request)
    if not app:
        return _msg('Application not found.', 404, 'NOT_FOUND')
    from api.models import ResumeBankEntry, ResumeScore
    source = f'Application APP-{app.id:06d}'
    existing = ResumeBankEntry.objects.filter(source=source).order_by('id').first()
    if existing:
        return Response({'ok': True, 'created': False, 'entryId': existing.id})
    job = app.job
    tech = job.title or ''
    if app.resume_score_id:
        rs = ResumeScore.objects.filter(pk=app.resume_score_id).only('skills').first()
        skills = [str(s).strip() for s in (rs.skills or []) if str(s).strip()][:8] if rs and isinstance(rs.skills, list) else []
        if skills:
            tech = ', '.join(skills)
    entry = ResumeBankEntry.objects.create(
        name=app.full_name[:255], email=app.email[:255], phone=app.phone[:60], location=app.location[:500],
        technology=tech[:1000], experience='', source=source[:120], status='Available', notes='',
        resume_file_name=app.resume_name[:255], resume_file_mime=app.resume_mime[:100],
        resume_file_data=app.resume_data or '', resume_has_file=bool(app.resume_data),
        region=(getattr(job, 'region', '') or '')[:10], created_by=email or '')
    _audit('careers.resume_bank', app, request, email, {'entryId': entry.id})
    return Response({'ok': True, 'created': True, 'entryId': entry.id}, status=201)


MATCH_STOP = {'with', 'from', 'that', 'this', 'will', 'have', 'your', 'about', 'years', 'role', 'team', 'work',
              'working', 'their', 'there', 'which', 'when', 'where', 'senior', 'junior', 'lead', 'level', 'other',
              'more', 'must', 'good', 'best', 'through', 'across', 'hiring', 'job', 'position', 'staff'}
MATCH_LIMIT = 25


def _keywords(text):
    out = []
    for w in re.findall(r'[a-z0-9+#]+', str(text or '').lower()):
        if len(w) > 3 and w not in MATCH_STOP and w not in out:
            out.append(w)
    return out[:12]


@api_view(['GET'])
def recruit_job_matches(request, job_id):
    """Candidates worth a look for this requisition: Resume Bank entries whose
    skills / name / location share a keyword with the job title, and past
    rejected / withdrawn / hired applicants for similar roles. Current applicants
    to this job are excluded. Region-scoped; blind=1 masks names and emails."""
    email, user, err = _require(request, VIEW)
    if err:
        return err
    from api import region as regions
    from api.models import ResumeBankEntry
    job = regions.scope(JobPost.objects.filter(pk=job_id), request).first()
    if not job:
        return _msg('Job not found.', 404, 'NOT_FOUND')
    blind = request.query_params.get('blind') == '1'
    kws = _keywords(job.title)
    current = {(e or '').lower() for e in JobApplication.objects.filter(job=job).values_list('email', flat=True)}
    if not kws:
        return Response({'bank': [], 'applicants': [], 'keywords': [], 'blind': blind})
    bank_q = Q()
    for kw in kws:
        bank_q |= Q(technology__icontains=kw) | Q(name__icontains=kw) | Q(location__icontains=kw)
    bank = []
    for e in regions.scope(ResumeBankEntry.objects.filter(bank_q), request, 'region').order_by('-updated_at', '-id')[:300]:
        text = ' '.join([e.technology or '', e.name or '', e.location or '']).lower()
        hit = [k for k in kws if k in text]
        if not hit or (e.email or '').lower() in current:
            continue
        bank.append({'id': e.id, 'name': f'Candidate #{e.id}' if blind else e.name,
                     'email': '' if blind else e.email, 'technology': e.technology,
                     'status': e.status, 'reason': 'Skills match: ' + ', '.join(hit)})
        if len(bank) >= MATCH_LIMIT:
            break
    app_q = Q()
    for kw in kws:
        app_q |= Q(job__title__icontains=kw)
    applicants = []
    past = regions.scope(JobApplication.objects.select_related('job')
                         .filter(app_q, status__in=('rejected', 'withdrawn', 'hired')).exclude(job=job),
                         request, 'job__region').order_by('-created_at', '-id')[:300]
    for a in past:
        hit = [k for k in kws if k in (a.job.title or '').lower()]
        if not hit or (a.email or '').lower() in current:
            continue
        applicants.append({'id': a.id, 'reference': f'APP-{a.id:06d}',
                           'name': f'Candidate #{a.id}' if blind else a.full_name,
                           'email': '' if blind else a.email, 'jobTitle': a.job.title, 'status': a.status,
                           'reason': 'Applied for a similar role: ' + ', '.join(hit)})
        if len(applicants) >= MATCH_LIMIT:
            break
    return Response({'bank': bank, 'applicants': applicants, 'keywords': kws, 'blind': blind})


