"""The recruiter's Candidate Follow-up list reads InterviewLink.score.

Nothing used to copy the assessment result onto the link, so an interview that
really ran still rendered as "Score: 0/100". These tests pin the hand-off from
the saved recording to the link, and the branded shell every email now uses.
"""
import os
from unittest import mock
import sys

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'hrms_project.settings')

import django
from django.db import connection, reset_queries
from django.test import TestCase, Client, override_settings

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
django.setup()

from api import mailer
from api.models import AppUser, InterviewLink, InterviewRecording
from api.serializers import InterviewRecordingSerializer


class InterviewScoreTests(TestCase):
    def setUp(self):
        self.client = Client()
        self.link = InterviewLink.objects.create(
            name='srikanth', initials='S', role='data analyst',
            email='candidate@example.com', status='Active',
            platform='AI Interview (Eva)', candidate_token='tok-score',
        )

    def _post_recording(self, total=73, role='data analyst'):
        return self.client.post('/api/interview-recordings', data={
            'candidateName': 'srikanth', 'candidateEmail': 'candidate@example.com',
            'role': role, 'duration': 300, 'verdict': 'HOLD', 'totalScore': total,
            'techScore': 30, 'commScore': 21, 'integrityScore': 22,
            'transcript': 'Q1: ...', 'responses': [],
        }, content_type='application/json')

    def _upload_video(self, rec_id):
        # The interview is complete only once its video is on the server.
        with mock.patch('api.video_processor.save_interview_video', return_value={'ok': True}):
            return self.client.post(f'/api/interview-recordings/{rec_id}/video', data=b'\x1a\x45\xdf\xa3fake-webm-video',
                                    content_type='video/webm')

    def test_saving_a_recording_copies_the_score_onto_the_link(self):
        self.assertEqual(self.link.score, 0)

        resp = self._post_recording(total=73)
        self.assertEqual(resp.status_code, 201)
        self.assertEqual(self._upload_video(resp.json()['id']).status_code, 200)

        self.link.refresh_from_db()
        self.assertEqual(self.link.score, 73, 'follow-up list would still show 0/100')
        self.assertEqual(self.link.status, 'Completed')
        self.assertIsNotNone(self.link.completed_at)

    def test_a_missing_score_still_completes_the_interview(self):
        """Completion must never hinge on a score being present.

        (A non-numeric totalScore is rejected by the serializer with 400 before
        this code runs, so the case worth covering here is the field's absence.)
        """
        resp = self.client.post('/api/interview-recordings', data={
            'candidateName': 'srikanth', 'candidateEmail': 'candidate@example.com',
            'role': 'data analyst', 'verdict': 'HOLD',
            'transcript': '', 'responses': [],
        }, content_type='application/json')
        self.assertEqual(resp.status_code, 201)
        self._upload_video(resp.json()['id'])

        self.link.refresh_from_db()
        self.assertEqual(self.link.status, 'Completed')
        self.assertIsNotNone(self.link.completed_at)
        self.assertEqual(self.link.score, 0)

    def test_score_lands_on_the_matching_role_only(self):
        other = InterviewLink.objects.create(
            name='srikanth', initials='S', role='data engineer',
            email='candidate@example.com', status='Active',
            candidate_token='tok-other-role',
        )
        self._upload_video(self._post_recording(total=88, role='data analyst').json()['id'])

        self.link.refresh_from_db()
        other.refresh_from_db()
        self.assertEqual(self.link.score, 88)
        self.assertEqual(other.score, 0, 'a different role must not be marked')
        self.assertEqual(other.status, 'Active')


class VideoRequiredTests(InterviewScoreTests):
    """The video is mandatory: without it the interview is not complete and the
    candidate's link stays usable."""

    def test_answers_without_video_leave_the_interview_incomplete(self):
        resp = self._post_recording(total=73)
        self.assertEqual(resp.status_code, 201)
        self.link.refresh_from_db()
        self.assertEqual((self.link.status, self.link.completed_at, self.link.score), ('Active', None, 0))
        rec = InterviewRecording.objects.get(pk=resp.json()['id'])
        self.assertFalse(rec.has_video)

    def test_the_video_upload_completes_it(self):
        rec_id = self._post_recording(total=73).json()['id']
        self._upload_video(rec_id)
        self.link.refresh_from_db()
        self.assertEqual((self.link.status, self.link.score), ('Completed', 73))


class TranscriptTests(TestCase):
    """The recordings viewer renders each answer from `responses`, so the API
    must round-trip the question, the round and the candidate's speech."""

    def setUp(self):
        self.client = Client()
        # Listing recordings needs a resolvable identity AND recruitment.view;
        # only the candidate's POST is anonymous. hrms-actor.js attaches this
        # header in the browser. No role_ref => the legacy 'admin' string grants
        # Super Admin, which is the simplest way to satisfy the check here.
        self.viewer = AppUser.objects.create(
            email='viewer@example.com', status='active', role='admin',
        )

    def test_responses_round_trip_question_round_and_answer(self):
        resp = self.client.post('/api/interview-recordings', data={
            'candidateName': 'srikanth', 'candidateEmail': 'candidate@example.com',
            'role': 'data analyst', 'verdict': 'HOLD', 'totalScore': 55,
            'transcript': 'Q1 · Technical\nEva: Explain indexing.\nCandidate: I used B-tree indexes.',
            'responses': [
                {'q': 'Explain indexing.', 'stageGroup': 'Technical', 'type': 'TECHNICAL',
                 'transcript': 'I used B-tree indexes.'},
                {'q': 'Tell me about a conflict.', 'stageGroup': 'HR Round', 'type': 'BEHAVIORAL',
                 'transcript': 'We disagreed on scope and I set up a call.'},
            ],
        }, content_type='application/json')
        self.assertEqual(resp.status_code, 201)

        rec = InterviewRecording.objects.get(candidate_email='candidate@example.com')
        listed = self.client.get('/api/interview-recordings?full=1',
                                 HTTP_X_USER_EMAIL=self.viewer.email)
        self.assertEqual(listed.status_code, 200)
        row = next(r for r in listed.json() if r['id'] == rec.id)

        self.assertEqual(len(row['responses']), 2)
        first, second = row['responses']
        self.assertEqual(first['q'], 'Explain indexing.')
        self.assertEqual(first['stageGroup'], 'Technical')
        self.assertEqual(first['transcript'], 'I used B-tree indexes.')
        self.assertEqual(second['stageGroup'], 'HR Round')

    def test_list_omits_large_details_but_keeps_row_metadata(self):
        resp = self.client.post('/api/interview-recordings', data={
            'candidateName': 'srikanth', 'candidateEmail': 'candidate@example.com',
            'role': 'data analyst', 'verdict': 'HOLD', 'totalScore': 55,
            'transcript': 'A long interview transcript.',
            'responses': [{'q': 'Explain indexing.', 'transcript': 'B-tree indexes.'}],
        }, content_type='application/json')
        self.assertEqual(resp.status_code, 201)

        from django.db import connection
        from django.test.utils import CaptureQueriesContext

        with CaptureQueriesContext(connection) as queries:
            listed = self.client.get(
                '/api/interview-recordings',
                HTTP_X_USER_EMAIL=self.viewer.email,
            )
        self.assertEqual(listed.status_code, 200)
        row = listed.json()[0]

        self.assertEqual(row['candidateName'], 'srikanth')
        self.assertEqual(row['totalScore'], 55)
        self.assertFalse(row['hasVideo'])
        for field in ('transcript', 'responses', 'aiEvaluation',
                      'executiveSummary', 'round2Questions'):
            self.assertNotIn(field, row)

        # The whole point of the light list: it must never read a blob column,
        # which is what made the Recordings tab crawl on the live database.
        sql = ' '.join(q['sql'] for q in queries.captured_queries
                       if 'interview_recordings' in q['sql'])
        self.assertNotIn('video_buffer', sql)
        self.assertNotIn('recording_data', sql)

        full = self.client.get('/api/interview-recordings?full=1',
                               HTTP_X_USER_EMAIL=self.viewer.email)
        self.assertEqual(full.json()[0]['transcript'], 'A long interview transcript.')

    def test_has_video_flag_tracks_uploaded_video_without_blob_reads(self):
        resp = self.client.post('/api/interview-recordings', data={
            'candidateName': 'srikanth', 'candidateEmail': 'video@example.com',
            'role': 'data analyst', 'verdict': 'HOLD', 'responses': [],
        }, content_type='application/json')
        rec_id = resp.json()['id']
        # Legacy path: a base64 recording stored in the row.
        self.client.put(f'/api/interview-recordings/{rec_id}',
                        data={'recordingData': 'AAAA'}, content_type='application/json',
                        HTTP_X_USER_EMAIL=self.viewer.email)
        listed = self.client.get('/api/interview-recordings',
                                 HTTP_X_USER_EMAIL=self.viewer.email)
        row = next(r for r in listed.json() if r['id'] == rec_id)
        self.assertTrue(row['hasVideo'])
        self.assertTrue(row['hasRecording'])
        self.assertEqual(row['videoUrl'], f'/api/interview-recordings/{rec_id}/video')
        # The detail view no longer ships the base64 copy unless asked.
        detail = self.client.get(f'/api/interview-recordings/{rec_id}',
                                 HTTP_X_USER_EMAIL=self.viewer.email)
        self.assertNotIn('recordingData', detail.json())
        full = self.client.get(f'/api/interview-recordings/{rec_id}?full=1',
                               HTTP_X_USER_EMAIL=self.viewer.email)
        self.assertEqual(full.json()['recordingData'], 'AAAA')

    def test_saved_transcript_contains_both_voices(self):
        """The flat transcript is the export/fallback view — it must not drop
        Eva's question the way the old "Q1: <answer>" format did."""
        self.client.post('/api/interview-recordings', data={
            'candidateName': 'srikanth', 'candidateEmail': 'both@example.com',
            'role': 'data analyst', 'verdict': 'HOLD',
            'transcript': 'Q1 · Technical\nEva: Explain indexing.\nCandidate: I used B-tree indexes.',
            'responses': [],
        }, content_type='application/json')

        rec = InterviewRecording.objects.get(candidate_email='both@example.com')
        self.assertIn('Eva:', rec.transcript)
        self.assertIn('Candidate:', rec.transcript)


class BrandedEmailTests(TestCase):
    """Every outbound mail shares one header and footer; only content varies."""

    def test_shell_carries_the_brand_header_and_footer(self):
        html = mailer.render_branded(title='Anything', intro='Body copy.')
        for fragment in ('EverSoft Technologies LLC', 'Human Resources Department',
                         'system-generated email', 'Warm regards', 'EverSoft HR Team'):
            self.assertIn(fragment, html)

    def test_details_card_skips_empty_values(self):
        card = mailer.render_details_card('Interview Details', [
            ('Position', 'data analyst'),
            ('Interviewer', ''),          # not set → row omitted, no blank line
            ('Duration', '45 min'),
        ])
        self.assertIn('data analyst', card)
        self.assertIn('45 min', card)
        self.assertNotIn('Interviewer', card)

    def test_details_card_is_empty_when_nothing_to_show(self):
        self.assertEqual(mailer.render_details_card('Interview Details', [('a', '')]), '')

    def test_cta_renders_button_and_raw_link(self):
        cta = mailer.render_cta('https://example.com/x', 'Join Interview')
        self.assertIn('Join Interview', cta)
        # twice as href (button + fallback) and once as the visible link text
        self.assertEqual(cta.count('https://example.com/x'), 3)
        self.assertEqual(mailer.render_cta('', 'Join'), '')


class RecordingListDoesNotLoadBlobsTests(TestCase):
    """GET /api/interview-recordings must never touch the video columns.

    to_representation used getattr(instance, '_has_video', instance.video_buffer).
    Python evaluates a getattr default eagerly, so the deferred LONGBLOB was read
    on every row even though the annotation was present — one extra SELECT per
    row per column, each pulling a whole video. That is what made this endpoint
    502 in production.
    """

    def setUp(self):
        for i in range(3):
            InterviewRecording.objects.create(
                candidate_name=f'c{i}', candidate_email=f'c{i}@example.com',
                role='data analyst', verdict='HOLD', total_score=50,
                video_buffer=b'\x00' * 2048, video_mime='video/webm',
                transcript='Q1', responses=[],
            )

    def test_serializing_the_list_issues_no_extra_queries(self):
        from api.views import _recording_list_qs

        with override_settings(DEBUG=True):
            reset_queries()
            rows = list(_recording_list_qs())
            after_fetch = len(connection.queries)
            InterviewRecordingSerializer(rows, many=True).data
            extra = len(connection.queries) - after_fetch

        self.assertEqual(len(rows), 3)
        self.assertEqual(extra, 0, f'{extra} extra queries — the blob columns are being loaded again')

    def test_has_video_is_still_correct_in_both_paths(self):
        from api.views import _recording_list_qs

        listed = InterviewRecordingSerializer(_recording_list_qs(), many=True).data
        self.assertTrue(all(r['hasVideo'] for r in listed))
        self.assertTrue(all(not r['hasRecording'] for r in listed))

        # Detail path is unannotated, so it exercises the lazy fallback.
        one = InterviewRecording.objects.first()
        detail = InterviewRecordingSerializer(one).data
        self.assertTrue(detail['hasVideo'])
        self.assertFalse(detail['hasRecording'])

    def test_a_recording_with_no_video_reports_false(self):
        InterviewRecording.objects.create(
            candidate_name='novideo', candidate_email='nv@example.com',
            role='data analyst', verdict='HOLD', transcript='', responses=[],
        )
        from api.views import _recording_list_qs
        row = next(r for r in InterviewRecordingSerializer(_recording_list_qs(), many=True).data
                   if r['candidateName'] == 'novideo')
        self.assertFalse(row['hasVideo'])
