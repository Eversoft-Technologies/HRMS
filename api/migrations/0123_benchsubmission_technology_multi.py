"""Technology can hold several comma-separated values."""
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0122_benchsubmission_technology_submission_date'),
    ]

    operations = [
        migrations.AlterField(
            model_name='benchsubmission',
            name='technology',
            field=models.CharField(blank=True, default='', max_length=1000),
        ),
    ]
