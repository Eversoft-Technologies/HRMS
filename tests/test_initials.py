"""Avatar initials are LETTERS only: no brackets, dots, digits or other symbols."""
from django.test import SimpleTestCase, TestCase

from api.models import AppUser, UserProfile
from api.org_views import initials_of, person_card


class InitialsOfTests(SimpleTestCase):
    def test_a_bracketed_note_is_not_part_of_the_name(self):
        self.assertEqual(initials_of('Sneha Gunisetty (Demo)'), 'SG')
        self.assertEqual(initials_of('Babu (Demo)'), 'B')
        self.assertEqual(initials_of('Priya Nair [contractor]'), 'PN')

    def test_symbols_and_digits_never_appear(self):
        self.assertEqual(initials_of('A. Srikanth'), 'AS')
        self.assertEqual(initials_of("Mary-Jane O'Neil"), 'MO')
        self.assertEqual(initials_of('123 John 456'), 'J')
        self.assertEqual(initials_of('  - Ravi  # Kumar  '), 'RK')

    def test_the_first_and_last_real_word_are_used(self):
        self.assertEqual(initials_of('Venkata Satya Narayana Murthy Kolluru'), 'VK')
        self.assertEqual(initials_of('madonna'), 'M')

    def test_non_latin_letters_work_and_are_upper_cased(self):
        self.assertEqual(initials_of('élodie dupont'), 'ÉD')
        self.assertEqual(initials_of('अनीता शर्मा')[:1], 'अ')

    def test_a_name_with_no_letters_falls_back(self):
        self.assertEqual(initials_of('(((  )))'), 'EM')
        self.assertEqual(initials_of(''), 'EM')
        self.assertEqual(initials_of(None, fallback='?'), '?')
        self.assertEqual(initials_of('(Demo)'), 'D')                  # only a bracket: use what is there

    def test_every_result_is_letters_only(self):
        for name in ('A(', '(x) (y)', 'J. R. R. Tolkien', 'Dr. #1 Fan', 'Zoë-Ann (HR)', '9 to 5'):
            out = initials_of(name)
            self.assertTrue(out.isalpha(), (name, out))


class PersonCardTests(TestCase):
    def test_the_shared_person_card_uses_clean_initials(self):
        AppUser.objects.create(email='ini.test@example.com', full_name='Sneha Gunisetty (Demo)', password='x',
                               role='employee', status='active')
        UserProfile.objects.create(email='ini.test@example.com', first_name='Sneha', last_name='Gunisetty (Demo)')
        card = person_card('ini.test@example.com')
        self.assertEqual(card['initials'], 'SG')
        self.assertTrue(card['initials'].isalpha())
