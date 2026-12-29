"""GET /api/attendance — Working / Break / OT for people who are checked in but
not yet checked out. The stored figures are only written at check-out, so the
history table showed 0h 0m for them all day; the list now works them out live."""
from datetime import datetime, time, timedelta
from unittest import mock

from django.test import Client, TestCase

from api.models import (AppUser, AttendanceEvent, EmployeeAttendance, GeoFence, Permission, Role, RolePermission,
                        Shift, ShiftAssignment)
from api.timeutil import local_today

TODAY = local_today()
NOW = datetime.combine(TODAY, time(14, 0))


class LiveHistoryTests(TestCase):
    def setUp(self):
        from api import permissions
        permissions._CACHE.clear()
        # Roles / permissions may already be seeded by migrations.
        hr, _ = Role.objects.get_or_create(name='HR Executive')
        p, _ = Permission.objects.get_or_create(code='attendance.view', defaults={'name': 'View attendance'})
        RolePermission.objects.get_or_create(role=hr, permission=p)
        AppUser.objects.create(email='hr@x.com', full_name='Hr', password='x', role='employee',
                               role_ref=hr, status='active')
        self.shift = Shift.objects.create(name='Day', start_time=time(9, 0), end_time=time(18, 0),
                                          overtime_after_minutes=360)

    def open_row(self, email, check_in, **kw):
        return EmployeeAttendance.objects.create(email=email, employee_name=email, date=TODAY, check_in=check_in,
                                                 shift_id=self.shift.id, status='present', **kw)

    def listing(self):
        with mock.patch('api.views.local_now', return_value=NOW):
            r = Client(HTTP_X_USER_EMAIL='hr@x.com').get('/api/attendance', {'date': TODAY.isoformat()})
        self.assertEqual(r.status_code, 200, r.content)
        return {x['email']: x for x in r.json()}

    def test_open_session_shows_running_hours(self):
        self.open_row('a@x.com', datetime.combine(TODAY, time(9, 0)))
        a = self.listing()['a@x.com']
        self.assertEqual((a['workedMinutes'], a['breakMinutes'], a['overtimeMinutes']), (300, 0, 0))
        self.assertTrue(a['live'])

    def test_open_late_session_stays_labeled_late_in_attendance_history(self):
        self.open_row('late@x.com', datetime.combine(TODAY, time(9, 30)), late_minutes=30)
        r = Client(HTTP_X_USER_EMAIL='hr@x.com').get('/api/attendance/history', {
            'email': 'late@x.com', 'from': TODAY.isoformat(), 'to': TODAY.isoformat(),
        })
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(r.json()['results'][0]['status'], 'late')

    def test_finished_break_is_taken_off_and_counted(self):
        ci = datetime.combine(TODAY, time(9, 0))
        self.open_row('b@x.com', ci, break_minutes=30)
        for ev, at in (('check-in', ci), ('break-start', ci + timedelta(hours=3)),
                       ('break-end', ci + timedelta(hours=3, minutes=30))):
            AttendanceEvent.objects.create(email='b@x.com', date=TODAY, event=ev, at=at)
        b = self.listing()['b@x.com']
        self.assertEqual((b['workedMinutes'], b['breakMinutes']), (270, 30))

    def test_break_in_progress_is_counted_as_it_runs(self):
        ci = datetime.combine(TODAY, time(9, 0))
        self.open_row('c@x.com', ci)
        AttendanceEvent.objects.create(email='c@x.com', date=TODAY, event='break-start', at=NOW - timedelta(minutes=20))
        c = self.listing()['c@x.com']
        self.assertEqual((c['workedMinutes'], c['breakMinutes']), (280, 20))

    def test_earlier_session_is_added_and_overtime_follows_the_shift(self):
        # 3h already worked this morning, checked back in at 10:30 → 3h30 running.
        self.open_row('d@x.com', datetime.combine(TODAY, time(10, 30)), worked_minutes=180,
                      check_out=datetime.combine(TODAY, time(8, 0)))
        d = self.listing()['d@x.com']
        self.assertEqual(d['workedMinutes'], 180 + 210)
        self.assertEqual(d['overtimeMinutes'], 0)           # 14:00: the shift (ends 18:00) is not over yet

    def test_overtime_is_the_time_after_the_shift_ends_even_for_a_late_check_in(self):
        # Checked in at 19:57, an hour after the 18:00 shift end: all of it is overtime.
        self.open_row('i@x.com', datetime.combine(TODAY, time(19, 57)))
        with mock.patch('api.views.local_now', return_value=datetime.combine(TODAY, time(20, 57))):
            i = Client(HTTP_X_USER_EMAIL='hr@x.com').get('/api/attendance', {'email': 'i@x.com'}).json()[0]
        self.assertEqual((i['workedMinutes'], i['overtimeMinutes']), (60, 60))

    def test_the_check_in_card_gets_what_it_needs_to_tick_overtime(self):
        self.open_row('k@x.com', datetime.combine(TODAY, time(19, 0)))
        with mock.patch('api.views.local_now', return_value=datetime.combine(TODAY, time(20, 0))):
            d = Client(HTTP_X_USER_EMAIL='hr@x.com').get('/api/attendance/today', {'email': 'k@x.com'}).json()
        self.assertEqual((d['overtimeMode'], d['overtimeBaseMinutes']), ('shift-end', 60))
        self.assertEqual(d['shiftEndAt'], f'{TODAY:%Y-%m-%d} 18:00:00')

    def test_a_break_after_shift_end_is_not_overtime(self):
        ci = datetime.combine(TODAY, time(9, 0))
        self.open_row('j@x.com', ci)
        for ev, at in (('check-in', ci), ('break-start', datetime.combine(TODAY, time(18, 30))),
                       ('break-end', datetime.combine(TODAY, time(18, 50)))):
            AttendanceEvent.objects.create(email='j@x.com', date=TODAY, event=ev, at=at)
        EmployeeAttendance.objects.filter(email='j@x.com').update(break_minutes=20)
        with mock.patch('api.views.local_now', return_value=datetime.combine(TODAY, time(19, 30))):
            j = Client(HTTP_X_USER_EMAIL='hr@x.com').get('/api/attendance', {'email': 'j@x.com'}).json()[0]
        self.assertEqual(j['overtimeMinutes'], 90 - 20)      # 18:00–19:30 minus the 20-min break

    def test_closed_rows_keep_their_stored_figures(self):
        ci = datetime.combine(TODAY, time(9, 0))
        EmployeeAttendance.objects.create(email='e@x.com', employee_name='e', date=TODAY, check_in=ci,
                                          check_out=ci + timedelta(hours=8), worked_minutes=450, break_minutes=30,
                                          overtime_minutes=0, status='present')
        e = self.listing()['e@x.com']
        self.assertEqual((e['workedMinutes'], e['breakMinutes'], e['overtimeMinutes']), (450, 30, 0))
        self.assertNotIn('live', e)

    def test_yesterdays_open_day_shift_session_keeps_counting_past_midnight(self):
        yday = TODAY - timedelta(days=1)
        EmployeeAttendance.objects.create(email='h@x.com', employee_name='h', date=yday, status='present',
                                          check_in=datetime.combine(yday, time(9, 0)), shift_id=self.shift.id)
        night = datetime.combine(TODAY, time(2, 0))               # 17 h in, shift ended at 18:00
        with mock.patch('api.views.local_now', return_value=night):
            h = Client(HTTP_X_USER_EMAIL='hr@x.com').get('/api/attendance', {'email': 'h@x.com'}).json()[0]
        self.assertEqual((h['workedMinutes'], h['overtimeMinutes'], h['live']), (17 * 60, 8 * 60, True))
        morning = datetime.combine(TODAY, time(7, 0))             # next shift's window has opened: forgotten
        with mock.patch('api.views.local_now', return_value=morning):
            h = Client(HTTP_X_USER_EMAIL='hr@x.com').get('/api/attendance', {'email': 'h@x.com'}).json()[0]
        self.assertEqual(h['workedMinutes'], 0)
        self.assertNotIn('live', h)

    def test_forgotten_checkout_from_an_older_day_is_not_counted_up_to_now(self):
        old = TODAY - timedelta(days=3)
        EmployeeAttendance.objects.create(email='g@x.com', employee_name='g', date=old, status='present',
                                          check_in=datetime.combine(old, time(9, 0)), worked_minutes=0,
                                          shift_id=self.shift.id)
        with mock.patch('api.views.local_now', return_value=NOW):
            r = Client(HTTP_X_USER_EMAIL='hr@x.com').get('/api/attendance', {'email': 'g@x.com'})
        g = r.json()[0]
        self.assertEqual(g['workedMinutes'], 0)
        self.assertNotIn('live', g)

    def test_unapproved_recheckin_is_not_counted(self):
        self.open_row('f@x.com', datetime.combine(TODAY, time(11, 0)), worked_minutes=120,
                      check_out=datetime.combine(TODAY, time(10, 0)), recheckin_status='Pending',
                      recheckin_at=datetime.combine(TODAY, time(11, 0)))
        f = self.listing()['f@x.com']
        self.assertEqual(f['workedMinutes'], 120)
        self.assertNotIn('live', f)


class AbandonedAttemptTests(TestCase):
    """A check-in that is refused or never finished leaves a placeholder row;
    it must read Absent (with the person's name), not Present."""
    OFFICE = (17.4485, 78.3908)
    TOWN = (17.5300, 78.5000)

    def setUp(self):
        from api import permissions
        permissions._CACHE.clear()
        hr, _ = Role.objects.get_or_create(name='HR Executive')
        p, _ = Permission.objects.get_or_create(code='attendance.view', defaults={'name': 'View attendance'})
        RolePermission.objects.get_or_create(role=hr, permission=p)
        AppUser.objects.create(email='hr@x.com', full_name='Hr', password='x', role='employee', role_ref=hr, status='active')
        AppUser.objects.create(email='emp@x.com', full_name='Emp Loyee', password='x', role='employee', status='active')
        GeoFence.objects.create(name='HQ', latitude=self.OFFICE[0], longitude=self.OFFICE[1], radius_meters=200)
        shift = Shift.objects.create(name='Day', start_time=time(0, 0), end_time=time(23, 59), grace_minutes=600)
        ShiftAssignment.objects.create(email='emp@x.com', shift=shift, effective_from=TODAY - timedelta(days=30))

    def history(self):
        r = Client(HTTP_X_USER_EMAIL='hr@x.com').get('/api/attendance', {'email': 'emp@x.com'})
        self.assertEqual(r.status_code, 200, r.content)
        return r.json()

    def test_refused_attempt_stays_not_checked_in_until_shift_end(self):
        c = Client(HTTP_X_USER_EMAIL='emp@x.com')
        r = c.post('/api/attendance/check-in', {'email': 'emp@x.com', 'employee': 'Emp Loyee',
                                                 'latitude': self.TOWN[0], 'longitude': self.TOWN[1]},
                   content_type='application/json')
        self.assertEqual(r.status_code, 422, r.content)               # outside the fence, reason needed
        row = EmployeeAttendance.objects.get(email='emp@x.com', date=TODAY)
        self.assertEqual((row.status, row.check_in, row.employee_name), ('absent', None, 'Emp Loyee'))
        with mock.patch('api.views.local_now', return_value=datetime.combine(TODAY, time(12, 0))), \
                mock.patch('api.views.local_today', return_value=TODAY):
            h = self.history()[0]
        self.assertEqual((h['status'], h['noCheckIn'], h['employee']), ('pending', True, 'Emp Loyee'))
        r = c.post('/api/attendance/check-in', {'email': 'emp@x.com', 'employee': 'Emp Loyee',
                                                 'latitude': self.OFFICE[0], 'longitude': self.OFFICE[1]},
                   content_type='application/json')
        self.assertEqual(r.status_code, 201, r.content)
        h = self.history()[0]
        self.assertIn(h['status'], ('present', 'late'))
        self.assertNotIn('noCheckIn', h)

    def test_today_attendance_and_history_use_each_employee_shift_end(self):
        from api.models import ShiftAssignment

        early = Shift.objects.create(name='Early test', start_time=time(9, 0), end_time=time(18, 0))
        late = Shift.objects.create(name='Late test', start_time=time(14, 0), end_time=time(23, 0))
        ShiftAssignment.objects.filter(email='emp@x.com').update(shift_id=early.id)
        AppUser.objects.create(email='late@x.com', full_name='Late Employee', password='x',
                               role='employee', status='active')
        ShiftAssignment.objects.create(email='late@x.com', shift=late, effective_from=TODAY - timedelta(days=30))
        EmployeeAttendance.objects.create(email='emp@x.com', employee_name='Emp Loyee', date=TODAY, status='absent')
        EmployeeAttendance.objects.create(email='late@x.com', employee_name='Late Employee', date=TODAY, status='absent')

        with mock.patch('api.views.local_now', return_value=datetime.combine(TODAY, time(20, 0))), \
                mock.patch('api.views.local_today', return_value=TODAY), \
                mock.patch('api.team_hub.work_days', return_value={TODAY.weekday()}), \
                mock.patch('api.attendance_ext.history.local_today', return_value=TODAY):
            response = Client(HTTP_X_USER_EMAIL='hr@x.com').get('/api/attendance', {'date': TODAY.isoformat()})
            self.assertEqual(response.status_code, 200, response.content)
            today_rows = {r['email']: r for r in response.json()}
            self.assertEqual(today_rows['emp@x.com']['status'], 'absent')
            self.assertEqual(today_rows['late@x.com']['status'], 'pending')

            history = Client(HTTP_X_USER_EMAIL='hr@x.com').get('/api/attendance/history', {
                'email': 'late@x.com', 'from': TODAY.isoformat(), 'to': TODAY.isoformat(),
            })
            self.assertEqual(history.status_code, 200, history.content)
            self.assertEqual(history.json()['results'][0]['status'], 'pending')

    def test_old_leftover_row_stored_as_present_is_shown_absent_with_the_name(self):
        EmployeeAttendance.objects.create(email='emp@x.com', employee_name='', date=TODAY - timedelta(days=3),
                                          status='present')
        EmployeeAttendance.objects.create(email='emp@x.com', employee_name='Emp Loyee', date=TODAY - timedelta(days=4),
                                          status='leave')
        rows = {x['date']: x for x in self.history()}
        left = rows[(TODAY - timedelta(days=3)).isoformat()]
        self.assertEqual((left['status'], left['employee']), ('absent', 'Emp Loyee'))
        self.assertEqual(rows[(TODAY - timedelta(days=4)).isoformat()]['status'], 'leave')   # untouched


class ApprovalChecksInTests(TestCase):
    """HR approving an off-site request checks the employee in on the server —
    their browser does not have to be open, visible or able to read GPS."""
    OFFICE = (17.4485, 78.3908)
    TOWN = (17.5300, 78.5000)

    def setUp(self):
        from api import permissions
        permissions._CACHE.clear()
        hr, _ = Role.objects.get_or_create(name='HR Executive')
        for code in ('attendance.view', 'attendance.approve_offsite'):
            p, _ = Permission.objects.get_or_create(code=code, defaults={'name': code})
            RolePermission.objects.get_or_create(role=hr, permission=p)
        AppUser.objects.create(email='hr@x.com', full_name='Hr', password='x', role='employee', role_ref=hr, status='active')
        AppUser.objects.create(email='new@x.com', full_name='New Joiner', password='x', role='employee', status='active')
        GeoFence.objects.create(name='HQ', latitude=self.OFFICE[0], longitude=self.OFFICE[1], radius_meters=200)
        shift = Shift.objects.create(name='Day', start_time=time(0, 0), end_time=time(23, 59), grace_minutes=600)
        ShiftAssignment.objects.create(email='new@x.com', shift=shift, effective_from=TODAY - timedelta(days=30))
        self.emp = Client(HTTP_X_USER_EMAIL='new@x.com')
        self.hr = Client(HTTP_X_USER_EMAIL='hr@x.com')

    def request_offsite(self):
        body = {'email': 'new@x.com', 'employee': 'New Joiner', 'latitude': self.TOWN[0], 'longitude': self.TOWN[1],
                'accuracy': 20}
        self.assertEqual(self.emp.post('/api/attendance/check-in', body, content_type='application/json').status_code, 422)
        r = self.emp.post('/api/attendance/check-in', {**body, 'locationReason': 'client site'},
                          content_type='application/json')
        self.assertEqual(r.status_code, 202, r.content)
        return EmployeeAttendance.objects.get(email='new@x.com', date=TODAY)

    def decide(self, row, decision):
        r = self.hr.post('/api/attendance/location-reviews', {'id': row.id, 'decision': decision},
                         content_type='application/json')
        self.assertEqual(r.status_code, 200, r.content)
        return r.json()

    def test_approval_checks_the_employee_in_and_the_log_shows_it(self):
        row = self.request_offsite()
        self.assertIsNone(row.check_in)
        out = self.decide(row, 'Approved')
        self.assertTrue(out['checkedIn'])
        row.refresh_from_db()
        self.assertIsNotNone(row.check_in)
        self.assertIn(row.status, ('present', 'late'))
        ev = AttendanceEvent.objects.get(email='new@x.com', date=TODAY, event='check-in')
        self.assertEqual(ev.location, 'Outside office (approved)')
        today = self.emp.get('/api/attendance/today', {'email': 'new@x.com'}).json()
        self.assertTrue(today['checkedIn'])
        log = self.emp.get('/api/attendance/events', {'email': 'new@x.com'}).json()
        self.assertEqual([e['type'] for e in log], ['check-in'])

    def test_rejection_does_not_check_anyone_in(self):
        row = self.request_offsite()
        out = self.decide(row, 'Rejected')
        self.assertFalse(out['checkedIn'])
        row.refresh_from_db()
        self.assertIsNone(row.check_in)

    def test_without_a_position_it_leaves_the_check_in_to_the_browser(self):
        row = self.request_offsite()
        EmployeeAttendance.objects.filter(pk=row.pk).update(location_lat=None, location_lng=None)
        out = self.decide(row, 'Approved')
        self.assertFalse(out['checkedIn'])
        row.refresh_from_db()
        self.assertIsNone(row.check_in)
        self.assertEqual(row.location_status, 'Approved')         # the browser can still check in
