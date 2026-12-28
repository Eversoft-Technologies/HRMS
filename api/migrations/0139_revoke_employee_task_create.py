"""Remove Task Tracker issue creation from the Employee role."""

from django.db import migrations


def forwards(apps, schema_editor):
    RolePermission = apps.get_model('api', 'RolePermission')
    Role = apps.get_model('api', 'Role')
    Permission = apps.get_model('api', 'Permission')

    role = Role.objects.filter(name='Employee').first()
    permission = Permission.objects.filter(code='task.create').first()
    if role and permission:
        RolePermission.objects.filter(role=role, permission=permission).delete()


class Migration(migrations.Migration):
    dependencies = [
        ('api', '0138_employeetask_work_submitted_at'),
    ]

    operations = [
        migrations.RunPython(forwards, migrations.RunPython.noop),
    ]
