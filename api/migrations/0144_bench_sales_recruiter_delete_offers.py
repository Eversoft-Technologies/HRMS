"""Give the Bench Sales Recruiter the rest of a recruiter's day-to-day operations:
deleting job posts / profiles / submissions / interviews and managing offers (the
HR Executive grants). Still no RBAC, payroll or approvals."""
from django.db import migrations

ROLE = 'Bench Sales Recruiter'
PERMS = ['recruitment.delete', 'offer.manage']


def forwards(apps, schema_editor):
    Role = apps.get_model('api', 'Role')
    Permission = apps.get_model('api', 'Permission')
    RolePermission = apps.get_model('api', 'RolePermission')
    role = Role.objects.filter(name=ROLE).first()
    if not role:
        return
    for perm in Permission.objects.filter(code__in=PERMS):
        RolePermission.objects.get_or_create(role=role, permission=perm)


def backwards(apps, schema_editor):
    RolePermission = apps.get_model('api', 'RolePermission')
    RolePermission.objects.filter(role__name=ROLE, permission__code__in=PERMS).delete()


class Migration(migrations.Migration):
    dependencies = [('api', '0143_bench_sales_recruiter_role')]
    operations = [migrations.RunPython(forwards, backwards)]
