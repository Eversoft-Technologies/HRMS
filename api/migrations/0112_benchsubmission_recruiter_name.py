from django.db import migrations, models


def backfill(apps, schema_editor):
    """Existing rows: copy the creator's display name so the column isn't blank."""
    BenchSubmission = apps.get_model('api', 'BenchSubmission')
    AppUser = apps.get_model('api', 'AppUser')
    names = {}
    for row in BenchSubmission.objects.filter(recruiter_name='').exclude(created_by=''):
        key = row.created_by.strip().lower()
        if key not in names:
            u = AppUser.objects.filter(email__iexact=row.created_by.strip()).first()
            names[key] = (u.full_name if u and u.full_name else row.created_by)
        BenchSubmission.objects.filter(pk=row.pk).update(recruiter_name=names[key])


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0111_benchsubmission_location'),
    ]

    operations = [
        migrations.AddField(
            model_name='benchsubmission',
            name='recruiter_name',
            field=models.CharField(blank=True, default='', max_length=255),
        ),
        migrations.RunPython(backfill, migrations.RunPython.noop),
    ]
