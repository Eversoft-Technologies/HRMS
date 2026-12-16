"""Local-dev only: idempotent demo data for the HRIS Employee Profile pages.

    python manage.py seed_hris_demo [--email you@company.com]

Fills, for the target employee (default: the first account in app_users):
Work Setup (arrangement, shift, WFH requests, approved home location), a
Team & Reporting structure, 30 days of attendance (+ today's check-in),
leave requests (Casual/Sick/Earned balances are derived from these), and tasks
in To Do / In Progress / Review / Done. Re-running updates the same rows.
"""
from datetime import timedelta

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError

from api.models import (AppUser, EmployeeAttendance, EmployeeTask, GeoFence, LeaveRequest, Shift,
                        ShiftAssignment, Team, TeamMembership, UserProfile, WfhRequest,
                        WorkArrangement)
from api.timeutil import local_now, local_today

DEMO_REPORTS = [
    ('demo.asha@example.com', 'Asha', 'Rao', 'Software Engineer'),
    ('demo.ravi@example.com', 'Ravi', 'Kumar', 'QA Engineer'),
    ('demo.meera@example.com', 'Meera', 'Nair', 'UI Designer'),
]


class Command(BaseCommand):
    help = "Seed demo HRIS data for one employee (dev only)."

    def add_arguments(self, parser):
        parser.add_argument('--email', help='Employee to seed (default: first account).')

    def handle(self, *args, **opts):
        if not settings.DEBUG:
            raise CommandError('Refusing to seed demo data with DEBUG off.')
        email = (opts.get('email') or '').strip().lower()
        user = (AppUser.objects.filter(email__iexact=email).first() if email
                else AppUser.objects.order_by('id').first())
        if user is None:
            raise CommandError('No matching account in app_users; create/sign up a user first '
                               'or pass --email.')
        email = user.email.strip().lower()
        name = user.full_name or email
        today = local_today()
        now = local_now()

        # --- people / team structure ------------------------------------------------
        first, _, last = name.partition(' ')
        UserProfile.objects.update_or_create(email=email, defaults={
            'first_name': first, 'last_name': last, 'department': 'Engineering',
            'designation': 'Engineering Manager', 'employment_type': 'Full-time',
            'location': 'Hyderabad', 'start_date': today - timedelta(days=400)})
        team, _ = Team.objects.update_or_create(
            name='Demo Platform Team',
            defaults={'department': 'Engineering', 'lead_email': email, 'status': 'active'})
        for r_email, f, l, desig in DEMO_REPORTS:
            UserProfile.objects.update_or_create(email=r_email, defaults={
                'first_name': f, 'last_name': l, 'department': 'Engineering', 'designation': desig,
                'manager': name, 'manager_email': email, 'employment_type': 'Full-time',
                'location': 'Hyderabad', 'start_date': today - timedelta(days=200)})
            TeamMembership.objects.get_or_create(team=team, email=r_email)

        # --- work setup ---------------------------------------------------------------
        WorkArrangement.objects.update_or_create(
            email=email, effective_from=today - timedelta(days=120),
            defaults={'employee_name': name, 'arrangement': 'remote', 'effective_to': None})
        shift, _ = Shift.objects.get_or_create(
            name='Demo Day Shift', defaults={'start_time': '09:30', 'end_time': '18:30'})
        ShiftAssignment.objects.update_or_create(
            email=email, shift=shift, effective_from=today - timedelta(days=120),
            defaults={'effective_to': None, 'created_by': 'seed_hris_demo'})
        for off, status in ((3, 'Approved'), (10, 'Approved')):
            d = today - timedelta(days=off)
            WfhRequest.objects.update_or_create(
                email=email, from_date=d, to_date=d,
                defaults={'employee_name': name, 'days': 1, 'reason': 'Demo WFH',
                          'status': status, 'approver': 'HR'})
        GeoFence.objects.update_or_create(
            owner_email=email,
            defaults={'name': f'Home - {name}', 'latitude': 14.34534, 'longitude': 80.07053,
                      'radius_meters': 150, 'status': GeoFence.APPROVED, 'is_active': True,
                      'reviewer': 'hr@example.com', 'reviewed_at': now, 'created_by': email})

        # --- attendance: last 30 days + today (checked in, not out) -----------------------
        for i in range(1, 31):
            d = today - timedelta(days=i)
            if d.weekday() >= 5:
                continue
            late = i % 9 == 0
            cin = now.replace(year=d.year, month=d.month, day=d.day, hour=9 + (1 if late else 0),
                              minute=40 if late else 25, second=0, microsecond=0)
            EmployeeAttendance.objects.update_or_create(
                email=email, date=d,
                defaults={'employee_name': name, 'check_in': cin,
                          'check_out': cin + timedelta(hours=9), 'status': 'late' if late else 'present',
                          'worked_minutes': 480, 'is_wfh': i % 4 == 0, 'geo_verified': True,
                          'late_minutes': 25 if late else 0, 'device': 'desktop'})
        EmployeeAttendance.objects.update_or_create(
            email=email, date=today,
            defaults={'employee_name': name, 'check_in': now - timedelta(hours=2), 'check_out': None,
                      'status': 'present', 'is_wfh': False, 'geo_verified': True, 'device': 'desktop',
                      'location_lat': 14.34534, 'location_lng': 80.07053})

        # --- leave (balances = allowance minus approved days) -------------------------------
        for typ, off, status, reason in (
                ('Sick Leave', 45, 'Approved', 'Suffering with fever'),
                ('Casual Leave', 30, 'Rejected', 'Health issue'),
                ('Casual Leave', -10, 'Pending', 'Family function')):
            d = today - timedelta(days=off)
            LeaveRequest.objects.update_or_create(
                email=email, type=typ, from_date=d, to_date=d,
                defaults={'employee_name': name, 'days': 1, 'reason': reason, 'status': status,
                          'approver': 'HR' if status != 'Pending' else ''})

        # --- tasks across all stages -----------------------------------------------------------
        tasks = [
            ('To Do', 'todo', 'medium', 'Recruit module: shortlist filters'),
            ('In Progress', 'inprogress', 'high', 'Fix payslip PDF alignment'),
            ('In Progress', 'inprogress', 'medium', 'Attendance export for finance'),
            ('Review', 'review', 'medium', 'Onboarding checklist copy review'),
            ('Done', 'done', 'low', 'Update leave policy page'),
        ]
        for n, (_, stage, prio, title) in enumerate(tasks, 1):
            EmployeeTask.objects.update_or_create(
                task_code=f'DEMO-HRIS-{n}',
                defaults={'title': title, 'stage': stage, 'priority': prio, 'assignee': name,
                          'assignee_email': email, 'progress': {'todo': 0, 'inprogress': 40,
                                                                'review': 80, 'done': 100}[stage],
                          'due': str(today + timedelta(days=n * 3))})

        self.stdout.write(self.style.SUCCESS(f'HRIS demo data seeded for {email}.'))
