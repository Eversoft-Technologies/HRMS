from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0114_region_isolation'),
    ]

    operations = [
        migrations.AddField(
            model_name='benchsalesprofile',
            name='priority',
            field=models.CharField(blank=True, default='Medium', max_length=10),
        ),
    ]
