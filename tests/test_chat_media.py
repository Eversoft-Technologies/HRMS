"""Team chat: View Media Files (GET /api/chat/rooms/<id>/media)."""
import base64
import os
import tempfile
from datetime import datetime, timedelta

from django.test import override_settings

from api.models import ChatMessage, ChatRoom
from api.timeutil import reset_company_tz_cache
from api.views import _chat_now

from tests.test_chat_access_and_extras import ChatTestBase


class ChatMediaTests(ChatTestBase):
    def msg(self, sender='ann@co.com', text='', at=None, **fields):
        name = {'ann@co.com': 'Ann Lee', 'bob@co.com': 'Bob Ray'}.get(sender, sender)
        return ChatMessage.objects.create(room=self.room, sender_email=sender, sender_name=name, message=text,
                                          created_at=at or _chat_now(), **fields)

    def media(self, client=None, **params):
        return (client or self.ann).get(f'/api/chat/rooms/{self.room.id}/media', params)

    def ids(self, **params):
        r = self.media(**params)
        self.assertEqual(r.status_code, 200, r.content)
        return [x['id'] for x in r.json()['items']]

    # --- access and validation -------------------------------------------
    def test_access_and_bad_params(self):
        self.assertEqual(self.media(self.cat, kind='image').status_code, 403)
        self.assertEqual(self.ann.get('/api/chat/rooms/999999/media?kind=image').status_code, 404)
        self.assertEqual(self.media().status_code, 400)                       # kind missing
        self.assertEqual(self.media(kind='bogus').status_code, 400)
        self.assertEqual(self.media(kind='image', limit='abc').status_code, 400)
        self.assertEqual(self.media(kind='image', before='abc').status_code, 400)
        self.assertEqual(self.media(kind='image', before='999999').status_code, 400)
        self.assertEqual(self.media(kind='image', **{'from': 'yesterday'}).status_code, 400)
        self.assertEqual(self.media(kind='image', **{'from': '2026-11-30T00:00:00'}).status_code, 400)  # no offset
        self.assertEqual(self.media(kind='image', to='2026-13-01T00:00:00+05:30').status_code, 400)

    # --- tabs ------------------------------------------------------------
    def test_each_kind_lands_in_its_tab(self):
        img = self.msg(attachment_name='a.png', attachment_type='image/png').id
        vid = self.msg(attachment_name='clip.MP4', attachment_type='').id         # no type: by extension
        aud = self.msg(attachment_name='voice.ogg', attachment_type='audio/ogg').id
        pdf = self.msg(attachment_name='report.pdf', attachment_type='application/pdf').id
        odd = self.msg(attachment_name='notes.txt', attachment_type=None).id      # no type, unknown extension
        fake = self.msg(attachment_name='photo.png', attachment_type='application/pdf').id  # type wins
        self.msg(text='plain text, no attachment')
        link = self.msg(text='see https://example.com/x').id

        self.assertEqual(self.ids(kind='image'), [img])
        self.assertEqual(self.ids(kind='video'), [vid])
        self.assertEqual(self.ids(kind='audio'), [aud])
        self.assertEqual(set(self.ids(kind='file')), {pdf, odd, fake})
        self.assertEqual(self.ids(kind='link'), [link])

    def test_deleted_hidden_and_thread_replies_included(self):
        parent = self.msg(text='look')
        self.msg(attachment_name='gone.png', attachment_type='image/png', is_deleted=True)
        self.msg(text='https://gone.example.com', is_deleted=True)
        reply = self.msg(sender='bob@co.com', attachment_name='r.png', attachment_type='image/png',
                         reply_to_id=parent.id).id
        self.assertEqual(self.ids(kind='image'), [reply])
        self.assertEqual(self.ids(kind='link'), [])

    def test_two_links_in_one_message_give_two_items(self):
        m = self.msg(text='a https://one.example.com and http://two.example.com/p?q=1 done')
        items = self.media(kind='link').json()['items']
        self.assertEqual([x['name'] for x in items], ['https://one.example.com', 'http://two.example.com/p?q=1'])
        for x in items:
            self.assertEqual((x['id'], x['kind'], x['url'], x['type'], x['size']), (m.id, 'link', x['name'], None, None))

    # --- filters ---------------------------------------------------------
    def test_shared_by_and_search(self):
        a = self.msg(attachment_name='Budget.xlsx', attachment_type='application/vnd.ms-excel').id
        b = self.msg(sender='bob@co.com', attachment_name='roadmap.pdf', attachment_type='application/pdf').id
        la = self.msg(text='https://github.com/org/repo').id
        lb = self.msg(sender='bob@co.com', text='https://docs.example.com and https://github.com/org/other').id

        self.assertEqual(self.ids(kind='file', shared_by='bob@co.com'), [b])
        self.assertEqual(self.ids(kind='file', shared_by='ANN@co.com'), [a])
        self.assertEqual(self.ids(kind='link', shared_by='bob@co.com'), [lb, lb])
        self.assertEqual(self.ids(kind='file', q='BUDGET'), [a])
        items = self.media(kind='link', q='GitHub').json()['items']
        self.assertEqual([(x['id'], x['name']) for x in items],
                         [(lb, 'https://github.com/org/other'), (la, 'https://github.com/org/repo')])

    @override_settings(TIME_ZONE='Asia/Kolkata')
    def test_date_range_with_a_non_ist_offset(self):
        reset_company_tz_cache()
        self.addCleanup(reset_company_tz_cache)
        at = datetime(2026, 11, 30, 13, 30)        # 13:30 IST == 00:00 at UTC-8
        mid = self.msg(attachment_name='a.png', attachment_type='image/png', at=at).id
        self.msg(attachment_name='old.png', attachment_type='image/png', at=at - timedelta(days=2))

        self.assertEqual(self.ids(kind='image', **{'from': '2026-11-30T00:00:00-08:00'}), [mid])
        self.assertEqual(self.ids(kind='image', **{'from': '2026-11-30T00:00:01-08:00'}), [])
        self.assertEqual(self.ids(kind='image', **{'from': '2026-11-29T00:00:00-08:00',
                                                   'to': '2026-11-30T00:00:00-08:00'}), [mid])   # to is inclusive
        self.assertEqual(self.ids(kind='image', to='2026-11-29T23:59:59-08:00', **{'from': '2026-11-29T00:00:00-08:00'}), [])
        self.assertEqual(self.ids(kind='image', **{'from': '2026-11-30T08:00:00Z'}), [mid])
        # An unencoded "+05:30" arrives as " 05:30" and is still understood.
        r = self.ann.get(f'/api/chat/rooms/{self.room.id}/media?kind=image&from=2026-11-30T13:30:00+05:30')
        self.assertEqual([x['id'] for x in r.json()['items']], [mid])

    # --- paging ----------------------------------------------------------
    def test_before_and_limit_paging(self):
        now = _chat_now()
        ids = [self.msg(attachment_name=f'{i}.png', attachment_type='image/png',
                        at=now - timedelta(minutes=10 - i)).id for i in range(5)]
        newest_first = ids[::-1]

        r = self.media(kind='image', limit=2).json()
        self.assertEqual([x['id'] for x in r['items']], newest_first[:2])
        r = self.media(kind='image', limit=2, before=r['next_before']).json()
        self.assertEqual([x['id'] for x in r['items']], newest_first[2:4])
        r = self.media(kind='image', limit=2, before=r['next_before']).json()
        self.assertEqual([x['id'] for x in r['items']], newest_first[4:])
        self.assertIsNone(r['next_before'])
        self.assertEqual(len(self.media(kind='image', limit=999).json()['items']), 5)   # capped, not an error

    def test_same_second_messages_page_by_id(self):
        at = _chat_now().replace(microsecond=0)
        ids = [self.msg(attachment_name=f'{i}.png', attachment_type='image/png', at=at).id for i in range(3)]
        r = self.media(kind='image', limit=2).json()
        self.assertEqual([x['id'] for x in r['items']], [ids[2], ids[1]])
        r = self.media(kind='image', limit=2, before=r['next_before']).json()
        self.assertEqual(([x['id'] for x in r['items']], r['next_before']), ([ids[0]], None))

    def test_link_paging_keeps_a_message_together(self):
        now = _chat_now()
        a = self.msg(text='https://a.example.com', at=now - timedelta(minutes=3)).id
        b = self.msg(text='https://b1.example.com https://b2.example.com', at=now - timedelta(minutes=2)).id
        self.msg(text='no links here', at=now - timedelta(minutes=1))
        c = self.msg(text='https://c.example.com', at=now).id

        r = self.media(kind='link', limit=2).json()
        self.assertEqual([x['id'] for x in r['items']], [c, b, b])   # b's two links stay together
        self.assertEqual(r['next_before'], b)
        r = self.media(kind='link', limit=2, before=b).json()
        self.assertEqual(([x['id'] for x in r['items']], r['next_before']), ([a], None))

    # --- size, url, age --------------------------------------------------
    def test_base64_size_is_exact(self):
        for n in (10, 11, 12):          # 2, 1 and 0 "=" padding characters
            data = 'data:application/pdf;base64,' + base64.b64encode(b'x' * n).decode()
            self.msg(attachment_name=f'{n}.pdf', attachment_type='application/pdf', attachment_data=data)
        raw = base64.b64encode(b'y' * 7).decode()           # no data: header
        self.msg(attachment_name='raw.bin', attachment_type='application/octet-stream', attachment_data=raw)
        sizes = {x['name']: x['size'] for x in self.media(kind='file').json()['items']}
        self.assertEqual(sizes, {'10.pdf': 10, '11.pdf': 11, '12.pdf': 12, 'raw.bin': 7})

    def test_disk_size_url_and_age(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, 'media', 'chat_uploads'))
            with open(os.path.join(tmp, 'media', 'chat_uploads', 'f.pdf'), 'wb') as fh:
                fh.write(b'z' * 1234)
            with open(os.path.join(tmp, 'secret.txt'), 'wb') as fh:
                fh.write(b's' * 50)
            on_disk = self.msg(attachment_name='f.pdf', attachment_type='application/pdf',
                               attachment_path='chat_uploads/f.pdf').id
            missing = self.msg(attachment_name='m.pdf', attachment_type='application/pdf',
                               attachment_path='chat_uploads/missing.pdf').id
            outside = self.msg(attachment_name='s.pdf', attachment_type='application/pdf',
                               attachment_path='../secret.txt').id
            with override_settings(BASE_DIR=tmp):
                items = {x['id']: x for x in self.media(kind='file').json()['items']}
        self.assertEqual(items[on_disk]['size'], 1234)
        self.assertIsNone(items[missing]['size'])
        self.assertIsNone(items[outside]['size'])       # never reads outside the chat media folder
        x = items[on_disk]
        self.assertTrue(x['url'].startswith(f'/api/chat/attachment/{on_disk}?t='))
        self.assertEqual((x['name'], x['type'], x['kind'], x['room_id']), ('f.pdf', 'application/pdf', 'file', self.room.id))
        self.assertEqual((x['sender_email'], x['sender_name']), ('ann@co.com', 'Ann Lee'))
        self.assertTrue(x['created_at'])
        self.assertIsInstance(x['age_seconds'], int)
        self.assertGreaterEqual(x['age_seconds'], 0)
        self.assertLess(x['age_seconds'], 120)

    def test_other_rooms_are_not_listed(self):
        other = ChatRoom.objects.create(name='Ops', is_group=True, created_by='ann@co.com',
                                        created_at=_chat_now(), is_private=True)
        ChatMessage.objects.create(room=other, sender_email='ann@co.com', sender_name='Ann Lee', message='',
                                   created_at=_chat_now(), attachment_name='x.png', attachment_type='image/png')
        self.assertEqual(self.ids(kind='image'), [])
