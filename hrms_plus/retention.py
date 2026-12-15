"""PII retention for job applications.

purge_expired() scrubs candidate personal data from terminal applications
(hired, rejected, withdrawn) created before the retention cutoff. Rows are never
deleted: status, job, dates, source and ids stay so funnel statistics and the
audit trail still work. Open applications (new, screening, interview, offer) are
never touched.

Cleared on JobApplication: full_name (set to 'Redacted'), email, phone,
location, linkedin_url, cover_letter, answers, resume name/mime/data/sha256,
phone_norm, linkedin_norm, stage_note and status_token (the token opens the
public status page). pii_purged_at is set.
ApplicationNote bodies become '[purged]' and their mentions are emptied.
The api.ResumeScore row named by resume_score_id loses its name, initials, file,
extracted and AI text, skills and content hash - only when no open application
still points at it. The purge of each batch runs in one transaction.

Not covered (gaps): JobApplication.knockouts (may quote answers), ip_hash
(a keyed hash), reviewed_by (a recruiter email), ApplicationNote rows
themselves (kept, body blanked), api.ResumeScore rows that no application links
to, and PayrollAuditLog rows (kept for audit).
"""
from datetime import timedelta

from django.db import transaction

from api.models import ResumeScore
from api.timeutil import local_now

from . import ats
from .models import ApplicationNote, JobApplication

TERMINAL_STATUSES = ('hired', 'rejected', 'withdrawn')
BATCH = 500

PURGE_FIELDS = {
    'full_name': 'Redacted',
    'email': '',
    'phone': '',
    'location': '',
    'linkedin_url': '',
    'cover_letter': '',
    'answers': {},
    'resume_name': '',
    'resume_mime': '',
    'resume_data': '',
    'resume_sha256': '',
    'phone_norm': '',
    'linkedin_norm': '',
    'stage_note': '',
    'status_token': '',
}
SCORE_FIELDS = {
    'name': 'Redacted',
    'initials': '',
    'file_name': None,
    'file_mime': None,
    'file_data': None,
    'resume_text': None,
    'ai_summary': None,
    'ai_strengths': None,
    'ai_gaps': None,
    'gap': None,
    'skills': None,
    'missing': None,
    'content_hash': '',
}


def _eligible(cutoff):
    return JobApplication.objects.filter(created_at__lt=cutoff, status__in=TERMINAL_STATUSES,
                                         pii_purged_at__isnull=True)


def _purge_batch(ids, now):
    """Scrub one batch of application ids. Caller holds the transaction.
    Returns (applications purged, resume scores cleared)."""
    score_ids = set(JobApplication.objects.filter(id__in=ids, resume_score_id__isnull=False)
                    .values_list('resume_score_id', flat=True))
    if score_ids:
        still_linked = set(JobApplication.objects.filter(resume_score_id__in=score_ids, pii_purged_at__isnull=True)
                           .exclude(id__in=ids).values_list('resume_score_id', flat=True))
        score_ids -= still_linked
    purged = JobApplication.objects.filter(id__in=ids, pii_purged_at__isnull=True).update(
        pii_purged_at=now, **PURGE_FIELDS)
    ApplicationNote.objects.filter(application_id__in=ids).update(body='[purged]', mentions=[])
    cleared = ResumeScore.objects.filter(id__in=score_ids).update(**SCORE_FIELDS) if score_ids else 0
    return purged, cleared


def purge_expired(days=None, dry_run=False, now=None):
    """Purge candidate PII from terminal applications older than `days`.

    days=None uses ATS settings retentionDays. A resolved value of 0 (or less)
    disables the purge and returns {'skipped': 'retention disabled'}.
    dry_run=True counts the eligible rows and writes nothing."""
    if days is None:
        days = ats.get_settings().get('retentionDays', 0)
    try:
        days = int(days or 0)
    except (TypeError, ValueError):
        days = 0
    if days <= 0:
        return {'skipped': 'retention disabled'}

    now = now or local_now()
    cutoff = now - timedelta(days=days)
    eligible = _eligible(cutoff).count()
    if dry_run:
        return {'eligible': eligible, 'purged': 0, 'scoresCleared': 0, 'dryRun': True,
                'days': days, 'cutoff': cutoff.isoformat()}

    purged = cleared = 0
    while True:
        with transaction.atomic():
            ids = list(_eligible(cutoff).order_by('id').values_list('id', flat=True)[:BATCH])
            if not ids:
                break
            n, s = _purge_batch(ids, now)
        purged += n
        cleared += s
        if n == 0:  # nothing changed: stop rather than loop
            break
    return {'eligible': eligible, 'purged': purged, 'scoresCleared': cleared, 'dryRun': False,
            'days': days, 'cutoff': cutoff.isoformat()}
