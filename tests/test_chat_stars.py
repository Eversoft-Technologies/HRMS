"""Team chat: starred messages (private to each user, one category per star)."""
from datetime import timedelta

from api.models import ChatMember, ChatMessage, ChatRoom, ChatStar
from api.views import _chat_now

from tests.test_chat_access_and_extras import ChatTestBase


class ChatStarTests(ChatTestBase):
    def star(self, client, mid, category):
        return client.post(f'/api/chat/message/{mid}/star', {'category': category},
                           content_type='application/json')

    def my_star_in_list(self, client, mid):
        msgs = client.get(f'/api/chat/messages/{self.room.id}').json()
        return next(m for m in msgs if m['id'] == mid)['star']

    def test_star_change_category_and_unstar(self):
        mid = self.post_msg(self.bob, 'quarterly numbers').json()['id']
        r = self.star(self.ann, mid, 'todo')
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(r.json(), {'id': mid, 'star': 'todo'})
        self.assertEqual(self.my_star_in_list(self.ann, mid), 'todo')

        # Changing the category keeps the original starred time.
        old = _chat_now() - timedelta(days=3)
        ChatStar.objects.filter(message_id=mid).update(created_at=old)
        r = self.star(self.ann, mid, 'Important')
        self.assertEqual(r.json()['star'], 'important')
        star = ChatStar.objects.get()
        self.assertEqual((star.category, star.created_at), ('important', old))
        self.assertEqual(self.my_star_in_list(self.ann, mid), 'important')

        r = self.ann.delete(f'/api/chat/message/{mid}/star')
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(r.json(), {'id': mid, 'star': None})
        self.assertFalse(ChatStar.objects.exists())
        self.assertIsNone(self.my_star_in_list(self.ann, mid))
        self.assertEqual(self.ann.delete(f'/api/chat/message/{mid}/star').status_code, 200)   # twice is fine

    def test_stars_are_private(self):
        mid = self.post_msg(self.ann, 'hello').json()['id']
        self.star(self.ann, mid, 'note')
        self.assertEqual(self.my_star_in_list(self.ann, mid), 'note')
        self.assertIsNone(self.my_star_in_list(self.bob, mid))
        self.assertEqual(self.bob.get('/api/chat/stars').json(), [])
        self.assertEqual(len(self.ann.get('/api/chat/stars').json()), 1)

    def test_non_member_cannot_star(self):
        mid = self.post_msg(self.ann, 'secret').json()['id']
        self.assertEqual(self.star(self.cat, mid, 'todo').status_code, 403)
        self.assertEqual(self.cat.delete(f'/api/chat/message/{mid}/star').status_code, 403)
        self.assertFalse(ChatStar.objects.exists())

    def test_invalid_category_and_missing_message(self):
        mid = self.post_msg(self.ann, 'x').json()['id']
        self.assertEqual(self.star(self.ann, mid, 'urgent').status_code, 400)
        r = self.ann.post(f'/api/chat/message/{mid}/star', {}, content_type='application/json')
        self.assertEqual(r.status_code, 400)
        self.assertEqual(self.star(self.ann, 999999, 'todo').status_code, 404)
        self.assertEqual(self.ann.delete('/api/chat/message/999999/star').status_code, 404)
        self.assertEqual(self.ann.get('/api/chat/stars?category=urgent').status_code, 400)
        self.assertEqual(self.ann.get('/api/chat/stars?room_id=abc').status_code, 400)
        self.assertFalse(ChatStar.objects.exists())

    def test_deleted_message_drops_out(self):
        mid = self.post_msg(self.bob, 'oops').json()['id']
        self.star(self.ann, mid, 'followup')
        self.assertEqual(len(self.ann.get('/api/chat/stars').json()), 1)
        self.assertEqual(self.bob.delete(f'/api/chat/message/{mid}').status_code, 200)
        self.assertEqual(self.ann.get('/api/chat/stars').json(), [])
        self.assertEqual(self.star(self.ann, mid, 'todo').status_code, 404)

    def test_list_details_order_and_filters(self):
        now = _chat_now()
        other = ChatRoom.objects.create(name='Ops', is_group=True, created_by='ann@co.com',
                                        created_at=now, is_private=True)
        ChatMember.objects.create(room=other, employee_email='ann@co.com', joined_at=now, is_admin=True)
        a = self.post_msg(self.bob, 'budget review friday').json()['id']
        b = self.post_msg(self.ann, 'call the manager').json()['id']
        c = ChatMessage.objects.create(room=other, sender_email='ann@co.com', sender_name='Ann Lee', message='',
                                       created_at=now, attachment_name='roadmap.pdf',
                                       attachment_type='application/pdf').id
        for i, (mid, cat) in enumerate(((a, 'todo'), (b, 'manager'), (c, 'todo'))):
            self.assertEqual(self.star(self.ann, mid, cat).status_code, 200)
            ChatStar.objects.filter(message_id=mid).update(created_at=now - timedelta(minutes=10 - i))

        listed = self.ann.get('/api/chat/stars').json()
        self.assertEqual([x['id'] for x in listed], [c, b, a])   # newest star first
        first = listed[0]
        self.assertEqual((first['room_id'], first['room_label'], first['text'], first['category']),
                         (other.id, '#Ops', '📎 roadmap.pdf', 'todo'))
        self.assertTrue(first['starred_at'] and first['created_at'])
        # Every item says how many seconds ago its message was sent. All three
        # were created moments ago (stamped with _chat_now(), the same clock
        # age_seconds is measured against), so each is well under two minutes.
        for x in listed:
            self.assertIsInstance(x['age_seconds'], int)
            self.assertGreaterEqual(x['age_seconds'], 0)
            self.assertLess(x['age_seconds'], 120)
        self.assertEqual((listed[2]['sender_email'], listed[2]['sender_name']), ('bob@co.com', 'Bob Ray'))

        ids = lambda qs: [x['id'] for x in self.ann.get('/api/chat/stars' + qs).json()]  # noqa: E731
        self.assertEqual(ids(f'?room_id={self.room.id}'), [b, a])
        self.assertEqual(ids('?category=todo'), [c, a])
        self.assertEqual(ids('?q=BUDGET'), [a])
        self.assertEqual(ids('?q=roadmap'), [c])
        self.assertEqual(ids(f'?room_id={other.id}&category=manager'), [])

        # Leaving a room hides its stars.
        ChatMember.objects.filter(room=other, employee_email='ann@co.com').delete()
        self.assertEqual(ids(''), [b, a])
