"""Add the ``Bench Sales Recruiter`` role.

It runs both regional recruiter teams: its dashboard can show the USA team, the
India team, or both combined, and (not being a regional recruiter) it reads both
regions' job postings, staffing assignments and timesheets. It is NOT a Super
Admin: no RBAC, payroll, settings management or approvals are granted. Adjust
its grants from Settings > Access Control.
"""
from django.db import migrations

ROLE = 'Bench Sales Recruiter'
DESC = 'Runs the USA and India recruiter teams: combined and per-region dashboards'
PERMS = [
    'dashboard.view',
    'recruitment.view', 'recruitment.create', 'recruitment.edit',
    'recruitment.kpi.view_own', 'recruitment.kpi.view_org',
    'onboarding.view', 'onboarding.create', 'onboarding.edit',
    'employee.view', 'attendance.view', 'attendance.create', 'attendance.checkinout',
    'leave.view', 'leave.create', 'leave.apply',
    'task.create', 'task.edit', 'project.view', 'settings.view',
]


def forwards(apps, schema_editor):
    Role = apps.get_model('api', 'Role')
    Permission = apps.get_model('api', 'Permission')
    RolePermission = apps.get_model('api', 'RolePermission')
    role, _ = Role.objects.get_or_create(name=ROLE, defaults={'description': DESC, 'is_active': True})
    for perm in Permission.objects.filter(code__in=PERMS):
        RolePermission.objects.get_or_create(role=role, permission=perm)


def backwards(apps, schema_editor):
    Role = apps.get_model('api', 'Role')
    AppUser = apps.get_model('api', 'AppUser')
    role = Role.objects.filter(name=ROLE).first()
    if role and not AppUser.objects.filter(role_ref=role).exists():
        role.delete()


class Migration(migrations.Migration):
    dependencies = [('api', '0142_benchsalesprofile_recruiter_name')]
    operations = [migrations.RunPython(forwards, backwards)]
