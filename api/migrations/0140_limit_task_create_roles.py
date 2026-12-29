"""Limit Task Tracker issue creation to roles allowed to assign tasks."""

from django.db import migrations


ALLOWED_ROLES = {
    'Manager',
    'Team Lead',
    'HR Manager',
    'HR Executive',
    'Super Admin',
}


def forwards(apps, schema_editor):
    RolePermission = apps.get_model('api', 'RolePermission')
    Permission = apps.get_model('api', 'Permission')

    permission = Permission.objects.filter(code='task.create').first()
    if not permission:
        return

    RolePermission.objects.filter(permission=permission).exclude(
        role__name__in=ALLOWED_ROLES
    ).delete()


class Migration(migrations.Migration):
    dependencies = [
        ('api', '0139_revoke_employee_task_create'),
    ]

    operations = [
        migrations.RunPython(forwards, migrations.RunPython.noop),
    ]
