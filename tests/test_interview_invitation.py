"""The interview invitation: one email, a link that still works at the interview,
a real meeting URL, and a readable interview type."""
import os
import sys
from datetime import timedelta
from unittest.mock import patch

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'hrms_project.settings')

import django
from django.test import SimpleTestCase, TestCase

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
django.setup()

from api import views
from api.models import AppUser, InterviewLink
from api.serializers import InterviewLinkSerializer
from api.timeutil import local_now

TEAMS = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%22Tid%22%3a%221%22%7d'


def _day(days):
    return (local_now() + timedelta(days=days)).strftime('%Y-%m-%d')


class LinkExpiryTests(SimpleTestCase):
    def test_link_works_until_24_hours_after_the_interview(self):
        for time in ('16:00', '16:00:00', '4:00 PM', '04:00 pm'):
            expiry = views._interview_link_expiry(_day(10), time)
            self.assertEqual(expiry.strftime('%Y-%m-%d %H:%M'), f'{_day(11)} 16:00', time)

    def test_link_never_gets_less_than_24_hours(self):
        for date, time in ((_day(-5), '10:00'), ('', ''), (None, None), ('to be confirmed', '10:00')):
            left = views._interview_link_expiry(date, time) - local_now()
            self.assertGreater(left, timedelta(hours=23, minutes=59), date)
            self.assertLessEqual(left, timedelta(hours=24), date)

    def test_unreadable_time_still_covers_the_whole_day(self):
        expiry = views._interview_link_expiry(_day(10), 'morning')
        self.assertEqual(expiry.strftime('%Y-%m-%d'), _day(11))

    def test_extreme_date_does_not_crash(self):
        views._interview_link_expiry('9999-12-31', 'x')


class InvitationTests(TestCase):
    def setUp(self):
        sent = patch('api.views.mailer.send_email', return_value={'ok': True})
        self.send = sent.start()
        self.addCleanup(sent.stop)
        self.user = AppUser.objects.create(
            full_name='Zeta Recruiter', email='zeta.recruiter@example.test', status='active', role='admin')

    def _call(self, method, path, body):
        return getattr(self.client, method)(
            '/api/interviews' + path, data=body, content_type='application/json',
            HTTP_X_USER_EMAIL=self.user.email)

    def _body(self, **extra):
        return {'name': 'Asha Rao', 'initials': 'AR', 'role': 'Analyst', 'email': 'asha@x.test',
                'interviewDate': _day(3), 'time': '16:00', 'platform': 'Microsoft Teams',
                'link': TEAMS, 'interviewType': ['Technical', 'HR Round'], **extra}

    def test_creating_an_interview_sends_exactly_one_email(self):
        r = self._call('post', '', self._body())
        self.assertEqual(r.status_code, 201, r.json())
        self.assertTrue(r.json()['emailSent'])
        self.assertEqual(self.send.call_count, 1)

        obj = InterviewLink.objects.get(pk=r.json()['id'])
        self.assertEqual(obj.link, TEAMS)
        self.assertEqual(obj.link_expires_at.strftime('%Y-%m-%d %H:%M'), f'{_day(4)} 16:00')

        html = self.send.call_args.kwargs['html']
        self.assertIn('Technical, HR Round', html)
        self.assertNotIn('[&quot;', html)
        self.assertNotIn('["', html)
        self.assertIn(obj.candidate_token, html)
        self.assertIn('24 hours after the scheduled interview time', html)

    def test_failed_email_is_reported_and_the_interview_is_kept(self):
        self.send.return_value = {'ok': False, 'error': 'boom'}
        r = self._call('post', '', self._body())
        self.assertEqual(r.status_code, 201)
        self.assertFalse(r.json()['emailSent'])
        self.assertEqual(r.json()['emailError'], 'boom')

    def test_rescheduling_moves_the_expiry(self):
        r = self._call('post', '', self._body())
        pk = r.json()['id']
        r = self._call('patch', f'/{pk}', {'interviewDate': _day(20)})
        self.assertEqual(r.status_code, 200, r.json())
        self.assertEqual(r.json()['linkExpiresAt'][:10], _day(21))

    def test_other_edits_leave_the_expiry_alone(self):
        r = self._call('post', '', self._body())
        before = InterviewLink.objects.get(pk=r.json()['id']).link_expires_at
        self._call('patch', f"/{r.json()['id']}", {'notes': 'hi'})
        self.assertEqual(InterviewLink.objects.get(pk=r.json()['id']).link_expires_at, before)


    def test_resending_sends_one_email_with_a_link_that_reaches_the_interview(self):
        pk = self._call('post', '', self._body()).json()['id']
        self.send.reset_mock()
        r = self._call('post', f'/{pk}/resend-invitation', {})
        self.assertEqual(r.status_code, 200, r.content[:300])
        self.assertEqual(self.send.call_count, 1)
        obj = InterviewLink.objects.get(pk=pk)
        self.assertIn(obj.candidate_token, self.send.call_args.kwargs['html'])
        self.assertEqual(obj.link_expires_at.strftime('%Y-%m-%d %H:%M'), f'{_day(4)} 16:00')

    def test_a_made_up_non_link_is_refused_with_a_clear_message(self):
        r = self._call('post', '', self._body(link='javascript:alert(1)'))
        self.assertEqual(r.status_code, 400)
        self.assertIn('starting with https://', r.json()['message'])
        self.send.assert_not_called()


class MeetingLinkTests(SimpleTestCase):
    def _errors(self, link, instance=None):
        s = InterviewLinkSerializer(instance, data={'link': link}, partial=True)
        s.is_valid()
        return s.errors.get('link')

    def test_real_meeting_links_are_accepted(self):
        for link in (TEAMS, 'https://us02web.zoom.us/j/123?pwd=a.b', 'https://meet.google.com/abc-defg-hij', '', None):
            self.assertIsNone(self._errors(link), link)

    def test_anything_else_is_refused(self):
        for link in ('javascript:alert(1)', 'meeting at 4', 'https://x.test/"onclick="x', 'https://x.test/ a'):
            self.assertIsNotNone(self._errors(link), link)

    def test_an_unchanged_old_value_does_not_block_an_edit(self):
        self.assertIsNone(self._errors('see calendar', InterviewLink(link='see calendar')))
