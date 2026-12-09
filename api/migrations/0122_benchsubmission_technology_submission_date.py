"""Technology and Submission Date on bench / work submissions (Recruiter (USA) sheet)."""
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0121_benchsubmission_visa'),
    ]

    operations = [
        migrations.AddField(
            model_name='benchsubmission',
            name='technology',
            field=models.CharField(blank=True, default='', max_length=255),
        ),
        migrations.AddField(
            model_name='benchsubmission',
            name='submission_date',
            field=models.DateField(blank=True, null=True),
        ),
    ]
