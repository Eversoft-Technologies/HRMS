"""Expense claim receipts may be Word files (.doc / .docx) as well as PDF/PNG/JPG.
Other uploads (tax proofs, statutory forms) keep their PDF/image-only rule."""
import base64
import io
import zipfile
from datetime import date, datetime, timedelta

import jwt
from django.conf import settings
from django.test import Client, SimpleTestCase, TestCase

from api.models import AppUser, ExpenseClaim, UserProfile
from api.payroll_ext import security

DOCX = security.DOCX_MIME
DOC = security.DOC_MIME
PNG = base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'\x00' * 64).decode()
OLE = b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1' + b'\x00' * 64


def client(email):
    token = jwt.encode({'email': email, 'exp': datetime.utcnow() + timedelta(minutes=30)},
                       settings.SECRET_KEY, algorithm='HS256')
    return Client(HTTP_X_USER_EMAIL=email, HTTP_AUTHORIZATION='Bearer ' + token)


def real_docx():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr('[Content_Types].xml', '<Types/>')
        z.writestr('word/document.xml', '<w:document xmlns:w="x"><w:body/></w:document>')
    return buf.getvalue()


def b64(raw):
    return base64.b64encode(raw).decode()


class CheckUploadTests(SimpleTestCase):
    def test_word_is_refused_unless_the_caller_allows_it(self):
        raw, why = security.check_upload(b64(real_docx()), DOCX)               # tax proofs, forms…
        self.assertIsNone(raw)
        self.assertIn('PDF, PNG or JPG', why)

    def test_docx_and_doc_are_accepted_when_allowed(self):
        raw, why = security.check_upload(b64(real_docx()), DOCX, allow_word=True)
        self.assertEqual((bool(raw), why), (True, ''))
        raw, why = security.check_upload(b64(OLE), DOC, allow_word=True)
        self.assertEqual((bool(raw), why), (True, ''))

    def test_the_content_must_match_the_type(self):
        for data, mime in ((b'plain text', DOCX), (b'plain text', DOC), (OLE, DOCX), (real_docx(), DOC)):
            raw, why = security.check_upload(b64(data), mime, allow_word=True)
            self.assertIsNone(raw, (data[:6], mime))
            self.assertIn('does not match', why)

    def test_a_zip_that_is_not_a_word_file_is_refused(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as z:
            z.writestr('notes.txt', 'hello')
        raw, why = security.check_upload(b64(buf.getvalue()), DOCX, allow_word=True)
        self.assertIsNone(raw)
        self.assertIn('does not match', why)

    def test_size_limit_and_other_types_still_apply(self):
        big = real_docx() + b'0' * (5 * 1024 * 1024)
        self.assertIsNone(security.check_upload(b64(big), DOCX, 5, allow_word=True)[0])
        for mime in ('application/zip', 'text/plain', 'application/vnd.ms-excel'):
            raw, why = security.check_upload(b64(b'PK\x03\x04 x'), mime, allow_word=True)
            self.assertIsNone(raw)
            self.assertIn('Word', why)


class ExpenseReceiptWordTests(TestCase):
    EMP, MGR = 'priya.receipt@co.com', 'mgr.receipt@co.com'

    def setUp(self):
        for email, name in ((self.EMP, 'Priya Sharma'), (self.MGR, 'Manoj Gupta')):
            AppUser.objects.create(email=email, full_name=name, password='x', role='employee')
        UserProfile.objects.create(email=self.EMP, first_name='Priya', last_name='Sharma', manager_email=self.MGR,
                                   start_date=date(2019, 4, 1), level='L4')

    def submit(self, **kw):
        body = {'category': 'travel', 'amount': '900', 'expenseDate': str(date.today() - timedelta(days=2)),
                'description': 'Hotel bill', 'receiptData': b64(real_docx()), 'receiptMime': DOCX,
                'receiptName': 'hotel-bill.docx'}
        body.update(kw)
        return client(self.EMP).post('/api/me/pay/expenses', body, content_type='application/json')

    def test_a_claim_with_a_word_receipt_is_accepted_and_can_be_read_back(self):
        r = self.submit()
        self.assertEqual(r.status_code, 201, r.content)
        c = ExpenseClaim.objects.get()
        self.assertEqual((c.receipt_mime, c.receipt_name), (DOCX, 'hotel-bill.docx'))
        got = client(self.EMP).get(f'/api/me/pay/expenses/{c.id}/receipt').json()
        self.assertEqual((got['mime'], got['name']), (DOCX, 'hotel-bill.docx'))
        self.assertEqual(base64.b64decode(got['data']), real_docx())
        self.assertEqual(client(self.MGR).get(f'/api/me/pay/expenses/{c.id}/receipt').status_code, 200)

    def test_an_old_doc_receipt_is_accepted(self):
        r = self.submit(receiptData=b64(OLE), receiptMime=DOC, receiptName='bill.doc')
        self.assertEqual(r.status_code, 201, r.content)

    def test_a_fake_word_receipt_and_other_types_are_refused(self):
        self.assertEqual(self.submit(receiptData=b64(b'not a zip')).status_code, 400)
        self.assertEqual(self.submit(receiptData=b64(b'a,b,c'), receiptMime='text/csv').status_code, 400)
        self.assertEqual(ExpenseClaim.objects.count(), 0)

    def test_pdf_and_images_still_work(self):
        self.assertEqual(self.submit(receiptData=PNG, receiptMime='image/png', receiptName='a.png').status_code, 201)
