"""Keep Recruiter (USA) and Recruiter (India) data apart.

Adds a ``region`` column to Job Postings, Staffing profiles and Work
Submissions (plus ``created_by`` on Job Postings) and backfills existing rows:

* Staffing profiles / Work Submissions: from the creating user's role
  (created_by email -> Recruiter (USA) / Recruiter (India)).
* Job Postings never recorded a creator, so their region is inferred from the
  location text (a US state / DC / Puerto Rico -> usa; a known India city or
  "Remote - India" -> india).
* Anything that cannot be attributed stays '' and is visible to admins only.
"""
from django.db import migrations, models

ROLE_REGION = {'Recruiter (USA)': 'usa', 'Recruiter (India)': 'india'}

US = {s.lower() for s in [
    'Alabama', 'Alaska', 'Arizona', 'Arkansas', 'California', 'Colorado', 'Connecticut', 'Delaware',
    'Florida', 'Georgia', 'Hawaii', 'Idaho', 'Illinois', 'Indiana', 'Iowa', 'Kansas', 'Kentucky',
    'Louisiana', 'Maine', 'Maryland', 'Massachusetts', 'Michigan', 'Minnesota', 'Mississippi',
    'Missouri', 'Montana', 'Nebraska', 'Nevada', 'New Hampshire', 'New Jersey', 'New Mexico',
    'New York', 'North Carolina', 'North Dakota', 'Ohio', 'Oklahoma', 'Oregon', 'Pennsylvania',
    'Rhode Island', 'South Carolina', 'South Dakota', 'Tennessee', 'Texas', 'Utah', 'Vermont',
    'Virginia', 'Washington', 'West Virginia', 'Wisconsin', 'Wyoming',
    'District of Columbia', 'Puerto Rico']}
INDIA = {s.lower() for s in [
    'Hyderabad', 'Bengaluru', 'Bangalore', 'Mumbai', 'Delhi NCR', 'Delhi', 'Chennai', 'Pune',
    'Kolkata', 'Noida', 'Gurgaon', 'Gurugram', 'Remote — India', 'Remote - India']}


def _region_for_location(text):
    parts = [p.strip().lower() for p in str(text or '').split(',') if p.strip()]
    if any(p in US for p in parts):
        return 'usa'
    if any(p in INDIA for p in parts):
        return 'india'
    return ''


def backfill(apps, schema_editor):
    AppUser = apps.get_model('api', 'AppUser')
    JobPost = apps.get_model('api', 'JobPost')
    BenchSalesProfile = apps.get_model('api', 'BenchSalesProfile')
    BenchSubmission = apps.get_model('api', 'BenchSubmission')

    region_of = {}
    for email, role in AppUser.objects.filter(role_ref__name__in=list(ROLE_REGION)).values_list('email', 'role_ref__name'):
        region_of[(email or '').strip().lower()] = ROLE_REGION[role]

    for Model in (BenchSalesProfile, BenchSubmission):
        for pk, created_by in Model.objects.filter(region='').exclude(created_by='').values_list('pk', 'created_by'):
            r = region_of.get((created_by or '').strip().lower(), '')
            if r:
                Model.objects.filter(pk=pk).update(region=r)

    for pk, location in JobPost.objects.filter(region='').values_list('pk', 'location'):
        r = _region_for_location(location)
        if r:
            JobPost.objects.filter(pk=pk).update(region=r)


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0113_benchsalesprofile_location'),
    ]

    operations = [
        migrations.AddField(
            model_name='jobpost', name='region',
            field=models.CharField(blank=True, db_index=True, default='', max_length=10)),
        migrations.AddField(
            model_name='jobpost', name='created_by',
            field=models.CharField(blank=True, default='', max_length=255)),
        migrations.AddField(
            model_name='benchsalesprofile', name='region',
            field=models.CharField(blank=True, db_index=True, default='', max_length=10)),
        migrations.AddField(
            model_name='benchsubmission', name='region',
            field=models.CharField(blank=True, db_index=True, default='', max_length=10)),
        migrations.RunPython(backfill, migrations.RunPython.noop),
    ]
