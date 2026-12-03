from django.db import migrations, models


class Migration(migrations.Migration):
    """A posting can now list several locations (comma-separated), so the
    column needs more room than 255 characters (52 US locations ~ 600)."""

    dependencies = [
        ('api', '0109_chat_stars'),
    ]

    operations = [
        migrations.AlterField(
            model_name='jobpost',
            name='location',
            field=models.CharField(blank=True, default='', max_length=1000),
        ),
    ]
