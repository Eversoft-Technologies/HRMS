from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0112_benchsubmission_recruiter_name'),
    ]

    operations = [
        migrations.AddField(
            model_name='benchsalesprofile',
            name='location',
            field=models.CharField(blank=True, default='', max_length=1000),
        ),
    ]
