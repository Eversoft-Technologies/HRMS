"""Region isolation for Onboarding candidates.

Adds ``region`` and backfills it from whoever created the candidate
(``created_by`` email -> Recruiter (USA) / Recruiter (India)), falling back to
the ``recruiter`` field when it holds a regional recruiter's email or full
name. Anything that cannot be attributed stays '' and is admin-only.
"""
from django.db import migrations, models

ROLE_REGION = {'Recruiter (USA)': 'usa', 'Recruiter (India)': 'india'}


def backfill(apps, schema_editor):
    AppUser = apps.get_model('api', 'AppUser')
    OnboardingCandidate = apps.get_model('api', 'OnboardingCandidate')

    by_key = {}
    for email, name, role in AppUser.objects.filter(role_ref__name__in=list(ROLE_REGION)).values_list(
            'email', 'full_name', 'role_ref__name'):
        r = ROLE_REGION[role]
        by_key[(email or '').strip().lower()] = r
        if (name or '').strip():
            by_key.setdefault((name or '').strip().lower(), r)

    for pk, created_by, recruiter in OnboardingCandidate.objects.filter(region='').values_list(
            'pk', 'created_by', 'recruiter'):
        r = by_key.get((created_by or '').strip().lower()) or by_key.get((recruiter or '').strip().lower())
        if r:
            OnboardingCandidate.objects.filter(pk=pk).update(region=r)


class Migration(migrations.Migration):
    dependencies = [('api', '0116_resumescore_region')]

    operations = [
        migrations.AddField('onboardingcandidate', 'region',
                            models.CharField(blank=True, db_index=True, default='', max_length=10)),
        migrations.RunPython(backfill, migrations.RunPython.noop),
    ]
