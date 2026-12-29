"""Candidate portal: the (x) on an uploaded required document removes it so the
candidate can upload the right one. The file is only deactivated (version
history stays), a document HR already verified cannot be removed, and the link
must still be valid."""
import base64
from datetime import timedelta

from django.test import Client, TestCase
from django.utils import timezone

from api.models import CandidateDocument, HrVerification, OnboardingCandidate

PDF = base64.b64encode(b'%PDF-1.4 fake').decode()
REQUESTED = [
    {'type': 'ssn', 'label': 'SSN', 'required': True, 'sendToCandidate': True},
    {'type': 'custom_nda', 'label': 'NDA', 'required': False, 'sendToCandidate': True},
]


class PortalRemoveDocumentTests(TestCase):
    def setUp(self):
        self.cand = OnboardingCandidate.objects.create(
            first_name='Cand', last_name='Rm', email='cand.rm@example.com',
            portal_token='tok-rm', requested_docs=REQUESTED)
        self.c = Client()

    def upload(self, doc_type='ssn', name='a.pdf'):
        return self.c.post('/api/public/onboarding/upload-document',
                           {'token': 'tok-rm', 'docType': doc_type, 'fileName': name,
                            'fileMime': 'application/pdf', 'fileData': PDF,
                            'label': 'NDA', 'isCustom': doc_type.startswith('custom_')},
                           content_type='application/json')

    def remove(self, doc_type='ssn', token='tok-rm'):
        return self.c.post('/api/public/onboarding/remove-document',
                           {'token': token, 'docType': doc_type}, content_type='application/json')

    def active(self, doc_type='ssn'):
        return CandidateDocument.objects.filter(candidate=self.cand, doc_type=doc_type, is_active=True)

    def test_remove_then_upload_another(self):
        self.assertEqual(self.upload(name='wrong.pdf').status_code, 200)
        self.assertEqual(self.remove().status_code, 200)
        self.assertFalse(self.active().exists())
        forms = self.c.get('/api/public/onboarding/forms?token=tok-rm').json()
        self.assertEqual(forms['uploadedDocs'], [])       # item is Pending again
        self.assertEqual(self.upload(name='right.pdf').status_code, 200)
        self.assertEqual(self.active().get().file_name, 'right.pdf')
        # history is kept: the removed row is still there, just inactive
        self.assertEqual(CandidateDocument.objects.filter(candidate=self.cand, doc_type='ssn').count(), 2)

    def test_custom_document_can_be_removed(self):
        self.assertEqual(self.upload('custom_nda').status_code, 200)
        self.assertEqual(self.remove('custom_nda').status_code, 200)
        self.assertFalse(self.active('custom_nda').exists())

    def test_nothing_to_remove_is_404(self):
        self.assertEqual(self.remove().status_code, 404)

    def test_bad_or_expired_link_is_refused(self):
        self.upload()
        self.assertEqual(self.remove(token='nope').status_code, 404)
        self.assertEqual(self.c.post('/api/public/onboarding/remove-document',
                                     {'docType': 'ssn'}, content_type='application/json').status_code, 400)
        self.cand.portal_token_expires_at = timezone.now() - timedelta(days=1)
        self.cand.save()
        self.assertEqual(self.remove().status_code, 400)
        self.assertTrue(self.active().exists())

    def test_only_this_candidates_document_is_touched(self):
        other = OnboardingCandidate.objects.create(
            first_name='Other', last_name='Cand', email='other.rm@example.com',
            portal_token='tok-other', requested_docs=REQUESTED)
        CandidateDocument.objects.create(candidate=other, doc_type='ssn', file_name='o.pdf', file_data=PDF)
        self.assertEqual(self.remove().status_code, 404)
        self.assertTrue(CandidateDocument.objects.filter(candidate=other, is_active=True).exists())

    def test_hr_verified_document_cannot_be_removed(self):
        self.upload()
        HrVerification.objects.create(candidate=self.cand, ssn_verified=True)
        r = self.remove()
        self.assertEqual(r.status_code, 409, r.content)
        self.assertTrue(self.active().exists())
