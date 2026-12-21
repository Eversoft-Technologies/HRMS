from django.contrib.auth.hashers import check_password
from django.test import TestCase, Client

from api.models import AppUser, EmployeeCompensation, EmployeeDirectoryEntry, UserProfile


class EmployeeDirectoryApiTests(TestCase):
    def setUp(self):
        AppUser.objects.create(
            email='admin@example.com',
            full_name='Admin User',
            password='password',
            role='admin',
        )
        self.client = Client(HTTP_X_USER_EMAIL='admin@example.com')

    def test_create_and_list_employee(self):
        response = self.client.post(
            '/api/employees',
            data={
                'fullName': 'Priya Sharma',
                'email': 'priya@company.com',
                'department': 'Engineering',
                'jobTitle': 'Software Engineer',
                'manager': 'Ankit R',
                'level': 'L4',
                'employmentType': 'Full-time',
                'location': 'Bengaluru / Remote',
                'annualCtc': '2800000',
                'startDate': '2026-09-01',
            },
            content_type='application/json',
        )

        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()['firstName'], 'Priya')
        self.assertEqual(response.json()['annualCtc'], '2800000.00')
        self.assertEqual(UserProfile.objects.get(email='priya@company.com').designation, 'Software Engineer')

        listing = self.client.get('/api/employees')
        self.assertEqual(listing.status_code, 200)
        self.assertEqual(listing.json()[0]['email'], 'priya@company.com')

    def test_duplicate_email_is_rejected(self):
        UserProfile.objects.create(email='priya@company.com', first_name='Priya')
        response = self.client.post(
            '/api/employees',
            data={
                'fullName': 'Priya Sharma',
                'email': 'PRIYA@COMPANY.COM',
                'department': 'Engineering',
                'jobTitle': 'Software Engineer',
            },
            content_type='application/json',
        )

        self.assertEqual(response.status_code, 409)

    def test_delete_removes_directory_row_and_preserves_profile(self):
        employee = AppUser.objects.create(
            email='priya@company.com',
            full_name='Priya Sharma',
            password='password',
            role='employee',
        )
        UserProfile.objects.create(
            email=employee.email, first_name='Priya', last_name='Sharma',
            department='Engineering', phone='+91 90000 00000',
        )

        response = self.client.delete(f'/api/employees/{employee.email}')

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {'ok': True, 'email': employee.email})
        profile = UserProfile.objects.get(email=employee.email)
        self.assertEqual(profile.department, 'Engineering')
        self.assertEqual(profile.phone, '+91 90000 00000')
        self.assertFalse(EmployeeDirectoryEntry.objects.filter(profile=profile).exists())
        self.assertTrue(AppUser.objects.filter(pk=employee.id).exists())
        refreshed_emails = [row['email'] for row in self.client.get('/api/employees').json()]
        self.assertNotIn(employee.email, refreshed_emails)
        details = self.client.get(f'/api/employees/{employee.email}')
        self.assertEqual(details.status_code, 200)
        self.assertEqual(details.json()['phone'], '+91 90000 00000')

    def test_delete_requires_employee_delete_permission(self):
        employee = AppUser.objects.create(
            email='priya@company.com',
            full_name='Priya Sharma',
            password='password',
            role='employee',
        )
        UserProfile.objects.create(email=employee.email, first_name='Priya', last_name='Sharma')
        viewer = AppUser.objects.create(
            email='viewer@example.com',
            full_name='Viewer User',
            password='password',
            role='employee',
        )

        response = Client(HTTP_X_USER_EMAIL=viewer.email).delete(f'/api/employees/{employee.id}')

        self.assertEqual(response.status_code, 403)
        self.assertTrue(UserProfile.objects.filter(email=employee.email).exists())

    def test_employee_can_be_added_again_after_hris_row_deletion(self):
        employee = AppUser.objects.create(
            email='priya@company.com',
            full_name='Priya Sharma',
            password='password',
            role='employee',
        )
        UserProfile.objects.create(email=employee.email, first_name='Priya', last_name='Sharma')
        self.client.delete(f'/api/employees/{employee.email}')

        response = self.client.post(
            '/api/employees',
            data={
                'fullName': 'Priya Sharma',
                'email': employee.email,
                'department': 'Engineering',
                'jobTitle': 'Software Engineer',
            },
            content_type='application/json',
        )

        self.assertEqual(response.status_code, 201)
        refreshed_emails = [row['email'] for row in self.client.get('/api/employees').json()]
        self.assertIn(employee.email, refreshed_emails)
        self.assertTrue(AppUser.objects.filter(pk=employee.id).exists())
        self.assertTrue(EmployeeDirectoryEntry.objects.filter(profile__email=employee.email).exists())

    def _post_employee(self, **fields):
        payload = {'department': 'Engineering', 'jobTitle': 'Engineer'}
        payload.update(fields)
        return self.client.post('/api/employees', data=payload, content_type='application/json')

    def test_blank_ctc_creates_no_compensation_row(self):
        response = self._post_employee(fullName='No Pay Yet', email='nopay@company.com', annualCtc='')

        self.assertEqual(response.status_code, 201)
        self.assertTrue(UserProfile.objects.filter(email='nopay@company.com').exists())
        self.assertFalse(EmployeeCompensation.objects.filter(email__iexact='nopay@company.com').exists())

    def test_ctc_creates_compensation_row(self):
        response = self._post_employee(fullName='Paid Person', email='paid@company.com', annualCtc='1200000')

        self.assertEqual(response.status_code, 201)
        comp = EmployeeCompensation.objects.get(email__iexact='paid@company.com')
        self.assertEqual(float(comp.annual_ctc), 1200000.0)

    def test_manager_entered_by_name_or_email_is_linked(self):
        self._post_employee(fullName='Ankit Rao', email='ankit@company.com')

        by_name = self._post_employee(fullName='Asha Iyer', email='asha@company.com', manager='ankit rao')
        by_email = self._post_employee(fullName='Ravi Kumar', email='ravi@company.com', manager='ankit@company.com')

        self.assertEqual(by_name.status_code, 201)
        self.assertEqual(by_email.status_code, 201)
        asha = UserProfile.objects.get(email='asha@company.com')
        self.assertEqual(asha.manager_email, 'ankit@company.com')
        self.assertEqual(asha.manager, 'Ankit Rao')
        ravi = UserProfile.objects.get(email='ravi@company.com')
        self.assertEqual(ravi.manager_email, 'ankit@company.com')

    def test_unmatched_manager_name_is_kept_unlinked(self):
        response = self._post_employee(fullName='Lone Wolf', email='lone@company.com', manager='Nobody Known')

        self.assertEqual(response.status_code, 201)
        profile = UserProfile.objects.get(email='lone@company.com')
        self.assertEqual(profile.manager, 'Nobody Known')
        self.assertEqual(profile.manager_email, '')

    def test_create_account_makes_login_and_profile_in_one_step(self):
        response = self._post_employee(
            fullName='Login Person', email='login@company.com',
            createAccount=True, password='Temp#12345',
        )

        self.assertEqual(response.status_code, 201)
        user = AppUser.objects.get(email='login@company.com')
        self.assertEqual(user.role, 'employee')
        self.assertNotEqual(user.password, 'Temp#12345')
        self.assertTrue(check_password('Temp#12345', user.password))
        profile = UserProfile.objects.get(email='login@company.com')
        self.assertEqual(profile.employee_id, user.employee_id)
        self.assertTrue(profile.employee_id)

    def test_create_account_without_password_writes_nothing(self):
        response = self._post_employee(fullName='No Password', email='nopw@company.com', createAccount=True)

        self.assertEqual(response.status_code, 400)
        self.assertFalse(UserProfile.objects.filter(email='nopw@company.com').exists())
        self.assertFalse(AppUser.objects.filter(email='nopw@company.com').exists())

    def test_new_employee_profile_resolves_without_login(self):
        self._post_employee(fullName='Profile Only', email='profile@company.com')

        response = self.client.get('/api/employees/profile@company.com/profile')

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['person']['accountStatus'], 'none')

    def test_listing_compensation_lookup_does_not_grow_with_employee_count(self):
        from django.db import connection
        from django.test.utils import CaptureQueriesContext

        table = EmployeeCompensation._meta.db_table

        def compensation_queries():
            with CaptureQueriesContext(connection) as ctx:
                response = self.client.get('/api/employees')
            self.assertEqual(response.status_code, 200)
            return sum(1 for q in ctx.captured_queries if table in q['sql'])

        for n in range(3):
            self._post_employee(fullName=f'Batch Person {n}', email=f'batch{n}@company.com', annualCtc='900000')
        few = compensation_queries()
        for n in range(3, 9):
            self._post_employee(fullName=f'Batch Person {n}', email=f'batch{n}@company.com', annualCtc='900000')
        many = compensation_queries()

        self.assertEqual(few, many)
        self.assertLessEqual(many, 1)
        rows = {r['email']: r for r in self.client.get('/api/employees').json()}
        self.assertEqual(rows['batch0@company.com']['compensation']['annualCtc'], 900000.0)
        self.assertEqual(rows['batch8@company.com']['compensation']['annualCtc'], 900000.0)
