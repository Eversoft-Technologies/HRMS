from django.db import migrations, models


def update_legacy_defaults(apps, schema_editor):
    Profile = apps.get_model('api', 'AttendancePolicyProfile')
    Profile.objects.using(schema_editor.connection.alias).filter(
        full_day_minutes=480,
        half_day_minutes=270,
    ).update(full_day_minutes=271, half_day_minutes=240)


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0137_userprofile_remove_education_branch_and_add_technical_skills'),
    ]

    operations = [
        migrations.AlterField(
            model_name='attendancepolicyprofile',
            name='full_day_minutes',
            field=models.PositiveIntegerField(default=271),
        ),
        migrations.AlterField(
            model_name='attendancepolicyprofile',
            name='half_day_minutes',
            field=models.PositiveIntegerField(default=240),
        ),
        migrations.RunPython(update_legacy_defaults, migrations.RunPython.noop),
    ]
