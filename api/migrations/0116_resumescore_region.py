"""Region isolation for Resume Scoring.

Adds ``region`` and ``created_by`` to resume_scores and backfills existing rows
from the job they were scored against (``job_code`` -> Job Posting region), or
failing that from the careers application that produced them. Rows that cannot
be attributed stay '' and are visible to admins only.
"""
from django.db import migrations, models


def backfill(apps, schema_editor):
    ResumeScore = apps.get_model('api', 'ResumeScore')
    JobPost = apps.get_model('api', 'JobPost')

    region_by_code = {}
    for code, region in JobPost.objects.exclude(code='').exclude(region='').values_list('code', 'region'):
        region_by_code[code] = region
    for pk, code in ResumeScore.objects.filter(region='').exclude(job_code='').values_list('pk', 'job_code'):
        r = region_by_code.get(code)
        if r:
            ResumeScore.objects.filter(pk=pk).update(region=r)

    # Scores made from a careers application inherit that application's job region.
    JobApplication = apps.get_model('hrms_plus', 'JobApplication')
    region_of_job = dict(JobPost.objects.exclude(region='').values_list('pk', 'region'))
    for score_id, job_id in JobApplication.objects.exclude(resume_score_id=None).values_list('resume_score_id', 'job_id'):
        r = region_of_job.get(job_id)
        if r:
            ResumeScore.objects.filter(pk=score_id, region='').update(region=r)


class Migration(migrations.Migration):
    dependencies = [('api', '0115_benchsalesprofile_priority'), ('hrms_plus', '0001_initial')]

    operations = [
        migrations.AddField('resumescore', 'region',
                            models.CharField(blank=True, db_index=True, default='', max_length=10)),
        migrations.AddField('resumescore', 'created_by',
                            models.CharField(blank=True, default='', max_length=255)),
        migrations.RunPython(backfill, migrations.RunPython.noop),
    ]
