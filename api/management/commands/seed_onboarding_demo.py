"""Local-dev only: idempotent demo candidates for the Onboarding Dashboard.

    python manage.py seed_onboarding_demo

Creates (or updates) 25 demo candidates spread across every candidate status,
each with a work authorization and the full stage checklist, so the dashboard
KPI cards, charts and the Candidates grid have data. Re-running updates the
same rows (matched by their @example.com email); nothing is duplicated.
"""
from datetime import timedelta

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from api.models import ONBOARDING_STAGES, OnboardingCandidate, OnboardingStatus, WorkAuthorization
from api.onboarding_views import _next_candidate_code
from api.timeutil import local_now, local_today

# (first, last, job title, department, auth type, candidate status)
DEMO = [
    ('Aarav', 'Sharma', 'Software Engineer', 'Engineering', 'H1B', 'Onboarded'),
    ('Priya', 'Reddy', 'QA Analyst', 'Quality', 'GC EAD', 'Onboarded'),
    ('Daniel', 'Moore', 'DevOps Engineer', 'Engineering', 'US Citizen', 'Onboarded'),
    ('Sneha', 'Iyer', 'Business Analyst', 'Operations', 'H4 EAD', 'Onboarded'),
    ('Michael', 'Brown', 'Project Manager', 'PMO', 'US Citizen', 'Onboarded'),
    ('Kavya', 'Nair', 'Data Engineer', 'Data', 'F1', 'Onboarded'),
    ('Rahul', 'Verma', 'Java Developer', 'Engineering', 'H1B', 'Pending Approval'),
    ('Emily', 'Davis', 'HR Generalist', 'Human Resources', 'US Citizen', 'Pending Approval'),
    ('Arjun', 'Menon', 'Cloud Architect', 'Engineering', 'GC EAD', 'Pending Approval'),
    ('Ananya', 'Gupta', 'UI Designer', 'Design', 'F1', 'Pending Approval'),
    ('James', 'Wilson', 'Scrum Master', 'PMO', 'US Citizen', 'Pending Approval'),
    ('Vikram', 'Rao', 'Salesforce Developer', 'CRM', 'H1B', 'Pending Verification'),
    ('Sarah', 'Johnson', 'Recruiter', 'Talent Acquisition', 'US Citizen', 'Pending Verification'),
    ('Nikhil', 'Patel', 'Python Developer', 'Engineering', 'H4 EAD', 'Pending Verification'),
    ('Divya', 'Krishnan', 'Data Analyst', 'Data', 'F1', 'Pending Verification'),
    ('Robert', 'Taylor', 'Network Engineer', 'IT', 'Other', 'Pending Verification'),
    ('Meera', 'Joshi', 'React Developer', 'Engineering', 'H1B', 'Approved'),
    ('David', 'Anderson', 'Support Engineer', 'IT', 'US Citizen', 'Approved'),
    ('Pooja', 'Singh', 'SAP Consultant', 'ERP', 'GC EAD', 'Approved'),
    ('Karthik', 'Subramanian', 'ML Engineer', 'Data', 'F1', 'Draft'),
    ('Jessica', 'Martinez', 'Payroll Specialist', 'Finance', 'US Citizen', 'Draft'),
    ('Sanjay', 'Kulkarni', '.NET Developer', 'Engineering', 'H1B', 'Draft'),
    ('Lakshmi', 'Pillai', 'Tester', 'Quality', 'H4 EAD', 'Rejected'),
    ('Thomas', 'Clark', 'Security Analyst', 'IT', 'Other', 'Rejected'),
    ('Ritu', 'Agarwal', 'Product Owner', 'Product', 'GC EAD', 'Draft'),
]

# Candidate status -> (stages Completed, status of the next stage).
PROGRESS = {
    'Draft': (1, 'In Progress'),
    'Pending Verification': (3, 'In Progress'),
    'Pending Approval': (4, 'In Progress'),
    'Approved': (5, 'In Progress'),
    'Rejected': (3, 'Rejected'),
    'Onboarded': (len(ONBOARDING_STAGES), None),
}
CLIENTS = ['Acme Corp', 'Globex', 'Initech', 'Umbrella Health', 'Stark Industries']
LOCATIONS = ['Dallas, TX', 'Austin, TX', 'Jersey City, NJ', 'Remote', 'Hyderabad, IN']


class Command(BaseCommand):
    help = "Seed demo onboarding candidates (dev only)."

    def handle(self, *args, **opts):
        if not settings.DEBUG:
            raise CommandError('Refusing to seed demo data with DEBUG off.')
        today, now = local_today(), local_now()
        created = 0
        with transaction.atomic():
            for i, (first, last, title, dept, auth, status) in enumerate(DEMO):
                email = f'demo.{first.lower()}.{last.lower()}@example.com'
                cand, is_new = OnboardingCandidate.objects.get_or_create(
                    email=email, is_deleted=False,
                    defaults={'candidate_code': _next_candidate_code(), 'created_by': 'seed_onboarding_demo'},
                )
                created += is_new
                cand.first_name, cand.last_name = first, last
                cand.phone = f'+1-555-01{i:02d}'
                cand.job_title, cand.department = title, dept
                cand.client = CLIENTS[i % len(CLIENTS)]
                cand.work_location = LOCATIONS[i % len(LOCATIONS)]
                cand.recruiter = 'demo.recruiter@example.com'
                cand.manager = 'demo.manager@example.com'
                cand.joining_date = today + timedelta(days=(i % 10) * 7 - 21)
                cand.status = status
                cand.save()

                WorkAuthorization.objects.update_or_create(candidate=cand, defaults={
                    'auth_type': auth,
                    'auth_type_other': 'TN' if auth == 'Other' else '',
                    'status': 'Rejected' if status == 'Rejected' else ('Pending' if status == 'Draft' else 'Active'),
                    # a few expire within 60 days so the "Expiring Work Auth" card/alerts show data
                    'expiry_date': None if auth == 'US Citizen' else today + timedelta(days=20 + i * 15),
                    'sponsorship_required': auth in ('H1B', 'F1'),
                })

                done, nxt = PROGRESS[status]
                for n, stage in enumerate(ONBOARDING_STAGES):
                    # spread completions over the last months for the monthly chart
                    stamp = now - timedelta(days=(i * 9) % 150 + (len(ONBOARDING_STAGES) - n))
                    if n < done:
                        vals = {'status': 'Completed', 'started_at': stamp, 'completed_at': stamp}
                    elif n == done and nxt:
                        vals = {'status': nxt, 'started_at': stamp, 'completed_at': None}
                    else:
                        vals = {'status': 'Pending', 'started_at': None, 'completed_at': None}
                    OnboardingStatus.objects.update_or_create(
                        candidate=cand, stage=stage, defaults={**vals, 'updated_by': 'seed_onboarding_demo'})

        self.stdout.write(self.style.SUCCESS(
            f'Onboarding demo: {len(DEMO)} candidates ({created} new, {len(DEMO) - created} updated).'))
