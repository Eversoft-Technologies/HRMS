"""Local-dev only: idempotent demo data for Attendance, Check In/Out and Task Tracker.

    python manage.py seed_modules_demo [--email admin@eversoftit.com]

Seeds, for a demo team plus the admin account:
  * Attendance  - 30 days of daily logs (present / late / half-day / absent) and a
                  live "today" covering In Office, Remote, In Break, Offline,
                  On Leave and Absent, so every KPI card, chart and the Monthly
                  Summary have data.
  * Check In/Out - the admin's open session today with check-in, breaks and a
                  remote switch (Today's Activity Log), overtime records through
                  the real overtime engine (incl. a weekend comp-off), and WFH
                  requests in Pending / Approved / Rejected.
  * Task Tracker - 3 projects with ~30 issues over the last 30 days in every
                  status, some overdue, with assignees (Velocity, Burn-up, donut).
Re-running updates the same rows (matched by email+date / codes); nothing is duplicated.
No login accounts are created.
"""
import logging
from datetime import datetime, time, timedelta

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from api.models import (AttendanceEvent, EmployeeAttendance, EmployeeTask, LeaveRequest, OvertimeRecord,
                        Project, ProjectMembership, TaskAssignee, Team, TeamMembership, UserProfile,
                        WfhRequest)
from api.timeutil import local_now, local_today

log = logging.getLogger(__name__)
SEED = 'seed_modules_demo'
DEMO_TAG = ' (demo)'   # suffix on the admin's seeded activity-log locations, so re-runs replace only those

# email, first, last, designation, today's live status
TEAM = [
    ('demo.anil.kumar@example.com', 'Anil', 'Kumar', 'Backend Engineer', 'office'),
    ('demo.divya.reddy@example.com', 'Divya', 'Reddy', 'Frontend Engineer', 'office'),
    ('demo.rohit.sharma@example.com', 'Rohit', 'Sharma', 'QA Engineer', 'office'),
    ('demo.sneha.iyer@example.com', 'Sneha', 'Iyer', 'UI Designer', 'remote'),
    ('demo.karan.mehta@example.com', 'Karan', 'Mehta', 'DevOps Engineer', 'remote'),
    ('demo.lakshmi.nair@example.com', 'Lakshmi', 'Nair', 'Data Analyst', 'break'),
    ('demo.vivek.rao@example.com', 'Vivek', 'Rao', 'Business Analyst', 'break'),
    ('demo.pooja.singh@example.com', 'Pooja', 'Singh', 'Scrum Master', 'offline'),
    ('demo.arjun.menon@example.com', 'Arjun', 'Menon', 'Mobile Engineer', 'leave'),
    ('demo.meera.joshi@example.com', 'Meera', 'Joshi', 'Support Engineer', 'absent'),
]

PROJECTS = [
    ('DEMO-PRJ-1', 'Employee Self-Service Portal', 'active'),
    ('DEMO-PRJ-2', 'Payroll Automation', 'active'),
    ('DEMO-PRJ-3', 'Mobile Attendance App', 'planning'),
]
ISSUES = [
    'Add SSO login for employee portal', 'Payslip PDF alignment', 'Geo-fence radius setting',
    'Leave balance API pagination', 'Dark mode for dashboard', 'Bulk import employees from CSV',
    'Overtime approval email template', 'Attendance export to Excel', 'Fix timezone on check-in',
    'Shift roster drag and drop', 'Holiday calendar per region', 'Manager approval reminders',
    'Tax declaration form validation', 'Comp-off expiry notification', 'Audit log for HR edits',
    'Push notifications on mobile', 'Offline check-in queue', 'Selfie verification on check-in',
    'Org chart search', 'Reimbursement receipts upload', 'Bank file export (NEFT)',
    'Performance review cycle setup', 'Onboarding checklist reminders', 'Asset return workflow',
    'Role-based menu visibility', 'Weekly attendance digest email', 'Project hours burn report',
    'Fix duplicate WFH requests', 'Accessibility pass on forms', 'Session timeout warning',
]
STAGES = ['todo', 'inprogress', 'review', 'done']
PRIORITIES = ['high', 'medium', 'low']
LABELS = ['["bug"]', '["enhancement"]', '["frontend"]', '["backend"]', '["ux"]', '[]']


class Command(BaseCommand):
    help = 'Seed demo Attendance, Check In/Out and Task Tracker data (dev only).'

    def add_arguments(self, parser):
        parser.add_argument('--email', default='admin@eversoftit.com',
                            help='Account whose Check In/Out page is seeded (default: admin@eversoftit.com).')

    def handle(self, *args, **opts):
        if not settings.DEBUG:
            raise CommandError('Refusing to seed demo data with DEBUG off.')
        admin = self.admin = (opts.get('email') or '').strip().lower()
        self.today, self.now = local_today(), local_now()
        with transaction.atomic():
            team = self.seed_team(admin)
            people = [(admin, 'Admin', 'office')] + [(e, f'{f} {l}', s) for e, f, l, _, s in TEAM]
            self.seed_attendance_history(people)
            self.seed_today(people)
            self.seed_admin_activity(admin)
            self.seed_wfh(people)
            ot = self.seed_overtime(admin)
            n_issues = self.seed_tasks(team, people)
        self.stdout.write(self.style.SUCCESS(
            f'Modules demo seeded: {len(people)} people, 30 days attendance, today live statuses, '
            f'WFH Pending/Approved/Rejected, {ot} overtime records, {len(PROJECTS)} projects / {n_issues} issues.'))

    # -- helpers ---------------------------------------------------------------------------
    def at(self, d, hh, mm=0):
        return datetime.combine(d, time(hh, mm))

    def today_times(self, *fractions):
        """Datetimes today spread between session start and now (never in the future)."""
        start = max(self.at(self.today, 0, 30), self.now - timedelta(hours=6))
        span = max(self.now - start, timedelta(minutes=10))
        return [start + span * f for f in fractions]

    # -- team ------------------------------------------------------------------------------
    def seed_team(self, admin):
        team, _ = Team.objects.update_or_create(
            name='Demo Delivery Team',
            defaults={'department': 'Engineering', 'lead_email': admin, 'status': 'active', 'created_by': SEED})
        TeamMembership.objects.get_or_create(team=team, email=admin, defaults={'added_by': SEED})
        for email, first, last, desig, _ in TEAM:
            UserProfile.objects.update_or_create(email=email, defaults={
                'first_name': first, 'last_name': last, 'department': 'Engineering', 'designation': desig,
                'manager_email': admin, 'employment_type': 'Full-time', 'location': 'Hyderabad',
                'start_date': self.today - timedelta(days=300)})
            TeamMembership.objects.get_or_create(team=team, email=email, defaults={'added_by': SEED})
        return team

    # -- attendance: last 30 days ----------------------------------------------------------
    def upsert(self, email):
        """Demo people are overwritten on every run; the admin's real rows are only filled when missing."""
        return (EmployeeAttendance.objects.get_or_create if email == self.admin
                else EmployeeAttendance.objects.update_or_create)

    def seed_attendance_history(self, people):
        for p, (email, name, _) in enumerate(people):
            save = self.upsert(email)
            for i in range(1, 31):
                d = self.today - timedelta(days=i)
                weekend = d.weekday() >= 5
                k = (i + p * 3) % 13
                if weekend and not (email == self.admin and i <= 16):
                    continue                                   # weekly off (admin worked recent weekends -> comp-off)
                if k == 0:
                    save(email=email, date=d, defaults={
                        'employee_name': name, 'status': 'absent', 'check_in': None, 'check_out': None,
                        'worked_minutes': 0, 'break_minutes': 0, 'overtime_minutes': 0, 'late_minutes': 0})
                    continue
                late, half = k in (3, 9), k == 6
                cin = self.at(d, 9, 10) + timedelta(minutes=(35 if late else (p * 7 + i) % 20))
                worked = 240 if half else 450 + ((p * 37 + i * 11) % 150)   # 7.5h - 10h
                brk = 30 + (i + p) % 4 * 10
                save(email=email, date=d, defaults={
                    'employee_name': name, 'check_in': cin,
                    'check_out': cin + timedelta(minutes=worked + brk),
                    'status': 'half-day' if half else ('late' if late else 'present'),
                    'worked_minutes': worked, 'break_minutes': brk,
                    'overtime_minutes': max(worked - 540, 0), 'late_minutes': 35 if late else 0,
                    'is_wfh': (i + p) % 5 == 0, 'device': 'desktop', 'geo_verified': True})

    # -- attendance: today's live statuses --------------------------------------------------
    def seed_today(self, people):
        t_in, t_mid, t_late = self.today_times(0.0, 0.6, 0.85)
        for email, name, status in people:
            if email != self.admin:
                AttendanceEvent.objects.filter(email=email, date=self.today).delete()   # rebuilt below
            LeaveRequest.objects.filter(email=email, from_date=self.today, reason='Demo leave').delete()
            base = {'employee_name': name, 'presence': '', 'presence_at': None, 'device': 'desktop',
                    'geo_verified': True, 'late_minutes': 0, 'overtime_minutes': 0}
            if status in ('absent', 'leave'):
                EmployeeAttendance.objects.update_or_create(email=email, date=self.today, defaults={
                    **base, 'status': 'absent', 'check_in': None, 'check_out': None,
                    'worked_minutes': 0, 'break_minutes': 0, 'is_wfh': False})
                if status == 'leave':
                    LeaveRequest.objects.create(email=email, employee_name=name, type='Casual Leave',
                                                from_date=self.today, to_date=self.today, days=1,
                                                reason='Demo leave', status='Approved', approver='HR')
                continue
            remote = status == 'remote'
            self.upsert(email)(email=email, date=self.today, defaults={
                **base, 'status': 'present', 'check_in': t_in, 'is_wfh': remote,
                'check_out': t_late if status == 'offline' else None,
                'worked_minutes': int((t_late - t_in).total_seconds() // 60) if status == 'offline' else 0,
                'break_minutes': 15 if status != 'remote' else 0})
            if email == self.admin:
                continue                                       # admin's events: seed_admin_activity
            ev = [('check-in', t_in, 'Home' if remote else 'Office')]
            if status == 'break':
                ev.append(('break-start', t_late, 'Office'))
            if status == 'offline':
                ev.append(('check-out', t_late, 'Office'))
            for e, when, loc in ev:
                AttendanceEvent.objects.create(email=email, employee_name=name, date=self.today,
                                               event=e, at=when, location=loc)

    def seed_admin_activity(self, admin):
        AttendanceEvent.objects.filter(email=admin, date=self.today, location__endswith=DEMO_TAG).delete()
        if AttendanceEvent.objects.filter(email=admin, date=self.today).exists():
            return                                             # real activity today: leave it alone
        t = self.today_times(0.0, 0.2, 0.28, 0.45, 0.55, 0.62, 0.8)
        o, h = 'Office' + DEMO_TAG, 'Home' + DEMO_TAG
        events = [('check-in', t[0], o), ('break-start', t[1], o), ('break-end', t[2], o),
                  ('remote-switch', t[3], h), ('office-switch', t[4], o),
                  ('break-start', t[5], o), ('break-end', t[6], o)]
        for e, when, loc in events:
            AttendanceEvent.objects.create(email=admin, employee_name='Admin', date=self.today,
                                           event=e, at=when, location=loc)
        brk = int(((t[2] - t[1]) + (t[6] - t[5])).total_seconds() // 60)
        EmployeeAttendance.objects.filter(email=admin, date=self.today, check_out__isnull=True).update(break_minutes=brk)

    # -- WFH ---------------------------------------------------------------------------------
    def seed_wfh(self, people):
        plan = [(-3, 'Pending'), (-7, 'Pending'), (5, 'Approved'), (12, 'Approved'), (19, 'Approved'),
                (9, 'Rejected'), (26, 'Rejected')]
        for p, (email, name, _) in enumerate(people):
            for off, status in (plan if p == 0 else plan[p % len(plan):p % len(plan) + 2]):
                d = self.today - timedelta(days=off)
                WfhRequest.objects.get_or_create(email=email, from_date=d, to_date=d, defaults={
                    'employee_name': name, 'days': 1, 'reason': 'Demo WFH request', 'status': status,
                    'approver': '' if status == 'Pending' else 'HR'})

    # -- Overtime & comp-off (real engine, then a mix of decisions) ---------------------------
    def seed_overtime(self, admin):
        start = self.today - timedelta(days=30)
        try:
            with transaction.atomic():
                from api.attendance_ext import overtime as ot
                ot.evaluate_range(start, self.today - timedelta(days=1), email=admin, actor=SEED)
        except Exception:                                      # keep the rest of the seed
            log.exception('seed_modules_demo: overtime evaluation failed')
            self.stderr.write('Overtime engine failed; overtime records skipped (see log).')
        # Decide the undecided ones like overtime.decide() does, minus the e-mail /
        # notification: weekend work approved -> comp-off credit; working days mixed.
        try:
            with transaction.atomic():
                from api.attendance_ext import overtime as ot
                pol = ot.policy_mod.resolve(admin)
                recs = OvertimeRecord.objects.filter(email=admin, date__gte=start, decided_by='',
                                                     status__in=('Draft', 'Pending')).order_by('date')
                for rec in recs:
                    pick = 'Approved' if rec.day_type != 'working' else \
                        ('Approved', 'Pending', 'Approved', 'Rejected')[rec.date.toordinal() % 4]
                    if pick == 'Pending':
                        if rec.status == 'Draft':
                            OvertimeRecord.objects.filter(pk=rec.pk).update(status='Pending', note='Demo overtime')
                        continue
                    rec.status = pick
                    rec.approved_minutes = int(rec.overtime_minutes or 0) if pick == 'Approved' else 0
                    rec.decided_by, rec.decided_at, rec.note = 'hr@example.com', self.now, 'Demo overtime'
                    rec.save(update_fields=['status', 'approved_minutes', 'decided_by', 'decided_at', 'note', 'updated_at'])
                    ot._apply_effects(ot._rebalance_week(rec.email, rec.date, pol), pol, actor=SEED)
        except Exception:
            log.exception('seed_modules_demo: overtime decisions failed')
            self.stderr.write('Overtime decisions failed; records left as the engine created them (see log).')
        return OvertimeRecord.objects.filter(email=admin, date__gte=start).count()

    # -- Task Tracker -------------------------------------------------------------------------
    def seed_tasks(self, team, people):
        projects = []
        for code, name, status in PROJECTS:
            prj, _ = Project.objects.update_or_create(project_code=code, defaults={
                'name': name, 'status': status, 'description': f'Demo project: {name}',
                'project_manager': people[0][0], 'start_date': self.today - timedelta(days=45),
                'target_end_date': self.today + timedelta(days=60), 'allocated_hours': 400,
                'created_by': SEED})
            prj.contributing_teams.add(team)
            for email, _, _ in people:
                ProjectMembership.objects.get_or_create(project=prj, email=email, defaults={'added_by': SEED})
            projects.append(prj)

        for n, title in enumerate(ISSUES):
            stage = STAGES[n % 4] if n % 7 else 'done'
            email, name, _ = people[n % len(people)]
            created = self.now - timedelta(days=29 - n, hours=n % 5)
            overdue = n % 6 == 1 and stage != 'done'
            due = self.today - timedelta(days=2 + n % 4) if overdue else self.today + timedelta(days=3 + n % 14)
            task, _ = EmployeeTask.objects.update_or_create(task_code=f'DEMO-MOD-{n + 1}', defaults={
                'title': title, 'stage': stage, 'priority': PRIORITIES[n % 3], 'labels': LABELS[n % len(LABELS)],
                'issue_type': 'bug' if 'Fix' in title else 'task', 'assignee': name, 'assignee_email': email,
                'team': team, 'project': projects[n % len(projects)], 'department': 'Engineering',
                'progress': {'todo': 0, 'inprogress': 45, 'review': 85, 'done': 100}[stage],
                'due': due.isoformat(), 'start_date': created.date(), 'created_by': people[0][0],
                'description': f'Demo issue: {title}.', 'archived_at': None})
            TaskAssignee.objects.get_or_create(task=task, email=email, defaults={'name': name})
            # Backdate so Velocity / Burn-up show 30 days of history (bypasses auto_now).
            closed = created + timedelta(days=1 + n % 5) if stage == 'done' else None
            if closed and closed > self.now:
                closed = self.now
            EmployeeTask.objects.filter(pk=task.pk).update(created_at=created, closed_at=closed)
        return len(ISSUES)
