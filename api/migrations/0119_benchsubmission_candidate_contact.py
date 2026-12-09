"""Candidate contact / email on bench submissions.

Recruiter (India) records the candidate's own phone and email on a work
submission instead of the vendor details. Both columns are optional text and
default to '' so existing rows are untouched.
"""
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0118_interview_region'),
    ]

    operations = [
        migrations.AddField(
            model_name='benchsubmission',
            name='candidate_contact',
            field=models.CharField(blank=True, default='', max_length=60),
        ),
        migrations.AddField(
            model_name='benchsubmission',
            name='candidate_email',
            field=models.CharField(blank=True, default='', max_length=255),
        ),
    ]
