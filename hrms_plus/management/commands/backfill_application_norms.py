"""Fill phone_norm / linkedin_norm on job applications that lack them.

  python manage.py backfill_application_norms            # write
  python manage.py backfill_application_norms --dry-run  # count only

Idempotent: a row is written only when the computed key is non-empty and differs
from the stored one. Purged applications are skipped (their contact fields were
cleared by purge_application_pii). Rows are read in keyset batches of 500 so a
large table never sits in memory.
"""
from django.core.management.base import BaseCommand
from django.db.models import Q

from hrms_plus import ats
from hrms_plus.models import JobApplication

BATCH = 500


class Command(BaseCommand):
    help = 'Backfill phone_norm and linkedin_norm for job applications (idempotent).'

    def add_arguments(self, parser):
        parser.add_argument('--dry-run', action='store_true', help='Count what would change without writing.')

    def handle(self, *args, **opts):
        dry = opts['dry_run']
        base = (JobApplication.objects.filter(pii_purged_at__isnull=True)
                .filter((Q(phone_norm='') & ~Q(phone='')) | (Q(linkedin_norm='') & ~Q(linkedin_url='')))
                .only('id', 'phone', 'phone_norm', 'linkedin_url', 'linkedin_norm'))
        scanned = phone_set = linkedin_set = 0
        last_id = 0
        while True:
            batch = list(base.filter(id__gt=last_id).order_by('id')[:BATCH])
            if not batch:
                break
            last_id = batch[-1].id
            changed = []
            for app in batch:
                scanned += 1
                dirty = False
                if not app.phone_norm and app.phone:
                    norm = ats.norm_phone(app.phone)
                    if norm and norm != app.phone_norm:
                        app.phone_norm = norm
                        phone_set += 1
                        dirty = True
                if not app.linkedin_norm and app.linkedin_url:
                    norm = ats.norm_linkedin(app.linkedin_url)
                    if norm and norm != app.linkedin_norm:
                        app.linkedin_norm = norm
                        linkedin_set += 1
                        dirty = True
                if dirty:
                    changed.append(app)
            if changed and not dry:
                JobApplication.objects.bulk_update(changed, ['phone_norm', 'linkedin_norm'])

        self.stdout.write(f"Scanned: {scanned}")
        self.stdout.write(f"phone_norm {'to fill' if dry else 'filled'}: {phone_set}")
        self.stdout.write(f"linkedin_norm {'to fill' if dry else 'filled'}: {linkedin_set}")
        if dry:
            self.stdout.write('Dry run: nothing was written.')
