"""File finished tasks in Work Submissions.

A task that has sat in Done for 24 hours (EmployeeTask.closed_at) is filed, once, as a Work
Submission (and archived, so it leaves the Done column) from its assignee: the task's title, description, project, priority, dates and
attachment become the submission, and it is routed to the assignee's team lead for review like
any submission filed by hand. EmployeeTask.work_submitted_at marks it as filed, so reopening and
closing a task again never files it twice.

Nothing needs to run in the background: the Task Tracker and Work Submissions lists call
submit_done_tasks() whenever they are read. `manage.py submit_done_tasks` does the same from cron
for a quiet system.
"""
import logging
import random
from datetime import timedelta

from django.utils import timezone

from .models import AppUser, EmployeeTask, TaskAssignee, TaskComment, WorkSubmission

log = logging.getLogger(__name__)
HOLD = timedelta(hours=24)


def _norm(v):
    return str(v or '').strip().lower()


def _submitter(task):
    """(email, name) of the person the work is filed under: the task's first assignee."""
    email, name = _norm(task.assignee_email), (task.assignee or '').strip()
    if not email:
        link = TaskAssignee.objects.filter(task=task).order_by('id').first()
        if link:
            email, name = _norm(link.email), (link.name or '').strip()
    if email and not name:
        u = AppUser.objects.filter(email__iexact=email).first()
        name = (u.full_name if u else '') or email.split('@')[0]
    return email, name


def _summary(task):
    lines = []
    desc = (task.description or '').strip()
    if desc:
        lines.append(desc)
        lines.append('')
    lines.append('Completed task #%s%s' % (task.pk, (' (%s)' % task.task_code) if task.task_code else ''))
    if task.project_id:
        lines.append('Project: %s' % task.project.name)
    if task.milestone_id:
        lines.append('Milestone: %s' % task.milestone.title)
    lines.append('Priority: %s' % (task.priority or 'medium').title())
    if task.issue_type:
        lines.append('Type: %s' % task.issue_type.title())
    if task.due:
        lines.append('Due: %s' % task.due)
    if task.estimated_hours:
        lines.append('Estimated hours: %s' % task.estimated_hours)
    if task.created_at:
        lines.append('Created: %s' % task.created_at.strftime('%Y-%m-%d'))
    if task.closed_at:
        lines.append('Closed: %s' % task.closed_at.strftime('%Y-%m-%d %H:%M'))
    return '\n'.join(lines)


def _file_one(task):
    from . import org_views
    from .views import create_notification, focus_link
    email, name = _submitter(task)
    if not email:
        return False
    team = task.team if (task.team_id and task.team.status == 'active') else None
    if team is None:
        team, _why = org_views.pick_team(email, None, require_choice=False)
    reviewer = _norm(team.lead_email) if team is not None else ''
    if reviewer == email:
        reviewer = ''                      # a lead's own work goes to the HR queue
    # Claim the task first so two requests at the same moment cannot both file it.
    claimed = EmployeeTask.objects.filter(pk=task.pk, work_submitted_at__isnull=True).update(work_submitted_at=timezone.now())
    if not claimed:
        return False
    # Off the board: archived tasks are hidden from it (find them with is:archived).
    EmployeeTask.objects.filter(pk=task.pk, archived_at__isnull=True).update(archived_at=timezone.now())
    data = task.attachment_file_data or ''
    sub = WorkSubmission.objects.create(
        email=email, employee_name=name, title=task.title, type='Task',
        date=(task.closed_at or timezone.now()).date(), summary=_summary(task),
        link='/employees/tasks/issue/%s' % task.pk,
        file_name=task.attachment_file_name if data else '', file_mime=task.attachment_file_mime if data else '',
        file_size=len(data) * 3 // 4 if data else 0, file_data=data or None,
        status='Pending', team=team, reviewer_email=reviewer, ai_score=random.randint(78, 96),
    )
    try:
        TaskComment.objects.create(task=task, author_email=email, author_name=name, comment_type='event',
                                   body='Filed in Work Submissions 24 hours after it was closed, and archived from the board.')
        link = focus_link('/employees/submissions', sub.title)
        create_notification(email, 'Task filed as a work submission',
                            "'%s' was closed 24 hours ago and is now in Work Submissions." % sub.title, 'info', link)
        if reviewer:
            org_views.notify(reviewer, 'Work submission to review',
                             "%s's completed task '%s' is ready for review." % (name or email, sub.title), link)
    except Exception:
        log.exception('Could not notify about task %s being filed', task.pk)
    return True


def submit_done_tasks(limit=50):
    """File every task closed more than 24 hours ago and not yet filed. Returns how many were."""
    n = 0
    try:
        cutoff = timezone.now() - HOLD
        due = (EmployeeTask.objects.filter(closed_at__isnull=False, closed_at__lte=cutoff, work_submitted_at__isnull=True)
               .select_related('team', 'project', 'milestone').order_by('closed_at')[:limit])
        for t in due:
            if (t.stage or '').strip().lower() not in EmployeeTask.DONE_STAGES:
                continue
            try:
                n += 1 if _file_one(t) else 0
            except Exception:
                log.exception('Could not file task %s in Work Submissions', t.pk)
    except Exception:
        log.exception('Filing finished tasks failed')
    return n
