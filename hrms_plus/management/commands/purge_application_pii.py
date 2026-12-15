"""Scrub candidate PII from old terminal job applications.

  python manage.py purge_application_pii              # uses ATS settings retentionDays
  python manage.py purge_application_pii --days 365   # one-off override
  python manage.py purge_application_pii --dry-run    # count only, writes nothing

Exits 0 when retention is disabled (retentionDays = 0 and no --days).
No scheduler exists in this repo: run it from the host's cron or Task Scheduler.
"""
from django.core.management.base import BaseCommand

from hrms_plus import retention


class Command(BaseCommand):
    help = 'Purge candidate PII from hired/rejected/withdrawn applications older than the retention window.'

    def add_arguments(self, parser):
        parser.add_argument('--days', type=int, default=None,
                            help='Override the retention window in days (0 disables the purge).')
        parser.add_argument('--dry-run', action='store_true', help='Count eligible rows without writing.')

    def handle(self, *args, **opts):
        res = retention.purge_expired(days=opts['days'], dry_run=opts['dry_run'])
        if 'skipped' in res:
            self.stdout.write(f"Nothing to do: {res['skipped']} (set retentionDays in ATS settings or pass --days N).")
            return
        self.stdout.write(f"Retention window: {res['days']} days (applications created before {res['cutoff']})")
        self.stdout.write(f"Eligible: {res['eligible']}")
        self.stdout.write(f"Purged: {res['purged']}")
        self.stdout.write(f"Resume scores cleared: {res['scoresCleared']}")
        if res['dryRun']:
            self.stdout.write('Dry run: nothing was written.')
