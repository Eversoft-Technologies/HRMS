from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0110_jobpost_location_len'),
    ]

    operations = [
        migrations.AddField(
            model_name='benchsubmission',
            name='location',
            field=models.CharField(blank=True, default='', max_length=1000),
        ),
    ]
