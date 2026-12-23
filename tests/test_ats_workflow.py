"""ATS Phase 1: interview invites, reschedule/cancel emails, scorecard consensus, decisions and offers."""
import hashlib
from unittest import mock

from django.core.management import call_command
from django.test import Client, TestCase, override_settings

from api.models import AppUser, CompanyDetail, JobPost, Permission, Role, RolePermission
from api.timeutil import local_now
from hrms_plus.models import (
    HiringDecision, Interview, InterviewRound, JobApplication, JobHiringPlan, JobOffer, Scorecard,
)

PUBLIC = 'https://hr.example.com'


@override_settings(HRMS_PUBLIC_URL=PUBLIC)
class ATSWorkflowBase(TestCase):
    def setUp(self):
        call_command('seed_rbac', verbosity=0)
        codes = {
            'ATS Recruiter': ['recruitment.view', 'recruitment.edit'],
            'ATS Offer Manager': ['recruitment.view', 'recruitment.edit', 'offer.manage'],
            'ATS Approver': ['recruitment.view', 'offer.approve'],
        }
        roles = {}
        for name, perms in codes.items():
            role = Role.objects.create(name=name)
            for code in perms:
                perm, _ = Permission.objects.get_or_create(code=code, defaults={'name': code})
                RolePermission.objects.get_or_create(role=role, permission=perm)
            roles[name] = role
        AppUser.objects.create(email='rec@co.com', full_name='Rec Ruiter', role_ref=roles['ATS Recruiter'], status='active')
        AppUser.objects.create(email='mgr@co.com', full_name='Olivia Offers', role_ref=roles['ATS Offer Manager'], status='active')
        AppUser.objects.create(email='appr1@co.com', full_name='First Approver', role_ref=roles['ATS Approver'], status='active')
        AppUser.objects.create(email='appr2@co.com', full_name='Second Approver', role_ref=roles['ATS Approver'], status='active')
        CompanyDetail.objects.all().delete()
        CompanyDetail.objects.create(company_name='Acme Corp')

        self.job = JobPost.objects.create(code='JOB-201', title='Backend Engineer', dept='Engineering',
                                          location='Hyderabad', type='Full-time', salary='20-30 LPA',
                                          description='Build APIs.', status='Active')
        self.app = JobApplication.objects.create(job=self.job, full_name='Casey Candidate',
                                                 email='casey@example.com', status='interview')
        self.round = InterviewRound.objects.create(job=self.job, name='Technical', order=1,
                                                   duration_minutes=60, competencies=['Coding'],
                                                   default_panel=['pan1@co.com'])

        patcher = mock.patch('api.mailer.send_email', return_value={'ok': True})
        self.send = patcher.start()
        self.addCleanup(patcher.stop)

        self.rec = Client(HTTP_X_USER_EMAIL='rec@co.com')
        self.mgr = Client(HTTP_X_USER_EMAIL='mgr@co.com')
        self.appr1 = Client(HTTP_X_USER_EMAIL='appr1@co.com')
        self.appr2 = Client(HTTP_X_USER_EMAIL='appr2@co.com')

    # helpers -------------------------------------------------------------
    def recipients(self):
        return [c.args[0] for c in self.send.call_args_list]

    def subjects(self):
        return [c.args[1] for c in self.send.call_args_list]

    def make_interview(self, **kw):
        fields = dict(application=self.app, round=self.round, title='Technical', status='scheduled',
                      start_at=local_now(), duration_minutes=60, panel=['pan1@co.com', 'rec@co.com'],
                      competencies=['Coding'], created_by='rec@co.com')
        fields.update(kw)
        return Interview.objects.create(**fields)


class InterviewNotificationTests(ATSWorkflowBase):
    def schedule(self, **body):
        payload = {'roundId': self.round.id, 'startAt': '2026-12-20T10:00'}
        payload.update(body)
        return self.rec.post(f'/api/recruit/applications/{self.app.id}/interviews',
                             data=payload, content_type='application/json')

    def test_round_schedule_emails_round_panel_not_scheduler(self):
        r = self.schedule()
        self.assertEqual(r.status_code, 201, r.content[:300])
        body = r.json()
        self.assertEqual(body['title'], 'Technical')
        self.assertEqual(body['durationMinutes'], 60)
        self.assertEqual(body['competencies'], ['Coding'])
        self.assertEqual(body['notified'], {'panel': 1, 'candidate': False, 'errors': []})
        self.assertEqual(self.recipients(), ['pan1@co.com'])
        self.assertIn('scheduled', self.subjects()[0])
        self.assertIn('APP-', self.send.call_args_list[0].kwargs['html'])

    def test_scheduler_is_emailed_only_when_listed_explicitly(self):
        r = self.schedule(panel='rec@co.com, pan2@co.com')
        self.assertEqual(r.status_code, 201)
        self.assertEqual(sorted(self.recipients()), ['pan2@co.com', 'rec@co.com'])

    def test_notify_candidate_also_emails_candidate(self):
        r = self.schedule(notifyCandidate=True)
        self.assertEqual(r.status_code, 201)
        self.assertEqual(r.json()['notified'], {'panel': 1, 'candidate': True, 'errors': []})
        self.assertIn('casey@example.com', self.recipients())

    def test_mail_failure_is_reported_not_raised(self):
        self.send.return_value = {'ok': False, 'error': 'SMTP down'}
        r = self.schedule(notifyCandidate=True)
        self.assertEqual(r.status_code, 201)
        notified = r.json()['notified']
        self.assertEqual(notified['panel'], 0)
        self.assertFalse(notified['candidate'])
        self.assertEqual(len(notified['errors']), 2)
        self.assertIn('SMTP down', notified['errors'][0])

    def test_reschedule_emails_panel_with_rescheduled_subject(self):
        iv = self.make_interview()
        r = self.rec.patch(f'/api/recruit/ats/interviews/{iv.id}',
                           data={'startAt': '2026-12-22T15:30'}, content_type='application/json')
        self.assertEqual(r.status_code, 200, r.content[:300])
        self.assertEqual(r.json()['notified'], {'panel': 1, 'candidate': False, 'errors': []})
        self.assertEqual(self.recipients(), ['pan1@co.com'])
        self.assertIn('rescheduled', self.subjects()[0])

    def test_cancel_without_reason_is_400(self):
        iv = self.make_interview()
        r = self.rec.patch(f'/api/recruit/ats/interviews/{iv.id}',
                           data={'status': 'cancelled'}, content_type='application/json')
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json()['code'], 'CANCEL_REASON_REQUIRED')
        iv.refresh_from_db()
        self.assertEqual(iv.status, 'scheduled')
        self.assertEqual(self.send.call_count, 0)

    def test_cancel_with_reason_emails_reason_and_candidate_when_asked(self):
        iv = self.make_interview()
        r = self.rec.patch(f'/api/recruit/ats/interviews/{iv.id}',
                           data={'status': 'cancelled', 'cancelReason': 'Panel unavailable',
                                 'notifyCandidate': True},
                           content_type='application/json')
        self.assertEqual(r.status_code, 200, r.content[:300])
        iv.refresh_from_db()
        self.assertEqual(iv.status, 'cancelled')
        self.assertEqual(iv.cancel_reason, 'Panel unavailable')
        self.assertEqual(r.json()['notified']['candidate'], True)
        self.assertIn('cancelled', self.subjects()[0])
        self.assertIn('Panel unavailable', self.send.call_args_list[0].kwargs['html'])

    def test_completed_interview_cannot_be_cancelled(self):
        iv = self.make_interview(status='completed')
        r = self.rec.patch(f'/api/recruit/ats/interviews/{iv.id}',
                           data={'status': 'cancelled', 'cancelReason': 'Too late'},
                           content_type='application/json')
        self.assertEqual(r.status_code, 400)
        iv.refresh_from_db()
        self.assertEqual(iv.status, 'completed')


class ScorecardAndDecisionTests(ATSWorkflowBase):
    def test_summary_averages_only_submitted_scorecards(self):
        iv = self.make_interview()
        now = local_now()
        Scorecard.objects.create(interview=iv, interviewer_email='a@co.com', ratings={'Coding': 4, 'Communication': 5},
                                 recommendation='yes', submitted_at=now)
        Scorecard.objects.create(interview=iv, interviewer_email='b@co.com', ratings={'Coding': 3, 'Communication': 3},
                                 recommendation='mixed', submitted_at=now)
        Scorecard.objects.create(interview=iv, interviewer_email='c@co.com', ratings={'Coding': 1},
                                 recommendation='no', submitted_at=None)

        r = self.rec.get(f'/api/recruit/applications/{self.app.id}/ats')
        self.assertEqual(r.status_code, 200)
        summary = r.json()['scorecardSummary']
        self.assertEqual(summary['submitted'], 2)
        self.assertEqual(summary['competencies'], [
            {'name': 'Coding', 'average': 3.5, 'count': 2},
            {'name': 'Communication', 'average': 4.0, 'count': 2},
        ])
        self.assertEqual(summary['recommendations'], {'strong_yes': 0, 'yes': 1, 'mixed': 1, 'no': 0})

    def test_decision_validation_and_record(self):
        bad = self.rec.post(f'/api/recruit/applications/{self.app.id}/decision',
                            data={'rating': 'maybe'}, content_type='application/json')
        self.assertEqual(bad.status_code, 400)
        self.assertFalse(HiringDecision.objects.exists())

        ok = self.rec.post(f'/api/recruit/applications/{self.app.id}/decision',
                           data={'rating': 'hire', 'note': 'Strong on coding'}, content_type='application/json')
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(ok.json()['decision']['decidedBy'], 'rec@co.com')
        self.assertEqual(HiringDecision.objects.get(application=self.app).rating, 'hire')


class OfferTests(ATSWorkflowBase):
    def setUp(self):
        super().setUp()
        self.plan = JobHiringPlan.objects.create(
            job=self.job, band_min=1000000, band_max=2000000, currency='INR',
            approval_chain=['appr1@co.com', 'appr2@co.com'],
        )

    def url(self, suffix=''):
        return f'/api/recruit/applications/{self.app.id}/offer{suffix}'

    def draft(self, client=None, **over):
        payload = {'designation': 'Senior Engineer', 'currency': 'INR', 'baseSalary': 1200000,
                   'bonus': 100000, 'annualCtc': 1500000, 'startDate': '2027-01-15',
                   'benefitsSummary': 'Health cover\nLaptop'}
        payload.update(over)
        return (client or self.mgr).post(self.url(), data=payload, content_type='application/json')

    def test_create_within_band(self):
        r = self.draft()
        self.assertEqual(r.status_code, 201, r.content[:300])
        self.assertFalse(r.json()['bandExceeded'])
        self.assertEqual(JobOffer.objects.get(application=self.app).status, 'draft')

    def test_outside_band_needs_exception_reason(self):
        r = self.draft(annualCtc=2500000)
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json()['code'], 'BAND_EXCEEDED')
        self.assertFalse(JobOffer.objects.exists())

        ok = self.draft(annualCtc=2500000, bandExceptionReason='Rare skill set, approved by CTO')
        self.assertEqual(ok.status_code, 201)
        offer = JobOffer.objects.get(application=self.app)
        self.assertTrue(offer.band_exceeded)
        self.assertIn('outside the approved band [1,000,000.00, 2,000,000.00]', offer.band_note)

    def test_currency_mismatch_rejected(self):
        r = self.draft(currency='USD')
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json()['code'], 'CURRENCY_MISMATCH')

    def test_submit_builds_sequential_approvals(self):
        self.draft()
        r = self.mgr.post(self.url('/submit'), content_type='application/json')
        self.assertEqual(r.status_code, 200, r.content[:300])
        offer = JobOffer.objects.get(application=self.app)
        self.assertEqual(offer.status, 'pending_approval')
        self.assertEqual(offer.approvals, [
            {'email': 'appr1@co.com', 'status': 'pending', 'at': None},
            {'email': 'appr2@co.com', 'status': 'pending', 'at': None},
        ])

    def test_non_current_approver_refused(self):
        self.draft()
        self.mgr.post(self.url('/submit'), content_type='application/json')
        r = self.appr2.post(self.url('/approve'), content_type='application/json')
        self.assertEqual(r.status_code, 403)
        self.assertEqual(r.json()['code'], 'NOT_CURRENT_APPROVER')

    def test_approval_chain_completes_to_approved(self):
        self.draft()
        self.mgr.post(self.url('/submit'), content_type='application/json')
        first = self.appr1.post(self.url('/approve'), content_type='application/json')
        self.assertEqual(first.status_code, 200)
        self.assertFalse(first.json()['complete'])
        second = self.appr2.post(self.url('/approve'), content_type='application/json')
        self.assertTrue(second.json()['complete'])
        offer = JobOffer.objects.get(application=self.app)
        self.assertEqual(offer.status, 'approved')
        self.assertEqual([s['status'] for s in offer.approvals], ['approved', 'approved'])

    def test_reject_requires_note_and_returns_to_draft(self):
        self.draft()
        self.mgr.post(self.url('/submit'), content_type='application/json')
        empty = self.appr1.post(self.url('/reject'), data={'note': '  '}, content_type='application/json')
        self.assertEqual(empty.status_code, 400)
        r = self.appr1.post(self.url('/reject'), data={'note': 'Bonus too high'}, content_type='application/json')
        self.assertEqual(r.status_code, 200)
        offer = JobOffer.objects.get(application=self.app)
        self.assertEqual((offer.status, offer.approvals), ('draft', []))

    def test_send_requires_approved(self):
        self.draft()
        r = self.mgr.post(self.url('/send'), content_type='application/json')
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json()['code'], 'INVALID_STATE')

    def test_send_emails_candidate_token_link_and_moves_stage(self):
        self.draft()
        self.mgr.post(self.url('/submit'), content_type='application/json')
        self.appr1.post(self.url('/approve'), content_type='application/json')
        self.appr2.post(self.url('/approve'), content_type='application/json')

        r = self.mgr.post(self.url('/send'), content_type='application/json')
        self.assertEqual(r.status_code, 200, r.content[:300])
        self.assertTrue(r.json()['emailed'])
        offer = JobOffer.objects.get(application=self.app)
        self.assertEqual(offer.status, 'sent')
        self.assertTrue(offer.sign_token)
        self.app.refresh_from_db()
        self.assertEqual(self.app.status, 'offer')
        self.assertIn('casey@example.com', self.recipients())
        html_body = self.send.call_args_list[-1].kwargs['html']
        self.assertIn(f'{PUBLIC}/offer/{offer.sign_token}', html_body)
        self.assertIn('Senior Engineer', offer.letter_html)
        self.assertIn('INR 1,500,000.00', offer.letter_html)

    def test_send_reports_mail_failure_without_failing(self):
        self.draft()
        self.mgr.post(self.url('/submit'), content_type='application/json')
        self.appr1.post(self.url('/approve'), content_type='application/json')
        self.appr2.post(self.url('/approve'), content_type='application/json')
        self.send.return_value = {'ok': False, 'error': 'mailbox full'}
        r = self.mgr.post(self.url('/send'), content_type='application/json')
        self.assertEqual(r.status_code, 200)
        self.assertFalse(r.json()['emailed'])
        self.assertIn('mailbox full', r.json()['emailError'])
        self.assertEqual(JobOffer.objects.get(application=self.app).status, 'sent')

    def test_recruiter_without_offer_manage_is_forbidden(self):
        r = self.draft(client=self.rec)
        self.assertEqual(r.status_code, 403)
        self.assertFalse(JobOffer.objects.exists())

    def test_sent_offer_is_locked(self):
        self.draft()
        self.mgr.post(self.url('/submit'), content_type='application/json')
        self.appr1.post(self.url('/approve'), content_type='application/json')
        self.appr2.post(self.url('/approve'), content_type='application/json')
        self.mgr.post(self.url('/send'), content_type='application/json')
        r = self.draft(annualCtc=1100000)
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json()['code'], 'OFFER_LOCKED')


class OfferSignPageTests(ATSWorkflowBase):
    def setUp(self):
        super().setUp()
        self.offer = JobOffer.objects.create(
            application=self.app, designation='Senior Engineer', currency='INR', annual_ctc=1500000,
            status='sent', sign_token='tok-' + 'x' * 40, letter_html='<p>Offer letter body</p>',
        )
        self.public = Client(enforce_csrf_checks=True)

    def test_get_valid_token_records_viewed_at(self):
        r = self.public.get(f'/offer/{self.offer.sign_token}')
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r['Referrer-Policy'], 'no-referrer')
        self.assertIn('noindex', r['X-Robots-Tag'])
        self.assertContains(r, 'Offer letter body')
        self.offer.refresh_from_db()
        self.assertIsNotNone(self.offer.viewed_at)

    def test_unknown_token_is_404(self):
        r = self.public.get('/offer/does-not-exist')
        self.assertEqual(r.status_code, 404)

    def test_sign_records_name_hash_and_status_without_csrf_token(self):
        r = self.public.post(f'/offer/{self.offer.sign_token}',
                             data={'action': 'accept', 'signedName': 'Casey Candidate', 'consent': 'on'})
        self.assertEqual(r.status_code, 200, r.content[:300])
        self.offer.refresh_from_db()
        self.assertEqual(self.offer.status, 'signed')
        self.assertEqual(self.offer.signed_name, 'Casey Candidate')
        self.assertEqual(self.offer.signed_ip, '127.0.0.1')
        raw = '|'.join([self.offer.sign_token, 'Casey Candidate', self.offer.signed_at.isoformat(),
                        '127.0.0.1', '', self.offer.letter_html])
        self.assertEqual(self.offer.signed_hash, hashlib.sha256(raw.encode('utf-8')).hexdigest())

    def test_double_sign_refused(self):
        url = f'/offer/{self.offer.sign_token}'
        self.public.post(url, data={'action': 'accept', 'signedName': 'Casey Candidate', 'consent': 'on'})
        r = self.public.post(url, data={'action': 'accept', 'signedName': 'Casey Candidate', 'consent': 'on'})
        self.assertEqual(r.status_code, 409)
        self.offer.refresh_from_db()
        self.assertEqual(self.offer.status, 'signed')

    def test_sign_needs_consent_and_a_name(self):
        url = f'/offer/{self.offer.sign_token}'
        r = self.public.post(url, data={'action': 'accept', 'signedName': 'Casey Candidate'})
        self.assertEqual(r.status_code, 400)
        r = self.public.post(url, data={'action': 'accept', 'signedName': 'Ca', 'consent': 'on'})
        self.assertEqual(r.status_code, 400)
        self.offer.refresh_from_db()
        self.assertEqual(self.offer.status, 'sent')

    def test_decline_records_reason(self):
        r = self.public.post(f'/offer/{self.offer.sign_token}',
                             data={'action': 'decline', 'reason': 'Accepted elsewhere'})
        self.assertEqual(r.status_code, 200)
        self.offer.refresh_from_db()
        self.assertEqual(self.offer.status, 'declined')
        self.assertEqual(self.offer.declined_reason, 'Accepted elsewhere')


class ManualAndReferralSourceTests(ATSWorkflowBase):
    """Recruiter manual/referral creation and employee referral link attribution."""

    def test_manual_and_referral_creation_with_and_without_resume(self):
        # View-only user cannot create manual applications
        bad_perm = self.appr1.post('/api/recruit/applications', content_type='application/json', data={
            'jobId': self.job.id, 'fullName': 'Nina Viewer', 'email': 'nina@example.com',
        })
        self.assertEqual(bad_perm.status_code, 403)

        # Recruiter creates a manual entry without resume
        r1 = self.rec.post('/api/recruit/applications', content_type='application/json', data={
            'jobId': self.job.id,
            'source': 'manual',
            'sourceDetail': 'LinkedIn DM',
            'fullName': 'Maya Patel',
            'email': 'maya@example.com',
            'phone': '+91 98765 11111',
            'location': 'Bengaluru',
        })
        self.assertEqual(r1.status_code, 201, r1.content[:300])
        d1 = r1.json()
        self.assertEqual((d1['source'], d1['sourceDetail'], d1['hasResume']), ('manual', 'LinkedIn DM', False))

        # Recruiter creates a referral entry with referrer email preserved
        import base64
        pdf_b64 = base64.b64encode(b'%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').decode('ascii')
        r2 = self.rec.post('/api/recruit/applications', content_type='application/json', data={
            'jobId': self.job.id,
            'source': 'referral',
            'sourceDetail': 'alice@eversoftit.com',
            'fullName': 'Rohan Verma',
            'email': 'rohan@example.com',
            'resume': {'name': 'rohan.pdf', 'mime': 'application/pdf', 'data': pdf_b64},
        })
        self.assertEqual(r2.status_code, 201, r2.content[:300])
        d2 = r2.json()
        self.assertEqual((d2['source'], d2['sourceDetail'], d2['hasResume']),
                         ('referral', 'alice@eversoftit.com', True))

        # Source filters return exact counts
        man = self.rec.get('/api/recruit/applications?source=manual').json()
        ref = self.rec.get('/api/recruit/applications?source=referral').json()
        self.assertEqual(man['total'], 1)
        self.assertEqual(ref['total'], 1)

    def test_public_referral_preserves_referrer_email(self):
        AppUser.objects.create(email='bob@eversoftit.com', full_name='Bob Ray', status='active')
        import base64
        import time
        from hrms_plus import careers as C
        pdf_b64 = base64.b64encode(b'%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').decode('ascii')
        r = Client().post('/api/public/careers/apply', content_type='application/json', data={
            'jobId': self.job.id,
            'formToken': C.form_token(self.job.id, issued=time.time() - 30),
            'fullName': 'Priya Nair',
            'email': 'priya@example.com',
            'source': 'referral',
            'sourceDetail': 'bob@eversoftit.com',
            'consent': True,
            'website': '',
            'resume': {'name': 'priya.pdf', 'mime': 'application/pdf', 'data': pdf_b64},
        })
        self.assertEqual(r.status_code, 201, r.content[:300])
        app = JobApplication.objects.get(pk=r.json()['id'])
        self.assertEqual((app.source, app.source_detail), ('referral', 'bob@eversoftit.com'))
