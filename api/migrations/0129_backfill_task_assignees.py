from django.db import migrations


def backfill(apps, schema_editor):
    """Every task that already has a single assignee gets that person as its
    first TaskAssignee row, so the multi-assignee list is never empty for them."""
    EmployeeTask = apps.get_model('api', 'EmployeeTask')
    TaskAssignee = apps.get_model('api', 'TaskAssignee')
    rows = (EmployeeTask.objects.exclude(assignee_email='')
            .values_list('id', 'assignee_email', 'assignee'))
    for task_id, email, name in rows:
        TaskAssignee.objects.get_or_create(
            task_id=task_id, email=email.strip().lower(),
            defaults={'name': name or email},
        )


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0128_task_multi_assignee'),
    ]

    operations = [
        migrations.RunPython(backfill, migrations.RunPython.noop),
    ]
