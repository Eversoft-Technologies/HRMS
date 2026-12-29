"""File tasks that have been in Done for 24 hours in Work Submissions.

The Task Tracker and Work Submissions pages already do this whenever they are loaded; this command
is only for reaching a quiet system. Optional cron, e.g. hourly:
    0 * * * * cd <release> && <venv>/bin/python manage.py submit_done_tasks
"""
from django.core.management.base import BaseCommand

from api.task_submissions import submit_done_tasks


class Command(BaseCommand):
    help = 'File tasks closed more than 24 hours ago in Work Submissions (once each).'

    def handle(self, *args, **opts):
        self.stdout.write('Filed %d task(s) in Work Submissions.' % submit_done_tasks(limit=1000))
