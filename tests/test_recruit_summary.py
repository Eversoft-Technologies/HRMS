"""GET /api/recruit/summary: the Recruit page's single, lean request.

It replaces three full-list downloads (jobs, interviews, resume scores) that carried whole resumes,
job descriptions and question sets. It must give the page exactly the fields it reads, in the same
order as the full lists, and nothing heavy."""
from django.test import Client, TestCase

from api.models import AppUser, InterviewLink, JobPost, ResumeScore

BIG = 'x' * 50000


class RecruitSummaryTests(TestCase):
    def setUp(self):
        AppUser.objects.create(email='rec.admin@example.com', full_name='Rec Admin', password='x', role='admin',
                               status='active')
        self.client = Client(HTTP_X_USER_EMAIL='rec.admin@example.com')
        JobPost.objects.create(code='SUM1', title='Backend Engineer', dept='Engineering', status='Active',
                               openings=3, description=BIG)
        JobPost.objects.create(code='SUM2', title='QA Lead', dept='Quality', status='Closed', description=BIG)
        for i in range(3):
            InterviewLink.objects.create(
                name=f'Cand {i}', initials='C', role='QA', email=f'c{i}@example.com', status='Completed',
                interview_date='2026-11-20', interview_time='10:00', outcome='Selected', score=70 + i,
                resume_text=BIG, jd_text=BIG, interview_questions='["q1"]', candidate_token=f'tok{i}')
        for i in range(2):
            ResumeScore.objects.create(name=f'Res {i}', initials='R', role='Backend', score=80 + i,
                                       resume_text=BIG, jd_text=BIG, ai_summary=BIG)

    def get(self):
        return self.client.get('/api/recruit/summary')

    def test_returns_the_three_lists_with_the_fields_the_page_reads(self):
        r = self.get()
        self.assertEqual(r.status_code, 200, r.content)
        d = r.json()
        self.assertEqual(set(d), {'jobs', 'interviews', 'resumeScores'})
        self.assertEqual((len(d['jobs']), len(d['interviews']), len(d['resumeScores'])), (2, 3, 2))
        self.assertEqual({'title', 'dept', 'status', 'openings'} - set(d['jobs'][0]), set())
        self.assertEqual({'name', 'initials', 'role', 'score', 'status', 'interviewDate', 'outcome'} - set(d['interviews'][0]), set())
        self.assertEqual({'name', 'role', 'score'} - set(d['resumeScores'][0]), set())

    def test_nothing_heavy_is_sent(self):
        r = self.get()
        self.assertLess(len(r.content), 5000)                  # six 50 KB blobs in the database, none in the reply
        body = r.content.decode()
        self.assertNotIn(BIG[:100], body)
        for row in r.json()['interviews']:
            for heavy in ('resumeText', 'jdText', 'interviewQuestions', 'candidateToken', 'link'):
                self.assertNotIn(heavy, row)

    def test_same_order_and_values_as_the_full_lists(self):
        d = self.get().json()
        full_i = self.client.get('/api/interviews').json()
        self.assertEqual([x['id'] for x in d['interviews']], [x['id'] for x in full_i])
        for a, b in zip(d['interviews'], full_i):
            for k in ('name', 'role', 'score', 'status', 'interviewDate', 'time', 'outcome'):
                self.assertEqual(a[k], b[k], k)
        full_j = self.client.get('/api/jobs').json()
        self.assertEqual([x['id'] for x in d['jobs']], [x['id'] for x in full_j])
        full_r = self.client.get('/api/resume-scores').json()
        self.assertEqual([x['id'] for x in d['resumeScores']], [x['id'] for x in full_r])

    def test_needs_the_same_permission_as_the_full_lists(self):
        AppUser.objects.create(email='nobody@example.com', full_name='No Body', password='x', role='employee',
                               status='active')
        for who in ('nobody@example.com', ''):
            c = Client(HTTP_X_USER_EMAIL=who) if who else Client()
            r = c.get('/api/recruit/summary')
            self.assertIn(r.status_code, (401, 403), who)
            self.assertEqual(r.status_code, c.get('/api/jobs').status_code, who)   # exactly as the full list answers

    def test_the_number_of_queries_does_not_grow_with_the_data(self):
        from django.db import connection
        from django.test.utils import CaptureQueriesContext

        def count():
            with CaptureQueriesContext(connection) as cq:
                self.assertEqual(self.get().status_code, 200)
            return len(cq)

        before = count()
        InterviewLink.objects.bulk_create([InterviewLink(name=f'More {i}', initials='M', role='QA',
                                                         email=f'more{i}@example.com') for i in range(40)])
        ResumeScore.objects.bulk_create([ResumeScore(name=f'More {i}', initials='M', role='QA') for i in range(40)])
        self.assertEqual(count(), before)
