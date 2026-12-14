from django.test import TestCase, Client

from api.models import AppUser, EmployeeTask, TaskAssignee


class TaskMultiAssigneeTests(TestCase):
    def setUp(self):
        from django.core.management import call_command
        call_command('seed_rbac', verbosity=0)
        from api.models import Role
        employee_role = Role.objects.get(name='Employee')
        AppUser.objects.create(email='admin@example.com', full_name='Admin User',
                               password='password', role='admin')
        self.alice = AppUser.objects.create(email='alice@example.com', full_name='Alice Ann',
                                            password='password', role='employee')
        self.bob = AppUser.objects.create(email='bob@example.com', full_name='Bob Brown',
                                          password='password', role='employee')
        for u in (self.alice, self.bob):
            u.role_ref = employee_role
            u.save(update_fields=['role_ref'])
        self.client = Client(HTTP_X_USER_EMAIL='admin@example.com')

    def _create(self, **fields):
        payload = {'title': 'Ship the report', 'stage': 'todo', 'priority': 'medium'}
        payload.update(fields)
        return self.client.post('/api/tasks', data=payload, content_type='application/json')

    def test_create_with_several_assignees_keeps_first_as_primary(self):
        response = self._create(assigneeEmails=['bob@example.com', 'alice@example.com'])

        self.assertEqual(response.status_code, 201)
        body = response.json()
        self.assertEqual([a['email'] for a in body['assignees']],
                         ['bob@example.com', 'alice@example.com'])
        task = EmployeeTask.objects.get(pk=body['id'])
        self.assertEqual(task.assignee_email, 'bob@example.com')
        self.assertEqual(TaskAssignee.objects.filter(task=task).count(), 2)

    def test_unregistered_assignee_is_rejected_and_nothing_is_saved(self):
        response = self._create(assigneeEmails=['alice@example.com', 'stranger@example.com'])

        self.assertEqual(response.status_code, 400)
        self.assertFalse(EmployeeTask.objects.filter(title='Ship the report').exists())

    def test_transfer_replaces_assignees_and_notifies_only_new_people(self):
        task = self._create(assigneeEmails=['alice@example.com']).json()

        response = self.client.put(
            f"/api/tasks/{task['id']}",
            data={'assigneeEmails': ['bob@example.com']},
            content_type='application/json',
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual([a['email'] for a in response.json()['assignees']], ['bob@example.com'])
        self.assertEqual(response.json()['assigneeEmail'], 'bob@example.com')
        from api.models import Notification
        notes = Notification.objects.filter(recipient='bob@example.com', title='Task Assigned')
        self.assertTrue(notes.exists())

    def test_co_assignee_sees_the_task_in_their_own_list(self):
        self._create(assigneeEmails=['alice@example.com', 'bob@example.com'])

        response = Client(HTTP_X_USER_EMAIL='bob@example.com').get('/api/tasks')
        self.assertEqual(response.status_code, 200, response.content[:200])
        self.assertEqual([t['title'] for t in response.json()], ['Ship the report'])

    def test_archive_and_position_are_stored(self):
        task = self._create(assigneeEmails=['alice@example.com']).json()

        response = self.client.put(
            f"/api/tasks/{task['id']}",
            data={'archivedAt': '2026-12-10T09:00:00Z', 'position': -3},
            content_type='application/json',
        )

        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()['archivedAt'])
        self.assertEqual(response.json()['position'], -3)

    def test_filter_by_assignee_email_finds_co_assignees(self):
        self._create(assigneeEmails=['alice@example.com', 'bob@example.com'])

        rows = self.client.get('/api/tasks', {'assigneeEmail': 'bob@example.com'}).json()

        self.assertEqual(len(rows), 1)
