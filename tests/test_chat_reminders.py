"""Team chat: reminders (⋯ → Set Reminder) — API, delivery, snooze."""
from datetime import timedelta, timezone as dt_timezone
from unittest import mock

from django.core.management import call_command
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext

from api import views
from api.chat_extras import deliver_due_reminders
from api.models import AppUser, ChatMember, ChatReminder, ChatReminderAssignee, ChatRoom, Notification, UserProfile
from api.timeutil import business_tz, local_now

from tests.test_chat_access_and_extras import ChatTestBase

LINK = '/employees/chat?reminders=1'


def iso(naive, offset_hours=None):
    """A naive business-time datetime as the browser would send it (with offset)."""
    tz = business_tz()
    aware = naive.replace(tzinfo=tz) if tz else naive.astimezone()
    if offset_hours is not None:
        aware = aware.astimezone(dt_timezone(timedelta(hours=offset_hours)))
    return aware.isoformat()


class ChatReminderTestBase(ChatTestBase):
    def setUp(self):
        super().setUp()
        self.soon = (local_now() + timedelta(hours=2)).replace(microsecond=0)

    def create(self, client, text='Send the report', when=None, assignees=None, **extra):
        body = {'text': text, 'remind_at': iso(when or self.soon), **extra}
        if assignees is not None:
            body['assignees'] = assignees
        return client.post('/api/chat/reminders', body, content_type='application/json')

    def created(self, client, **kw):
        r = self.create(client, **kw)
        self.assertEqual(r.status_code, 201, r.content)
        return r.json()

    def listing(self, client, scope='mine', status='upcoming'):
        r = client.get(f'/api/chat/reminders?scope={scope}&status={status}')
        self.assertEqual(r.status_code, 200, r.content)
        return [x['id'] for x in r.json()]

    def act(self, client, rid, action, **body):
        return client.post(f'/api/chat/reminders/{rid}/{action}', body, content_type='application/json')

    def patch(self, client, rid, **body):
        return client.patch(f'/api/chat/reminders/{rid}', body, content_type='application/json')

    def make_due(self, rid):
        ChatReminder.objects.filter(id=rid).update(remind_at=local_now() - timedelta(minutes=1))

    def notes(self, email):
        return Notification.objects.filter(recipient=email, link=LINK)


class ChatReminderCreateTests(ChatReminderTestBase):
    def test_create_for_myself(self):
        data = self.created(self.ann, assignees=[])
        self.assertEqual(data['text'], 'Send the report')
        self.assertEqual(data['created_by'], 'ann@co.com')
        self.assertEqual(data['created_by_name'], 'Ann Lee')
        self.assertIsNone(data['room_id'])
        self.assertIsNone(data['room_label'])
        self.assertFalse(data['cancelled'])
        self.assertEqual(data['assignees'], [{'email': 'ann@co.com', 'name': 'Ann Lee', 'completed_at': None,
                                              'notified': False, 'snoozed_until': None}])
        self.assertTrue(7100 <= data['remind_in_seconds'] <= 7200, data['remind_in_seconds'])
        self.assertEqual(ChatReminder.objects.get().remind_at, self.soon)

    def test_create_for_others_and_many(self):
        data = self.created(self.ann, assignees=['Bob@co.com'])
        self.assertEqual([a['email'] for a in data['assignees']], ['bob@co.com'])
        data = self.created(self.ann, assignees=['bob@co.com', 'cat@co.com', 'ann@co.com', 'bob@co.com'])
        self.assertEqual([a['email'] for a in data['assignees']], ['bob@co.com', 'cat@co.com', 'ann@co.com'])

    def test_profile_only_person_can_be_reminded(self):
        UserProfile.objects.create(email='dan@co.com', first_name='Dan')
        self.assertEqual(self.create(self.ann, assignees=['dan@co.com']).status_code, 201)

    def test_validation(self):
        past = local_now() - timedelta(minutes=10)
        self.assertEqual(self.create(self.ann, when=past).status_code, 400)
        r = self.ann.post('/api/chat/reminders', {'text': 'x'}, content_type='application/json')
        self.assertEqual(r.status_code, 400)                                   # no time
        r = self.ann.post('/api/chat/reminders', {'text': 'x', 'remind_at': self.soon.isoformat()},
                          content_type='application/json')
        self.assertEqual(r.status_code, 400)                                   # no offset
        self.assertEqual(self.create(self.ann, text='   ').status_code, 400)
        self.assertEqual(self.create(self.ann, text='x' * 501).status_code, 400)
        self.assertEqual(self.create(self.ann, text='x' * 500).status_code, 201)
        r = self.create(self.ann, assignees=['ghost@co.com'])
        self.assertEqual(r.status_code, 400)
        self.assertIn('ghost@co.com', r.json()['message'])
        AppUser.objects.create(email='gone@co.com', full_name='Gone', password='x', status='disabled')
        self.assertEqual(self.create(self.ann, assignees=['gone@co.com']).status_code, 400)
        self.assertEqual(self.create(self.ann, assignees='bob@co.com').status_code, 400)
        many = [f'p{i}@co.com' for i in range(21)]
        for e in many:
            AppUser.objects.create(email=e, full_name=e, password='x')
        self.assertEqual(self.create(self.ann, assignees=many).status_code, 400)
        self.assertEqual(self.create(self.ann, assignees=many[:20]).status_code, 201)

    def test_a_minute_of_clock_skew_is_allowed(self):
        self.assertEqual(self.create(self.ann, when=local_now() - timedelta(seconds=20)).status_code, 201)

    def test_room(self):
        data = self.created(self.ann, assignees=['bob@co.com'], room_id=self.room.id)
        self.assertEqual((data['room_id'], data['room_label']), (self.room.id, '#Eng'))
        self.assertEqual(self.create(self.cat, room_id=self.room.id).status_code, 403)
        self.assertEqual(self.create(self.ann, room_id='abc').status_code, 400)
        self.assertEqual(self.create(self.ann, room_id=self.room.id + 999).status_code, 404)
        # Cat is reminded from a chat she is not in: she does not see its name.
        rid = self.created(self.ann, assignees=['cat@co.com'], room_id=self.room.id)['id']
        item = next(x for x in self.cat.get('/api/chat/reminders').json() if x['id'] == rid)
        self.assertEqual((item['room_id'], item['room_label']), (self.room.id, None))

    def test_non_ist_offset(self):
        # The same instant sent from a browser at UTC-5 is stored as business time.
        body = {'text': 'call', 'remind_at': iso(self.soon, offset_hours=-5)}
        self.assertTrue(body['remind_at'].endswith('-05:00'))
        r = self.ann.post('/api/chat/reminders', body, content_type='application/json')
        self.assertEqual(r.status_code, 201, r.content)
        self.assertEqual(ChatReminder.objects.get(id=r.json()['id']).remind_at, self.soon)
        # "Z" (UTC) works too.
        body['remind_at'] = iso(self.soon, offset_hours=0).replace('+00:00', 'Z')
        r = self.ann.post('/api/chat/reminders', body, content_type='application/json')
        self.assertEqual(ChatReminder.objects.get(id=r.json()['id']).remind_at, self.soon)

    def test_must_be_signed_in_and_cannot_claim_someone_else(self):
        r = Client().post('/api/chat/reminders', {'text': 'x', 'remind_at': iso(self.soon)},
                          content_type='application/json')
        self.assertEqual(r.status_code, 401)
        self.assertEqual(self.create(self.bob, created_by='ann@co.com').status_code, 403)


class ChatReminderPermissionTests(ChatReminderTestBase):
    def test_only_the_creator_edits_and_deletes(self):
        rid = self.created(self.ann, assignees=['bob@co.com'])['id']
        self.assertEqual(self.patch(self.bob, rid, text='mine now').status_code, 403)
        self.assertEqual(self.bob.delete(f'/api/chat/reminders/{rid}').status_code, 403)
        self.assertEqual(self.patch(self.ann, 9999, text='x').status_code, 404)

        r = self.patch(self.ann, rid, text='Send the Q4 report', assignees=['bob@co.com', 'cat@co.com'])
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(r.json()['text'], 'Send the Q4 report')
        self.assertEqual([a['email'] for a in r.json()['assignees']], ['bob@co.com', 'cat@co.com'])
        self.assertEqual(self.patch(self.ann, rid, text='').status_code, 400)
        r = self.patch(self.ann, rid, assignees=[])
        self.assertEqual([a['email'] for a in r.json()['assignees']], ['ann@co.com'])

        r = self.ann.delete(f'/api/chat/reminders/{rid}')
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.json()['cancelled'])
        self.assertEqual(self.ann.delete(f'/api/chat/reminders/{rid}').status_code, 200)
        self.assertEqual(self.patch(self.ann, rid, text='back').status_code, 400)

    def test_kept_assignees_keep_their_state(self):
        rid = self.created(self.ann, assignees=['bob@co.com', 'cat@co.com'])['id']
        self.act(self.bob, rid, 'complete')
        self.patch(self.ann, rid, assignees=['bob@co.com', 'ann@co.com'])
        self.assertIsNotNone(ChatReminderAssignee.objects.get(reminder_id=rid, email='bob@co.com').completed_at)
        self.assertFalse(ChatReminderAssignee.objects.filter(reminder_id=rid, email='cat@co.com').exists())

    def test_only_an_assignee_completes(self):
        rid = self.created(self.ann, assignees=['bob@co.com'])['id']
        self.assertEqual(self.act(self.ann, rid, 'complete').status_code, 403)
        self.assertEqual(self.act(self.cat, rid, 'complete').status_code, 403)
        self.assertEqual(self.act(self.bob, 9999, 'complete').status_code, 404)
        r = self.act(self.bob, rid, 'complete')
        self.assertEqual(r.status_code, 200, r.content)
        self.assertIsNotNone(r.json()['assignees'][0]['completed_at'])
        r = self.act(self.bob, rid, 'uncomplete')
        self.assertEqual(r.status_code, 200)
        self.assertIsNone(r.json()['assignees'][0]['completed_at'])
        self.assertEqual(self.act(self.ann, rid, 'uncomplete').status_code, 403)


class ChatReminderListTests(ChatReminderTestBase):
    def test_scopes_and_statuses(self):
        later = self.created(self.ann, assignees=['bob@co.com'], when=self.soon + timedelta(hours=1))['id']
        sooner = self.created(self.ann, assignees=['bob@co.com', 'ann@co.com'])['id']
        own = self.created(self.bob, assignees=[])['id']
        gone = self.created(self.ann, assignees=['bob@co.com'])['id']
        self.ann.delete(f'/api/chat/reminders/{gone}')

        self.assertEqual(self.listing(self.bob), [sooner, own, later])         # soonest first, no cancelled
        self.assertEqual(self.listing(self.ann), [sooner])
        self.assertEqual(self.listing(self.ann, 'created'), [sooner, later])
        self.assertEqual(self.listing(self.bob, 'created'), [own])

        self.act(self.bob, sooner, 'complete')
        self.assertEqual(self.listing(self.bob), [own, later])
        self.assertEqual(self.listing(self.bob, status='completed'), [sooner])
        self.assertEqual(self.listing(self.ann, 'created', 'completed'), [])   # Ann has not done it yet
        self.act(self.ann, sooner, 'complete')
        self.assertEqual(self.listing(self.ann, 'created', 'completed'), [sooner])
        self.assertEqual(self.listing(self.ann, 'created'), [later])

    def test_bad_params(self):
        self.assertEqual(self.ann.get('/api/chat/reminders?scope=all').status_code, 400)
        self.assertEqual(self.ann.get('/api/chat/reminders?status=late').status_code, 400)
        self.assertEqual(self.ann.get('/api/chat/reminders?scope=created&status=due').status_code, 400)

    def test_status_due(self):
        rid = self.created(self.ann, assignees=['bob@co.com'])['id']
        self.assertEqual(self.listing(self.bob, status='due'), [])
        self.make_due(rid)
        self.assertEqual(self.listing(self.bob, status='due'), [rid])          # the list delivers lazily
        self.assertEqual(self.notes('bob@co.com').count(), 1)
        item = self.bob.get('/api/chat/reminders?status=due').json()[0]
        self.assertTrue(item['assignees'][0]['notified'])
        self.assertLess(item['remind_in_seconds'], 0)
        self.assertEqual(self.listing(self.bob), [rid])                        # upcoming includes due
        self.act(self.bob, rid, 'complete')
        self.assertEqual(self.listing(self.bob, status='due'), [])


class ChatReminderDeliveryTests(ChatReminderTestBase):
    def test_due_reminder_notifies_exactly_once(self):
        rid = self.created(self.ann, text='Pay vendor', assignees=['bob@co.com', 'ann@co.com'])['id']
        self.assertEqual(deliver_due_reminders(), 0)                           # not due yet
        self.make_due(rid)
        self.bob.get('/api/notifications')                                     # lazy, Bob only
        self.assertEqual(self.notes('bob@co.com').count(), 1)
        self.assertEqual(self.notes('ann@co.com').count(), 0)
        call_command('chat_reminders', stdout=mock.MagicMock())                # everyone
        self.assertEqual(deliver_due_reminders(), 0)
        self.bob.get('/api/notifications')
        self.assertEqual(self.notes('bob@co.com').count(), 1)
        self.assertEqual(self.notes('ann@co.com').count(), 1)
        note = self.notes('bob@co.com').get()
        self.assertEqual(note.title, '⏰ Reminder')
        self.assertEqual(note.message, 'Pay vendor — set by Ann Lee')
        self.assertEqual(self.notes('ann@co.com').get().message, 'Pay vendor')

    def test_failed_notification_rolls_back_the_claim(self):
        rid = self.created(self.ann, assignees=['bob@co.com'])['id']
        self.make_due(rid)
        real = views.create_notification
        calls = []

        def flaky(*args, **kwargs):
            calls.append(args)
            if len(calls) == 1:
                raise RuntimeError('database hiccup')
            return real(*args, **kwargs)

        with mock.patch('api.views.create_notification', side_effect=flaky):
            with self.assertLogs('api.chat_extras', 'ERROR'):
                self.assertEqual(deliver_due_reminders(), 0)
            self.assertEqual(self.notes('bob@co.com').count(), 0)
            self.assertIsNone(ChatReminderAssignee.objects.get(reminder_id=rid).notified_at)
            self.assertEqual(deliver_due_reminders(), 1)
            self.assertEqual(deliver_due_reminders(), 0)
        self.assertEqual(self.notes('bob@co.com').count(), 1)
        self.assertIsNotNone(ChatReminderAssignee.objects.get(reminder_id=rid).notified_at)

    def test_claim_is_one_single_table_conditional_update(self):
        # A join in the claim makes Django split the UPDATE on MySQL and drop
        # the "notified_at IS NULL" guard; check the SQL itself on any database.
        rid = self.created(self.ann, assignees=['bob@co.com'])['id']
        self.make_due(rid)
        with CaptureQueriesContext(connection) as ctx:
            self.assertEqual(deliver_due_reminders(), 1)
        claims = [q['sql'] for q in ctx.captured_queries
                  if q['sql'].lstrip().upper().startswith('UPDATE') and 'chat_reminder_assignees' in q['sql']]
        self.assertEqual(len(claims), 1, claims)
        self.assertRegex(claims[0], r'notified_at["`]?\s+IS\s+NULL')
        self.assertNotIn('chat_reminders', claims[0])

    def test_editing_the_time_rearms_delivery(self):
        rid = self.created(self.ann, assignees=['bob@co.com'])['id']
        self.make_due(rid)
        self.assertEqual(deliver_due_reminders(), 1)
        r = self.patch(self.ann, rid, remind_at=iso(self.soon))
        self.assertEqual(r.status_code, 200, r.content)
        self.assertFalse(r.json()['assignees'][0]['notified'])
        self.assertEqual(deliver_due_reminders(), 0)
        self.assertEqual(deliver_due_reminders(self.soon + timedelta(seconds=1)), 1)
        self.assertEqual(self.notes('bob@co.com').count(), 2)
        self.assertEqual(self.patch(self.ann, rid, remind_at=iso(local_now() - timedelta(hours=1))).status_code, 400)

    def test_editing_only_the_text_does_not_rearm(self):
        rid = self.created(self.ann, assignees=['bob@co.com'])['id']
        self.make_due(rid)
        deliver_due_reminders()
        self.patch(self.ann, rid, text='new words')
        self.assertEqual(deliver_due_reminders(), 0)

    def test_cancelled_and_completed_are_never_notified(self):
        cancelled = self.created(self.ann, assignees=['bob@co.com'])['id']
        done = self.created(self.ann, assignees=['bob@co.com'])['id']
        self.ann.delete(f'/api/chat/reminders/{cancelled}')
        self.act(self.bob, done, 'complete')
        self.make_due(cancelled)
        self.make_due(done)
        self.assertEqual(deliver_due_reminders(), 0)
        self.bob.get('/api/notifications')
        self.assertEqual(self.notes('bob@co.com').count(), 0)


class ChatReminderSnoozeTests(ChatReminderTestBase):
    def test_snooze_fires_again_only_for_that_person(self):
        rid = self.created(self.ann, assignees=['bob@co.com', 'cat@co.com'])['id']
        self.make_due(rid)
        self.assertEqual(deliver_due_reminders(), 2)

        before = local_now()
        r = self.act(self.bob, rid, 'snooze', minutes=15)
        self.assertEqual(r.status_code, 200, r.content)
        bob = ChatReminderAssignee.objects.get(reminder_id=rid, email='bob@co.com')
        cat = ChatReminderAssignee.objects.get(reminder_id=rid, email='cat@co.com')
        self.assertIsNone(bob.notified_at)
        self.assertTrue(before + timedelta(minutes=15) <= bob.snoozed_until <= local_now() + timedelta(minutes=15))
        self.assertIsNotNone(cat.notified_at)
        self.assertIsNone(cat.snoozed_until)
        mine = next(a for a in r.json()['assignees'] if a['email'] == 'bob@co.com')
        self.assertIsNotNone(mine['snoozed_until'])
        self.assertGreater(r.json()['remind_in_seconds'], 800)                 # Bob's own due time

        self.assertEqual(self.listing(self.bob, status='due'), [])
        self.assertEqual(deliver_due_reminders(), 0)                           # not yet
        self.assertEqual(deliver_due_reminders(bob.snoozed_until + timedelta(seconds=1)), 1)
        self.assertEqual(self.notes('bob@co.com').count(), 2)
        self.assertEqual(self.notes('cat@co.com').count(), 1)

    def test_snooze_rules(self):
        rid = self.created(self.ann, assignees=['bob@co.com'])['id']
        self.assertEqual(self.act(self.bob, rid, 'snooze', minutes=30).status_code, 400)
        self.assertEqual(self.act(self.bob, rid, 'snooze').status_code, 400)
        self.assertEqual(self.act(self.ann, rid, 'snooze', minutes=15).status_code, 403)
        for minutes in (15, 60, 1440, '60'):
            self.assertEqual(self.act(self.bob, rid, 'snooze', minutes=minutes).status_code, 200)
        self.act(self.bob, rid, 'complete')
        self.assertEqual(self.act(self.bob, rid, 'snooze', minutes=15).status_code, 400)

    def test_new_time_drops_an_old_snooze(self):
        rid = self.created(self.ann, assignees=['bob@co.com'])['id']
        self.act(self.bob, rid, 'snooze', minutes=1440)
        new_time = self.soon + timedelta(hours=1)
        self.patch(self.ann, rid, remind_at=iso(new_time))
        self.assertIsNone(ChatReminderAssignee.objects.get(reminder_id=rid).snoozed_until)
        self.assertEqual(deliver_due_reminders(new_time + timedelta(seconds=1)), 1)
