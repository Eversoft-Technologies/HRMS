"""Send the chat reminders (⋯ → Set Reminder) that are due, for everyone.

The same reminders are also sent whenever a person's HRMS page polls
notifications, so this command is only needed to reach people who have no HRMS
page open. Each reminder is sent once per person, even when this command and a
page poll run at the same moment. Optional cron, e.g. every 5 minutes:
    */5 * * * * cd <release> && <venv>/bin/python manage.py chat_reminders
"""
from django.core.management.base import BaseCommand

from api.timeutil import local_now


class Command(BaseCommand):
    help = 'Send due chat reminders as notifications (each person is notified once).'

    def handle(self, *args, **opts):
        from api.chat_extras import deliver_due_reminders
        sent = deliver_due_reminders(local_now())
        self.stdout.write(f'Sent {sent} chat reminder notification(s).')
