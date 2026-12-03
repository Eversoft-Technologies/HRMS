"""Visa on bench submissions (Recruiter (USA))."""
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0120_benchsubmission_work_type'),
    ]

    operations = [
        migrations.AddField(
            model_name='benchsubmission',
            name='visa',
            field=models.CharField(blank=True, default='', max_length=60),
        ),
    ]
