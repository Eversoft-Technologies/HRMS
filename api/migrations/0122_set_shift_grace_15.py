from django.db import migrations


def set_shift_grace(apps, schema_editor):
    pass


def noop(apps, schema_editor):
    pass


class Migration(migrations.Migration):
    dependencies = [
        ('api', '0121_benchsubmission_visa'),
    ]

    operations = [
        migrations.RunPython(set_shift_grace, noop),
    ]
