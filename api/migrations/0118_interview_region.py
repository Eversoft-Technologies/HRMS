"""Region isolation for Interviews and their recordings.

Adds ``region`` to interview_links and interview_recordings. Interviews are
backfilled from the scheduler's role (created_by_email -> Recruiter (USA) /
Recruiter (India)); recordings from the newest interview for the same
candidate email. Anything that cannot be attributed stays '' and is admin-only.
"""
from django.db import migrations, models

ROLE_REGION = {'Recruiter (USA)': 'usa', 'Recruiter (India)': 'india'}


def backfill(apps, schema_editor):
    AppUser = apps.get_model('api', 'AppUser')
    InterviewLink = apps.get_model('api', 'InterviewLink')
    InterviewRecording = apps.get_model('api', 'InterviewRecording')

    region_of = {}
    for email, role in AppUser.objects.filter(role_ref__name__in=list(ROLE_REGION)).values_list('email', 'role_ref__name'):
        region_of[(email or '').strip().lower()] = ROLE_REGION[role]

    for pk, by in InterviewLink.objects.filter(region='').exclude(created_by_email='').values_list('pk', 'created_by_email'):
        r = region_of.get((by or '').strip().lower())
        if r:
            InterviewLink.objects.filter(pk=pk).update(region=r)

    newest = {}   # candidate email -> region of their newest interview
    for email, region in InterviewLink.objects.exclude(region='').order_by('id').values_list('email', 'region'):
        newest[(email or '').strip().lower()] = region
    for pk, email in InterviewRecording.objects.filter(region='').exclude(candidate_email='').values_list('pk', 'candidate_email'):
        r = newest.get((email or '').strip().lower())
        if r:
            InterviewRecording.objects.filter(pk=pk).update(region=r)


class Migration(migrations.Migration):
    dependencies = [('api', '0117_onboardingcandidate_region')]

    operations = [
        migrations.AddField('interviewlink', 'region',
                            models.CharField(blank=True, db_index=True, default='', max_length=10)),
        migrations.AddField('interviewrecording', 'region',
                            models.CharField(blank=True, db_index=True, default='', max_length=10)),
        migrations.RunPython(backfill, migrations.RunPython.noop),
    ]
