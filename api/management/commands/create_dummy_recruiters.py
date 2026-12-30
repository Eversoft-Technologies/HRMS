"""
One-shot helper to create dummy US / India recruiter test accounts.

Run on the machine that can reach the HRMS database:

    python manage.py create_dummy_recruiters

Idempotent: re-running updates the two accounts (and resets their password)
rather than creating duplicates. Passwords are hashed by AppUser.save().
"""
from django.core.management.base import BaseCommand
from api.models import Role, AppUser, Permission, RolePermission

PASSWORD = 'Recruit@123'

RECRUITERS = [
    {'full_name': 'US Recruiter (Test)',    'email': 'usrecruiter@test.local',    'initials': 'UR', 'role_name': 'Recruiter (USA)'},
    {'full_name': 'India Recruiter (Test)', 'email': 'indiarecruiter@test.local', 'initials': 'IR', 'role_name': 'Recruiter (India)'},
    {'full_name': 'Bench Sales Recruiter (Test)', 'email': 'benchsales@test.local', 'initials': 'BS', 'role_name': 'Bench Sales Recruiter'},
]


# Everything a recruiter needs to log in and use the app. The seeded recruiter
# roles only carried recruitment.* / onboarding.* / settings.view, so the
# dashboard landing page ('/', needs dashboard.view) and the employee pages
# (attendance, check-in, tasks, chat; need employee.view etc.) showed
# "Access denied". Missing codes are skipped, never invented.
RECRUITER_PERMS = [
    'dashboard.view',
    'recruitment.view', 'recruitment.create', 'recruitment.edit', 'recruitment.kpi.view_own',
    'onboarding.view', 'onboarding.create', 'onboarding.edit',
    'employee.view', 'attendance.view', 'attendance.create', 'attendance.checkinout',
    'leave.view', 'leave.create', 'leave.apply',
    'task.create', 'task.edit', 'project.view', 'settings.view',
]


class Command(BaseCommand):
    help = 'Create/refresh dummy US, India and Bench Sales recruiter test accounts.'

    def handle(self, *args, **opts):
        for r in RECRUITERS:
            role, rcreated = Role.objects.get_or_create(
                name=r['role_name'], defaults={'is_active': True})
            if rcreated:
                self.stdout.write(self.style.WARNING(
                    f"  ! Role '{r['role_name']}' did not exist and was created EMPTY "
                    f"(no permissions). Grant it permissions in Settings > Roles."))
            granted, missing = 0, []
            for code in RECRUITER_PERMS:
                perm = Permission.objects.filter(code=code).first()
                if not perm:
                    missing.append(code)
                    continue
                _, made = RolePermission.objects.get_or_create(role=role, permission=perm)
                granted += 1 if made else 0
            self.stdout.write(f"  {r['role_name']}: +{granted} new permission(s) granted"
                              + (f" (codes not found, skipped: {', '.join(missing)})" if missing else ''))
            user = AppUser.objects.filter(email=r['email']).first()
            if user:
                user.full_name = r['full_name']
                user.initials = r['initials']
                user.role_ref = role
                user.role = 'recruitment'
                user.status = 'active'
                user.password = PASSWORD          # re-hashed by save()
                user.save()
                verb = 'Updated'
            else:
                AppUser.objects.create(
                    full_name=r['full_name'], email=r['email'], initials=r['initials'],
                    password=PASSWORD, role_ref=role, role='recruitment',
                    status='active', is_superadmin=False)
                verb = 'Created'
            self.stdout.write(self.style.SUCCESS(
                f"  {verb}: {r['email']}  ->  {r['role_name']}"))

        self.stdout.write('')
        self.stdout.write(self.style.SUCCESS(f"  Password for ALL accounts: {PASSWORD}"))
        self.stdout.write(
            "  Sign in at /login with the email + password. The 6-digit OTP is\n"
            "  printed to the runserver console (DEBUG mode) as: [HRMS DEV OTP] ...")
