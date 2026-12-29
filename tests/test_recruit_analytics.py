"""Recruitment funnel analytics, source effectiveness, PII retention and the
norm backfill (hrms_plus/analytics.py, retention.py, management commands).

Run:  python manage.py test tests.test_recruit_analytics --settings=scratch_settings --noinput
"""
import io
from datetime import timedelta

from django.core.management import call_command
from django.db import connection
from django.test import Client, TestCase
from django.test.utils import CaptureQueriesContext

from api.models import AppUser, JobPost, Permission, PayrollAuditLog, ResumeScore, Role, RolePermission
from api.timeutil import local_now
from hrms_plus import ats, retention
from hrms_plus.models import ApplicationNote, JobApplication


def as_user(email):
    return Client(HTTP_X_USER_EMAIL=email)


class Base(TestCase):
    def setUp(self):
        p_view, _ = Permission.objects.get_or_create(code='recruitment.view', defaults={'name': 'View recruitment'})
        for name in ('Recruit Viewer', 'Recruiter (USA)', 'Recruiter (India)'):
            role, _ = Role.objects.get_or_create(name=name)
            RolePermission.objects.get_or_create(role=role, permission=p_view)
        emp, _ = Role.objects.get_or_create(name='Careers Employee')
        roles = {n: Role.objects.get(name=n) for n in ('Recruit Viewer', 'Recruiter (USA)', 'Recruiter (India)', 'Careers Employee')}
        AppUser.objects.create(email='viewer@co.com', full_name='Viewer', role_ref=roles['Recruit Viewer'], status='active')
        AppUser.objects.create(email='us@co.com', full_name='US', role_ref=roles['Recruiter (USA)'], status='active')
        AppUser.objects.create(email='in@co.com', full_name='IN', role_ref=roles['Recruiter (India)'], status='active')
        AppUser.objects.create(email='emp@co.com', full_name='Emp', role_ref=emp, status='active')
        self.now = local_now()
        self.job = JobPost.objects.create(title='Backend Engineer', status='Active', region='')
        self.usa_job = JobPost.objects.create(title='USA Role', status='Active', region='usa')
        self.india_job = JobPost.objects.create(title='India Role', status='Active', region='india')

    def app(self, status='new', job=None, source='careers', name='Cand', days_old=1, updated_days_old=None,
            **extra):
        a = JobApplication.objects.create(job=job or self.job, full_name=name, email=f'{name.lower()}@x.com',
                                          status=status, source=source, **extra)
        created = self.now - timedelta(days=days_old)
        updated = self.now - timedelta(days=updated_days_old if updated_days_old is not None else days_old)
        JobApplication.objects.filter(pk=a.pk).update(created_at=created, updated_at=updated)
        return JobApplication.objects.get(pk=a.pk)

    def log(self, app, frm, to, days_ago=0):
        row = PayrollAuditLog.objects.create(action='careers.status', entity_type='job_application',
                                             entity_id=str(app.id), actor_email='viewer@co.com',
                                             changes={'from': frm, 'to': to})
        PayrollAuditLog.objects.filter(pk=row.pk).update(created_at=self.now - timedelta(days=days_ago))

    def funnel(self, client=None, query=''):
        r = (client or as_user('viewer@co.com')).get('/api/recruit/analytics/funnel' + query)
        self.assertEqual(r.status_code, 200, r.content)
        return r.json()


class FunnelStageAndAccessTests(Base):
    def test_stage_counts(self):
        for st in ('new', 'new', 'screening', 'interview', 'offer', 'hired', 'rejected', 'withdrawn'):
            self.app(status=st)
        d = self.funnel()
        self.assertEqual(list(d['stages'].keys()),
                         ['new', 'screening', 'interview', 'offer', 'hired', 'rejected', 'withdrawn'])
        self.assertEqual(d['stages'], {'new': 2, 'screening': 1, 'interview': 1, 'offer': 1, 'hired': 1,
                                       'rejected': 1, 'withdrawn': 1})
        self.assertEqual(d['total'], 8)
        self.assertIn('generatedAt', d)

    def test_permission_and_auth(self):
        self.assertEqual(Client().get('/api/recruit/analytics/funnel').status_code, 401)
        r = as_user('emp@co.com').get('/api/recruit/analytics/funnel')
        self.assertEqual(r.status_code, 403)
        self.assertEqual(as_user('viewer@co.com').get('/api/recruit/analytics/funnel').status_code, 200)

    def test_job_and_date_filters(self):
        self.app(status='new', job=self.usa_job)
        self.app(status='new', job=self.india_job)
        self.app(status='new', job=self.india_job, days_old=40)
        self.assertEqual(self.funnel(query=f'?job={self.india_job.id}')['total'], 2)
        recent = (self.now - timedelta(days=5)).date().isoformat()
        self.assertEqual(self.funnel(query=f'?from={recent}')['total'], 2)

    def test_sla_slaDays_is_clamped(self):
        self.assertEqual(self.funnel(query='?slaDays=500')['sla']['days'], 90)
        self.assertEqual(self.funnel(query='?slaDays=0')['sla']['days'], 1)
        self.assertEqual(self.funnel()['sla']['days'], 5)

    def test_query_count_is_constant(self):
        def run():
            with CaptureQueriesContext(connection) as ctx:
                self.funnel()
            return len(ctx.captured_queries)
        self.app(status='new')
        few = run()
        for i in range(12):
            a = self.app(status='screening', name=f'Many{i}', days_old=20)
            self.log(a, 'new', 'screening', days_ago=3)
        self.assertEqual(run(), few)


class ConversionTests(Base):
    def test_snapshot_method_when_no_history(self):
        # furthest stage: A new(0) B screening(1) C interview(2) D offer(3) E hired(4)
        # F rejected and G withdrawn with no history are left out of the base.
        self.app(status='new', name='A')
        self.app(status='screening', name='B')
        self.app(status='interview', name='C')
        self.app(status='offer', name='D')
        self.app(status='hired', name='E')
        self.app(status='rejected', name='F')
        self.app(status='withdrawn', name='G')
        d = self.funnel()
        self.assertEqual(d['method'], 'snapshot')
        conv = {(c['from'], c['to']): c for c in d['conversion']}
        self.assertEqual(conv[('new', 'screening')]['fromCount'], 5)
        self.assertEqual(conv[('new', 'screening')]['toCount'], 4)
        self.assertEqual(conv[('new', 'screening')]['rate'], 80.0)
        self.assertEqual(conv[('screening', 'interview')]['rate'], 75.0)    # 3 / 4
        self.assertEqual(conv[('interview', 'offer')]['rate'], 66.7)       # 2 / 3
        self.assertEqual(conv[('offer', 'hired')]['rate'], 50.0)           # 1 / 2

    def test_history_method_when_audit_rows_exist(self):
        # X moved new -> screening -> interview, then rejected: it reached interview.
        # Y is still new with no history. Z was rejected with no history: excluded.
        x = self.app(status='rejected', name='X')
        self.log(x, 'new', 'screening', days_ago=5)
        self.log(x, 'screening', 'interview', days_ago=3)
        self.log(x, 'interview', 'rejected', days_ago=1)
        self.app(status='new', name='Y')
        self.app(status='rejected', name='Z')
        d = self.funnel()
        self.assertEqual(d['method'], 'history')
        conv = {(c['from'], c['to']): c for c in d['conversion']}
        self.assertEqual(conv[('new', 'screening')]['fromCount'], 2)
        self.assertEqual(conv[('new', 'screening')]['toCount'], 1)
        self.assertEqual(conv[('new', 'screening')]['rate'], 50.0)
        self.assertEqual(conv[('screening', 'interview')]['rate'], 100.0)
        self.assertEqual(conv[('interview', 'offer')]['toCount'], 0)
        self.assertEqual(conv[('interview', 'offer')]['rate'], 0.0)
        self.assertIsNone(conv[('offer', 'hired')]['rate'])                # empty denominator

    def test_null_rate_when_base_empty(self):
        d = self.funnel()
        self.assertTrue(all(c['rate'] is None for c in d['conversion']))


class SlaTests(Base):
    def test_bottlenecks_only_new_and_screening_older_than_sla(self):
        n1 = self.app(status='new', name='N1', days_old=10)                      # overdue, 10 days
        s1 = self.app(status='screening', name='S1', days_old=8)                 # moved 2 days ago: fine
        self.log(s1, 'new', 'screening', days_ago=2)
        s2 = self.app(status='screening', name='S2', days_old=30, updated_days_old=7)  # no history: updated_at, 7 days
        self.app(status='new', name='N2', days_old=1)                            # fine
        self.app(status='interview', name='I1', days_old=40)                     # not a bottleneck stage
        d = self.funnel()
        sla = d['sla']
        self.assertEqual(sla['days'], 5)
        self.assertEqual(sla['bottlenecks'], 2)
        refs = [i['reference'] for i in sla['items']]
        self.assertEqual(refs, [f'APP-{n1.id:06d}', f'APP-{s2.id:06d}'])     # sorted by days in stage desc
        self.assertEqual(sla['items'][0]['daysInStage'], 10)
        self.assertEqual(sla['items'][1]['daysInStage'], 7)
        self.assertEqual(sla['items'][0]['jobTitle'], 'Backend Engineer')
        self.assertEqual(sla['items'][0]['status'], 'new')
        for item in sla['items']:
            self.assertNotIn('fullName', item)
            self.assertNotIn('email', item)

    def test_items_capped_at_fifty(self):
        for i in range(55):
            self.app(status='new', name=f'Old{i}', days_old=9)
        sla = self.funnel()['sla']
        self.assertEqual(sla['bottlenecks'], 55)
        self.assertEqual(len(sla['items']), 50)


class SourceTests(Base):
    def test_hire_rate_and_interviewed_offered_counts(self):
        self.app(status='hired', source='referral', name='R1')
        self.app(status='offer', source='referral', name='R2')
        self.app(status='rejected', source='referral', name='R3')   # no history: applied, never interviewed
        self.app(status='new', source='careers', name='C1')
        self.app(status='hired', source='careers', name='C2')
        d = self.funnel()
        src = {s['source']: s for s in d['sources']}
        self.assertEqual(list(src)[:4], ['careers', 'widget', 'referral', 'manual'])
        ref = src['referral']
        self.assertEqual((ref['applications'], ref['interviewed'], ref['offered'], ref['hired']), (3, 2, 2, 1))
        self.assertEqual(ref['hireRate'], 33.3)
        car = src['careers']
        self.assertEqual((car['applications'], car['interviewed'], car['offered'], car['hired']), (2, 1, 1, 1))
        self.assertEqual(car['hireRate'], 50.0)
        self.assertEqual(src['widget']['applications'], 0)
        self.assertIsNone(src['widget']['hireRate'])


class RegionScopeTests(Base):
    def setUp(self):
        super().setUp()
        self.app(status='new', job=self.usa_job, name='UsCand')
        self.app(status='hired', job=self.india_job, name='InCand', source='widget')

    def test_regional_recruiters_see_only_their_region(self):
        us = self.funnel(as_user('us@co.com'))
        self.assertEqual(us['total'], 1)
        self.assertEqual(us['stages']['new'], 1)
        self.assertEqual(us['stages']['hired'], 0)
        ind = self.funnel(as_user('in@co.com'))
        self.assertEqual(ind['total'], 1)
        self.assertEqual(ind['stages']['hired'], 1)

    def test_region_cannot_be_reached_by_job_param(self):
        d = self.funnel(as_user('us@co.com'), query=f'?job={self.india_job.id}')
        self.assertEqual(d['total'], 0)

    def test_unrestricted_viewer_sees_both(self):
        self.assertEqual(self.funnel()['total'], 2)


class RetentionTests(Base):
    def setUp(self):
        super().setUp()
        ats.save_settings({'retentionDays': 365})
        self.old_hired = self.app(status='hired', name='OldHired', days_old=400, phone='+91 98765 43210',
                                  linkedin_url='https://linkedin.com/in/oldhired', location='Pune',
                                  cover_letter='Dear team', answers={'q1': 'secret'}, resume_name='cv.pdf',
                                  resume_mime='application/pdf', resume_data='QkFTRTY0', resume_sha256='ab' * 32,
                                  phone_norm='9876543210', linkedin_norm='oldhired', stage_note='call back',
                                  status_token='tok-old')
        self.old_rejected = self.app(status='rejected', name='OldRej', days_old=400, phone='555')
        self.old_withdrawn = self.app(status='withdrawn', name='OldWd', days_old=400)
        self.open_old = self.app(status='interview', name='OpenOld', days_old=400, phone='555')
        self.recent_rejected = self.app(status='rejected', name='Recent', days_old=10, phone='555')
        score = ResumeScore.objects.create(name='Old Person', initials='OP', role='Dev', resume_text='my cv text',
                                           file_data='JVBERi0=', file_mime='application/pdf', content_hash='h1')
        JobApplication.objects.filter(pk=self.old_hired.pk).update(resume_score_id=score.id)
        self.score = score
        self.note = ApplicationNote.objects.create(application=self.old_hired, author_email='us@co.com',
                                                   body='Strong candidate, @viewer', mentions=['viewer@co.com'])
        self.shared = ResumeScore.objects.create(name='Shared Person', initials='SP', role='Dev', resume_text='shared')
        JobApplication.objects.filter(pk=self.old_rejected.pk).update(resume_score_id=self.shared.id)
        JobApplication.objects.filter(pk=self.open_old.pk).update(resume_score_id=self.shared.id)

    def test_dry_run_writes_nothing(self):
        before = JobApplication.objects.count()
        res = retention.purge_expired(dry_run=True)
        self.assertEqual(res['eligible'], 3)            # hired, rejected, withdrawn: old, unpurged
        self.assertEqual(res['purged'], 0)
        self.assertTrue(res['dryRun'])
        self.old_hired.refresh_from_db()
        self.assertEqual(self.old_hired.email, 'oldhired@x.com')
        self.assertIsNone(self.old_hired.pii_purged_at)
        self.assertEqual(JobApplication.objects.count(), before)

    def test_purges_only_terminal_old_rows_and_clears_pii(self):
        before = JobApplication.objects.count()
        res = retention.purge_expired()
        self.assertEqual(res['eligible'], 3)
        self.assertEqual(res['purged'], 3)
        self.assertFalse(res['dryRun'])
        self.assertEqual(JobApplication.objects.count(), before)     # rows kept

        self.old_hired.refresh_from_db()
        self.assertEqual(self.old_hired.status, 'hired')
        self.assertEqual(self.old_hired.job_id, self.job.id)
        self.assertEqual(self.old_hired.full_name, 'Redacted')
        for field in ('email', 'phone', 'location', 'linkedin_url', 'cover_letter', 'resume_name', 'resume_data',
                      'resume_sha256', 'phone_norm', 'linkedin_norm', 'stage_note', 'status_token'):
            self.assertEqual(getattr(self.old_hired, field), '', field)
        self.assertEqual(self.old_hired.answers, {})
        self.assertIsNotNone(self.old_hired.pii_purged_at)

        self.note.refresh_from_db()
        self.assertEqual(self.note.body, '[purged]')
        self.assertEqual(self.note.mentions, [])

        self.score.refresh_from_db()
        self.assertEqual(self.score.name, 'Redacted')
        self.assertIsNone(self.score.resume_text)
        self.assertIsNone(self.score.file_data)

        # open and recent rows untouched
        self.open_old.refresh_from_db()
        self.assertEqual(self.open_old.email, 'openold@x.com')
        self.assertIsNone(self.open_old.pii_purged_at)
        self.recent_rejected.refresh_from_db()
        self.assertEqual(self.recent_rejected.email, 'recent@x.com')
        self.assertIsNone(self.recent_rejected.pii_purged_at)

        # a score still linked to an open application is not cleared
        self.shared.refresh_from_db()
        self.assertEqual(self.shared.name, 'Shared Person')
        self.assertEqual(self.shared.resume_text, 'shared')

    def test_second_run_is_a_no_op(self):
        retention.purge_expired()
        res = retention.purge_expired()
        self.assertEqual((res['eligible'], res['purged']), (0, 0))

    def test_disabled_is_a_no_op(self):
        ats.save_settings({'retentionDays': 0})
        self.assertEqual(retention.purge_expired(), {'skipped': 'retention disabled'})
        self.assertEqual(retention.purge_expired(days=0), {'skipped': 'retention disabled'})
        self.old_hired.refresh_from_db()
        self.assertEqual(self.old_hired.email, 'oldhired@x.com')

    def test_days_override_and_command(self):
        ats.save_settings({'retentionDays': 0})
        out = io.StringIO()
        call_command('purge_application_pii', '--days', '0', stdout=out)
        self.assertIn('retention disabled', out.getvalue())
        out = io.StringIO()
        call_command('purge_application_pii', '--days', '365', '--dry-run', stdout=out)
        self.assertIn('Eligible: 3', out.getvalue())
        self.assertIn('Dry run', out.getvalue())
        self.old_hired.refresh_from_db()
        self.assertEqual(self.old_hired.email, 'oldhired@x.com')
        out = io.StringIO()
        call_command('purge_application_pii', '--days', '365', stdout=out)
        self.assertIn('Purged: 3', out.getvalue())


class BackfillNormsTests(Base):
    def setUp(self):
        super().setUp()
        self.a = self.app(status='new', name='Norm', phone='+91 98765 43210',
                          linkedin_url='https://www.linkedin.com/in/norm-person')
        self.purged = self.app(status='hired', name='Gone', phone='+1 415 555 0100',
                               linkedin_url='https://linkedin.com/in/gone')
        JobApplication.objects.filter(pk=self.purged.pk).update(pii_purged_at=self.now)

    def test_fills_norms_skips_purged_and_is_idempotent(self):
        out = io.StringIO()
        call_command('backfill_application_norms', stdout=out)
        self.a.refresh_from_db()
        self.assertEqual(self.a.phone_norm, ats.norm_phone('+91 98765 43210'))
        self.assertEqual(self.a.linkedin_norm, ats.norm_linkedin('https://www.linkedin.com/in/norm-person'))
        self.assertTrue(self.a.phone_norm and self.a.linkedin_norm)
        self.assertIn('phone_norm filled: 1', out.getvalue())
        self.assertIn('linkedin_norm filled: 1', out.getvalue())
        self.purged.refresh_from_db()
        self.assertEqual(self.purged.phone_norm, '')
        self.assertEqual(self.purged.linkedin_norm, '')

        out = io.StringIO()
        call_command('backfill_application_norms', stdout=out)
        self.assertIn('phone_norm filled: 0', out.getvalue())
        self.assertIn('linkedin_norm filled: 0', out.getvalue())

    def test_dry_run_writes_nothing(self):
        out = io.StringIO()
        call_command('backfill_application_norms', '--dry-run', stdout=out)
        self.assertIn('phone_norm to fill: 1', out.getvalue())
        self.a.refresh_from_db()
        self.assertEqual(self.a.phone_norm, '')
        self.assertEqual(self.a.linkedin_norm, '')


class TimeToHireTests(Base):
    """Report behind the Recruit "Avg Time to Hire" card (recruit_time_to_hire)."""
    URL = '/api/recruit/analytics/time-to-hire'

    def report(self, email='viewer@co.com', query=''):
        r = as_user(email).get(self.URL + query)
        self.assertEqual(r.status_code, 200, r.content)
        return r.json()

    def hire(self, name, applied, hired, job=None):
        a = self.app(status='hired', name=name, job=job, days_old=applied, updated_days_old=0)
        self.log(a, 'offer', 'hired', days_ago=hired)
        return a

    def test_no_hires(self):
        self.app(status='offer')
        d = self.report()
        self.assertEqual((d['hires'], d['avgDays'], d['estimated'], d['jobs']), (0, None, 0, []))

    def test_average_overall_and_per_job(self):
        self.hire('A', applied=30, hired=10)                      # 20 days
        self.hire('B', applied=15, hired=5)                       # 10 days
        self.hire('C', applied=50, hired=10, job=self.usa_job)    # 40 days
        self.app(status='interview', days_old=90)                 # not hired: ignored
        d = self.report()
        self.assertEqual(d['hires'], 3)
        self.assertAlmostEqual(d['avgDays'], 23.3, places=1)
        self.assertEqual([(j['jobTitle'], j['hires'], j['avgDays'], j['minDays'], j['maxDays']) for j in d['jobs']],
                         [('USA Role', 1, 40.0, 40.0, 40.0), ('Backend Engineer', 2, 15.0, 10.0, 20.0)])

    def test_recorded_hire_date_beats_a_later_edit(self):
        self.hire('A', applied=30, hired=25)                      # edited today, hired after 5 days
        d = self.report()
        self.assertEqual((d['avgDays'], d['estimated']), (5.0, 0))

    def test_missing_history_is_estimated(self):
        self.app(status='hired', days_old=12, updated_days_old=2)
        d = self.report()
        self.assertEqual((d['avgDays'], d['estimated']), (10.0, 1))

    def test_region_recruiter_sees_only_their_region(self):
        self.hire('U', applied=10, hired=0, job=self.usa_job)
        self.hire('I', applied=20, hired=0, job=self.india_job)
        self.assertEqual([j['jobTitle'] for j in self.report('us@co.com')['jobs']], ['USA Role'])
        self.assertEqual([j['jobTitle'] for j in self.report('in@co.com')['jobs']], ['India Role'])

    def test_permission(self):
        self.assertEqual(Client().get(self.URL).status_code, 401)
        self.assertEqual(as_user('emp@co.com').get(self.URL).status_code, 403)
