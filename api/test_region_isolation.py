"""USA / India recruiter data isolation - Job Postings, Staffing profiles,
Work Submissions.  Run:  python manage.py test api.test_region_isolation
"""
import base64
import importlib
from unittest.mock import patch

from django.apps import apps as django_apps
from django.core.management import call_command
from django.test import TestCase
from rest_framework.test import APIClient

from api import permissions as perms_mod
from api import region as regions
from api.models import (AppUser, BenchSalesProfile, BenchSubmission, JobPost, Role)

US, IN, ADMIN, HR = 'usrecruiter@test.local', 'indiarecruiter@test.local', 'admin@test.local', 'hr@test.local'
PDF = base64.b64encode(b'%PDF-1.4 fake').decode()


def as_user(email):
    c = APIClient()
    c.defaults['HTTP_X_USER_EMAIL'] = email
    return c


class RegionBase(TestCase):
    @classmethod
    def setUpTestData(cls):
        call_command('create_dummy_recruiters', verbosity=0)
        AppUser.objects.create(full_name='Admin', email=ADMIN, initials='AD', password='x', status='active',
                               role='admin', role_ref=Role.objects.get(name='Super Admin'))
        AppUser.objects.create(full_name='HR Mgr', email=HR, initials='HR', password='x', status='active',
                               role='hr', role_ref=Role.objects.get(name='HR Manager'))

    def setUp(self):
        perms_mod._CACHE.clear()
        self.us, self.ind, self.admin, self.hr = map(as_user, (US, IN, ADMIN, HR))

    # helpers -----------------------------------------------------------
    def job(self, c, title, location='Texas', **kw):
        body = dict(title=title, dept='Engineering', location=location, type='Full-time',
                    salary='', openings=1, status='Active', priority='Normal',
                    description='d', autoPost=False, **kw)
        r = c.post('/api/jobs', body, format='json')
        self.assertEqual(r.status_code, 201, r.content)
        return r.json()['id']

    def sub(self, c, name, **kw):
        r = c.post('/api/recruit/bench-submissions', dict(name=name, **kw), format='json')
        self.assertEqual(r.status_code, 201, r.content)
        return r.json()['id']

    def prof(self, c, name, **kw):
        body = dict(name=name, resumeFileName='r.pdf', resumeFileMime='application/pdf', resumeFileData=PDF, **kw)
        r = c.post('/api/recruit/bench-sales', body, format='json')
        self.assertEqual(r.status_code, 201, r.content)
        return r.json()['id']

    def ids(self, c, url):
        r = c.get(url)
        self.assertEqual(r.status_code, 200, r.content)
        return {row['id'] for row in r.json()}


class RolesAndPermissions(RegionBase):
    def test_recruiters_can_use_the_app(self):
        for who in (self.us, self.ind):
            self.assertEqual(who.get('/api/jobs').status_code, 200)
            self.assertEqual(who.get('/api/recruit/bench-sales').status_code, 200)
            self.assertEqual(who.get('/api/recruit/bench-submissions').status_code, 200)
        # the dashboard permission that was missing (caused 'Access denied')
        for email in (US, IN):
            u = AppUser.objects.get(email=email)
            self.assertTrue(perms_mod._user_has_perm(u, 'dashboard.view'), email)
            self.assertTrue(perms_mod._user_has_perm(u, 'employee.view'), email)

    def test_region_mapping(self):
        self.assertEqual(regions.user_region(AppUser.objects.get(email=US)), 'usa')
        self.assertEqual(regions.user_region(AppUser.objects.get(email=IN)), 'india')
        self.assertIsNone(regions.user_region(AppUser.objects.get(email=ADMIN)))
        self.assertIsNone(regions.user_region(AppUser.objects.get(email=HR)))
        self.assertIsNone(regions.user_region(None))


class JobPostings(RegionBase):
    @patch('api.views._auto_post_job')
    def test_edit_updates_job_post_fields_without_changing_region(self, auto_post):
        jid = self.job(self.us, 'Original Role', customFields={'team': 'Platform'})

        response = self.us.patch(f'/api/jobs/{jid}', {
            'code': 'job-900',
            'title': 'Updated Role',
            'dept': 'Product',
            'location': 'Hyderabad',
            'type': 'Contract',
            'salary': '12-15 LPA',
            'openings': 3,
            'priority': 'High',
            'status': 'On Hold',
            'remote': True,
            'description': 'Updated role details.',
            'customFields': {'team': 'Product'},
        }, format='json')

        self.assertEqual(response.status_code, 200, response.content)
        job = JobPost.objects.get(pk=jid)
        self.assertEqual(
            (job.code, job.title, job.dept, job.location, job.type, job.salary, job.openings,
             job.priority, job.status, job.is_remote, job.description, job.custom_fields, job.region),
            ('JOB-900', 'Updated Role', 'Product', 'Hyderabad', 'Contract', '12-15 LPA', 3,
             'High', 'On Hold', True, 'Updated role details.', {'team': 'Product'}, 'usa'),
        )
        auto_post.assert_not_called()

    def test_edit_rejects_invalid_openings(self):
        jid = self.job(self.us, 'Role')
        response = self.us.patch(f'/api/jobs/{jid}', {'openings': 0}, format='json')

        self.assertEqual(response.status_code, 400, response.content)
        self.assertEqual(JobPost.objects.get(pk=jid).openings, 1)

    @patch('api.views._auto_post_job', return_value=[{'platform': 'linkedin', 'ok': True}])
    def test_edit_can_explicitly_share_updated_job(self, auto_post):
        jid = self.job(self.us, 'Role', customFields={'skills': ['Python']})

        response = self.us.patch(f'/api/jobs/{jid}', {
            'title': 'Updated Role',
            'customFields': {'skills': ['Django']},
            'autoPost': True,
            'userEmail': US,
            'linkedinMessage': 'Approved update',
        }, format='json')

        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()['socialResults'], [{'platform': 'linkedin', 'ok': True}])
        auto_post.assert_called_once()
        payload, email, message = auto_post.call_args.args[:3]
        self.assertEqual(payload['customFields'], {'skills': ['Django']})
        self.assertEqual((email, message), (US, 'Approved update'))

    def test_list_and_detail_isolation_both_directions(self):
        j_us, j_in, j_adm = self.job(self.us, 'Us Engineer'), self.job(self.ind, 'India Engineer', 'Hyderabad'), self.job(self.admin, 'Admin Engineer')
        self.assertEqual(JobPost.objects.get(pk=j_us).region, 'usa')
        self.assertEqual(JobPost.objects.get(pk=j_in).region, 'india')
        self.assertEqual(JobPost.objects.get(pk=j_adm).region, '')
        self.assertEqual(JobPost.objects.get(pk=j_us).created_by, US)
        # lists
        self.assertEqual(self.ids(self.us, '/api/jobs'), {j_us})
        self.assertEqual(self.ids(self.ind, '/api/jobs'), {j_in})
        self.assertEqual(self.ids(self.admin, '/api/jobs'), {j_us, j_in, j_adm})
        self.assertEqual(self.ids(self.hr, '/api/jobs'), {j_us, j_in, j_adm})
        # detail by id, every verb, both directions
        for who, mine, theirs in ((self.us, j_us, j_in), (self.ind, j_in, j_us)):
            self.assertEqual(who.get(f'/api/jobs/{mine}').status_code, 200)
            self.assertEqual(who.get(f'/api/jobs/{theirs}').status_code, 404)
            self.assertEqual(who.patch(f'/api/jobs/{theirs}', {'status': 'Closed'}, format='json').status_code, 404)
            self.assertIn(who.delete(f'/api/jobs/{theirs}').status_code, (403, 404))
        self.assertEqual(JobPost.objects.get(pk=j_us).status, 'Active')
        self.assertEqual(JobPost.objects.get(pk=j_in).status, 'Active')
        self.assertTrue(JobPost.objects.filter(pk__in=[j_us, j_in]).count() == 2)
        # admin reaches both
        self.assertEqual(self.admin.get(f'/api/jobs/{j_us}').status_code, 200)
        self.assertEqual(self.admin.get(f'/api/jobs/{j_in}').status_code, 200)

    def test_search_and_filters_cannot_leak(self):
        j_us, j_in = self.job(self.us, 'Shared Title'), self.job(self.ind, 'Shared Title Too')
        for q in ('?search=Shared', '?status=Active', '?dept=Engineering', '?priority=Normal'):
            self.assertEqual(self.ids(self.us, '/api/jobs' + q), {j_us}, q)
            self.assertEqual(self.ids(self.ind, '/api/jobs' + q), {j_in}, q)

    def test_cannot_spoof_region_and_many_locations_saved(self):
        r = self.us.post('/api/jobs', dict(title='Spoof', dept='Eng', location='Texas', type='Full-time', salary='',
                                           openings=1, status='Active', priority='Normal', description='d',
                                           autoPost=False, region='india'), format='json')
        self.assertEqual(JobPost.objects.get(pk=r.json()['id']).region, 'usa')
        states = ', '.join(regions_all_us())
        self.assertGreater(len(states), 255)
        jid = self.job(self.us, 'Many States', states)
        self.assertEqual(JobPost.objects.get(pk=jid).location, states)

    def test_recruit_summary_and_active_jobs_count(self):
        j_us, j_in = self.job(self.us, 'Us Role'), self.job(self.ind, 'In Role', 'Pune')
        for who, mine in ((self.us, j_us), (self.ind, j_in)):
            jobs = who.get('/api/recruit/summary').json()['jobs']
            self.assertEqual({j['id'] for j in jobs}, {mine})
        self.assertEqual({j['id'] for j in self.admin.get('/api/recruit/summary').json()['jobs']}, {j_us, j_in})


class Dashboard(RegionBase):
    def test_open_positions_counts_only_own_region(self):
        self.job(self.us, 'Us One'); self.job(self.us, 'Us Two'); self.job(self.ind, 'In One', 'Pune'); self.job(self.admin, 'Admin One')
        get = lambda c: c.get('/api/dashboard/stats')
        r_us, r_in, r_ad = get(self.us), get(self.ind), get(self.admin)
        self.assertEqual(r_us.status_code, 200, r_us.content)
        self.assertEqual(r_us.json()['openPositions'], 2)
        self.assertEqual(r_in.json()['openPositions'], 1)
        self.assertEqual(r_ad.json()['openPositions'], 4)


class BenchSalesRecruiter(RegionBase):
    """Bench Sales Recruiter: sees USA, India or both on the dashboard and both
    regions' data, but is not a Super Admin."""
    B = 'benchsales@test.local'

    def setUp(self):
        super().setUp()
        perms_mod._CACHE.clear()
        self.bench = as_user(self.B)

    def test_role_has_dashboard_but_not_admin_powers(self):
        u = AppUser.objects.get(email=self.B)
        self.assertTrue(perms_mod._user_has_perm(u, 'dashboard.view'))
        self.assertTrue(perms_mod._user_has_perm(u, 'recruitment.view'))
        self.assertFalse(perms_mod._user_has_perm(u, 'rbac.manage'))
        self.assertFalse(perms_mod._user_has_perm(u, 'payroll.manage'))
        self.assertFalse(getattr(u, 'is_superadmin', False))
        self.assertIsNone(regions.user_region(u))

    def test_sees_both_regions_data(self):
        j_us, j_in = self.job(self.us, 'Us Job'), self.job(self.ind, 'In Job', 'Pune')
        self.assertEqual(self.ids(self.bench, '/api/jobs'), {j_us, j_in})
        s_us, s_in = self.sub(self.us, 'Cand US'), self.sub(self.ind, 'Cand IN')
        self.assertEqual(self.ids(self.bench, '/api/recruit/bench-submissions'), {s_us, s_in})

    def test_dashboard_lists_every_recruiter_even_without_activity(self):
        names = lambda q: {e['email'] for e in
                           self.bench.get('/api/dashboard/stats' + q).json()['employees']}
        roles = lambda *r: set(AppUser.objects.filter(role_ref__name__in=r, status='active')
                               .values_list('email', flat=True))
        self.assertEqual(names('?region=usa'), roles('Recruiter (USA)'))
        self.assertEqual(names('?region=india'), roles('Recruiter (India)'))
        self.assertEqual(names(''), roles('Recruiter (USA)', 'Recruiter (India)'))

    def test_dashboard_toggle(self):
        self.job(self.us, 'Us One'); self.job(self.us, 'Us Two'); self.job(self.ind, 'In One', 'Pune')
        get = lambda q='': self.bench.get('/api/dashboard/stats' + q)
        allr, us, ind = get(), get('?region=usa'), get('?region=india')
        for r in (allr, us, ind):
            self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(allr.json()['benchSales']['region'], 'all')
        self.assertEqual(us.json()['benchSales']['region'], 'usa')
        self.assertEqual(ind.json()['benchSales']['region'], 'india')
        self.assertEqual(allr.json()['openPositions'], 3)
        self.assertEqual(us.json()['openPositions'], 2)
        self.assertEqual(ind.json()['openPositions'], 1)
        # the regional views reuse the regional dashboards' extras
        self.assertIn('usa', us.json()); self.assertNotIn('india', us.json())
        self.assertIn('india', ind.json()); self.assertNotIn('usa', ind.json())
        self.assertNotIn('usa', allr.json()); self.assertNotIn('india', allr.json())
        # an unknown region value falls back to "all"
        self.assertEqual(get('?region=mars').json()['benchSales']['region'], 'all')

    def test_team_bar_narrows_lists_and_stamps_new_records(self):
        j_us, j_in = self.job(self.us, 'Us Job'), self.job(self.ind, 'In Job', 'Pune')
        usa, india = as_user(self.B), as_user(self.B)
        usa.defaults['HTTP_X_HRMS_TEAM'] = 'usa'
        india.defaults['HTTP_X_HRMS_TEAM'] = 'india'
        self.assertEqual(self.ids(usa, '/api/jobs'), {j_us})
        self.assertEqual(self.ids(india, '/api/jobs'), {j_in})
        self.assertEqual(self.ids(self.bench, '/api/jobs'), {j_us, j_in})
        # a new record is filed under the chosen team, so that team's recruiters see it
        mine = self.job(india, 'Filed by bench lead', 'Pune')
        self.assertEqual(JobPost.objects.get(pk=mine).region, 'india')
        self.assertIn(mine, self.ids(self.ind, '/api/jobs'))
        self.assertNotIn(mine, self.ids(self.us, '/api/jobs'))

    def test_new_record_without_a_team_is_refused(self):
        body = dict(title='No team', dept='Engineering', location='X', type='Full-time', salary='',
                    openings=1, status='Active', priority='Normal', description='d', autoPost=False)
        r = self.bench.post('/api/jobs', body, format='json')
        self.assertEqual(r.status_code, 400, r.content)
        self.assertIn('USA or India', r.json()['message'])
        self.assertEqual(self.bench.post('/api/jobs', dict(body, region='usa'), format='json').status_code, 201)

    def test_team_header_is_ignored_for_everyone_else(self):
        self.job(self.us, 'Us Job'); self.job(self.ind, 'In Job', 'Pune')
        for who, expect in ((self.us, 1), (self.ind, 1), (self.admin, 2)):
            who.defaults['HTTP_X_HRMS_TEAM'] = 'india' if who is self.us else 'usa'
            self.assertEqual(len(who.get('/api/jobs').json()), expect)

    def test_other_roles_ignore_region_param_and_get_no_bench_block(self):
        r = self.admin.get('/api/dashboard/stats?region=usa')
        self.assertNotIn('benchSales', r.json())
        r = self.us.get('/api/dashboard/stats?region=india')
        self.assertNotIn('benchSales', r.json())
        self.assertIn('usa', r.json()); self.assertNotIn('india', r.json())


def regions_all_us():
    import re
    src = open(importlib.import_module('api.migrations.0114_region_isolation').__file__).read()
    return sorted(importlib.import_module('api.migrations.0114_region_isolation').US, key=str)  # lower-case names


class WorkSubmissions(RegionBase):
    def test_visa_round_trip_and_stays_in_region(self):
        sid = self.sub(self.us, 'Cand US visa', visa='H1B')
        self.assertEqual(self.us.get(f'/api/recruit/bench-submissions/{sid}').json()['visa'], 'H1B')
        self.assertEqual(self.us.put(f'/api/recruit/bench-submissions/{sid}', {'visa': 'GC EAD'}, format='json').status_code, 200)
        self.assertEqual(self.admin.get(f'/api/recruit/bench-submissions/{sid}').json()['visa'], 'GC EAD')
        self.assertNotIn(sid, self.ids(self.ind, '/api/recruit/bench-submissions'))
        self.assertEqual(self.ind.get(f'/api/recruit/bench-submissions/{sid}').status_code, 404)

    def test_type_of_work_round_trip_in_both_regions(self):
        for c, region in ((self.us, 'usa'), (self.ind, 'india')):
            sid = self.sub(c, 'Cand ' + region, workType='Contract')
            self.assertEqual(c.get(f'/api/recruit/bench-submissions/{sid}').json()['workType'], 'Contract')
            self.assertEqual(c.put(f'/api/recruit/bench-submissions/{sid}', {'workType': 'Full-time'}, format='json').status_code, 200)
            self.assertEqual(c.get(f'/api/recruit/bench-submissions/{sid}').json()['workType'], 'Full-time')
        # rows saved before the field existed read back as ''
        old = self.sub(self.us, 'Old row')
        self.assertEqual(self.us.get(f'/api/recruit/bench-submissions/{old}').json()['workType'], '')

    def test_india_candidate_contact_and_email_round_trip(self):
        """India submissions carry candidate contact/email and need no vendor details."""
        sid = self.sub(self.ind, 'Cand IN', clientName='Acme', rate='12 LPA',
                       candidateContact='9876500011', candidateEmail='cand.in@example.com')
        row = self.ind.get(f'/api/recruit/bench-submissions/{sid}').json()
        self.assertEqual(row['candidateContact'], '9876500011')
        self.assertEqual(row['candidateEmail'], 'cand.in@example.com')
        self.assertEqual((row['vendorPrimeVendor'], row['vendorEmail'], row['implementationPartner']), ('', '', ''))
        # visible to admin, hidden from the USA recruiter
        self.assertEqual(self.admin.get(f'/api/recruit/bench-submissions/{sid}').json()['candidateEmail'], 'cand.in@example.com')
        self.assertNotIn(sid, self.ids(self.us, '/api/recruit/bench-submissions'))
        # update keeps working and a bad candidate email is rejected
        ok = self.ind.put(f'/api/recruit/bench-submissions/{sid}', {'candidateContact': '9000000000'}, format='json')
        self.assertEqual(ok.status_code, 200, ok.content)
        self.assertEqual(self.ind.get(f'/api/recruit/bench-submissions/{sid}').json()['candidateContact'], '9000000000')
        bad = self.ind.post('/api/recruit/bench-submissions', {'name': 'X', 'candidateEmail': 'not-an-email'}, format='json')
        self.assertEqual(bad.status_code, 400, bad.content)

    def test_list_detail_isolation_both_directions(self):
        s_us, s_in, s_adm = self.sub(self.us, 'Cand US'), self.sub(self.ind, 'Cand IN'), self.sub(self.admin, 'Cand ADM')
        self.assertEqual(BenchSubmission.objects.get(pk=s_us).region, 'usa')
        self.assertEqual(BenchSubmission.objects.get(pk=s_in).region, 'india')
        self.assertEqual(BenchSubmission.objects.get(pk=s_adm).region, '')
        base = '/api/recruit/bench-submissions'
        self.assertEqual(self.ids(self.us, base), {s_us})
        self.assertEqual(self.ids(self.ind, base), {s_in})
        self.assertEqual(self.ids(self.admin, base), {s_us, s_in, s_adm})
        self.assertEqual(self.ids(self.hr, base), {s_us, s_in, s_adm})
        for who, mine, theirs in ((self.us, s_us, s_in), (self.ind, s_in, s_us)):
            self.assertEqual(who.get(f'{base}/{mine}').status_code, 200)
            self.assertEqual(who.get(f'{base}/{theirs}').status_code, 404)
            self.assertEqual(who.put(f'{base}/{theirs}', {'name': 'HACK'}, format='json').status_code, 404)
            self.assertEqual(who.patch(f'{base}/{theirs}', {'name': 'HACK'}, format='json').status_code, 404)
            self.assertIn(who.delete(f'{base}/{theirs}').status_code, (403, 404))
        self.assertEqual(BenchSubmission.objects.get(pk=s_us).name, 'Cand US')
        self.assertEqual(BenchSubmission.objects.get(pk=s_in).name, 'Cand IN')
        self.assertEqual(BenchSubmission.objects.count(), 3)

    def test_same_region_recruiters_only_see_their_own_submissions(self):
        other_email = 'anotherusrecruiter@test.local'
        AppUser.objects.create(
            full_name='Another US Recruiter', email=other_email, initials='AU',
            password='x', status='active', role='recruiter',
            role_ref=Role.objects.get(name='Recruiter (USA)'),
        )
        other_us = as_user(other_email)
        mine = self.sub(self.us, 'My candidate')
        theirs = self.sub(other_us, 'Another candidate')
        base = '/api/recruit/bench-submissions'

        self.assertEqual(self.ids(self.us, base), {mine})
        self.assertEqual(self.ids(other_us, base), {theirs})
        self.assertEqual(self.us.get(f'{base}/{theirs}').status_code, 404)
        self.assertEqual(self.us.put(
            f'{base}/{theirs}', {'name': 'Changed'}, format='json',
        ).status_code, 404)
        self.assertEqual(self.ids(self.hr, base), {mine, theirs})
        self.assertEqual(self.ids(self.admin, base), {mine, theirs})

    def test_search_cannot_leak_and_own_edit_works(self):
        s_us, s_in = self.sub(self.us, 'Alex Shared', clientName='Acme'), self.sub(self.ind, 'Alex Shared', clientName='Acme')
        base = '/api/recruit/bench-submissions'
        for q in ('?search=Alex', '?search=Acme', '?status=Submitted'):
            self.assertEqual(self.ids(self.us, base + q), {s_us}, q)
            self.assertEqual(self.ids(self.ind, base + q), {s_in}, q)
        r = self.us.put(f'{base}/{s_us}', {'name': 'Alex Renamed'}, format='json')
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(BenchSubmission.objects.get(pk=s_us).region, 'usa')   # edit never changes region

    def test_recruiter_name_location_and_spoof(self):
        s = self.sub(self.us, 'Cand', location='Texas, Florida')
        row = self.us.get(f'/api/recruit/bench-submissions/{s}').json()
        self.assertEqual(row['location'], 'Texas, Florida')
        self.assertEqual(row['recruiterName'], 'US Recruiter (Test)')       # defaults to creator
        s2 = self.sub(self.us, 'Cand2', recruiterName='Custom Name', region='india')
        r2 = self.us.get(f'/api/recruit/bench-submissions/{s2}').json()
        self.assertEqual(r2['recruiterName'], 'Custom Name')                 # editable
        self.assertEqual(BenchSubmission.objects.get(pk=s2).region, 'usa')   # region cannot be spoofed
        self.us.put(f'/api/recruit/bench-submissions/{s2}',
                    {'recruiterName': 'Renamed', 'createdBy': IN}, format='json')
        self.assertEqual(self.us.get(f'/api/recruit/bench-submissions/{s2}').json()['recruiterName'], 'Renamed')
        self.assertEqual(BenchSubmission.objects.get(pk=s2).created_by, US)  # ownership untouched


class StaffingProfiles(RegionBase):
    base = '/api/recruit/bench-sales'

    def test_recruiter_name_is_saved_and_editable(self):
        profile_id = self.prof(self.us, 'Recruiter profile', recruiterName='Recruiter One')
        row = self.us.get(f'{self.base}/{profile_id}').json()
        self.assertEqual(row['recruiterName'], 'Recruiter One')

        response = self.us.put(
            f'{self.base}/{profile_id}', {'recruiterName': 'Recruiter Two'}, format='json',
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()['recruiterName'], 'Recruiter Two')
        self.assertEqual(
            BenchSalesProfile.objects.get(pk=profile_id).recruiter_name,
            'Recruiter Two',
        )
        response = self.us.put(
            f'{self.base}/{profile_id}', {'recruiterName': '  '}, format='json',
        )
        self.assertEqual(response.status_code, 400, response.content)
        self.assertEqual(
            BenchSalesProfile.objects.get(pk=profile_id).recruiter_name,
            'Recruiter Two',
        )

        default_id = self.prof(self.us, 'Default recruiter profile')
        self.assertEqual(
            self.us.get(f'{self.base}/{default_id}').json()['recruiterName'],
            'US Recruiter (Test)',
        )

    def test_list_detail_isolation_both_directions(self):
        p_us, p_in, p_adm = self.prof(self.us, 'P US'), self.prof(self.ind, 'P IN'), self.prof(self.admin, 'P ADM')
        self.assertEqual(BenchSalesProfile.objects.get(pk=p_us).region, 'usa')
        self.assertEqual(BenchSalesProfile.objects.get(pk=p_in).region, 'india')
        self.assertEqual(BenchSalesProfile.objects.get(pk=p_adm).region, '')
        self.assertEqual(self.ids(self.us, self.base), {p_us})
        self.assertEqual(self.ids(self.ind, self.base), {p_in})
        self.assertEqual(self.ids(self.admin, self.base), {p_us, p_in, p_adm})
        self.assertEqual(self.ids(self.hr, self.base), {p_us, p_in, p_adm})
        for who, mine, theirs in ((self.us, p_us, p_in), (self.ind, p_in, p_us)):
            self.assertEqual(who.get(f'{self.base}/{mine}').status_code, 200)
            self.assertEqual(who.get(f'{self.base}/{theirs}').status_code, 404)
            self.assertEqual(who.patch(f'{self.base}/{theirs}', {'name': 'HACK'}, format='json').status_code, 404)
            self.assertEqual(who.put(f'{self.base}/{theirs}', {'name': 'HACK'}, format='json').status_code, 404)
            self.assertIn(who.delete(f'{self.base}/{theirs}').status_code, (403, 404))
        self.assertEqual(BenchSalesProfile.objects.get(pk=p_us).name, 'P US')
        self.assertEqual(BenchSalesProfile.objects.count(), 3)

    def test_files_and_certificates_cannot_cross(self):
        from django.core.files.uploadedfile import SimpleUploadedFile
        from api.models import BenchSalesCertificate
        p_us, p_in = self.prof(self.us, 'P US'), self.prof(self.ind, 'P IN')
        cert = BenchSalesCertificate.objects.create(profile_id=p_in, file_name='c.pdf', file_mime='application/pdf', file_data=PDF)
        for who, mine, theirs in ((self.us, p_us, p_in), (self.ind, p_in, p_us)):
            self.assertEqual(who.get(f'{self.base}/{mine}/file/resume').status_code, 200)
            self.assertEqual(who.get(f'{self.base}/{theirs}/file/resume').status_code, 404)
            self.assertIn(who.delete(f'{self.base}/{theirs}/file/resume').status_code, (403, 404))
            up = SimpleUploadedFile('x.pdf', b'%PDF-1.4 x', content_type='application/pdf')
            self.assertEqual(who.post(f'{self.base}/{theirs}/upload', {'field': 'resume', 'file': up}, format='multipart').status_code, 404)
        # India profile's certificate: US cannot read or delete it; India can
        self.assertEqual(self.us.get(f'{self.base}/{p_in}/certificates/{cert.pk}/file').status_code, 404)
        self.assertIn(self.us.delete(f'{self.base}/{p_in}/certificates/{cert.pk}').status_code, (403, 404))
        self.assertTrue(BenchSalesCertificate.objects.filter(pk=cert.pk).exists())
        self.assertEqual(self.ind.get(f'{self.base}/{p_in}/certificates/{cert.pk}/file').status_code, 200)
        # India profile's resume still intact after the failed attempts
        self.assertTrue(BenchSalesProfile.objects.get(pk=p_in).resume_has_file)

    def test_passport_reveal_scope(self):
        p_us, p_in = self.prof(self.us, 'P US'), self.prof(self.ind, 'P IN')
        class R:  # minimal request stand-in
            def __init__(self, email): self.META = {'HTTP_X_USER_EMAIL': email}; self.data = {}
        qs = BenchSalesProfile.objects.filter(pk__in=[p_us, p_in])
        self.assertEqual({o.pk for o in regions.scope(qs, R(US))}, {p_us})
        self.assertEqual({o.pk for o in regions.scope(qs, R(IN))}, {p_in})
        self.assertEqual({o.pk for o in regions.scope(qs, R(ADMIN))}, {p_us, p_in})
        # and the real endpoint must not answer for the other region
        for who, theirs in ((self.us, p_in), (self.ind, p_us)):
            r = who.post(f'/api/sensitive/bench-sales/{theirs}/reveal', {'field': 'passport_no'}, format='json')
            self.assertNotEqual(r.status_code, 200, r.content)

    def test_priority_location_validation(self):
        p = self.prof(self.us, 'P', location='Remote, Texas', priority='High')
        row = self.us.get(f'{self.base}/{p}').json()
        self.assertEqual((row['priority'], row['location']), ('High', 'Remote, Texas'))
        d = self.prof(self.us, 'Default')
        self.assertEqual(self.us.get(f'{self.base}/{d}').json()['priority'], 'Medium')
        bad = self.us.post(self.base, {'name': 'X', 'priority': 'Urgent'}, format='json')
        self.assertEqual(bad.status_code, 400, bad.content)
        ok = self.us.patch(f'{self.base}/{p}', {'priority': 'low'}, format='json')
        self.assertEqual(ok.status_code, 200, ok.content)
        self.assertEqual(self.us.get(f'{self.base}/{p}').json()['priority'], 'Low')


class Backfill(RegionBase):
    def test_backfill_assigns_by_creator_and_location(self):
        mig = importlib.import_module('api.migrations.0114_region_isolation')
        a = BenchSalesProfile.objects.create(name='a', created_by=US)
        b = BenchSalesProfile.objects.create(name='b', created_by=IN.upper())   # case-insensitive
        c = BenchSalesProfile.objects.create(name='c', created_by=ADMIN)
        d = BenchSalesProfile.objects.create(name='d', created_by='')
        s1 = BenchSubmission.objects.create(name='s1', created_by=US)
        s2 = BenchSubmission.objects.create(name='s2', created_by=IN)
        s3 = BenchSubmission.objects.create(name='s3', created_by='ghost@x.com')
        j = {k: JobPost.objects.create(title=k, dept='d', location=loc, code=k) for k, loc in (
            ('us1', 'Texas'), ('us2', 'Remote, New York'), ('in1', 'Hyderabad'), ('in2', 'Remote — India'),
            ('none1', 'Remote'), ('none2', ''), ('none3', 'London'))}
        mig.backfill(django_apps, None)
        reg = lambda m: m.objects.get(pk=m.pk if False else None)  # noqa
        self.assertEqual([BenchSalesProfile.objects.get(pk=o.pk).region for o in (a, b, c, d)], ['usa', 'india', '', ''])
        self.assertEqual([BenchSubmission.objects.get(pk=o.pk).region for o in (s1, s2, s3)], ['usa', 'india', ''])
        self.assertEqual({k: JobPost.objects.get(pk=o.pk).region for k, o in j.items()},
                         {'us1': 'usa', 'us2': 'usa', 'in1': 'india', 'in2': 'india', 'none1': '', 'none2': '', 'none3': ''})
        # idempotent: a second run changes nothing
        mig.backfill(django_apps, None)
        self.assertEqual(JobPost.objects.get(pk=j['us1'].pk).region, 'usa')
        # unattributed rows are invisible to both recruiters, visible to admin
        for who in (self.us, self.ind):
            self.assertNotIn(j['none1'].pk, self.ids(who, '/api/jobs'))
        self.assertIn(j['none1'].pk, self.ids(self.admin, '/api/jobs'))


class LocationPickerOptions(TestCase):
    def test_us_list_is_52(self):
        mig = importlib.import_module('api.migrations.0114_region_isolation')
        self.assertEqual(len(mig.US), 52)
        self.assertIn('district of columbia', mig.US)
        self.assertIn('puerto rico', mig.US)


# ---------------------------------------------------------------------------
# Identity: a signed token must beat a spoofed X-User-Email header.
# ---------------------------------------------------------------------------
import jwt as _jwt
from datetime import datetime, timedelta
from django.conf import settings as _settings
from django.test import override_settings


def _token(email, minutes=60, key=None):
    return _jwt.encode({'email': email, 'exp': datetime.utcnow() + timedelta(minutes=minutes)},
                       key or _settings.SECRET_KEY, algorithm='HS256')


class TokenIdentity(RegionBase):
    def mk(self, token=None, header=None):
        c = APIClient()
        if token: c.defaults['HTTP_AUTHORIZATION'] = 'Bearer ' + token
        if header: c.defaults['HTTP_X_USER_EMAIL'] = header
        return c

    def seed(self):
        self.us_job = self.job(self.us, 'US job', 'Texas')
        self.in_job = self.job(self.ind, 'IN job', 'Hyderabad')

    def titles(self, c):
        return {j['title'] for j in c.get('/api/jobs').json()}

    def test_token_wins_over_spoofed_header(self):
        self.seed()
        # US token, header pretends to be the India recruiter -> still US.
        c = self.mk(token=_token(US), header=IN)
        self.assertEqual(self.titles(c), {'US job'})
        # India token, header pretends to be the admin -> still India only.
        c = self.mk(token=_token(IN), header=ADMIN)
        self.assertEqual(self.titles(c), {'IN job'})

    def test_header_alone_still_works_during_rollout(self):
        self.seed()
        self.assertEqual(self.titles(self.mk(header=US)), {'US job'})

    def test_forged_or_expired_token_is_ignored(self):
        self.seed()
        # Forged (wrong key): falls back to the header identity, not the token's.
        self.assertEqual(self.titles(self.mk(token=_token(ADMIN, key='wrong'), header=US)), {'US job'})
        # Expired token: same.
        self.assertEqual(self.titles(self.mk(token=_token(ADMIN, minutes=-5), header=US)), {'US job'})

    def test_require_token_switch_ignores_headers(self):
        self.seed()
        with override_settings(HRMS_REQUIRE_TOKEN=True):
            perms_mod._CACHE.clear()
            # Header only -> anonymous -> no access to recruitment data.
            r = self.mk(header=ADMIN).get('/api/jobs')
            self.assertIn(r.status_code, (401, 403), r.content)
            # Valid token -> works, and is scoped to its own region.
            self.assertEqual(self.titles(self.mk(token=_token(US), header=ADMIN)), {'US job'})

    def test_every_header_reader_follows_the_token(self):
        from api.permissions import header_email
        class R:  # minimal request double
            def __init__(self, meta): self.META = meta; self.data = {}
        self.assertEqual(header_email(R({'HTTP_AUTHORIZATION': 'Bearer ' + _token(US), 'HTTP_X_USER_EMAIL': IN})), US)
        self.assertEqual(header_email(R({'HTTP_X_ACTOR_EMAIL': IN})), IN)
        with override_settings(HRMS_REQUIRE_TOKEN=True):
            self.assertEqual(header_email(R({'HTTP_X_ACTOR_EMAIL': IN})), '')


# ---------------------------------------------------------------------------
# Job Applications (hrms_plus.careers) inherit the region of their job.
# ---------------------------------------------------------------------------
class JobApplications(RegionBase):
    def setUp(self):
        super().setUp()
        from hrms_plus.models import JobApplication
        self.us_job = self.job(self.us, 'US job', 'Texas')
        self.in_job = self.job(self.ind, 'IN job', 'Hyderabad')
        self.admin_job = self.job(self.admin, 'Admin job', 'Texas')   # region '' -> admin only
        mk = lambda job, n: JobApplication.objects.create(job_id=job, full_name=n, email=n.lower() + '@x.com',
                                                          resume_data=PDF, resume_name='r.pdf', resume_mime='application/pdf')
        self.a_us, self.a_in, self.a_ad = mk(self.us_job, 'UsApplicant'), mk(self.in_job, 'InApplicant'), mk(self.admin_job, 'AdApplicant')

    def names(self, c):
        r = c.get('/api/recruit/applications')
        self.assertEqual(r.status_code, 200, r.content)
        return {i['fullName'] for i in r.json()['items']}

    def test_lists_are_separated(self):
        self.assertEqual(self.names(self.us), {'UsApplicant'})
        self.assertEqual(self.names(self.ind), {'InApplicant'})
        self.assertEqual(self.names(self.admin), {'UsApplicant', 'InApplicant', 'AdApplicant'})
        self.assertEqual(self.names(self.hr), {'UsApplicant', 'InApplicant', 'AdApplicant'})

    def test_status_counts_do_not_leak(self):
        r = self.us.get('/api/recruit/applications').json()
        self.assertEqual(sum(r['counts'].values()), 1)
        self.assertEqual(r['total'], 1)

    def test_detail_resume_score_and_edit_by_id(self):
        for c, other in ((self.us, self.a_in), (self.ind, self.a_us), (self.us, self.a_ad)):
            self.assertEqual(c.get(f'/api/recruit/applications/{other.id}').status_code, 404)
            self.assertEqual(c.get(f'/api/recruit/applications/{other.id}/resume').status_code, 404)
            self.assertEqual(c.post(f'/api/recruit/applications/{other.id}/score', {}, format='json').status_code, 404)
            self.assertEqual(c.patch(f'/api/recruit/applications/{other.id}', {'status': 'screening'}, format='json').status_code, 404)
        # own region works
        self.assertEqual(self.us.get(f'/api/recruit/applications/{self.a_us.id}').status_code, 200)
        self.assertEqual(self.us.get(f'/api/recruit/applications/{self.a_us.id}/resume').status_code, 200)
        self.assertEqual(self.admin.get(f'/api/recruit/applications/{self.a_in.id}').status_code, 200)

    def test_filter_by_other_regions_job_returns_nothing(self):
        r = self.us.get(f'/api/recruit/applications?job={self.in_job}').json()
        self.assertEqual(r['items'], [])

    def test_meta_job_picker(self):
        titles = lambda c: {j['title'] for j in c.get('/api/recruit/applications/meta').json()['jobs']}
        self.assertEqual(titles(self.us), {'US job'})
        self.assertEqual(titles(self.ind), {'IN job'})
        self.assertEqual(titles(self.admin), {'US job', 'IN job', 'Admin job'})

    def test_new_application_notifications_stay_in_region(self):
        from hrms_plus.careers import _recruiter_emails
        self.assertIn(US, _recruiter_emails(region='usa'))
        self.assertNotIn(IN, _recruiter_emails(region='usa'))
        self.assertIn(IN, _recruiter_emails(region='india'))
        self.assertNotIn(US, _recruiter_emails(region='india'))
        # admin-only job (region '') notifies no regional recruiter
        em = _recruiter_emails(region='')
        self.assertNotIn(US, em); self.assertNotIn(IN, em); self.assertIn(ADMIN, em)


# ---------------------------------------------------------------------------
# Resume Scoring
# ---------------------------------------------------------------------------
class ResumeScoring(RegionBase):
    def make(self, c, name, text='Python developer with ten years of experience building APIs', **kw):
        body = dict(name=name, initials='XX', role='Engineer', score=90, technical=90, experience=90, domain=90,
                    resumeText=text, fileName=name + '.pdf', fileMime='application/pdf', fileData=PDF, **kw)
        r = c.post('/api/resume-scores', body, format='json')
        self.assertIn(r.status_code, (200, 201), r.content)
        return r.json()['id']

    def names(self, c):
        r = c.get('/api/resume-scores')
        self.assertEqual(r.status_code, 200, r.content)
        return {x['name'] for x in r.json()}

    def test_lists_and_ids_are_separated(self):
        a = self.make(self.us, 'UsResume', text='unique us resume text number one for testing')
        b = self.make(self.ind, 'InResume', text='unique india resume text number two for testing')
        self.assertEqual(self.names(self.us), {'UsResume'})
        self.assertEqual(self.names(self.ind), {'InResume'})
        self.assertEqual(self.names(self.admin), {'UsResume', 'InResume'})
        for c, other in ((self.us, b), (self.ind, a)):
            self.assertEqual(c.get(f'/api/resume-scores/{other}').status_code, 404)
            self.assertEqual(c.get(f'/api/resume-scores/{other}/file').status_code, 404)
            self.assertEqual(c.patch(f'/api/resume-scores/{other}', {'name': 'hacked'}, format='json').status_code, 404)
            self.assertEqual(c.delete(f'/api/resume-scores/{other}').status_code, 404)
        self.assertEqual(self.names(self.admin), {'UsResume', 'InResume'})   # nothing was changed or deleted

    def test_same_resume_in_two_regions_does_not_merge(self):
        text = 'identical resume content that both teams happen to receive from a vendor'
        a = self.make(self.us, 'Shared US', text=text)
        b = self.make(self.ind, 'Shared IN', text=text)
        self.assertNotEqual(a, b)                     # two rows, not one overwritten row
        self.assertEqual(self.names(self.us), {'Shared US'})
        self.assertEqual(self.names(self.ind), {'Shared IN'})
        # re-scoring inside one region still dedupes
        self.assertEqual(self.make(self.us, 'Shared US', text=text), a)

    def test_kpi_summary_and_recruit_summary_do_not_leak(self):
        self.make(self.us, 'UsResume', text='unique us resume text number one for testing')
        self.make(self.ind, 'InResume', text='unique india resume text number two for testing')
        r = self.us.get('/api/recruit/summary')
        self.assertEqual(r.status_code, 200, r.content)
        self.assertNotIn('InResume', r.content.decode())
        self.assertIn('UsResume', r.content.decode())

    def test_backfill_from_job_code(self):
        from django.db import connection
        from django.db.migrations.executor import MigrationExecutor
        job = self.job(self.us, 'US job', 'Texas')
        code = JobPost.objects.get(pk=job).code
        rs = self.make(self.admin, 'Old', text='an older unattributed resume for the migration backfill test', jobCode=code)
        from api.models import ResumeScore
        ResumeScore.objects.filter(pk=rs).update(region='')
        mod = importlib.import_module('api.migrations.0116_resumescore_region')
        mod.backfill(django_apps, None)
        self.assertEqual(ResumeScore.objects.get(pk=rs).region, 'usa')


# ---------------------------------------------------------------------------
# Onboarding candidates
# ---------------------------------------------------------------------------
class Onboarding(RegionBase):
    def cand(self, c, first, email):
        r = c.post('/api/onboarding/candidates', {'firstName': first, 'email': email}, format='json')
        self.assertEqual(r.status_code, 201, r.content)
        return r.json()['id']

    def names(self, c):
        r = c.get('/api/onboarding/candidates')
        self.assertEqual(r.status_code, 200, r.content)
        return {i['firstName'] for i in r.json()['items']}

    def setUp(self):
        super().setUp()
        self.cu = self.cand(self.us, 'UsCand', 'uscand@x.com')
        self.ci = self.cand(self.ind, 'InCand', 'incand@x.com')
        self.ca = self.cand(self.admin, 'AdCand', 'adcand@x.com')   # admin-created -> admin only

    def test_list_separated(self):
        self.assertEqual(self.names(self.us), {'UsCand'})
        self.assertEqual(self.names(self.ind), {'InCand'})
        self.assertEqual(self.names(self.admin), {'UsCand', 'InCand', 'AdCand'})
        self.assertEqual(self.names(self.hr), {'UsCand', 'InCand', 'AdCand'})

    def test_every_per_candidate_endpoint_hides_other_region(self):
        sub = ['', '/timeline', '/work-authorization', '/documents', '/verify', '/approve', '/assets',
               '/payroll', '/submissions']
        for c, other in ((self.us, self.ci), (self.ind, self.cu), (self.us, self.ca), (self.ind, self.ca)):
            for s in sub:
                r = c.get(f'/api/onboarding/candidates/{other}{s}')
                # 403 = the role has no access to that sub-page at all; either way nothing is shown.
                self.assertIn(r.status_code, (403, 404), f'{s} -> {r.status_code}')
                for nm in (b'UsCand', b'InCand', b'AdCand'):
                    self.assertNotIn(nm, r.content, s)
            self.assertEqual(c.put(f'/api/onboarding/candidates/{other}', {'firstName': 'x'}, format='json').status_code, 404)
            self.assertEqual(c.post(f'/api/onboarding/candidates/{other}/send-portal-link', {}, format='json').status_code, 404)
            self.assertEqual(c.post(f'/api/onboarding/candidates/{other}/activate', {}, format='json').status_code, 404)
        self.assertEqual(self.us.get(f'/api/onboarding/candidates/{self.cu}').status_code, 200)
        self.assertEqual(self.admin.get(f'/api/onboarding/candidates/{self.ci}').status_code, 200)

    def test_dashboard_alerts_and_stage_lists(self):
        d = self.us.get('/api/onboarding/dashboard').json()
        self.assertEqual(d['cards']['totalCandidates'], 1)
        self.assertEqual({c['firstName'] for c in d['recent']['candidates']}, {'UsCand'})
        self.assertEqual(self.admin.get('/api/onboarding/dashboard').json()['cards']['totalCandidates'], 3)
        for url in ('work-authorizations', 'documents', 'verifications', 'asset-allocations', 'payroll'):
            body = self.us.get(f'/api/onboarding/{url}').content.decode()
            self.assertNotIn('InCand', body, url)
            self.assertNotIn('AdCand', body, url)
        self.assertNotIn('InCand', self.us.get('/api/onboarding/alerts').content.decode())

    def test_careers_hire_inherits_job_region(self):
        from hrms_plus.models import JobApplication
        job = self.job(self.us, 'US job', 'Texas')
        app = JobApplication.objects.create(job_id=job, full_name='Hire Me', email='hire@x.com', status='hired')
        r = self.us.post(f'/api/recruit/applications/{app.id}/onboard', {}, format='json')
        self.assertEqual(r.status_code, 201, r.content)
        self.assertIn('Hire', {i['firstName'] for i in self.us.get('/api/onboarding/candidates').json()['items']})
        self.assertNotIn('Hire', self.names(self.ind))

    def test_backfill(self):
        from api.models import OnboardingCandidate
        OnboardingCandidate.objects.filter(pk__in=[self.cu, self.ci, self.ca]).update(region='')
        OnboardingCandidate.objects.filter(pk=self.cu).update(created_by=US)
        OnboardingCandidate.objects.filter(pk=self.ci).update(created_by='', recruiter='India Recruiter (Test)')
        mod = importlib.import_module('api.migrations.0117_onboardingcandidate_region')
        mod.backfill(django_apps, None)
        g = lambda pk: OnboardingCandidate.objects.get(pk=pk).region
        self.assertEqual(g(self.cu), 'usa'); self.assertEqual(g(self.ci), 'india'); self.assertEqual(g(self.ca), '')


# ---------------------------------------------------------------------------
# Interviews + recordings + KPI
# ---------------------------------------------------------------------------
class Interviews(RegionBase):
    def sched(self, c, name, email):
        r = c.post('/api/interviews', dict(name=name, email=email, role='Engineer', interviewDate='2030-01-01', time='10:00 AM'),
                   format='json')
        self.assertEqual(r.status_code, 201, r.content)
        return r.json()

    def setUp(self):
        super().setUp()
        self.iu = self.sched(self.us, 'UsIntv', 'usintv@x.com')
        self.ii = self.sched(self.ind, 'InIntv', 'inintv@x.com')
        self.ia = self.sched(self.admin, 'AdIntv', 'adintv@x.com')

    def names(self, c):
        r = c.get('/api/interviews'); self.assertEqual(r.status_code, 200, r.content)
        return {i['name'] for i in r.json()}

    def test_list_separated(self):
        self.assertEqual(self.names(self.us), {'UsIntv'})
        self.assertEqual(self.names(self.ind), {'InIntv'})
        self.assertEqual(self.names(self.admin), {'UsIntv', 'InIntv', 'AdIntv'})

    def test_by_id_actions_blocked_across_regions(self):
        for c, other in ((self.us, self.ii), (self.ind, self.iu), (self.us, self.ia)):
            i = other['id']
            self.assertEqual(c.patch(f'/api/interviews/{i}', {'status': 'x'}, format='json').status_code, 404)
            self.assertEqual(c.post(f'/api/interviews/{i}/note', {'notes': 'x'}, format='json').status_code, 404)
            self.assertEqual(c.post(f'/api/interviews/{i}/regenerate-link', {}, format='json').status_code, 404)
            self.assertEqual(c.post(f'/api/interviews/{i}/resend-invitation', {}, format='json').status_code, 404)
            self.assertEqual(c.post('/api/interviews/send-followup', {'interviewId': i, 'outcome': 'Selected'}, format='json').status_code, 404)
            r = c.post('/api/interviews/bulk/send-emails', {'interviewIds': [i]}, format='json')
            self.assertEqual(r.status_code, 404, r.content)
        # own region still works
        self.assertEqual(self.us.post(f"/api/interviews/{self.iu['id']}/note", {'notes': 'ok'}, format='json').status_code, 200)

    def test_candidate_token_links_stay_public(self):
        # The candidate is not signed in: their token link must still resolve, and
        # the recruiter token of the SAME interview must too (it is the token, not
        # the caller, that proves access).
        for row in (self.iu, self.ii):
            r = APIClient().post('/api/interviews/verify-token', {'token': row['candidateToken']}, format='json')
            self.assertEqual(r.status_code, 200, r.content)
            self.assertTrue(r.json().get('valid'), r.content)

    def test_recordings_inherit_interview_region(self):
        def rec(c, name, email):
            r = c.post('/api/interview-recordings', {'candidateName': name, 'candidateEmail': email, 'role': 'Engineer'}, format='json')
            self.assertEqual(r.status_code, 201, r.content); return r.json()['id']
        anon = APIClient()                     # the candidate is not signed in
        ru = rec(anon, 'UsRec', 'usintv@x.com')
        ri = rec(anon, 'InRec', 'inintv@x.com')
        nm = lambda c: {x['candidateName'] for x in c.get('/api/interview-recordings').json()}
        self.assertEqual(nm(self.us), {'UsRec'})
        self.assertEqual(nm(self.ind), {'InRec'})
        self.assertEqual(nm(self.admin), {'UsRec', 'InRec'})
        self.assertEqual(self.us.get(f'/api/interview-recordings/{ri}').status_code, 404)
        self.assertEqual(self.ind.get(f'/api/interview-recordings/{ru}').status_code, 404)
        self.assertEqual(self.us.delete(f'/api/interview-recordings/{ri}').status_code in (403, 404), True)
        self.assertEqual(self.us.post(f'/api/interview-recordings/{ri}/transcribe', {}, format='json').status_code, 404)
        self.assertEqual(self.us.get(f'/api/interview-recordings/{ru}').status_code, 200)

    def test_kpis_and_summary_do_not_leak(self):
        for c, other in ((self.us, 'InIntv'), (self.ind, 'UsIntv')):
            for url in ('/api/recruit/summary', '/api/recruitment/kpis?range=all', '/api/recruitment/kpis?range=all&scope=all'):
                r = c.get(url); self.assertIn(r.status_code, (200, 403), (url, r.content[:200]))   # 403 = org-wide KPIs need extra permission
                self.assertNotIn(other, r.content.decode(), url)
                self.assertNotIn('AdIntv', r.content.decode(), url)
        # admin sees everyone's interviewers in the KPI filter
        body = self.admin.get('/api/recruitment/kpis?range=all').content.decode()
        self.assertIn('US Recruiter (Test)', body); self.assertIn('India Recruiter (Test)', body)
        body = self.us.get('/api/recruitment/kpis?range=all').content.decode()
        self.assertNotIn('India Recruiter (Test)', body)

    def test_backfill(self):
        from api.models import InterviewLink, InterviewRecording
        InterviewLink.objects.update(region='')
        rid = InterviewRecording.objects.create(candidate_name='R', candidate_email='usintv@x.com').pk
        mod = importlib.import_module('api.migrations.0118_interview_region')
        mod.backfill(django_apps, None)
        g = lambda i: InterviewLink.objects.get(pk=i).region
        self.assertEqual((g(self.iu['id']), g(self.ii['id']), g(self.ia['id'])), ('usa', 'india', ''))
        self.assertEqual(InterviewRecording.objects.get(pk=rid).region, 'usa')


# ---------------------------------------------------------------------------
# Local development: encrypted identifiers work without a hand-set key.
# ---------------------------------------------------------------------------
import os, tempfile
from unittest import mock


class DevSecretsKey(RegionBase):
    def save_profile(self, key_env):
        env = {k: v for k, v in os.environ.items() if k not in ('HRMS_SECRETS_KEY', 'HRMS_SECRETS_FILE', 'HRMS_SECRETS_AUTOGEN')}
        env.update(key_env)
        with mock.patch.dict(os.environ, env, clear=True):
            return self.us.post('/api/recruit/bench-sales', dict(
                name='Dev Person', passportNo='ZX1234567', resumeFileName='r.pdf',
                resumeFileMime='application/pdf', resumeFileData=PDF), format='json')

    def test_creates_key_file_and_stays_encrypted(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'secrets.key')
            with override_settings(DEBUG=True):
                r = self.save_profile({'HRMS_SECRETS_FILE': path})
            self.assertEqual(r.status_code, 201, r.content)
            self.assertTrue(os.path.exists(path))
            self.assertEqual(oct(os.stat(path).st_mode & 0o777), '0o600')
            from django.db import connection
            with connection.cursor() as c:
                c.execute('SELECT passport_no FROM bench_sales_profiles')
                self.assertTrue(c.fetchone()[0].startswith('enc1:'))   # never plain text

    def test_blank_passport_saves_without_any_key(self):
        # Recruiter (India): Passport No is optional, so a profile with none must save
        # even when no encryption key exists (and in production mode).
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'secrets.key')
            env = {k: v for k, v in os.environ.items() if k not in ('HRMS_SECRETS_KEY', 'HRMS_SECRETS_FILE', 'HRMS_SECRETS_AUTOGEN')}
            env['HRMS_SECRETS_FILE'] = path
            with mock.patch.dict(os.environ, env, clear=True), override_settings(DEBUG=False):
                r = self.us.post('/api/recruit/bench-sales', dict(
                    name='No Passport', passportNo='', resumeFileName='r.pdf',
                    resumeFileMime='application/pdf', resumeFileData=PDF), format='json')
            self.assertEqual(r.status_code, 201, r.content)
            self.assertFalse(os.path.exists(path))

    def test_production_mode_does_not_create_a_key(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'secrets.key')
            with override_settings(DEBUG=False):
                r = self.save_profile({'HRMS_SECRETS_FILE': path})
            self.assertEqual(r.status_code, 503, r.content)
            self.assertFalse(os.path.exists(path))

    def test_production_with_existing_key_is_unchanged(self):
        from cryptography.fernet import Fernet
        key = Fernet.generate_key().decode()
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'secrets.key')
            with override_settings(DEBUG=False):
                r = self.save_profile({'HRMS_SECRETS_KEY': key, 'HRMS_SECRETS_FILE': path})
            self.assertEqual(r.status_code, 201, r.content)
            self.assertFalse(os.path.exists(path))      # configured key used, nothing created

    def test_second_save_reuses_the_same_key_and_can_be_read_back(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'secrets.key')
            with override_settings(DEBUG=True):
                self.assertEqual(self.save_profile({'HRMS_SECRETS_FILE': path}).status_code, 201)
            key1 = open(path).read()
            with override_settings(DEBUG=True):
                r = self.save_profile({'HRMS_SECRETS_FILE': path})
            self.assertEqual(open(path).read(), key1)         # not regenerated
            env = {k: v for k, v in os.environ.items() if k != 'HRMS_SECRETS_KEY'}; env['HRMS_SECRETS_FILE'] = path
            with mock.patch.dict(os.environ, env, clear=True):
                from api.models import BenchSalesProfile
                self.assertEqual(BenchSalesProfile.objects.first().passport_no, 'ZX1234567')

    def test_autogen_switch_off_refuses(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'secrets.key')
            with override_settings(DEBUG=True):
                r = self.save_profile({'HRMS_SECRETS_FILE': path, 'HRMS_SECRETS_AUTOGEN': '0'})
            self.assertEqual(r.status_code, 503, r.content)
            self.assertFalse(os.path.exists(path))


# ── Region column + filter for admin / HR ────────────────────────────────────
class RegionColumnAndFilter(RegionBase):
    URLS = {'prof': '/api/recruit/bench-sales', 'sub': '/api/recruit/bench-submissions', 'job': '/api/jobs'}

    def build(self):
        out = {}
        for tag, c in (('usa', self.us), ('india', self.ind), ('', self.admin)):
            out[tag] = dict(prof=self.prof(c, f'p {tag}'), sub=self.sub(c, f's {tag}'), job=self.job(c, f'j {tag}'))
        return out

    def rows(self, c, url):
        r = c.get(url)
        self.assertEqual(r.status_code, 200, r.content)
        return r.json()

    def test_admin_and_hr_get_the_region_of_every_row(self):
        d = self.build()
        for k, url in self.URLS.items():
            for who in (self.admin, self.hr):
                got = {row['id']: row.get('region') for row in self.rows(who, url)}
                self.assertEqual(got, {d['usa'][k]: 'usa', d['india'][k]: 'india', d[''][k]: ''}, (k, got))

    def test_admin_filter_by_region(self):
        d = self.build()
        for k, url in self.URLS.items():
            for who in (self.admin, self.hr):
                ids = lambda q: {row['id'] for row in self.rows(who, url + q)}
                self.assertEqual(ids('?region=usa'), {d['usa'][k]})
                self.assertEqual(ids('?region=india'), {d['india'][k]})
                self.assertEqual(ids('?region=none'), {d[''][k]})
                self.assertEqual(ids('?region=all'), {d['usa'][k], d['india'][k], d[''][k]})
                self.assertEqual(ids(''), {d['usa'][k], d['india'][k], d[''][k]})

    def test_recruiters_never_get_the_field_and_cannot_use_the_filter(self):
        d = self.build()
        for k, url in self.URLS.items():
            for who, mine in ((self.us, d['usa'][k]), (self.ind, d['india'][k])):
                for q in ('', '?region=usa', '?region=india', '?region=none', '?region=all'):
                    rows = self.rows(who, url + q)
                    self.assertEqual({r['id'] for r in rows}, {mine}, (k, q))
                    self.assertTrue(all('region' not in r for r in rows), (k, q))
