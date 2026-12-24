"""Public careers page, embeddable widget API and the recruiter inbox
(hrms_plus/careers.py, careers_pages.py)."""
import base64
import csv
import io
import json
import time
import zipfile
from datetime import timedelta
from unittest import mock

from django.core.cache import cache
from django.test import Client, TestCase, override_settings

from api.models import (AppUser, CompanyDetail, JobPost, MasterDataSet, OnboardingCandidate, Permission,
                        ResumeBankEntry, Role, RolePermission)
from api.timeutil import local_now
from hrms_plus import careers as C
from hrms_plus.models import JobApplication

PDF = b'%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'
PNG = b'\x89PNG\r\n\x1a\n' + b'\x00' * 40


def b64(raw):
    return base64.b64encode(raw).decode('ascii')


def docx_bytes(word=True):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr('[Content_Types].xml', '<Types/>')
        if word:
            z.writestr('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Python developer with Django '
                                            'experience building APIs</w:t></w:r></w:p></w:body></w:document>')
        else:
            z.writestr('xl/workbook.xml', '<workbook/>')
    return buf.getvalue()


class Base(TestCase):
    def setUp(self):
        cache.clear()
        C.ASYNC_SIDE_EFFECTS = False
        self.addCleanup(setattr, C, 'ASYNC_SIDE_EFFECTS', True)
        p_view, _ = Permission.objects.get_or_create(code='recruitment.view', defaults={'name': 'View recruitment'})
        p_edit, _ = Permission.objects.get_or_create(code='recruitment.edit', defaults={'name': 'Edit recruitment'})
        p_onb, _ = Permission.objects.get_or_create(code='onboarding.create', defaults={'name': 'Create onboarding'})
        viewer, _ = Role.objects.get_or_create(name='Recruit Viewer')
        RolePermission.objects.get_or_create(role=viewer, permission=p_view)
        editor, _ = Role.objects.get_or_create(name='Recruiter')
        for p in (p_view, p_edit, p_onb):
            RolePermission.objects.get_or_create(role=editor, permission=p)
        emp, _ = Role.objects.get_or_create(name='Careers Employee')
        AppUser.objects.create(email='viewer@co.com', full_name='Viewer', role_ref=viewer, status='active')
        AppUser.objects.create(email='rec@co.com', full_name='Rec', role_ref=editor, status='active')
        AppUser.objects.create(email='emp@co.com', full_name='Emp', role_ref=emp, status='active')
        CompanyDetail.objects.all().delete()
        CompanyDetail.objects.create(company_name='Acme Corp')
        self.job = JobPost.objects.create(code='JOB-101', title='Backend Engineer', dept='Engineering',
                                          location='Hyderabad', type='Full-time', salary='20-30 LPA',
                                          description='Build <b>APIs</b> with Django.', status='Active',
                                          custom_fields={'internal_budget': 'secret', 'perks': 'Free lunch'})
        self.job2 = JobPost.objects.create(code='JOB-102', title='Designer', dept='Design', location='Remote',
                                           type='Contract', is_remote=True, status='Active')
        self.closed = JobPost.objects.create(code='JOB-103', title='Old Role', dept='Engineering', status='Closed')
        self.public = Client()
        mail = mock.patch('api.mailer.send_email', return_value={'ok': True})
        self.sent = mail.start()
        self.addCleanup(mail.stop)

    def settings_set(self, **values):
        C.save_settings(values)

    def payload(self, **over):
        body = {
            'jobId': self.job.id, 'formToken': C.form_token(self.job.id, issued=time.time() - 30),
            'fullName': 'Asha Rao', 'email': 'asha@example.com', 'phone': '+91 98765 43210',
            'location': 'Pune', 'linkedinUrl': 'https://linkedin.com/in/asha', 'coverLetter': 'Hello',
            'consent': True, 'website': '',
            'resume': {'name': 'asha.pdf', 'mime': 'application/pdf', 'data': b64(PDF)},
        }
        body.update(over)
        return body

    def apply(self, client=None, **over):
        return (client or self.public).post('/api/public/careers/apply', data=json.dumps(self.payload(**over)),
                                            content_type='application/json')

    def as_user(self, email):
        return Client(HTTP_X_USER_EMAIL=email)


class PublicJobsTests(Base):
    def test_only_active_jobs_and_no_internal_data(self):
        r = self.public.get('/api/public/careers/jobs')
        self.assertEqual(r.status_code, 200)
        d = r.json()
        codes = {j['code'] for j in d['jobs']}
        self.assertEqual(codes, {'JOB-101', 'JOB-102'})
        blob = json.dumps(d)
        self.assertNotIn('internal_budget', blob)
        self.assertNotIn('secret', blob)
        self.assertNotIn('applicants', blob)
        self.assertNotIn('20-30 LPA', blob)       # salary hidden by default
        self.assertEqual(d['company']['name'], 'Acme Corp')

    def test_filters(self):
        g = lambda q: {j['code'] for j in self.public.get('/api/public/careers/jobs' + q).json()['jobs']}
        self.assertEqual(g('?department=engineering'), {'JOB-101'})
        self.assertEqual(g('?remote=1'), {'JOB-102'})
        self.assertEqual(g('?type=Contract'), {'JOB-102'})
        self.assertEqual(g('?location=Hyderabad'), {'JOB-101'})
        self.assertEqual(g('?q=backend'), {'JOB-101'})
        self.assertEqual(g('?q=nothing-matches'), set())

    def test_detail_and_closed_job(self):
        r = self.public.get('/api/public/careers/jobs/JOB-101')
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.json()['formToken'])
        self.assertEqual(self.public.get(f'/api/public/careers/jobs/{self.job.id}').status_code, 200)
        self.assertEqual(self.public.get('/api/public/careers/jobs/JOB-103').status_code, 404)

    def test_salary_applicants_and_public_fields_when_configured(self):
        self.settings_set(showSalary=True, showApplicants=True, publicFields=['perks'])
        from api.models import JobFormTemplate
        JobFormTemplate.objects.create(name='T', is_active=True, schema=[{'id': 's', 'fields': [
            {'key': 'perks', 'label': 'Perks', 'type': 'text'},
            {'key': 'internal_budget', 'label': 'Budget', 'type': 'text'}]}])
        d = self.public.get('/api/public/careers/jobs/JOB-101').json()['job']
        self.assertEqual(d['salary'], '20-30 LPA')
        self.assertIn('applicants', d)
        self.assertEqual(d['fields'], [{'label': 'Perks', 'value': 'Free lunch'}])

    def test_disabled(self):
        self.settings_set(enabled=False)
        self.assertEqual(self.public.get('/api/public/careers/jobs').status_code, 404)
        self.assertEqual(self.public.get('/careers').status_code, 404)


class PagesTests(Base):
    def test_list_page_without_login(self):
        r = self.public.get('/careers')
        self.assertEqual(r.status_code, 200)
        html = r.content.decode()
        self.assertIn('Backend Engineer', html)
        self.assertNotIn('Old Role', html)
        self.assertIn("frame-ancestors 'self'", r['Content-Security-Policy'])
        r = self.public.get('/careers?department=Design')
        self.assertIn('Designer', r.content.decode())
        self.assertNotIn('Backend Engineer', r.content.decode())

    def test_detail_page_seo_and_escaping(self):
        r = self.public.get('/careers/JOB-101')
        self.assertEqual(r.status_code, 200)
        html = r.content.decode()
        self.assertIn('application/ld+json', html)
        self.assertIn('"@type": "JobPosting"', html)
        self.assertIn('<meta name="description"', html)
        self.assertNotIn('<b>APIs</b>', html)      # description is escaped
        self.assertEqual(self.public.get('/careers/JOB-103').status_code, 404)

    def test_widget_js_served(self):
        r = self.public.get('/careers/widget.js')
        self.assertEqual(r.status_code, 200)
        self.assertIn('javascript', r['Content-Type'])
        self.assertIn(b'attachShadow', r.content)


class ApplyTests(Base):
    def test_happy_path_counter_and_side_effects(self):
        with self.captureOnCommitCallbacks(execute=True):
            r = self.apply()
        self.assertEqual(r.status_code, 201, r.content)
        app = JobApplication.objects.get()
        self.assertEqual(app.email, 'asha@example.com')
        self.assertEqual(app.status, 'new')
        self.assertTrue(app.consent)
        self.assertEqual(len(app.ip_hash), 64)
        self.assertNotIn('127.0.0.1', app.ip_hash)
        self.assertEqual(base64.b64decode(app.resume_data), PDF)
        self.job.refresh_from_db()
        self.assertEqual(self.job.applicants, 1)
        self.assertTrue(any(c.args[0] == 'asha@example.com' for c in self.sent.call_args_list))
        from api.models import Notification
        self.assertTrue(Notification.objects.filter(recipient='rec@co.com').exists())
        self.assertFalse(Notification.objects.filter(recipient='emp@co.com').exists())

    def test_docx_accepted(self):
        r = self.apply(resume={'name': 'cv.docx', 'data': b64(docx_bytes())})
        self.assertEqual(r.status_code, 201, r.content)

    def test_invalid_type_oversize_and_disguised(self):
        r = self.apply(resume={'name': 'cv.exe', 'data': b64(b'MZ....')})
        self.assertEqual(r.status_code, 400)
        self.assertIn('resume', r.json()['errors'])
        r = self.apply(resume={'name': 'cv.pdf', 'data': b64(PNG)})                 # PNG named .pdf
        self.assertEqual(r.status_code, 400)
        self.assertIn('resume', r.json()['errors'])
        r = self.apply(resume={'name': 'cv.docx', 'data': b64(docx_bytes(word=False))})   # zip, not Word
        self.assertEqual(r.status_code, 400)
        r = self.apply(resume={'name': 'cv.docx', 'data': b64(PDF)})                # PDF named .docx
        self.assertEqual(r.status_code, 400)
        big = PDF + b'0' * (5 * 1024 * 1024 + 10)
        r = self.apply(resume={'name': 'cv.pdf', 'data': b64(big)})
        self.assertEqual(r.status_code, 400)
        self.assertIn('5 MB', r.json()['errors']['resume'])
        self.assertEqual(JobApplication.objects.count(), 0)

    def test_honeypot(self):
        r = self.apply(website='http://spam.example')
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json()['code'], 'SPAM_SUSPECTED')
        self.assertEqual(JobApplication.objects.count(), 0)

    def test_too_fast_and_bad_token(self):
        r = self.apply(formToken=C.form_token(self.job.id))
        self.assertEqual(r.json()['code'], 'TOO_FAST')
        r = self.apply(formToken='forged')
        self.assertEqual(r.json()['code'], 'FORM_EXPIRED')
        r = self.apply(formToken=C.form_token(self.job2.id, issued=time.time() - 30))   # another job's token
        self.assertEqual(r.json()['code'], 'FORM_EXPIRED')

    def test_rate_limit(self):
        iph = None
        for i in range(5):
            r = self.apply(email=f'p{i}@example.com', resume={'name': 'a.pdf', 'data': b64(PDF + bytes([i]))})
            self.assertEqual(r.status_code, 201, r.content)
            iph = iph or JobApplication.objects.first().ip_hash
        r = self.apply(email='p9@example.com', resume={'name': 'a.pdf', 'data': b64(PDF + b'9')})
        self.assertEqual(r.status_code, 429)
        self.assertEqual(r.json()['code'], 'RATE_LIMITED')
        # an hour later the window is clear
        JobApplication.objects.update(created_at=local_now() - timedelta(hours=2))
        r = self.apply(email='p9@example.com', resume={'name': 'a.pdf', 'data': b64(PDF + b'9')})
        self.assertEqual(r.status_code, 201)

    def test_duplicate(self):
        self.assertEqual(self.apply().status_code, 201)
        r = self.apply()
        self.assertEqual(r.status_code, 409)
        self.assertEqual(r.json()['code'], 'ALREADY_APPLIED')
        r = self.apply(email='other@example.com')            # same resume file, same job
        self.assertEqual(r.status_code, 409)
        r = self.apply(jobId=self.job2.id, formToken=C.form_token(self.job2.id, issued=time.time() - 30))
        self.assertEqual(r.status_code, 201)                 # another job is fine
        JobApplication.objects.filter(job=self.job).update(created_at=local_now() - timedelta(days=31))
        self.assertEqual(self.apply().status_code, 201)       # after 30 days
        self.job.refresh_from_db()
        self.assertEqual(self.job.applicants, 2)

    def test_consent_required_and_validation(self):
        r = self.apply(consent=False)
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json()['code'], 'CONSENT_REQUIRED')
        r = self.apply(email='not-an-email', fullName='', linkedinUrl='javascript:alert(1)')
        errs = r.json()['errors']
        self.assertEqual({'email', 'fullName', 'linkedinUrl'}, set(errs))

    def test_phone_required_for_public_application(self):
        r = self.apply(phone='')
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json()['errors']['phone'], 'Please enter your phone number.')

    def test_closed_job_cannot_be_applied(self):
        r = self.apply(jobId=self.closed.id, formToken=C.form_token(self.closed.id, issued=time.time() - 30))
        self.assertEqual(r.status_code, 404)

    def test_questions(self):
        self.settings_set(questions=[{'label': 'Notice period', 'type': 'select', 'required': True,
                                      'options': ['Immediate', '30 days']}])
        r = self.apply()
        self.assertIn('answers.notice_period', r.json()['errors'])
        r = self.apply(answers={'notice_period': 'Immediate', 'unknown': 'x'})
        self.assertEqual(r.status_code, 201)
        self.assertEqual(JobApplication.objects.get().answers, {'notice_period': {'label': 'Notice period',
                                                                                  'value': 'Immediate'}})


class CorsTests(Base):
    def setUp(self):
        super().setUp()
        self.settings_set(allowedOrigins=['https://eversoftit.com/', 'not a url', '*'])

    def test_settings_normalise_origins(self):
        self.assertEqual(C.get_settings()['allowedOrigins'], ['https://eversoftit.com'])

    @override_settings(CORS_ALLOW_ALL_ORIGINS=False)
    def test_allowed_origin(self):
        r = self.public.get('/api/public/careers/jobs', HTTP_ORIGIN='https://eversoftit.com')
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r['Access-Control-Allow-Origin'], 'https://eversoftit.com')
        self.assertNotIn('Access-Control-Allow-Credentials', r)
        pre = self.public.options('/api/public/careers/apply', HTTP_ORIGIN='https://eversoftit.com',
                                  HTTP_ACCESS_CONTROL_REQUEST_METHOD='POST')
        self.assertEqual(pre['Access-Control-Allow-Origin'], 'https://eversoftit.com')
        r = self.apply(client=Client(HTTP_ORIGIN='https://eversoftit.com'), source='careers')
        self.assertEqual(r.status_code, 201)
        app = JobApplication.objects.get()
        self.assertEqual((app.source, app.source_detail), ('widget', 'eversoftit.com'))

    @override_settings(CORS_ALLOW_ALL_ORIGINS=False)
    def test_other_origin_refused(self):
        r = self.public.get('/api/public/careers/jobs', HTTP_ORIGIN='https://evil.example')
        self.assertEqual(r.status_code, 403)
        self.assertNotIn('Access-Control-Allow-Origin', r)
        pre = self.public.options('/api/public/careers/apply', HTTP_ORIGIN='https://evil.example',
                                  HTTP_ACCESS_CONTROL_REQUEST_METHOD='POST')
        self.assertNotIn('Access-Control-Allow-Origin', pre)
        r = self.apply(client=Client(HTTP_ORIGIN='https://evil.example'))
        self.assertEqual(r.status_code, 403)
        r = self.apply(client=Client(HTTP_ORIGIN='null'))
        self.assertEqual(r.status_code, 403)
        self.assertEqual(JobApplication.objects.count(), 0)

    def test_same_origin_allowed(self):
        r = self.apply(client=Client(HTTP_ORIGIN='http://testserver'))
        self.assertEqual(r.status_code, 201)
        self.assertEqual(JobApplication.objects.get().source, 'careers')


class RecruiterTests(Base):
    def setUp(self):
        super().setUp()
        self.assertEqual(self.apply().status_code, 201)
        self.app = JobApplication.objects.get()

    def test_permissions(self):
        self.assertEqual(Client().get('/api/recruit/applications').status_code, 401)
        self.assertEqual(self.as_user('emp@co.com').get('/api/recruit/applications').status_code, 403)
        self.assertEqual(self.as_user('viewer@co.com').get('/api/recruit/applications').status_code, 200)
        r = self.as_user('viewer@co.com').patch(f'/api/recruit/applications/{self.app.id}',
                                                data=json.dumps({'status': 'screening'}), content_type='application/json')
        self.assertEqual(r.status_code, 403)
        self.assertEqual(self.as_user('emp@co.com').get(f'/api/recruit/applications/{self.app.id}/resume').status_code, 403)
        r = self.as_user('viewer@co.com').put('/api/recruit/careers/settings', data='{}', content_type='application/json')
        self.assertEqual(r.status_code, 403)

    def test_list_never_contains_resume(self):
        r = self.as_user('viewer@co.com').get('/api/recruit/applications')
        d = r.json()
        self.assertEqual(d['total'], 1)
        self.assertEqual(d['counts']['new'], 1)
        blob = json.dumps(d)
        self.assertNotIn(b64(PDF), blob)
        self.assertNotIn('resumeData', blob)
        self.assertNotIn('resume_data', blob)
        det = self.as_user('viewer@co.com').get(f'/api/recruit/applications/{self.app.id}').json()
        self.assertNotIn(b64(PDF), json.dumps(det))
        self.assertTrue(det['hasResume'])

    def test_filters(self):
        u = self.as_user('viewer@co.com')
        self.assertEqual(u.get(f'/api/recruit/applications?job={self.job2.id}').json()['total'], 0)
        self.assertEqual(u.get(f'/api/recruit/applications?job={self.job.id}&status=new').json()['total'], 1)
        self.assertEqual(u.get('/api/recruit/applications?source=widget').json()['total'], 0)
        self.assertEqual(u.get('/api/recruit/applications?q=asha').json()['total'], 1)
        today = local_now().date().isoformat()
        self.assertEqual(u.get(f'/api/recruit/applications?from={today}&to={today}').json()['total'], 1)
        other = JobApplication.objects.create(job=self.job2, full_name='Asha Other', email='other@example.com',
                                              source='referral', status='hired')
        multi_job = u.get(f'/api/recruit/applications?job={self.job.id}&job={self.job2.id}').json()
        self.assertEqual({row['id'] for row in multi_job['items']}, {self.app.id, other.id})
        multi_source = u.get('/api/recruit/applications?source=careers&source=referral').json()
        self.assertEqual({row['id'] for row in multi_source['items']}, {self.app.id, other.id})
        custom = u.get('/api/recruit/applications?customField=fullName&customValue=Asha'
                       '&customField=jobTitle&customValue=Backend').json()
        self.assertEqual([row['id'] for row in custom['items']], [self.app.id])
        self.assertEqual(u.get('/api/recruit/applications?job=none').json()['total'], 0)
        self.assertEqual(u.get('/api/recruit/applications?source=none').json()['total'], 0)

    def test_resume_download_is_audited(self):
        r = self.as_user('viewer@co.com').get(f'/api/recruit/applications/{self.app.id}/resume')
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.content, PDF)
        self.assertIn('attachment', r['Content-Disposition'])
        from api.models import PayrollAuditLog
        self.assertTrue(PayrollAuditLog.objects.filter(action='careers.resume_download',
                                                       entity_id=str(self.app.id)).exists())

    def test_status_transitions(self):
        u = self.as_user('rec@co.com')
        url = f'/api/recruit/applications/{self.app.id}'
        move = lambda s, note='': u.patch(url, data=json.dumps({'status': s, 'note': note}),
                                          content_type='application/json')
        self.assertEqual(move('hired').status_code, 400)          # cannot skip stages
        for s in ('screening', 'interview', 'offer'):
            r = move(s)
            self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(move('rejected').json()['code'], 'NOTE_REQUIRED')
        r = move('rejected', 'Salary mismatch')
        self.assertEqual(r.json()['status'], 'rejected')
        self.assertEqual(move('screening').status_code, 200)       # re-open
        self.app.refresh_from_db()
        self.assertEqual((self.app.status, self.app.reviewed_by), ('screening', 'rec@co.com'))
        self.assertTrue(len(r.json()['history']) >= 4)

    def test_onboard_only_when_hired(self):
        u = self.as_user('rec@co.com')
        url = f'/api/recruit/applications/{self.app.id}/onboard'
        self.assertEqual(u.post(url).json()['code'], 'NOT_HIRED')
        JobApplication.objects.filter(pk=self.app.pk).update(status='hired')
        r = u.post(url)
        self.assertEqual(r.status_code, 201, r.content)
        c = OnboardingCandidate.objects.get()
        self.assertEqual((c.email, c.first_name, c.job_title), ('asha@example.com', 'Asha', 'Backend Engineer'))
        self.assertTrue(c.candidate_code.startswith('CAN'))
        self.assertEqual(u.post(url).status_code, 409)
        self.assertEqual(self.as_user('viewer@co.com').post(url).status_code, 403)

    def test_score_uses_resume_scoring_engine(self):
        JobApplication.objects.filter(pk=self.app.pk).update(
            resume_data=b64(docx_bytes()), resume_mime=C.RESUME_TYPES['.docx'], resume_name='cv.docx')
        fake = {'score': 77, 'technical': 80, 'experience': 70, 'domain': 75, 'skills': ['Django'],
                'missing': [], 'gap': 'ok', 'aiFallback': True}
        with mock.patch('api.ai.score_resume_ai', return_value=fake) as m:
            r = self.as_user('rec@co.com').post(f'/api/recruit/applications/{self.app.id}/score')
        self.assertEqual(r.status_code, 200, r.content)
        self.assertIn('Django', m.call_args.kwargs['resume_text'])
        self.assertEqual(r.json()['score']['score'], 77)
        from api.models import ResumeScore
        rs = ResumeScore.objects.get()
        self.assertEqual((rs.job_code, rs.source), ('JOB-101', 'Careers'))

    def test_settings_roundtrip(self):
        u = self.as_user('rec@co.com')
        r = u.put('/api/recruit/careers/settings', content_type='application/json', data=json.dumps({
            'enabled': True, 'allowedOrigins': 'https://a.com, https://b.com/x', 'showSalary': True,
            'privacyUrl': 'javascript:x', 'notifyEmails': 'hr@co.com, bad'}))
        s = r.json()['settings']
        self.assertEqual(s['allowedOrigins'], ['https://a.com'])
        self.assertTrue(s['showSalary'])
        self.assertEqual(s['privacyUrl'], '')
        self.assertEqual(s['notifyEmails'], ['hr@co.com'])
        self.assertTrue(MasterDataSet.objects.filter(key='careers_settings').exists())
        self.assertIn('/careers/widget.js', r.json()['urls']['widget'])


class ConfirmationEmailTests(Base):
    """The applicant confirmation is recorded (sent / failed with the reason)
    because mailer.send_email reports failure by return value, not exception."""

    def apply(self, *a, **k):
        with self.captureOnCommitCallbacks(execute=True):
            return super().apply(*a, **k)

    def _delivery(self, app_id):
        from api.models import ChannelDelivery
        return ChannelDelivery.objects.filter(channel='email', purpose='application_ack', ref=str(app_id)).order_by('-id').first()

    def test_success_is_recorded_and_response_names_the_email(self):
        r = self.apply()
        self.assertEqual(r.status_code, 201, r.content)
        self.assertEqual(r.json()['email'], 'asha@example.com')
        self.assertNotIn('We have sent', r.json()['message'])
        d = self._delivery(r.json()['id'])
        self.assertEqual((d.status, d.error), ('sent', ''))

    def test_failure_is_recorded_with_reason_and_shown_to_recruiters(self):
        self.sent.return_value = {'ok': False, 'error': 'Resend: domain is not verified'}
        r = self.apply()
        self.assertEqual(r.status_code, 201)                     # the application itself still succeeds
        app_id = r.json()['id']
        d = self._delivery(app_id)
        self.assertEqual(d.status, 'failed')
        self.assertIn('domain is not verified', d.error)
        detail = self.as_user('viewer@co.com').get(f'/api/recruit/applications/{app_id}').json()
        self.assertEqual(detail['confirmation']['status'], 'failed')
        self.assertIn('not verified', detail['confirmation']['error'])

    def test_resend_needs_edit_rights_and_records_the_outcome(self):
        app_id = self.apply().json()['id']
        url = f'/api/recruit/applications/{app_id}/resend-confirmation'
        self.assertEqual(self.as_user('viewer@co.com').post(url).status_code, 403)
        self.sent.return_value = {'ok': False, 'error': 'SMTP auth failed'}
        r = self.as_user('rec@co.com').post(url)
        self.assertEqual(r.status_code, 502)
        self.assertEqual(r.json()['code'], 'EMAIL_FAILED')
        self.sent.return_value = {'ok': True}
        r = self.as_user('rec@co.com').post(url)
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(r.json()['confirmation']['status'], 'sent')
        self.assertEqual(r.json()['confirmation']['attempts'], 3)


class ReferralDuplicateTests(Base):
    def setUp(self):
        super().setUp()
        p_view = Permission.objects.get(code='recruitment.view')
        p_edit = Permission.objects.get(code='recruitment.edit')
        for name, email in (('Recruiter (USA)', 'usa@co.com'), ('Recruiter (India)', 'india@co.com')):
            role = Role.objects.create(name=name)
            RolePermission.objects.create(role=role, permission=p_view)
            RolePermission.objects.create(role=role, permission=p_edit)
            AppUser.objects.create(email=email, full_name=name, role_ref=role, status='active')
        AppUser.objects.create(email='alice@eversoftit.com', full_name='Alice Kumar', status='active')
        AppUser.objects.create(email='malice@eversoftit.com', full_name='Malice Dev', status='active')
        AppUser.objects.create(email='old@eversoftit.com', full_name='Old Timer', status='disabled')
        AppUser.objects.create(email='zed@eversoftit.com', full_name='<b>Zed</b> Quinn', status='active')
        self.rec = self.as_user('rec@co.com')
        self.usa = self.as_user('usa@co.com')
        self.india = self.as_user('india@co.com')
        self.referred = JobApplication.objects.create(job=self.job, full_name='Ravi Teja', email='ravi@example.com',
                                                      source='referral', source_detail='alice@eversoftit.com',
                                                      status='screening')

    def test_referral_code_resolves_and_the_link_carries_no_email(self):
        from hrms_plus.careers import referral_code, resolve_referrer
        code = referral_code('alice@eversoftit.com')
        self.assertRegex(code, r'^r[0-9a-f]{10}$')
        self.assertEqual(code, referral_code('ALICE@eversoftit.com'))
        self.assertEqual(resolve_referrer(code).email, 'alice@eversoftit.com')
        self.assertIsNone(resolve_referrer(referral_code('old@eversoftit.com')))  # disabled employee
        self.assertIsNone(resolve_referrer('r0000000000'))
        alice = self.as_user('alice@eversoftit.com')
        res = alice.get(f'/api/recruit/jobs/{self.job.id}/referral-link')
        self.assertEqual(res.status_code, 200)
        url = res.json()['url']
        self.assertTrue(url.endswith(f'/careers/JOB-101?src=referral&ref={code}'), url)
        self.assertNotIn('alice@', url)
        self.assertEqual(alice.get('/api/recruit/jobs/999999/referral-link').status_code, 404)

    def test_search_by_email_finds_referrals_made_with_the_code(self):
        from hrms_plus.careers import referral_code
        JobApplication.objects.create(job=self.job, full_name='Kiran Rao', email='kiran@example.com',
                                      source='referral', source_detail=referral_code('alice@eversoftit.com'),
                                      status='new')
        JobApplication.objects.create(job=self.job, full_name='Mallory Dev', email='mal@example.com',
                                      source='referral', source_detail=referral_code('malice@eversoftit.com'),
                                      status='new')
        items = self.rec.get('/api/recruit/applications?q=alice@eversoftit.com').json()['items']
        names = [i['fullName'] for i in items]
        self.assertIn('Kiran Rao', names)
        self.assertNotIn('Mallory Dev', names)

    def patch_status(self, app, status):
        return self.rec.patch(f'/api/recruit/applications/{app.id}', data=json.dumps({'status': status}),
                              content_type='application/json')

    def test_list_keeps_attribution_in_job_links(self):
        html = self.public.get('/careers?src=referral&ref=alice%40eversoftit.com&utm_source=linkedin').content.decode()
        self.assertIn('href="/careers/JOB-101?src=referral&amp;ref=alice%40eversoftit.com&amp;utm_source=linkedin"',
                      html)
        html = self.public.get('/careers?embed=1&src=referral&ref=alice%40eversoftit.com').content.decode()
        self.assertIn('href="/careers/JOB-101?embed=1&amp;src=referral&amp;ref=alice%40eversoftit.com"', html)
        html = self.public.get('/careers?ref=%3Cscript%3E').content.decode()
        self.assertIn('href="/careers/JOB-101"', html)

    def test_search_by_referrer_email_finds_only_their_referrals(self):
        JobApplication.objects.create(job=self.job, full_name='Malice Kid', email='m@example.com',
                                      source='referral', source_detail='malice@eversoftit.com')
        JobApplication.objects.create(job=self.job, full_name='Sam', email='sam@example.com',
                                      source='referral', source_detail='old@eversoftit.com')
        r = self.rec.get('/api/recruit/applications?q=alice@eversoftit.com')
        self.assertEqual(r.status_code, 200)
        self.assertEqual({i['id'] for i in r.json()['items']}, {self.referred.id})

    def test_referral_moving_to_interview_notifies_referrer_without_candidate_details(self):
        with mock.patch('api.views.create_notification') as notify:
            r = self.patch_status(self.referred, 'interview')
        self.assertEqual(r.status_code, 200, r.content[:300])
        notify.assert_called_once()
        args, kwargs = notify.call_args
        self.assertEqual(args[0], 'alice@eversoftit.com')
        self.assertIn('interview', args[1])
        blob = json.dumps([list(args), kwargs])
        self.assertNotIn('Ravi', blob)
        self.assertNotIn('ravi@example.com', blob)

    def test_referral_hired_notifies_referrer_case_insensitively(self):
        app = JobApplication.objects.create(job=self.job, full_name='Ivy Chen', email='ivy@example.com',
                                            source='referral', source_detail='ALICE@eversoftit.com', status='offer')
        with mock.patch('api.views.create_notification') as notify:
            self.assertEqual(self.patch_status(app, 'hired').status_code, 200)
        notify.assert_called_once()
        self.assertEqual(notify.call_args[0][0], 'alice@eversoftit.com')
        self.assertIn('hired', notify.call_args[0][1])

    def test_unknown_or_disabled_referrer_sends_nothing(self):
        nobody = JobApplication.objects.create(job=self.job, full_name='Ghost', email='g@example.com',
                                               source='referral', source_detail='nobody@eversoftit.com',
                                               status='screening')
        disabled = JobApplication.objects.create(job=self.job, full_name='Gone', email='h@example.com',
                                                 source='referral', source_detail='old@eversoftit.com',
                                                 status='screening')
        with mock.patch('api.views.create_notification') as notify:
            for app in (nobody, disabled):
                self.assertEqual(self.patch_status(app, 'interview').status_code, 200)
        notify.assert_not_called()

    def test_referred_by_label_resolved_fallback_and_escaped(self):
        html = self.public.get('/careers/JOB-101?src=referral&ref=alice%40eversoftit.com').content.decode()
        self.assertIn('Referred by Alice K.', html)
        html = self.public.get('/careers/JOB-101?src=referral&ref=nobody%40eversoftit.com').content.decode()
        self.assertIn('Referred by an employee.', html)
        html = self.public.get('/careers/JOB-101?src=referral&ref=zed%40eversoftit.com').content.decode()
        self.assertIn('Referred by &lt;b&gt;Zed&lt;/b&gt; Q.', html)
        html = self.public.get('/careers/JOB-101').content.decode()
        self.assertNotIn('Referred by', html)

    def test_duplicate_check_matches_open_applications_for_the_job(self):
        from hrms_plus.ats import norm_phone
        open_app = JobApplication.objects.create(job=self.job, full_name='Dana Lee', email='Dana@Example.com',
                                                 phone='+91 98765 43210', phone_norm=norm_phone('+91 98765 43210'),
                                                 status='new')
        JobApplication.objects.create(job=self.job, full_name='Old', email='dana@example.com', status='rejected')
        JobApplication.objects.create(job=self.job2, full_name='Other job', email='dana@example.com', status='new')
        url = '/api/recruit/applications/duplicate-check'
        r = self.rec.post(url, data=json.dumps({'jobId': self.job.id, 'email': 'dana@example.com', 'phone': ''}),
                          content_type='application/json')
        self.assertEqual(r.status_code, 200, r.content[:300])
        m = r.json()['matches']
        self.assertEqual([x['id'] for x in m], [open_app.id])
        self.assertEqual(m[0]['reference'], f'APP-{open_app.id:06d}')
        self.assertEqual(m[0]['fullName'], 'Dana Lee')
        r = self.rec.post(url, data=json.dumps({'jobId': self.job.id, 'email': '', 'phone': '098765-43210'}),
                          content_type='application/json')
        self.assertEqual([x['id'] for x in r.json()['matches']], [open_app.id])
        r = self.rec.post(url + '?blind=1', data=json.dumps({'jobId': self.job.id, 'email': 'dana@example.com'}),
                          content_type='application/json')
        self.assertEqual(r.json()['matches'][0]['fullName'], f'Candidate #{open_app.id}')
        r = self.as_user('viewer@co.com').post(url, data=json.dumps({'jobId': self.job.id, 'email': 'x@y.com'}),
                                               content_type='application/json')
        self.assertEqual(r.status_code, 403)

    def test_manual_create_duplicate_409_then_create_anyway(self):
        JobApplication.objects.create(job=self.job, full_name='Dana Lee', email='dana@example.com', status='interview')
        body = {'jobId': self.job.id, 'fullName': 'Dana Lee', 'email': 'dana@example.com', 'phone': '',
                'location': 'Pune'}
        url = '/api/recruit/applications'
        r = self.rec.post(url, data=json.dumps(body), content_type='application/json')
        self.assertEqual(r.status_code, 409, r.content[:300])
        self.assertEqual(r.json()['code'], 'DUPLICATE_APPLICATION')
        self.assertEqual(len(r.json()['matches']), 1)
        before = JobApplication.objects.count()
        r = self.rec.post(url, data=json.dumps(dict(body, createAnyway=True, status='screening')),
                          content_type='application/json')
        self.assertEqual(r.status_code, 201, r.content[:300])
        self.assertEqual(r.json()['status'], 'screening')
        self.assertEqual(JobApplication.objects.count(), before + 1)
        r = self.rec.post(url, data=json.dumps(dict(body, createAnyway=True, status='hired')),
                          content_type='application/json')
        self.assertEqual((r.status_code, r.json()['code']), (400, 'INVALID_STATUS'))

    def test_manual_create_send_ack_calls_confirmation_and_reports_result(self):
        body = {'jobId': self.job.id, 'fullName': 'Eli Ray', 'email': 'eli@example.com', 'phone': '',
                'location': 'Pune', 'sendAck': True}
        with mock.patch('hrms_plus.careers.send_confirmation', return_value={'ok': False, 'error': 'SMTP down'}) as conf:
            r = self.rec.post('/api/recruit/applications', data=json.dumps(body), content_type='application/json')
        self.assertEqual(r.status_code, 201, r.content[:300])
        self.assertEqual(r.json()['ack'], {'ok': False, 'error': 'SMTP down'})
        conf.assert_called_once()
        body = dict(body, email='eli2@example.com', sendAck=False)
        with mock.patch('hrms_plus.careers.send_confirmation') as conf2:
            r = self.rec.post('/api/recruit/applications', data=json.dumps(body), content_type='application/json')
        self.assertEqual(r.status_code, 201)
        self.assertIsNone(r.json()['ack'])
        conf2.assert_not_called()

    def test_send_to_job_creates_manual_application_and_keeps_the_entry(self):
        entry = ResumeBankEntry.objects.create(name='Priya Nair', email='priya.bank@example.com',
                                               phone='+91 99999 11111', location='Pune', resume_file_name='priya.pdf',
                                               resume_file_mime='application/pdf', resume_file_data=b64(PDF),
                                               resume_has_file=True)
        url = f'/api/recruit/resume-bank/{entry.id}/send-to-job'
        r = self.rec.post(url, data=json.dumps({'jobId': self.job.id, 'status': 'screening'}),
                          content_type='application/json')
        self.assertEqual(r.status_code, 201, r.content[:300])
        app = JobApplication.objects.get(pk=r.json()['id'])
        self.assertEqual(r.json()['reference'], f'APP-{app.id:06d}')
        self.assertEqual((app.source, app.source_detail, app.status), ('manual', 'Resume Bank', 'screening'))
        self.assertEqual((app.full_name, app.email, app.linkedin_url), ('Priya Nair', 'priya.bank@example.com', ''))
        self.assertEqual((app.resume_name, app.resume_mime, app.resume_data), ('priya.pdf', 'application/pdf', b64(PDF)))
        entry.refresh_from_db()
        self.assertEqual((entry.name, entry.resume_file_data, entry.status), ('Priya Nair', b64(PDF), 'Available'))
        r = self.rec.post(url, data=json.dumps({'jobId': self.job.id}), content_type='application/json')
        self.assertEqual((r.status_code, r.json()['code']), (409, 'DUPLICATE_APPLICATION'))
        r = self.rec.post(url, data=json.dumps({'jobId': self.job.id, 'createAnyway': True}),
                          content_type='application/json')
        self.assertEqual(r.status_code, 201, r.content[:300])

    def test_send_to_job_refuses_entry_outside_region(self):
        JobPost.objects.filter(pk=self.job.pk).update(region='usa')
        entry = ResumeBankEntry.objects.create(name='Ana Ruiz', email='ana.bank@example.com', region='usa')
        url = f'/api/recruit/resume-bank/{entry.id}/send-to-job'
        r = self.india.post(url, data=json.dumps({'jobId': self.job.id}), content_type='application/json')
        self.assertEqual(r.status_code, 404)
        r = self.usa.post(url, data=json.dumps({'jobId': self.job.id}), content_type='application/json')
        self.assertEqual(r.status_code, 201, r.content[:300])
        self.assertEqual(JobApplication.objects.get(pk=r.json()['id']).job.region, 'usa')


class AtsRestorationTests(Base):
    """Verify hrms_plus.ats endpoints: meta, duplicate counts, blind review, and knockouts."""

    def test_recruit_meta_and_list_endpoints_work(self):
        u = self.as_user('viewer@co.com')
        meta = u.get('/api/recruit/applications/meta')
        self.assertEqual(meta.status_code, 200, meta.content)
        self.assertIn('blindByDefault', meta.json())
        self.assertIn('jobs', meta.json())

        r1 = self.apply(email='Asha@example.com', phone='+91 98765 43210')
        self.assertEqual(r1.status_code, 201, r1.content)
        r2 = self.apply(jobId=self.job2.id, formToken=C.form_token(self.job2.id, issued=time.time() - 30),
                        email='other@example.com', phone='9876543210',
                        linkedinUrl='https://www.linkedin.com/in/asha/?trk=share')
        self.assertEqual(r2.status_code, 201, r2.content)

        lst = u.get('/api/recruit/applications?status=open')
        self.assertEqual(lst.status_code, 200, lst.content)
        items = lst.json()['items']
        self.assertEqual(len(items), 2)
        for item in items:
            self.assertEqual(item['duplicates'], 1)
            self.assertEqual(item['duplicateSameJob'], 0)
            self.assertEqual(item['duplicateOtherJobs'], 1)

        detail = u.get(f'/api/recruit/applications/{r1.json()["id"]}').json()
        self.assertEqual(len(detail['duplicateMatches']), 1)
        self.assertFalse(detail['duplicateMatches'][0]['sameJob'])
        self.assertEqual(detail['duplicateMatches'][0]['jobCode'], 'JOB-102')

        # Old (>90d) and withdrawn applications are excluded from duplicate flags.
        old_app = JobApplication.objects.create(
            job=self.job, full_name='Asha Old', email='Asha@example.com',
            created_at=local_now() - timedelta(days=120),
        )
        withdrawn_app = JobApplication.objects.create(
            job=self.job, full_name='Asha Withdrawn', email='Asha@example.com',
            status='withdrawn',
        )
        lst2 = u.get('/api/recruit/applications').json()['items']
        by_id = {x['id']: x for x in lst2}
        self.assertEqual(by_id[r1.json()['id']]['duplicates'], 1)
        self.assertEqual(by_id[old_app.id]['duplicates'], 0)
        self.assertEqual(by_id[withdrawn_app.id]['duplicates'], 0)

        blind_lst = u.get('/api/recruit/applications?blind=1').json()['items']
        blind_r1 = [x for x in blind_lst if x['id'] == r1.json()['id']][0]
        self.assertTrue(blind_r1['blind'])
        self.assertEqual(blind_r1['email'], '')
        self.assertTrue(blind_r1['resumeHidden'])
        self.assertFalse(blind_r1['hasResume'])
        self.assertTrue(blind_r1['fullName'].startswith('Candidate #'))

        blind_detail = u.get(f'/api/recruit/applications/{r1.json()["id"]}?blind=1').json()
        self.assertTrue(blind_detail['blind'])
        self.assertEqual(blind_detail['phone'], '')
        self.assertEqual(blind_detail['linkedinUrl'], '')
        self.assertEqual(blind_detail['duplicateMatches'], [])

    def test_knockout_screening_evaluates_answers(self):
        self.job.custom_fields = {
            'applicationQuestions': [
                {'key': 'work_auth', 'label': 'Authorized to work?', 'type': 'boolean',
                 'required': True, 'knockout': {'expected': 'yes'}},
                {'key': 'years_exp', 'label': 'Years of experience', 'type': 'number',
                 'required': True, 'knockout': {'min': 3}},
            ]
        }
        self.job.save()
        bad = self.apply(answers={'work_auth': 'no', 'years_exp': 1})
        self.assertEqual(bad.status_code, 201, bad.content)
        app = JobApplication.objects.get(pk=bad.json()['id'])
        self.assertEqual(len(app.knockouts), 2)
        self.assertEqual(app.phone_norm, '9876543210')
        self.assertEqual(app.linkedin_norm, 'in/asha')

        row = self.as_user('viewer@co.com').get(f'/api/recruit/applications/{app.id}').json()
        self.assertTrue(row['knockedOut'])


class LinkedInApplyLinkTests(Base):
    """Open job posts shared to LinkedIn must include the public careers apply URL."""

    @override_settings(HRMS_PUBLIC_URL='')
    def test_preview_includes_apply_link_for_open_jobs_only(self):
        from api.models import JobPost
        u = self.as_user('rec@co.com')
        r_active = u.post('/api/auth/linkedin/preview', content_type='application/json', data=json.dumps({
            'userEmail': 'rec@co.com',
            'job': {'title': 'Platform Engineer', 'dept': 'Engineering', 'status': 'Active'},
        }))
        self.assertEqual(r_active.status_code, 200, r_active.content)
        data = r_active.json()
        expected_code = JobPost.next_code()
        self.assertEqual(data['applyUrl'], f'http://testserver/careers/{expected_code}')
        self.assertIn(f'http://testserver/careers/{expected_code}', data['text'])

        r_closed = u.post('/api/auth/linkedin/preview', content_type='application/json', data=json.dumps({
            'userEmail': 'rec@co.com',
            'job': {'code': 'JOB-999', 'title': 'Closed Role', 'dept': 'Ops', 'status': 'Closed'},
        }))
        self.assertEqual(r_closed.status_code, 200, r_closed.content)
        self.assertEqual(r_closed.json()['applyUrl'], '')
        self.assertNotIn('/careers/', r_closed.json()['text'])

    @override_settings(HRMS_PUBLIC_URL='https://hrms.eversoftit.com')
    def test_autopost_includes_apply_link_when_creating_open_job(self):
        from api.models import Permission, RolePermission, UserEmailConfig
        p_create, _ = Permission.objects.get_or_create(code='recruitment.create', defaults={'name': 'Create recruitment'})
        rec = AppUser.objects.get(email='rec@co.com')
        RolePermission.objects.get_or_create(role=rec.role_ref, permission=p_create)
        UserEmailConfig.objects.create(
            user_email='rec@co.com',
            social={
                'linkedin': 'https://linkedin.com/in/rec',
                'linkedinAuth': {'accessToken': 'tok123', 'authorUrn': 'urn:li:person:abc'},
            },
        )
        fake_resp = mock.Mock(ok=True, status_code=201, headers={'x-restli-id': 'urn:li:share:1'})
        with mock.patch('api.social_poster.requests.post', return_value=fake_resp) as m_post:
            r = self.as_user('rec@co.com').post('/api/jobs', content_type='application/json', data=json.dumps({
                'code': 'JOB-777',
                'title': 'Senior Python Engineer',
                'dept': 'Engineering',
                'location': 'Hyderabad',
                'type': 'Full-time',
                'salary': '20-30 LPA',
                'status': 'Active',
                'autoPost': True,
                'userEmail': 'rec@co.com',
            }))
        self.assertEqual(r.status_code, 201, r.content)
        self.assertTrue(m_post.called)
        sent_payload = json.loads(m_post.call_args.kwargs['data'])
        text = sent_payload['specificContent']['com.linkedin.ugc.ShareContent']['shareCommentary']['text']
        self.assertIn('https://hrms.eversoftit.com/careers/JOB-777', text)


class MyInterviewsAndAtsTests(Base):
    """Verify /api/recruit/my-interviews, setup, interview scheduling, and scorecards."""

    def test_schedule_my_interviews_and_scorecard_flow(self):
        app_id = self.apply().json()['id']
        rec = self.as_user('rec@co.com')
        emp = self.as_user('emp@co.com')

        # Employee with no recruitment permissions can still open /api/recruit/my-interviews
        r0 = emp.get('/api/recruit/my-interviews')
        self.assertEqual(r0.status_code, 200, r0.content)
        self.assertEqual(r0.json()['counts']['total'], 0)
        self.assertFalse(r0.json()['canViewAll'])

        # Recruiter schedules an ATS interview with datetime-local startAt
        sched = rec.post(f'/api/recruit/applications/{app_id}/interviews', content_type='application/json',
                         data=json.dumps({
                             'title': 'System Design Round',
                             'startAt': '2026-12-11T02:05',
                             'panel': ['emp@co.com'],
                             'durationMinutes': 60,
                         }))
        self.assertEqual(sched.status_code, 201, sched.content)
        iv_id = sched.json()['id']

        # Aware ISO timestamps also work cleanly when USE_TZ is False
        sched_utc = rec.post(f'/api/recruit/applications/{app_id}/interviews', content_type='application/json',
                             data=json.dumps({
                                 'title': 'Final Round',
                                 'startAt': '2026-12-12T09:30:00Z',
                             }))
        self.assertEqual(sched_utc.status_code, 201, sched_utc.content)

        # emp@co.com sees the assigned interview and can submit a scorecard
        r1 = emp.get('/api/recruit/my-interviews')
        self.assertEqual(r1.status_code, 200, r1.content)
        self.assertEqual(r1.json()['counts']['upcoming'], 1)
        self.assertEqual(r1.json()['counts']['needsScorecard'], 1)

        sc = emp.post(f'/api/recruit/ats/interviews/{iv_id}/scorecard', content_type='application/json',
                      data=json.dumps({
                          'recommendation': 'strong_yes',
                          'ratings': {'Technical Skills': 5},
                          'strengths': 'Strong distributed systems fundamentals.',
                          'markCompleted': True,
                      }))
        self.assertEqual(sc.status_code, 200, sc.content)
        self.assertEqual(sc.json()['scorecard']['recommendation'], 'strong_yes')

        r2 = emp.get('/api/recruit/my-interviews').json()
        self.assertEqual(r2['counts']['completed'], 1)
        self.assertEqual(r2['counts']['needsScorecard'], 0)

        # ATS setup roundtrip
        put = rec.put('/api/recruit/ats/setup', content_type='application/json', data=json.dumps({
            'settings': {'blindByDefault': True, 'duplicateWindowDays': 45},
            'jobPlan': {
                'jobId': self.job.id,
                'hiringManagerEmail': 'hm@co.com',
                'rounds': [{'name': 'Tech Screen', 'durationMinutes': 45, 'defaultPanel': ['emp@co.com']}],
            },
        }))
        self.assertEqual(put.status_code, 200, put.content)
        self.assertTrue(put.json()['settings']['blindByDefault'])
        self.assertEqual(put.json()['settings']['duplicateWindowDays'], 45)


class WorkstreamTests(Base):
    """Screening speed, bulk moves, notes, CSV export, UTM and referral
    attribution, the candidate status tracker, the resume bank and matches."""

    def setUp(self):
        super().setUp()
        from hrms_plus.models import JobHiringPlan
        perms = list(Permission.objects.filter(code__in=['recruitment.view', 'recruitment.edit']))
        usa_role, _ = Role.objects.get_or_create(name='Recruiter (USA)')
        for p in perms:
            RolePermission.objects.get_or_create(role=usa_role, permission=p)
        AppUser.objects.create(email='usa@co.com', full_name='USA Rec', role_ref=usa_role, status='active')
        AppUser.objects.create(email='hm@co.com', full_name='Hiring Manager', role_ref=Role.objects.get(name='Careers Employee'),
                               status='active')
        JobHiringPlan.objects.create(job=self.job, hiring_manager_email='hm@co.com')
        self.job.region, self.job2.region = 'usa', 'india'
        self.job.save(update_fields=['region'])
        self.job2.save(update_fields=['region'])
        self.rec = self.as_user('rec@co.com')
        self.hm = self.as_user('hm@co.com')
        self.emp = self.as_user('emp@co.com')

    def apply(self, client=None, **over):
        with self.captureOnCommitCallbacks(execute=True):
            return super().apply(client, **over)

    def apply_to(self, job, email, name='Asha Rao', **over):
        # A distinct resume per applicant, or the duplicate check would refuse the second one.
        over.setdefault('formToken', C.form_token(job.id, issued=time.time() - 30))
        over.setdefault('resume', {'name': 'cv.pdf', 'mime': 'application/pdf',
                                   'data': b64(PDF + b'%' + email.encode() + b'\n')})
        return self.apply(jobId=job.id, email=email, fullName=name, **over)

    def app(self, email):
        return JobApplication.objects.get(email=email)

    def patch_status(self, app, status, note=''):
        return self.rec.patch(f'/api/recruit/applications/{app.id}', data=json.dumps({'status': status, 'note': note}),
                              content_type='application/json')

    def test_inline_pdf_is_inline_and_docx_stays_attachment(self):
        self.assertEqual(self.apply_to(self.job, 'p@example.com').status_code, 201)
        self.assertEqual(self.apply_to(self.job, 'd@example.com', resume={
            'name': 'd.docx', 'mime': '', 'data': b64(docx_bytes())}).status_code, 201)
        p, d = self.app('p@example.com'), self.app('d@example.com')
        r = self.rec.get(f'/api/recruit/applications/{p.id}/resume?inline=1')
        self.assertTrue(r['Content-Disposition'].startswith('inline'))
        self.assertEqual(r['Content-Type'], 'application/pdf')
        r = self.rec.get(f'/api/recruit/applications/{d.id}/resume?inline=1')
        self.assertTrue(r['Content-Disposition'].startswith('attachment'))
        self.assertIn("sandbox", r['Content-Security-Policy'])

    def test_auto_score_runs_after_apply_only_when_enabled(self):
        from hrms_plus.ats import save_settings as save_ats
        with mock.patch('hrms_plus.careers.score_application') as scorer:
            save_ats({'autoScoreResumes': False})
            self.assertEqual(self.apply_to(self.job, 'off@example.com').status_code, 201)
            scorer.assert_not_called()
            save_ats({'autoScoreResumes': True})
            self.assertEqual(self.apply_to(self.job, 'on@example.com').status_code, 201)
            self.assertEqual(scorer.call_count, 1)
            self.assertEqual(scorer.call_args[0][0].email, 'on@example.com')

    def test_auto_score_failure_never_blocks_the_application(self):
        from hrms_plus.ats import save_settings as save_ats
        from api import ai
        save_ats({'autoScoreResumes': True})
        with mock.patch('api.ai.score_resume_ai', side_effect=ai.AIUnavailable('model down')):
            r = self.apply_to(self.job, 'ai@example.com')
        self.assertEqual(r.status_code, 201)
        self.assertEqual(self.app('ai@example.com').resume_score_id, None)

    def test_score_filters_and_sort(self):
        from api.models import ResumeScore
        self.apply_to(self.job, 'hi@example.com', name='High Scorer')
        self.apply_to(self.job, 'lo@example.com', name='Low Scorer')
        self.apply_to(self.job, 'ko@example.com', name='Knocked Out')
        for email, score in (('hi@example.com', 90), ('lo@example.com', 40)):
            a = self.app(email)
            a.resume_score_id = ResumeScore.objects.create(name=a.full_name, initials='XX', role='Backend Engineer',
                                                           score=score).id
            a.save(update_fields=['resume_score_id'])
        JobApplication.objects.filter(email='ko@example.com').update(
            knockouts=[{'questionId': 'q', 'label': 'Visa', 'answer': 'No', 'reason': 'needs visa'}])

        def names(q):
            return [i['fullName'] for i in self.rec.get('/api/recruit/applications?' + q).json()['items']]
        self.assertEqual(names('minScore=50'), ['High Scorer'])          # unscored rows drop out
        self.assertEqual(set(names('hideKnockedOut=1')), {'High Scorer', 'Low Scorer'})
        self.assertEqual(names('sort=score_desc'), ['High Scorer', 'Low Scorer', 'Knocked Out'])
        self.assertEqual(names('sort=score_asc'), ['Low Scorer', 'High Scorer', 'Knocked Out'])
        self.assertEqual(names('sort=oldest')[0], 'High Scorer')
        scores = {i['fullName']: i['score'] for i in self.rec.get('/api/recruit/applications').json()['items']}
        self.assertEqual(scores, {'High Scorer': 90, 'Low Scorer': 40, 'Knocked Out': None})

    def test_hiring_manager_sees_only_their_jobs_and_cannot_change_status(self):
        self.apply_to(self.job, 'm1@example.com', name='Mine Person')
        self.apply_to(self.job2, 'o1@example.com', name='Other Person')
        mine, other = self.app('m1@example.com'), self.app('o1@example.com')
        r = self.hm.get('/api/recruit/applications')
        self.assertEqual(r.status_code, 200)
        self.assertEqual([i['fullName'] for i in r.json()['items']], ['Mine Person'])
        self.assertFalse(r.json()['canEdit'])
        self.assertFalse(self.hm.get(f'/api/recruit/applications/{mine.id}').json()['canEdit'])
        self.assertEqual(self.hm.get(f'/api/recruit/applications/{other.id}').status_code, 404)
        self.assertEqual(self.hm.get(f'/api/recruit/applications/{mine.id}/resume').status_code, 200)
        self.assertEqual(self.hm.get(f'/api/recruit/applications/{other.id}/resume').status_code, 404)
        p = self.hm.patch(f'/api/recruit/applications/{mine.id}', data=json.dumps({'status': 'screening'}),
                          content_type='application/json')
        self.assertEqual(p.status_code, 403)
        mine.refresh_from_db()
        self.assertEqual(mine.status, 'new')
        self.assertEqual(self.emp.get('/api/recruit/applications').status_code, 403)

    def test_bulk_moves_need_a_shared_note_for_rejects_and_respect_region(self):
        self.apply_to(self.job, 'b1@example.com', name='Bulk One')
        self.apply_to(self.job, 'b2@example.com', name='Bulk Two')
        self.apply_to(self.job2, 'b3@example.com', name='Bulk Three')
        a1, a2, a3 = self.app('b1@example.com'), self.app('b2@example.com'), self.app('b3@example.com')
        url = '/api/recruit/applications/bulk'
        r = self.rec.post(url, data=json.dumps({'ids': [a1.id, a2.id], 'action': 'reject', 'note': 'no'}),
                          content_type='application/json')
        self.assertEqual((r.status_code, r.json()['code']), (400, 'NOTE_REQUIRED'))
        r = self.rec.post(url, data=json.dumps({'ids': [a1.id, a2.id], 'action': 'screening'}),
                          content_type='application/json')
        self.assertEqual((r.status_code, r.json()['updated']), (200, 2))
        r = self.rec.post(url, data=json.dumps({'ids': [a1.id, a2.id], 'action': 'reject',
                                                'note': 'Not a fit for this role'}), content_type='application/json')
        self.assertEqual(r.json()['updated'], 2)
        for a in (a1, a2):
            a.refresh_from_db()
            self.assertEqual((a.status, a.stage_note), ('rejected', 'Not a fit for this role'))
        from api.models import PayrollAuditLog
        self.assertEqual(PayrollAuditLog.objects.filter(action='careers.status', entity_id=str(a1.id)).count(), 2)
        # A regional recruiter (USA) cannot move the India job's application: it is an error, not a success.
        usa = self.as_user('usa@co.com')
        r = usa.post(url, data=json.dumps({'ids': [a1.id, a3.id], 'action': 'screening'}), content_type='application/json')
        by_id = {x['id']: x for x in r.json()['results']}
        self.assertTrue(by_id[a1.id]['ok'])
        self.assertFalse(by_id[a3.id]['ok'])
        self.assertEqual(r.json()['updated'], 1)

    def test_csv_export_has_no_resume_or_answers_escapes_formulas_and_respects_filters(self):
        self.apply_to(self.job, 'c1@example.com', name='=cmd Evil', coverLetter='SECRET COVER TEXT')
        self.apply_to(self.job, 'c2@example.com', name='Plain Person')
        self.patch_status(self.app('c2@example.com'), 'screening')
        r = self.rec.get('/api/recruit/applications/export')
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r['Content-Type'].startswith('text/csv'))
        self.assertIn('attachment; filename="applications-', r['Content-Disposition'])
        body = r.content.decode('utf-8')
        rows = list(csv.reader(io.StringIO(body)))
        self.assertEqual(rows[0], C.EXPORT_COLUMNS)
        self.assertEqual(len(rows), 3)
        self.assertIn("'=cmd Evil", body)
        self.assertNotIn('SECRET COVER', body)
        self.assertNotIn(b64(PDF)[:24], body)
        self.assertNotIn('resume', rows[0])
        rows = list(csv.reader(io.StringIO(self.rec.get('/api/recruit/applications/export?status=screening').content.decode())))
        self.assertEqual([r[1] for r in rows[1:]], ['Plain Person'])
        self.assertEqual(self.hm.get('/api/recruit/applications/export').status_code, 200)
        self.assertEqual(self.emp.get('/api/recruit/applications/export').status_code, 403)

    def test_notes_mention_notifies_and_never_change_status(self):
        self.apply_to(self.job, 'n1@example.com')
        app = self.app('n1@example.com')
        url = f'/api/recruit/applications/{app.id}/notes'
        with mock.patch('api.views.create_notification') as notify:
            r = self.rec.post(url, data=json.dumps({'body': 'Strong fit, @viewer and @VIEWER@co.com please check. '
                                                            'Mail x@y.com is not a mention.'}),
                              content_type='application/json')
        self.assertEqual(r.status_code, 201, r.content)
        self.assertEqual(r.json()['note']['mentions'], ['viewer@co.com'])
        self.assertEqual(notify.call_count, 1)
        self.assertEqual(notify.call_args[0][0], 'viewer@co.com')
        self.assertEqual(notify.call_args[0][4], f'/recruit/applications/{app.id}')
        app.refresh_from_db()
        self.assertEqual(app.status, 'new')
        self.assertTrue(self.rec.get(f'/api/recruit/applications/{app.id}').json()['notes'][0]['body'].startswith('Strong fit'))
        self.assertEqual(self.rec.post(url, data=json.dumps({'body': '   '}), content_type='application/json').status_code, 400)
        self.assertEqual(self.hm.get(url).status_code, 403)

    def test_utm_and_referral_attribution(self):
        code = C.referral_code('viewer@co.com')
        self.apply_to(self.job, 'u1@example.com', utmSource='Newsletter 2026!')
        self.apply_to(self.job, 'u2@example.com', ref=code)
        self.apply_to(self.job, 'u3@example.com', ref='rdeadbeef00')
        self.public.post('/api/public/careers/apply', data=json.dumps(self.payload(email='u4@example.com')),
                         content_type='application/json',
                         HTTP_REFERER='http://testserver/careers/JOB-101?utm_source=linkedin&x=1')
        got = {a.email: (a.source, a.source_detail) for a in JobApplication.objects.all()}
        self.assertEqual(got['u1@example.com'], ('careers', 'Newsletter2026'))
        self.assertEqual(got['u2@example.com'], ('referral', code))
        self.assertEqual(got['u3@example.com'], ('careers', ''))
        self.assertEqual(got['u4@example.com'], ('careers', 'linkedin'))

    def test_linkedin_apply_link_carries_utm_source(self):
        from api import social_poster
        job = {'id': self.job.id, 'code': 'JOB-101', 'title': 'Backend Engineer', 'status': 'Active'}
        msg = social_poster.build_message(job, None, apply_url='https://hrms.example.com/careers/JOB-101?k=2')
        self.assertIn('https://hrms.example.com/careers/JOB-101?k=2&utm_source=linkedin', msg)
        self.assertEqual(social_poster._with_query('https://x.y/careers/A?utm_source=old&k=2', utm_source='linkedin'),
                         'https://x.y/careers/A?k=2&utm_source=linkedin')

    def test_referral_code_is_stable_hides_the_email_and_resolves(self):
        r = self.emp.get(f'/api/recruit/jobs/{self.job.id}/referral-link')
        self.assertEqual(r.status_code, 200)
        url = r.json()['url']
        code = url.split('ref=')[1]
        self.assertTrue(url.endswith(f'/careers/JOB-101?src=referral&ref={code}'))
        self.assertNotIn('emp@co.com', url)
        self.assertEqual(self.emp.get(f'/api/recruit/jobs/{self.job.id}/referral-link').json()['url'], url)
        self.assertNotEqual(C.referral_code('rec@co.com'), code)
        self.assertEqual(C.resolve_referrer(code).email, 'emp@co.com')
        self.assertIsNone(C.resolve_referrer('rdeadbeef00'))
        self.assertEqual(self.public.get(f'/api/recruit/jobs/{self.job.id}/referral-link').status_code, 401)

    def test_status_tracker_shows_only_the_stage(self):
        self.apply_to(self.job, 's1@example.com', name='Status Person')
        app = self.app('s1@example.com')
        self.assertTrue(app.status_token)
        self.rec.post(f'/api/recruit/applications/{app.id}/notes', data=json.dumps({'body': 'INTERNAL-NOTE-XYZ'}),
                      content_type='application/json')
        r = self.public.get(f'/careers/status/{app.status_token}')
        self.assertEqual(r.status_code, 200)
        page = r.content.decode()
        self.assertIn('APP-%06d' % app.id, page)
        self.assertIn('Backend Engineer', page)
        self.assertIn('Received', page)
        self.assertIn('noindex', page)
        for leaked in ('INTERNAL-NOTE', 'Status Person', 's1@example.com'):
            self.assertNotIn(leaked, page)
        self.assertEqual(self.public.get('/careers/status/' + 'x' * 30).status_code, 404)
        self.assertTrue(any(app.status_token in str(c) for c in self.sent.call_args_list))

    def test_save_to_resume_bank_is_idempotent(self):
        from api.models import ResumeBankEntry
        self.apply_to(self.job, 'rb1@example.com', name='Bank Person')
        app = self.app('rb1@example.com')
        url = f'/api/recruit/applications/{app.id}/resume-bank'
        r1 = self.rec.post(url, data='{}', content_type='application/json')
        self.assertEqual(r1.status_code, 201)
        self.assertTrue(r1.json()['created'])
        r2 = self.rec.post(url, data='{}', content_type='application/json')
        self.assertEqual((r2.status_code, r2.json()['created'], r2.json()['entryId']), (200, False, r1.json()['entryId']))
        e = ResumeBankEntry.objects.get(pk=r1.json()['entryId'])
        self.assertEqual((e.source, e.status, e.technology), (f'Application APP-{app.id:06d}', 'Available', 'Backend Engineer'))
        self.assertTrue(e.resume_has_file)
        self.assertEqual(e.resume_file_data, app.resume_data)
        self.assertEqual(ResumeBankEntry.objects.filter(source=e.source).count(), 1)

    def test_requisition_matches_exclude_current_applicants(self):
        from api.models import ResumeBankEntry
        ResumeBankEntry.objects.create(name='Bank Backend', email='bank@example.com', technology='Python, Backend APIs')
        ResumeBankEntry.objects.create(name='Current Bank', email='asha@example.com', technology='Backend')
        ResumeBankEntry.objects.create(name='Designer Bank', email='design@example.com', technology='Figma')
        self.apply_to(self.job, 'asha@example.com', name='Asha Rao')
        past = JobPost.objects.create(code='JOB-200', title='Senior Backend Engineer', dept='Engineering', status='Closed')
        JobApplication.objects.create(job=past, full_name='Old Hire', email='oldhire@example.com', status='hired')
        JobApplication.objects.create(job=past, full_name='Still Open', email='open@example.com', status='screening')
        r = self.rec.get(f'/api/recruit/jobs/{self.job.id}/matches')
        self.assertEqual(r.status_code, 200)
        d = r.json()
        self.assertEqual([b['email'] for b in d['bank']], ['bank@example.com'])
        self.assertIn('backend', d['bank'][0]['reason'])
        self.assertEqual([a['email'] for a in d['applicants']], ['oldhire@example.com'])
        self.assertTrue(d['applicants'][0]['reference'].startswith('APP-'))
        self.assertEqual(self.hm.get(f'/api/recruit/jobs/{self.job.id}/matches').status_code, 403)
