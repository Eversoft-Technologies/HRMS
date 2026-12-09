"""Type of work on bench submissions (Full-time / Contract / ...)."""
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0119_benchsubmission_candidate_contact'),
    ]

    operations = [
        migrations.AddField(
            model_name='benchsubmission',
            name='work_type',
            field=models.CharField(blank=True, default='', max_length=60),
        ),
    ]
