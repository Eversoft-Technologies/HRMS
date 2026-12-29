"""
Django REST Framework serializers for the HRMS API.

Every serializer reproduces the exact camelCase JSON contract the React
frontend depends on (previously emitted by the hand-written ``*_dict`` mappers
in ``views.py``). Field names are camelCase and mapped onto the snake_case
model columns via ``source=``; representation-only coercions (null -> '',
JSON-string parsing, int casting) are handled in ``to_representation`` so the
output is byte-for-byte compatible with the original Node/Express API.

These serializers are self-contained (no import from ``views``) to avoid a
circular import, since ``views`` imports from here.
"""
import json
import os
import re
import unicodedata
from datetime import date

from django.core.exceptions import ValidationError as DjangoValidationError
from django.core.validators import EmailValidator
from django.db import models
from django.utils import timezone
from rest_framework import serializers

from .sensitive import MaskedFieldsMixin, is_masked_input, mask as mask_identifier, scrub as scrub_identifiers
from .models import (
    AppUser,
    AttendanceEvent,
    Company,
    CompanyDetail,
    EmployeeAttendance,
    EmployeeTask,
    Module,
    Notification,
    Permission,
    PermissionGroup,
    Role,
    InterviewLink,
    InterviewRecording,
    JobPost,
    LeaveRequest,
    QuestionSet,
    ResumeScore,
    UserDocument,
    UserEmailConfig,
    UserProfile,
    WorkSubmission,
    BenchSubmission,
    BenchSalesProfile,
    Shift,
    ShiftAssignment,
    AttendanceCorrection,
    GeoFence,
    WfhRequest,
    Break,
    BreakPolicy,
    LateCheckInAlert,
    LateCheckInPolicy,
    Overtime,
    OvertimePolicy,
    OvertimeBalance,
    WFHPolicy,
    OnboardingCandidate,
    WorkAuthorization,
    CandidateDocument,
    OnboardingActivityLog,
    OnboardingStatus,
    HrVerification,
    ManagerApproval,
    ItAssetAllocation,
    PayrollInformation,
    PayrollForm,
    CandidateFormSubmission,
    EmployeeCompensation,
    PayComponent,
    EmployeePayComponent,
    PayrollRun,
    Payslip,
    PayrollSetting,
    SalaryStructure,
    SalaryStructureComponent,
    PayrollPeriod,
    PayrollEntry,
    PayrollAdjustment,
    PayrollApproval,
    PayrollPayment,
    PayrollAuditLog,
    Team,
    Project,
    ProjectMilestone,
    ProjectStatusUpdate,
    TaskComment,
)

# Datetime wire format used everywhere by the original API (naive, USE_TZ=False).
DATETIME_FMT = '%Y-%m-%d %H:%M:%S'
DATE_FMT = '%Y-%m-%d'


# ---------------------------------------------------------------------------
# Pure helpers (mirror the ones in views.py — kept local to avoid a circular
# import between views and serializers).
# ---------------------------------------------------------------------------
def safe_list(value):
    if isinstance(value, list):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, list) else []
        except ValueError:
            return []
    return []


def safe_json(value):
    if value is None:
        return None
    if not isinstance(value, str):
        return value
    try:
        return json.loads(value)
    except ValueError:
        return None


def to_int(value, default=0):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def make_initials(name):
    import re
    parts = [p for p in re.split(r'\s+', (name or '').strip()) if p]
    return ''.join(p[0] for p in parts).upper()[:2]


def resolve_color(type_value):
    v = str(type_value or '').lower()
    if 'contract' in v:
        return 'purple'
    if 'intern' in v:
        return 'orange'
    if 'part' in v:
        return 'green'
    return 'blue'


# ---------------------------------------------------------------------------
# Custom fields
# ---------------------------------------------------------------------------
class JSONStringField(serializers.Field):
    """A TextField column that stores a JSON-encoded value.

    Reads it back into a native Python object (returns ``None`` when the column
    is empty or not valid JSON); writes by ``json.dumps`` (``None`` when the
    incoming value is falsy), matching the original ``json.dumps``/``safe_json``
    behaviour for ``interview_questions``.
    """
    def to_representation(self, value):
        return safe_json(value)

    def to_internal_value(self, data):
        if not data:
            return None
        return json.dumps(data)


class InterviewTypeField(serializers.Field):
    """``interview_type`` column that the frontend treats as a list of strings.

    The React app always reads ``interviewType`` as an array (``.includes``,
    ``.join``, checkbox toggles) and sends it as an array on create. Storing it
    in the ``CharField`` column as a JSON-encoded list keeps that contract
    intact while remaining tolerant of legacy rows that hold a plain string
    (``"Technical"``) or a Python-repr list (``"['Technical']"``).
    """
    def to_representation(self, value):
        if value is None or value == '':
            return ['Technical']
        if isinstance(value, list):
            return value
        if isinstance(value, str):
            try:
                parsed = json.loads(value)
                if isinstance(parsed, list):
                    return parsed
            except ValueError:
                pass
            try:
                import ast
                parsed = ast.literal_eval(value)
                if isinstance(parsed, list):
                    return [str(v) for v in parsed]
            except (ValueError, SyntaxError):
                pass
            return [v.strip() for v in value.split(',') if v.strip()] or ['Technical']
        return [str(value)]

    def to_internal_value(self, data):
        if data is None or data == '':
            return 'Technical'
        if isinstance(data, list):
            return json.dumps([str(v) for v in data])
        return str(data)


# ---------------------------------------------------------------------------
# Jobs
# ---------------------------------------------------------------------------
class NotificationSerializer(serializers.ModelSerializer):
    notificationType = serializers.CharField(source='notification_type')
    isRead = serializers.BooleanField(source='is_read')
    createdAt = serializers.DateTimeField(source='created_at', read_only=True)

    class Meta:
        model = Notification
        fields = ['id', 'recipient', 'title', 'message', 'notificationType', 'isRead', 'link', 'createdAt']


# Job post input rules shared by the create serializer and the PATCH view.
# Titles are letters only (BUG-HRMS-JOB-001): no numbers, no emojis (the
# job_posts table stores 4-byte characters as "?"), no symbols beyond the
# separators real titles need (Front-End, UI/UX, C++, C#, Sr., R&D).
# Salary: a two-number range must not run backwards (BUG-HRMS-JOB-002).
TITLE_SEPARATORS = "-/&.,'+#()"
_SALARY_SCALE = {
    'k': 1e3, 'l': 1e5, 'lac': 1e5, 'lakh': 1e5, 'lakhs': 1e5, 'lpa': 1e5,
    'm': 1e6, 'mn': 1e6, 'cr': 1e7, 'crore': 1e7,
}
_SALARY_RANGE = re.compile(
    r'(\d[\d,]*(?:\.\d+)?)\s*([a-z]*)\s*(?:-|\u2013|\u2014|to)\s*[^\d\s]*\s*(\d[\d,]*(?:\.\d+)?)\s*([a-z]*)',
    re.I,
)


def job_title_problem(title):
    """Why a job title is not acceptable, or '' when it is."""
    text = (title or '').strip()
    if not text:
        return 'Job title is required.'
    if any(ord(ch) > 0xFFFF for ch in text):
        return 'Job title cannot contain emojis or special symbols.'
    # Unicode categories: L = letter, M = combining mark (part of a letter in
    # Indic scripts and the like), N = number.
    cats = [unicodedata.category(ch)[0] for ch in text]
    if 'N' in cats:
        return 'Job title cannot contain numbers; use letters only.'
    for ch, cat in zip(text, cats):
        if cat in ('L', 'M') or ch.isspace() or ch in TITLE_SEPARATORS:
            continue
        return "Job title can contain only letters, spaces and - / & . , ' + # ( )."
    if 'L' not in cats:
        return 'Job title must contain letters.'
    return ''


def salary_range_problem(salary):
    """Why a salary string is not acceptable, or '' when it is. Only a
    two-number range ("$ 50000 - 80000", "3,00,000 - 5,00,000", "10-12 LPA")
    is checked; free text such as "Negotiable" passes."""
    m = _SALARY_RANGE.search(str(salary or ''))
    if not m:
        return ''
    lo_unit = (m.group(2) or m.group(4)).lower()
    hi_unit = (m.group(4) or m.group(2)).lower()
    try:
        lo = float(m.group(1).replace(',', '')) * _SALARY_SCALE.get(lo_unit, 1)
        hi = float(m.group(3).replace(',', '')) * _SALARY_SCALE.get(hi_unit, 1)
    except ValueError:
        return ''
    if lo > hi:
        return 'Maximum salary must be greater than or equal to the minimum salary.'
    return ''


class JobPostSerializer(serializers.ModelSerializer):
    # Blank = auto-assigned by JobPost.save(); uniqueness is checked here so
    # a clash is a readable 400 rather than a database error.
    code = serializers.CharField(required=False, allow_blank=True, allow_null=True, default='', max_length=40)
    remote = serializers.BooleanField(source='is_remote', required=False, default=False)
    description = serializers.CharField(
        required=False, allow_blank=True, allow_null=True, default='',
    )
    customFields = serializers.JSONField(source='custom_fields', required=False, default=dict)
    createdAt = serializers.DateTimeField(source='created_at', read_only=True)

    class Meta:
        model = JobPost
        fields = [
            'id', 'code', 'title', 'dept', 'location', 'type', 'salary', 'applicants',
            'color', 'description', 'openings', 'remote', 'status', 'priority',
            'customFields', 'createdAt',
        ]
        read_only_fields = ['id', 'applicants', 'color']
        extra_kwargs = {
            'location': {'required': False, 'default': ''},
            'type': {'required': False, 'default': 'Full-time'},
            'salary': {'required': False, 'default': ''},
            'openings': {'required': False, 'default': 1},
            'status': {'required': False, 'default': 'Active'},
            'priority': {'required': False, 'default': 'Normal'},
        }

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'code': instance.code or '',
            'title': instance.title,
            'dept': instance.dept,
            'location': instance.location,
            'type': instance.type,
            'salary': instance.salary,
            'applicants': instance.applicants,
            'color': instance.color,
            'description': instance.description or '',
            'openings': instance.openings,
            'remote': bool(instance.is_remote),
            'status': instance.status or 'Active',
            'statusComment': getattr(instance, 'status_comment', '') or '',
            'priority': instance.priority or 'Normal',
            'customFields': instance.custom_fields or {},
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }

    def validate_title(self, value):
        value = (value or '').strip()
        problem = job_title_problem(value)
        if problem:
            raise serializers.ValidationError(problem)
        return value

    def validate_salary(self, value):
        value = (value or '').strip()
        problem = salary_range_problem(value)
        if problem:
            raise serializers.ValidationError(problem)
        return value

    def validate_code(self, value):
        value = (value or '').strip().upper()
        if value:
            clash = JobPost.objects.filter(code__iexact=value)
            if self.instance is not None:
                clash = clash.exclude(pk=self.instance.pk)
            if clash.exists():
                raise serializers.ValidationError('Job code %s is already used by another job post.' % value)
        return value

    def create(self, validated_data):
        openings = to_int(validated_data.get('openings', 1), 1)
        validated_data['openings'] = openings if openings > 0 else 1
        validated_data['color'] = resolve_color(validated_data.get('type', 'Full-time'))
        validated_data['applicants'] = 0
        return super().create(validated_data)


# ---------------------------------------------------------------------------
# Interviews
# ---------------------------------------------------------------------------
class InterviewLinkSerializer(serializers.ModelSerializer):
    interviewDate = serializers.CharField(source='interview_date', required=False, allow_null=True, allow_blank=True)
    time = serializers.CharField(source='interview_time', required=False, allow_null=True, allow_blank=True)
    emailSent = serializers.BooleanField(source='email_sent', required=False, default=False)
    interviewType = InterviewTypeField(source='interview_type', required=False)
    interviewQuestions = JSONStringField(source='interview_questions', required=False, allow_null=True)
    resumeText = serializers.CharField(source='resume_text', required=False, allow_blank=True, allow_null=True)
    jdText = serializers.CharField(source='jd_text', required=False, allow_blank=True, allow_null=True)
    techQuestionCount = serializers.IntegerField(source='tech_question_count', required=False)
    hrQuestionCount = serializers.IntegerField(source='hr_question_count', required=False)
    finalQuestionCount = serializers.IntegerField(source='final_question_count', required=False)
    codingDifficulty = serializers.JSONField(source='coding_difficulty', required=False, allow_null=True)

    class Meta:
        model = InterviewLink
        fields = [
            'id', 'name', 'initials', 'role', 'email', 'phone', 'score', 'status',
            'interviewDate', 'time', 'platform', 'link', 'outcome', 'emailSent',
            'interviewType', 'interviewer', 'duration', 'notes',
            'interviewQuestions', 'resumeText', 'jdText',
            'techQuestionCount', 'hrQuestionCount', 'finalQuestionCount',
            'codingDifficulty',
        ]
        read_only_fields = ['id']
        extra_kwargs = {
            'phone': {'required': False, 'allow_blank': True, 'default': ''},
            'score': {'required': False, 'default': 0},
            'status': {'required': False, 'default': 'Scheduled'},
            'platform': {'required': False, 'allow_null': True},
            'link': {'required': False, 'allow_null': True},
            'outcome': {'required': False, 'allow_null': True},
            'interviewer': {'required': False, 'allow_blank': True, 'default': ''},
            'duration': {'required': False, 'default': '45 min'},
            'notes': {'required': False, 'allow_null': True, 'allow_blank': True},
            'initials': {'required': False, 'allow_blank': True},
        }

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'name': instance.name,
            'initials': instance.initials,
            'role': instance.role,
            'email': instance.email,
            'phone': instance.phone,
            'score': instance.score,
            'status': instance.status,
            'interviewDate': instance.interview_date,
            'time': instance.interview_time,
            'platform': instance.platform,
            'link': instance.link,
            'outcome': instance.outcome,
            'emailSent': bool(instance.email_sent),
            'interviewType': InterviewTypeField().to_representation(instance.interview_type),
            'interviewer': instance.interviewer,
            # Who scheduled it. Server-set (never accepted from the payload),
            # so it is safe to show as attribution and to key KPIs on.
            'createdByEmail': instance.created_by_email or '',
            'createdByName': instance.created_by_name or '',
            # Who told the candidate their outcome, and when.
            'followupSent': bool(instance.followup_sent),
            'followupSentByEmail': instance.followup_sent_by_email or '',
            'followupSentByName': instance.followup_sent_by_name or '',
            'followupSentAt': (instance.followup_sent_at.strftime(DATETIME_FMT)
                               if instance.followup_sent_at else None),
            'duration': instance.duration,
            'notes': instance.notes,
            'notesUpdatedBy': instance.notes_updated_by or '',
            'notesUpdatedByEmail': instance.notes_updated_by_email or '',
            'notesUpdatedAt': instance.notes_updated_at.strftime(DATETIME_FMT) if instance.notes_updated_at else None,
            'interviewQuestions': safe_json(instance.interview_questions),
            'techQuestionCount': instance.tech_question_count,
            'hrQuestionCount': instance.hr_question_count,
            'finalQuestionCount': instance.final_question_count,
            'codingDifficulty': instance.coding_difficulty,
            'candidateToken': instance.candidate_token or '',
            'recruiterToken': instance.recruiter_token or '',
            'linkExpiresAt': instance.link_expires_at.strftime(DATETIME_FMT) if instance.link_expires_at else None,
            'completedAt': instance.completed_at.strftime(DATETIME_FMT) if instance.completed_at else None,
            'resumeText': instance.resume_text or '',
            'jdText': instance.jd_text or '',
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }

    def create(self, validated_data):
        if not validated_data.get('initials'):
            validated_data['initials'] = make_initials(validated_data.get('name'))
        validated_data.setdefault('platform', 'Microsoft Teams')
        return super().create(validated_data)


# ---------------------------------------------------------------------------
# Resume Scores
# ---------------------------------------------------------------------------
class ResumeScoreSerializer(serializers.ModelSerializer):
    fileName = serializers.CharField(source='file_name', required=False, allow_null=True, allow_blank=True)
    # write_only + a real source: accepted on save and stored, but never echoed
    # in the list (the base64 blob would bloat every row). Retrieve via the
    # single-resume detail endpoint instead.
    fileMime = serializers.CharField(source='file_mime', write_only=True, required=False, allow_null=True, allow_blank=True)
    fileData = serializers.CharField(source='file_data', write_only=True, required=False, allow_null=True, allow_blank=True)
    resumeText = serializers.CharField(source='resume_text', required=False, allow_blank=True, allow_null=True)
    jdText = serializers.CharField(source='jd_text', required=False, allow_blank=True, allow_null=True)
    aiSummary = serializers.CharField(source='ai_summary', required=False, allow_blank=True, allow_null=True)
    aiStrengths = serializers.JSONField(source='ai_strengths', required=False, allow_null=True)
    aiGaps = serializers.JSONField(source='ai_gaps', required=False, allow_null=True)
    aiEvaluated = serializers.BooleanField(source='ai_evaluated', required=False, default=False)
    jobCode = serializers.CharField(source='job_code', required=False, allow_blank=True, allow_null=True, default='')

    class Meta:
        model = ResumeScore
        fields = [
            'id', 'name', 'initials', 'role', 'score', 'technical', 'experience',
            'domain', 'gap', 'skills', 'missing', 'formatted', 'source',
            'uploaded', 'fileName', 'fileMime', 'fileData', 'resumeText', 'jdText',
            'aiSummary', 'aiStrengths', 'aiGaps', 'aiEvaluated', 'jobCode',
        ]
        read_only_fields = ['id']
        extra_kwargs = {
            'initials': {'required': False, 'allow_blank': True},
            'role': {'required': False, 'default': 'Software Professional'},
            'score': {'required': False, 'default': 0},
            'technical': {'required': False, 'default': 0},
            'experience': {'required': False, 'default': 0},
            'domain': {'required': False, 'default': 0},
            'gap': {'required': False, 'allow_blank': True, 'allow_null': True, 'default': ''},
            'skills': {'required': False},
            'missing': {'required': False},
            'source': {'required': False, 'default': 'Upload'},
            'formatted': {'required': False, 'default': False},
            'uploaded': {'required': False, 'default': True},
        }

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'name': instance.name,
            'initials': instance.initials,
            'role': instance.role,
            'score': to_int(instance.score),
            'technical': to_int(instance.technical),
            'experience': to_int(instance.experience),
            'domain': to_int(instance.domain),
            'gap': instance.gap,
            'skills': safe_list(instance.skills),
            'missing': safe_list(instance.missing),
            'formatted': bool(instance.formatted),
            'source': instance.source or 'Upload',
            'uploaded': bool(instance.uploaded),
            'fileName': instance.file_name,
            'resumeText': instance.resume_text,
            'jdText': instance.jd_text,
            'aiSummary': instance.ai_summary,
            'aiStrengths': safe_list(instance.ai_strengths),
            'aiGaps': safe_list(instance.ai_gaps),
            'aiEvaluated': bool(instance.ai_evaluated),
            'jobCode': instance.job_code or '',
            # When the row was scored / last re-scored: the Job Code picker's
            # "recently used" strip orders codes by this.
            'createdAt': instance.created_at.isoformat() if instance.created_at else None,
            'updatedAt': instance.updated_at.isoformat() if instance.updated_at else None,
        }

    def validate_jobCode(self, value):
        return (value or '').strip().upper()[:40]

    def create(self, validated_data):
        # Accept file uploads in resume scoring payloads without requiring a
        # separate document model for the same request shape.
        # Keep file_mime and file_data so they are stored in the DB row.
        if not validated_data.get('name') and validated_data.get('file_name'):
            validated_data['name'] = os.path.splitext(validated_data['file_name'])[0]
        if not validated_data.get('initials'):
            validated_data['initials'] = make_initials(validated_data.get('name'))
        skills = validated_data.get('skills')
        missing = validated_data.get('missing')
        validated_data['skills'] = skills if isinstance(skills, list) else []
        validated_data['missing'] = missing if isinstance(missing, list) else []
        return super().create(validated_data)

    def update(self, instance, validated_data):
        # Preserve file data on updates — only overwrite if new data supplied.
        if not validated_data.get('file_data'):
            validated_data.pop('file_data', None)
        if not validated_data.get('file_mime'):
            validated_data.pop('file_mime', None)
        if not validated_data.get('file_name'):
            validated_data.pop('file_name', None)
        skills = validated_data.get('skills')
        missing = validated_data.get('missing')
        if skills is not None:
            validated_data['skills'] = skills if isinstance(skills, list) else []
        if missing is not None:
            validated_data['missing'] = missing if isinstance(missing, list) else []
        return super().update(instance, validated_data)


# ---------------------------------------------------------------------------
# Interview Recordings
# ---------------------------------------------------------------------------
class InterviewRecordingSerializer(serializers.ModelSerializer):
    """Recording metadata (the list/create shape). The heavy ``recording_data``
    base64 blob is write-only here; the detail view adds it back explicitly."""
    candidateName = serializers.CharField(source='candidate_name')
    clientUploadId = serializers.UUIDField(source='client_upload_id', required=False,
                                           allow_null=True, write_only=True)
    candidateEmail = serializers.CharField(source='candidate_email', required=False, allow_blank=True, default='')
    totalScore = serializers.IntegerField(source='total_score', required=False, default=0)
    techScore = serializers.IntegerField(source='tech_score', required=False, default=0)
    commScore = serializers.IntegerField(source='comm_score', required=False, default=0)
    integrityScore = serializers.IntegerField(source='integrity_score', required=False, default=0)
    recordingData = serializers.CharField(source='recording_data', required=False, allow_null=True, allow_blank=True, write_only=True)
    aiEvaluation = serializers.JSONField(source='ai_evaluation', required=False, allow_null=True)
    executiveSummary = serializers.CharField(source='executive_summary', required=False, allow_blank=True, allow_null=True)
    round2Questions = serializers.JSONField(source='round2_questions', required=False, allow_null=True)

    class Meta:
        model = InterviewRecording
        fields = [
            'id', 'candidateName', 'candidateEmail', 'role', 'duration', 'verdict',
            'totalScore', 'techScore', 'commScore', 'integrityScore',
            'transcript', 'responses', 'recordingData', 'clientUploadId',
            'aiEvaluation', 'executiveSummary', 'round2Questions',
        ]
        read_only_fields = ['id']
        extra_kwargs = {
            'role': {'required': False, 'allow_blank': True, 'default': ''},
            'duration': {'required': False, 'default': 0},
            'verdict': {'required': False, 'default': 'HOLD'},
            'transcript': {'required': False, 'allow_blank': True, 'allow_null': True, 'default': ''},
            'responses': {'required': False},
        }

    def to_representation(self, instance):
        # Stored flags (kept current by the model's save() and the upload
        # paths) so neither the list nor the detail view reads a blob column.
        has_video = bool(instance.has_video)
        has_recording = bool(instance.has_recording)

        if self.context.get('summary'):
            return {
                'id': instance.id,
                'candidateName': instance.candidate_name,
                'candidateEmail': instance.candidate_email,
                'role': instance.role,
                'duration': instance.duration,
                'verdict': instance.verdict,
                'totalScore': instance.total_score,
                'techScore': instance.tech_score,
                'commScore': instance.comm_score,
                'integrityScore': instance.integrity_score,
                'hasVideo': bool(has_video),
                'hasRecording': bool(has_recording),
                'videoStatus': 'ready' if has_video else instance.video_status,
                'videoError': '' if has_video else instance.video_error,
                'videoUrl': f"/api/interview-recordings/{instance.id}/video" if has_video else None,
                'thumbnailUrl': f"/api/interview-recordings/{instance.id}/thumbnail" if getattr(instance, 'thumbnail_file', None) else None,
                'videoSize': getattr(instance, 'video_size', 0) or 0,
                'videoMime': getattr(instance, 'video_mime', None) or 'video/mp4',
                'sttStatus': getattr(instance, 'stt_status', '') or '',
                'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
            }

        return {
            'id': instance.id,
            'candidateName': instance.candidate_name,
            'candidateEmail': instance.candidate_email,
            'role': instance.role,
            'duration': instance.duration,
            'verdict': instance.verdict,
            'totalScore': instance.total_score,
            'techScore': instance.tech_score,
            'commScore': instance.comm_score,
            'integrityScore': instance.integrity_score,
            'hasVideo': bool(has_video),
            'hasRecording': bool(has_recording),
            'videoStatus': 'ready' if has_video else instance.video_status,
            'videoError': '' if has_video else instance.video_error,
            'videoUrl': f"/api/interview-recordings/{instance.id}/video" if has_video else None,
            'thumbnailUrl': f"/api/interview-recordings/{instance.id}/thumbnail" if getattr(instance, 'thumbnail_file', None) else None,
            'videoSize': getattr(instance, 'video_size', 0) or 0,
            'videoMime': getattr(instance, 'video_mime', None) or 'video/mp4',
            'transcript': instance.transcript,
            'responses': safe_list(instance.responses),
            'aiEvaluation': instance.ai_evaluation if isinstance(instance.ai_evaluation, dict) else {},
            'executiveSummary': instance.executive_summary or '',
            'round2Questions': safe_list(instance.round2_questions),
            # Deepgram transcript of the saved video (api/transcription.py)
            'sttStatus': instance.stt_status or '',
            'sttError': instance.stt_error or '',
            'sttTranscript': instance.stt_transcript or '',
            'sttSegments': safe_list(instance.stt_segments),
            'sttAnswers': safe_list(instance.stt_answers),
            'sttAt': instance.stt_at.strftime(DATETIME_FMT) if instance.stt_at else None,
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }

    def create(self, validated_data):
        responses = validated_data.get('responses')
        validated_data['responses'] = responses if isinstance(responses, list) else []
        return super().create(validated_data)


# ---------------------------------------------------------------------------
# Question Sets
# ---------------------------------------------------------------------------
class QuestionSetSerializer(serializers.ModelSerializer):
    questions = serializers.JSONField()

    class Meta:
        model = QuestionSet
        fields = ['id', 'questions']
        read_only_fields = ['id']

    def to_representation(self, instance):
        return {'id': instance.id, 'questions': safe_list(instance.questions)}


# ---------------------------------------------------------------------------
# App Users (Settings -> User Access logins)
# ---------------------------------------------------------------------------
# Company Details & General System Settings
# ---------------------------------------------------------------------------
class CompanyDetailSerializer(serializers.ModelSerializer):
    companyName = serializers.CharField(source='company_name', required=False, allow_blank=True)
    legalName = serializers.CharField(source='legal_name', required=False, allow_blank=True)
    brandName = serializers.CharField(source='brand_name', required=False, allow_blank=True)
    companyLogo = serializers.CharField(source='company_logo', required=False, allow_blank=True)
    website = serializers.CharField(required=False, allow_blank=True)
    contactEmail = serializers.CharField(source='contact_email', required=False, allow_blank=True)
    phone = serializers.CharField(required=False, allow_blank=True)
    taxId = serializers.CharField(source='tax_id', required=False, allow_blank=True)
    industry = serializers.CharField(required=False, allow_blank=True)
    addressLine1 = serializers.CharField(source='address_line1', required=False, allow_blank=True)
    addressLine2 = serializers.CharField(source='address_line2', required=False, allow_blank=True)
    city = serializers.CharField(required=False, allow_blank=True)
    state = serializers.CharField(required=False, allow_blank=True)
    country = serializers.CharField(required=False, allow_blank=True)
    pincode = serializers.CharField(required=False, allow_blank=True)
    timezone = serializers.CharField(required=False, allow_blank=True)
    currency = serializers.CharField(required=False, allow_blank=True)
    dateFormat = serializers.CharField(source='date_format', required=False, allow_blank=True)
    workWeek = serializers.JSONField(source='work_week', required=False)
    empIdPrefix = serializers.CharField(source='emp_id_prefix', required=False, allow_blank=True)
    empIdMinDigits = serializers.IntegerField(source='emp_id_min_digits', required=False)
    empIdStartNumber = serializers.IntegerField(source='emp_id_start_number', required=False)
    empIdSuffix = serializers.CharField(source='emp_id_suffix', required=False, allow_blank=True)
    updatedBy = serializers.CharField(source='updated_by', required=False, allow_blank=True)

    class Meta:
        model = CompanyDetail
        fields = [
            'id', 'companyName', 'legalName', 'brandName', 'companyLogo', 'website',
            'contactEmail', 'phone', 'taxId', 'industry', 'addressLine1', 'addressLine2',
            'city', 'state', 'country', 'pincode', 'timezone', 'currency', 'dateFormat',
            'workWeek', 'empIdPrefix', 'empIdMinDigits', 'empIdStartNumber', 'empIdSuffix',
            'updatedBy',
        ]
        read_only_fields = ['id']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'companyName': instance.company_name or 'Eversoft Technologies',
            'legalName': instance.legal_name or '',
            'brandName': instance.brand_name or 'Eversoft',
            'companyLogo': instance.company_logo or '',
            'website': instance.website or 'https://eversoftit.com',
            'contactEmail': instance.contact_email or 'contact@eversoftit.com',
            'phone': instance.phone or '',
            'taxId': instance.tax_id or '',
            'industry': instance.industry or 'Information Technology',
            'addressLine1': instance.address_line1 or '',
            'addressLine2': instance.address_line2 or '',
            'city': instance.city or '',
            'state': instance.state or '',
            'country': instance.country or 'India',
            'pincode': instance.pincode or '',
            'timezone': instance.timezone or 'Asia/Kolkata',
            'currency': instance.currency or 'INR',
            'dateFormat': instance.date_format or 'MM/DD/YYYY',
            'workWeek': safe_list(instance.work_week) or ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
            'empIdPrefix': instance.emp_id_prefix if instance.emp_id_prefix is not None else 'EV-',
            'empIdMinDigits': instance.emp_id_min_digits or 4,
            'empIdStartNumber': instance.emp_id_start_number or 1,
            'empIdSuffix': instance.emp_id_suffix or '',
            'updatedBy': instance.updated_by or '',
            'updatedAt': instance.updated_at.strftime(DATETIME_FMT) if instance.updated_at else None,
        }


# ---------------------------------------------------------------------------
# App Users (Settings -> User Access logins)
# ---------------------------------------------------------------------------
class AppUserSerializer(serializers.ModelSerializer):
    name = serializers.CharField(source='full_name')
    employeeId = serializers.CharField(source='employee_id', required=False, allow_blank=True, default='')

    class Meta:
        model = AppUser
        fields = ['name', 'email', 'password', 'initials', 'role', 'status', 'employeeId']
        extra_kwargs = {
            'initials': {'required': False, 'allow_blank': True},
            'role': {'required': False, 'default': 'admin'},
            'status': {'required': False, 'default': 'active'},
            'employeeId': {'required': False, 'allow_blank': True},
        }

    def to_representation(self, instance):
        # Keys match what the React app (services/usersApi.js + AuthContext) reads.
        # Password is never returned to the client — hashed values are meaningless
        # to the UI and exposing any form of the credential is a security risk.
        return {
            'id': instance.id,
            'employeeId': instance.employee_id or '',
            # never null: the Settings › User Access list calls string methods on these
            'name': instance.full_name or '',
            'email': instance.email or '',
            'password': '',   # intentionally blank — never expose the stored hash
            'initials': instance.initials,
            'role': instance.role,
            'roleName': instance.role_ref.name if instance.role_ref_id else '',
            'status': instance.status,
            'authProvider': instance.auth_provider,
            'profilePic': instance.profile_pic or '',
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }

    def create(self, validated_data):
        from django.contrib.auth.hashers import make_password as _make_password
        if not validated_data.get('initials'):
            validated_data['initials'] = make_initials(validated_data.get('full_name'))
        # Always store a proper hash — never save a raw password.
        raw = validated_data.get('password') or ''
        if raw and not raw.startswith(('pbkdf2_', 'argon2$', 'bcrypt$')):
            validated_data['password'] = _make_password(raw)
        return super().create(validated_data)


# ---------------------------------------------------------------------------
# User Settings: Profile / Email config / Documents
# ---------------------------------------------------------------------------
class UserProfileSerializer(serializers.ModelSerializer):
    employeeId = serializers.CharField(source='employee_id', required=False, allow_blank=True, default='')
    firstName = serializers.CharField(source='first_name', required=False, allow_blank=True, default='')
    lastName = serializers.CharField(source='last_name', required=False, allow_blank=True, default='')
    altPhone = serializers.CharField(source='alt_phone', required=False, allow_blank=True, default='')
    altEmail = serializers.CharField(source='alt_email', required=False, allow_blank=True, default='')
    bloodGroup = serializers.CharField(source='blood_group', required=False, allow_blank=True, default='')
    technicalSkills = serializers.CharField(source='technical_skills', required=False, allow_blank=True, default='')
    educationDegree = serializers.CharField(source='education_degree', required=False, allow_blank=True, default='')
    experience = serializers.CharField(required=False, allow_blank=True, default='')
    profilePic = serializers.CharField(source='profile_pic', required=False, allow_blank=True, allow_null=True, default='')
    employmentType = serializers.CharField(source='employment_type', required=False, allow_blank=True, default='Full-time')
    annualCtc = serializers.DecimalField(source='annual_ctc', max_digits=14, decimal_places=2, required=False, allow_null=True)
    startDate = serializers.DateField(source='start_date', required=False, allow_null=True)
    managerEmail = serializers.CharField(source='manager_email', required=False, allow_blank=True, default='')

    class Meta:
        model = UserProfile
        fields = [
            'email', 'employeeId', 'firstName', 'lastName', 'phone', 'altPhone', 'altEmail',
            'bloodGroup', 'technicalSkills', 'educationDegree', 'experience', 'department', 'designation', 'manager', 'level',
            'employmentType', 'location', 'annualCtc', 'startDate', 'address', 'profilePic',
            'managerEmail',
        ]
        extra_kwargs = {
            'employeeId': {'required': False, 'allow_blank': True, 'default': ''},
            'phone': {'required': False, 'allow_blank': True, 'default': ''},
            'altPhone': {'required': False, 'allow_blank': True, 'default': ''},
            'department': {'required': False, 'allow_blank': True, 'default': ''},
            'designation': {'required': False, 'allow_blank': True, 'default': ''},
            'manager': {'required': False, 'allow_blank': True, 'default': ''},
            'level': {'required': False, 'allow_blank': True, 'default': 'L4'},
            'location': {'required': False, 'allow_blank': True, 'default': ''},
            'address': {'required': False, 'allow_blank': True, 'allow_null': True, 'default': ''},
        }

    def to_representation(self, instance):
        return {
            'email': instance.email,
            'employeeId': instance.employee_id or '',
            'firstName': instance.first_name or '',
            'lastName': instance.last_name or '',
            'phone': instance.phone or '',
            'altPhone': instance.alt_phone or '',
            'altEmail': instance.alt_email or '',
            'bloodGroup': instance.blood_group or '',
            'technicalSkills': instance.technical_skills or '',
            'educationDegree': instance.education_degree or '',
            'experience': instance.experience or '',
            'department': instance.department or '',
            'designation': instance.designation or '',
            'address': instance.address or '',
            'profilePic': instance.profile_pic or '',
            'manager': instance.manager or '',
            'managerEmail': instance.manager_email or '',
            'level': instance.level or '',
            'employmentType': instance.employment_type or '',
            'location': instance.location or '',
            'annualCtc': str(instance.annual_ctc) if instance.annual_ctc is not None else '',
            'startDate': instance.start_date.strftime(DATE_FMT) if instance.start_date else '',
            'updatedAt': instance.updated_at.strftime(DATETIME_FMT) if instance.updated_at else None,
        }


class UserEmailConfigSerializer(serializers.ModelSerializer):
    email = serializers.CharField(source='user_email', read_only=True)
    smtpHost = serializers.CharField(source='smtp_host', required=False, allow_blank=True, default='')
    smtpPort = serializers.CharField(source='smtp_port', required=False, allow_blank=True, default='')
    smtpUser = serializers.CharField(source='smtp_user', required=False, allow_blank=True, default='')
    smtpPassword = serializers.CharField(source='smtp_password', required=False, allow_blank=True, default='')
    smtpSecure = serializers.BooleanField(source='smtp_secure', required=False, default=False)
    fromName = serializers.CharField(source='from_name', required=False, allow_blank=True, default='')
    fromEmail = serializers.CharField(source='from_email', required=False, allow_blank=True, default='')
    social = serializers.JSONField(required=False)

    class Meta:
        model = UserEmailConfig
        fields = [
            'email', 'smtpHost', 'smtpPort', 'smtpUser', 'smtpPassword',
            'smtpSecure', 'fromName', 'fromEmail', 'social',
        ]

    def to_representation(self, instance):
        return {
            'email': instance.user_email,
            'smtpHost': instance.smtp_host or '',
            'smtpPort': instance.smtp_port or '',
            'smtpUser': instance.smtp_user or '',
            # Never sent to the browser. The form leaves the field blank and
            # a blank value on save keeps the stored (encrypted) password.
            'smtpPassword': '',
            'smtpPasswordSet': bool(instance.smtp_password),
            'smtpSecure': bool(instance.smtp_secure),
            'fromName': instance.from_name or '',
            'fromEmail': instance.from_email or '',
            'social': safe_json(instance.social) or {},
            'updatedAt': instance.updated_at.strftime(DATETIME_FMT) if instance.updated_at else None,
        }


class UserDocumentSerializer(serializers.ModelSerializer):
    docType = serializers.CharField(source='doc_type')
    fileName = serializers.CharField(source='file_name', required=False, allow_blank=True, default='')
    fileMime = serializers.CharField(source='file_mime', required=False, allow_blank=True, default='')
    fileData = serializers.CharField(source='file_data', required=False, allow_null=True, allow_blank=True, write_only=True)

    class Meta:
        model = UserDocument
        fields = ['id', 'docType', 'fileName', 'fileMime', 'fileData']
        read_only_fields = ['id']

    def __init__(self, *args, **kwargs):
        # Pass ``include_data=True`` to also expose the (large) base64 fileData
        # in the output — matches document_dict(..., include_data=True).
        self._include_data = kwargs.pop('include_data', False)
        super().__init__(*args, **kwargs)

    def to_representation(self, instance):
        base = {
            'id': instance.id,
            'docType': instance.doc_type,
            'fileName': instance.file_name or '',
            'fileMime': instance.file_mime or '',
            'uploadedAt': instance.uploaded_at.strftime(DATETIME_FMT) if instance.uploaded_at else None,
        }
        if self._include_data:
            base['fileData'] = instance.file_data or ''
        return base


# ---------------------------------------------------------------------------
# Employees module
# ---------------------------------------------------------------------------
DATE_FMT = '%Y-%m-%d'


class EmployeeAttendanceSerializer(serializers.ModelSerializer):
    class Meta:
        model = EmployeeAttendance
        fields = [
            'id', 'email', 'employee_name', 'date', 'check_in', 'check_out',
            'device', 'status', 'worked_minutes', 'note',
            'shift_id', 'is_wfh', 'break_minutes', 'overtime_minutes',
            'late_minutes', 'early_exit_minutes', 'location_lat', 'location_lng',
            'geo_verified',
        ]
        read_only_fields = ['id']

    def to_representation(self, instance):
        checked_in = bool(
            instance.check_in
            and (instance.check_out is None or instance.check_in > instance.check_out)
        )

        display_status = instance.status
        display_late = instance.late_minutes or 0
        if instance.check_in:
            from datetime import datetime, timedelta

            shift = None
            if instance.shift_id:
                shift = Shift.objects.filter(pk=instance.shift_id, is_active=True).first()
            if shift is None:
                assignment = (ShiftAssignment.objects
                    .filter(email__iexact=instance.email,
                            effective_from__lte=instance.date,
                            shift__is_active=True)
                    .filter(models.Q(effective_to__isnull=True) |
                            models.Q(effective_to__gte=instance.date))
                    .select_related('shift')
                    .order_by('-effective_from', '-id')
                    .first())
                if assignment:
                    shift = assignment.shift
            if shift is None:
                shift = Shift.objects.filter(pk=1, is_active=True).first()

            if shift:
                if shift.is_flexible:
                    display_status = 'present'
                    display_late = 0
                else:
                    check_in = instance.check_in
                    local_tz = timezone.get_current_timezone()
                    if timezone.is_naive(check_in):
                        check_in = timezone.make_aware(check_in, local_tz)
                    shift_start = timezone.make_aware(
                        datetime.combine(instance.date, shift.start_time), local_tz
                    )
                    grace_end = shift_start + timedelta(minutes=shift.grace_minutes or 0)
                    if check_in > grace_end:
                        display_late = max(0, int((check_in - grace_end).total_seconds() // 60))
                        display_status = 'late'
                    else:
                        display_late = 0
                        display_status = 'present'
            # A day closed short of the half-day threshold (attendance_ext/day_status.py)
            # stays a half-day; the check-in-vs-shift rule above only decides late / present.
            if instance.status == 'half-day' and instance.check_out:
                display_status = 'half-day'

        return {
            'id': instance.id,
            'email': instance.email,
            'employee': instance.employee_name or '',
            'date': instance.date.strftime(DATE_FMT) if instance.date else None,
            'checkIn': instance.check_in.strftime(DATETIME_FMT) if instance.check_in else None,
            'checkOut': instance.check_out.strftime(DATETIME_FMT) if instance.check_out else None,
            'checkInTime': instance.check_in.strftime('%H:%M') if instance.check_in else None,
            'checkOutTime': instance.check_out.strftime('%H:%M') if instance.check_out else None,
            'checkedIn': checked_in,
            'device': instance.device or '',
            'status': display_status,
            'presence': instance.presence or '',
            'workedMinutes': instance.worked_minutes,
            'note': instance.note or '',
            'shiftId': instance.shift_id,
            'isWfh': bool(instance.is_wfh),
            'breakMinutes': instance.break_minutes,
            'overtimeMinutes': instance.overtime_minutes,
            'lateMinutes': display_late,
            'earlyExitMinutes': instance.early_exit_minutes,
            'locationLat': instance.location_lat,
            'locationLng': instance.location_lng,
            'geoVerified': bool(instance.geo_verified),
            # Closed by the leave-the-office watcher, not by the employee.
            'autoCheckedOut': bool(getattr(instance, 'auto_checkout_at', None)),
            'autoCheckoutAt': (instance.auto_checkout_at.strftime(DATETIME_FMT)
                               if getattr(instance, 'auto_checkout_at', None) else None),
            # Checked in again after that: ''|Pending|Approved|Rejected (the
            # time counts only once the manager approves).
            'recheckinStatus': getattr(instance, 'recheckin_status', '') or '',
            'recheckinHeldMinutes': getattr(instance, 'recheckin_held_minutes', 0) or 0,
        }


class LeaveRequestSerializer(serializers.ModelSerializer):
    employee = serializers.CharField(source='employee_name', required=False, allow_blank=True, default='')
    fromDate = serializers.DateField(source='from_date')
    toDate = serializers.DateField(source='to_date')
    # Always derived from the date range — never taken from the client. The UI
    # was posting a hardcoded days:1, which won over the old "only if missing"
    # derivation and also skewed the leave balance (used = sum of days).
    days = serializers.IntegerField(read_only=True)

    class Meta:
        model = LeaveRequest
        fields = [
            'id', 'email', 'employee', 'type', 'fromDate', 'toDate',
            'days', 'reason', 'status', 'approver',
        ]
        read_only_fields = ['id', 'days']
        extra_kwargs = {
            'type': {'required': False, 'default': 'Casual Leave'},
            'reason': {'required': False, 'allow_blank': True, 'allow_null': True, 'default': ''},
            'status': {'required': False, 'default': 'Pending'},
            'approver': {'required': False, 'allow_blank': True, 'default': ''},
        }

    def validate(self, attrs):
        """Recompute ``days`` on every write, inclusive of both endpoints
        (2026-08-10 → 2026-08-12 is 3 days). On a partial update (e.g. an
        approval that only sends ``status``) fall back to the stored dates so
        the count stays consistent with whatever the range actually is."""
        from_date = attrs.get('from_date') or getattr(self.instance, 'from_date', None)
        to_date = attrs.get('to_date') or getattr(self.instance, 'to_date', None)

        if from_date and to_date:
            if to_date < from_date:
                raise serializers.ValidationError(
                    {'toDate': 'To date cannot be earlier than from date.'})
            attrs['days'] = (to_date - from_date).days + 1
        return attrs

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'email': instance.email,
            'employee': instance.employee_name or '',
            'type': instance.type,
            'fromDate': instance.from_date.strftime(DATE_FMT) if instance.from_date else None,
            'toDate': instance.to_date.strftime(DATE_FMT) if instance.to_date else None,
            'days': instance.days,
            'reason': instance.reason or '',
            'status': instance.status,
            'approver': instance.approver or '',
            'approverEmail': instance.approver_email or '',
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }


class ProjectMilestoneSerializer(serializers.ModelSerializer):
    dueDate = serializers.DateField(source='due_date', required=False, allow_null=True)
    isCompleted = serializers.BooleanField(source='is_completed', required=False, default=False)
    sortOrder = serializers.IntegerField(source='sort_order', required=False, default=0)

    class Meta:
        model = ProjectMilestone
        fields = ['id', 'project', 'title', 'dueDate', 'isCompleted', 'sortOrder']
        read_only_fields = ['id']


class ProjectStatusUpdateSerializer(serializers.ModelSerializer):
    """Wire format of a project status update. ``body`` is markdown, stored and
    returned raw (rendering — with HTML escaped first — happens client-side)."""
    STATUSES = [c[0] for c in ProjectStatusUpdate.STATUS_CHOICES]

    projectId = serializers.IntegerField(source='project_id', read_only=True)
    status = serializers.ChoiceField(choices=ProjectStatusUpdate.STATUS_CHOICES, required=False, default='on_track')
    startDate = serializers.DateField(source='start_date', required=False, allow_null=True, default=None)
    targetDate = serializers.DateField(source='target_date', required=False, allow_null=True, default=None)
    body = serializers.CharField(required=False, allow_blank=True, default='', max_length=65000)
    authorEmail = serializers.CharField(source='author_email', read_only=True)
    authorName = serializers.CharField(source='author_name', read_only=True)
    createdAt = serializers.DateTimeField(source='created_at', read_only=True, format=DATETIME_FMT)
    updatedAt = serializers.DateTimeField(source='updated_at', read_only=True, format=DATETIME_FMT)

    class Meta:
        model = ProjectStatusUpdate
        fields = ['id', 'projectId', 'status', 'startDate', 'targetDate', 'body',
                  'authorEmail', 'authorName', 'createdAt', 'updatedAt']
        read_only_fields = ['id']

    def validate(self, attrs):
        start = attrs.get('start_date', getattr(self.instance, 'start_date', None))
        target = attrs.get('target_date', getattr(self.instance, 'target_date', None))
        if start and target and target < start:
            raise serializers.ValidationError({'targetDate': 'Target date cannot be before the start date.'})
        return attrs


class ProjectSerializer(serializers.ModelSerializer):
    projectCode = serializers.CharField(source='project_code')
    projectManager = serializers.CharField(source='project_manager', required=False, allow_blank=True, default='')
    startDate = serializers.DateField(source='start_date', required=False, allow_null=True, default=None)
    targetEndDate = serializers.DateField(source='target_end_date', required=False, allow_null=True, default=None)
    allocatedHours = serializers.DecimalField(source='allocated_hours', max_digits=7, decimal_places=2, required=False, default=0.0)
    createdBy = serializers.CharField(source='created_by', required=False, allow_blank=True, default='')
    contributingTeams = serializers.SerializerMethodField()
    contributingTeamIds = serializers.PrimaryKeyRelatedField(
        source='contributing_teams', many=True, queryset=Team.objects.all(), required=False
    )
    members = serializers.SerializerMethodField()
    memberEmails = serializers.SerializerMethodField()
    milestones = ProjectMilestoneSerializer(many=True, read_only=True)
    taskStats = serializers.SerializerMethodField()
    # Markdown, stored raw — the browser escapes before rendering.
    readme = serializers.CharField(required=False, allow_blank=True, default='')
    latestStatus = serializers.SerializerMethodField()
    archivedAt = serializers.DateTimeField(source='archived_at', read_only=True, format=DATETIME_FMT)

    class Meta:
        model = Project
        fields = [
            'id', 'projectCode', 'name', 'description', 'readme', 'status', 'projectManager',
            'startDate', 'targetEndDate', 'allocatedHours', 'createdBy',
            'contributingTeams', 'contributingTeamIds', 'members', 'memberEmails', 'milestones', 'taskStats',
            'latestStatus', 'archivedAt', 'created_at', 'updated_at'
        ]
        read_only_fields = ['id', 'created_at', 'updated_at']

    def _people_map(self):
        pmap = self.context.get('people_map')
        if pmap is not None:
            return pmap
        cached = getattr(self, '_cached_people_map', None)
        if cached is None:
            cached = {}
            for u in AppUser.objects.filter(status='active').only('email', 'full_name'):
                em = str(u.email or '').strip().lower()
                if em:
                    cached[em] = u.full_name or em
            self._cached_people_map = cached
        return cached

    def get_members(self, obj):
        pmap = self._people_map()
        out = []
        for m in obj.memberships.all():
            em = str(m.email or '').strip().lower()
            if em:
                out.append({'email': em, 'name': pmap.get(em) or em})
        return out

    def get_memberEmails(self, obj):
        return [str(m.email or '').strip().lower() for m in obj.memberships.all() if str(m.email or '').strip()]

    def validate_description(self, value):
        # The "Short description" is plain text of at most 255 characters. An
        # older, longer description is left alone unless it is being changed.
        value = value or ''
        if len(value) > 255 and (self.instance is None or value != (self.instance.description or '')):
            raise serializers.ValidationError('Short description must be 255 characters or fewer.')
        return value

    def get_latestStatus(self, obj):
        # Uses a prefetch of status_updates when the list view provides one.
        # (slicing .all() reads the prefetch cache when there is one)
        ups = list(obj.status_updates.all()[:1])
        return ProjectStatusUpdateSerializer(ups[0]).data if ups else None

    def get_contributingTeams(self, obj):
        return [{'id': t.id, 'name': t.name, 'department': t.department} for t in obj.contributing_teams.all()]

    def get_taskStats(self, obj):
        tasks = obj.tasks.all()
        total = tasks.count()
        done = tasks.filter(stage__in=['done', 'complete', 'completed']).count()
        inprogress = tasks.filter(stage='inprogress').count()
        todo = tasks.filter(stage='todo').count()
        return {
            'total': total,
            'done': done,
            'inProgress': inprogress,
            'todo': todo,
            'completionRate': round((done / total * 100), 1) if total > 0 else 0.0
        }


class TaskCommentSerializer(serializers.ModelSerializer):
    authorEmail = serializers.CharField(source='author_email')
    authorName = serializers.CharField(source='author_name', required=False, allow_blank=True, default='')
    commentType = serializers.CharField(source='comment_type', required=False, default='comment')
    createdAt = serializers.DateTimeField(source='created_at', read_only=True)

    class Meta:
        model = TaskComment
        fields = ['id', 'task', 'authorEmail', 'authorName', 'commentType', 'body', 'reactions', 'createdAt']
        read_only_fields = ['id', 'createdAt']


ISSUE_TYPES = ('task', 'bug', 'feature', 'improvement')


class EmployeeTaskSerializer(serializers.ModelSerializer):
    assigneeEmail = serializers.CharField(source='assignee_email', required=False, allow_blank=True, default='')
    createdBy = serializers.CharField(source='created_by', required=False, allow_blank=True, default='')
    taskCode = serializers.CharField(source='task_code', required=False, allow_blank=True, default='')
    teamLead = serializers.CharField(source='team_lead', required=False, allow_blank=True, default='')
    teamId = serializers.IntegerField(source='team_id', required=False, allow_null=True)
    teamName = serializers.CharField(source='team.name', read_only=True, default='')
    projectId = serializers.IntegerField(source='project_id', required=False, allow_null=True)
    projectCode = serializers.CharField(source='project.project_code', read_only=True, default='')
    projectName = serializers.CharField(source='project.name', read_only=True, default='')
    milestoneId = serializers.IntegerField(source='milestone_id', required=False, allow_null=True)
    milestoneTitle = serializers.CharField(source='milestone.title', read_only=True, default='')
    reviewTeamId = serializers.IntegerField(source='review_team_id', required=False, allow_null=True)
    reviewTeamName = serializers.CharField(source='review_team.name', read_only=True, default='')
    reviewerEmail = serializers.CharField(source='reviewer_email', required=False, allow_blank=True, default='')
    watchers = serializers.CharField(required=False, allow_blank=True, default='[]')
    labels = serializers.CharField(required=False, allow_blank=True, default='[]')
    issueType = serializers.ChoiceField(source='issue_type', choices=ISSUE_TYPES, required=False, default='task')
    commentCount = serializers.SerializerMethodField()
    estimatedHours = serializers.FloatField(source='estimated_hours', required=False, allow_null=True, default=None)
    attachmentFileName = serializers.CharField(source='attachment_file_name', required=False, allow_blank=True, default='')
    attachmentFileMime = serializers.CharField(source='attachment_file_mime', required=False, allow_blank=True, default='')
    attachmentFileData = serializers.CharField(source='attachment_file_data', required=False, allow_blank=True, default='')
    imageFileName = serializers.CharField(source='image_file_name', required=False, allow_blank=True, default='')
    imageFileMime = serializers.CharField(source='image_file_mime', required=False, allow_blank=True, default='')
    imageFileData = serializers.CharField(source='image_file_data', required=False, allow_blank=True, default='')
    rejectReason = serializers.CharField(source='reject_reason', required=False, allow_blank=True, default='')
    blockedByIds = serializers.SerializerMethodField()
    startDate = serializers.DateField(source='start_date', required=False, allow_null=True)
    targetDate = serializers.DateField(source='target_date', required=False, allow_null=True)
    effort = serializers.FloatField(required=False, allow_null=True, min_value=0, max_value=1000000)
    parentId = serializers.IntegerField(source='parent_id', required=False, allow_null=True)
    archivedAt = serializers.DateTimeField(source='archived_at', required=False, allow_null=True)

    class Meta:
        model = EmployeeTask
        fields = [
            'id', 'title', 'assignee', 'assigneeEmail', 'due', 'priority',
            'stage', 'description', 'createdBy', 'taskCode', 'teamLead',
            'teamId', 'teamName', 'department', 'estimatedHours', 'progress',
            'projectId', 'projectCode', 'projectName', 'milestoneId', 'milestoneTitle',
            'reviewTeamId', 'reviewTeamName', 'reviewerEmail', 'watchers', 'labels', 'issueType', 'commentCount', 'blockedByIds',
            'attachmentFileName', 'attachmentFileMime', 'attachmentFileData',
            'imageFileName', 'imageFileMime', 'imageFileData', 'rejectReason',
            'startDate', 'targetDate', 'effort', 'parentId', 'archivedAt', 'position',
        ]
        read_only_fields = ['id']
        extra_kwargs = {
            'assignee': {'required': False, 'allow_blank': True, 'default': ''},
            'due': {'required': False, 'allow_blank': True, 'default': ''},
            'priority': {'required': False, 'default': 'medium'},
            'stage': {'required': False, 'default': 'todo'},
            'description': {'required': False, 'allow_blank': True, 'allow_null': True, 'default': ''},
            'department': {'required': False, 'allow_blank': True, 'default': ''},
            'progress': {'required': False, 'default': 0},
        }

    def get_commentCount(self, obj):
        try:
            return obj.comments.filter(comment_type='comment').count()
        except Exception:
            return 0

    def get_blockedByIds(self, obj):
        try:
            # .all() (not values_list) so a prefetch_related('blocked_by') is used.
            return [t.id for t in obj.blocked_by.all()]
        except Exception:
            return []

    def _comment_count(self, obj):
        # The list view annotates the count (one query for the whole board).
        n = getattr(obj, 'comment_count', None)
        return n if n is not None else self.get_commentCount(obj)

    def validate(self, attrs):
        start = attrs.get('start_date', getattr(self.instance, 'start_date', None))
        target = attrs.get('target_date', getattr(self.instance, 'target_date', None))
        if start and target and target < start:
            raise serializers.ValidationError({'targetDate': 'Target date cannot be before the start date.'})
        return attrs

    def _sub_issues(self, obj):
        # The list view bulk-loads {parent_id: (done, total)} into the context.
        m = self.context.get('sub_counts') if self.context else None
        if m is not None:
            done, total = m.get(obj.id, (0, 0))
        else:
            from django.db.models import Count, Q
            agg = EmployeeTask.objects.filter(parent_id=obj.id).aggregate(
                total=Count('id'), done=Count('id', filter=Q(stage__in=EmployeeTask.DONE_STAGES)))
            done, total = agg['done'] or 0, agg['total'] or 0
        return {'done': done, 'total': total}

    def _field_values(self, obj):
        m = self.context.get('field_values') if self.context else None
        if m is not None:
            return m.get(obj.id, {})
        from .models import TaskFieldValue
        return {str(v.field_id): v.value for v in TaskFieldValue.objects.filter(task_id=obj.id)}

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'title': instance.title,
            'assignee': instance.assignee or '',
            'assigneeEmail': instance.assignee_email or '',
            'due': instance.due or '',
            'priority': instance.priority,
            'stage': instance.stage,
            'description': instance.description or '',
            'createdBy': instance.created_by or '',
            'taskCode': instance.task_code or '',
            'teamLead': instance.team_lead or '',
            'teamLeadEmail': instance.team_lead_email or '',
            'teamId': instance.team_id,
            'teamName': instance.team.name if instance.team_id and instance.team else '',
            'department': instance.department or '',
            'estimatedHours': instance.estimated_hours,
            'progress': instance.progress or 0,
            'attachmentFileName': instance.attachment_file_name or '',
            'attachmentFileMime': instance.attachment_file_mime or '',
            'attachmentFileData': instance.attachment_file_data or '',
            'imageFileName': instance.image_file_name or '',
            'imageFileMime': instance.image_file_mime or '',
            'imageFileData': instance.image_file_data or '',
            'rejectReason': instance.reject_reason or '',
            # Every assignee, with their name. Rows saved before multi-assignee
            # have only the primary person, so that is the fallback.
            'assignees': ([{'email': l.email, 'name': l.name or l.email}
                           for l in instance.assignee_links.all()]
                          or ([{'email': instance.assignee_email, 'name': instance.assignee or instance.assignee_email}]
                              if instance.assignee_email else [])),
            'archivedAt': instance.archived_at.strftime(DATETIME_FMT) if instance.archived_at else None,
            'position': instance.position,
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
            # Project tracking fields (Task Tracker board). These are declared
            # above but were dropped by this hand-written representation, so
            # labels / project / milestone saved fine and never came back.
            'updatedAt': instance.updated_at.strftime(DATETIME_FMT) if getattr(instance, 'updated_at', None) else None,
            'projectId': instance.project_id,
            'projectCode': instance.project.project_code if instance.project_id and instance.project else '',
            'projectName': instance.project.name if instance.project_id and instance.project else '',
            'milestoneId': instance.milestone_id,
            'milestoneTitle': instance.milestone.title if instance.milestone_id and instance.milestone else '',
            'reviewTeamId': instance.review_team_id,
            'reviewTeamName': instance.review_team.name if instance.review_team_id and instance.review_team else '',
            'reviewerEmail': instance.reviewer_email or '',
            'watchers': instance.watchers or '[]',
            'labels': instance.labels or '[]',
            'issueType': instance.issue_type or 'task',
            'commentCount': self._comment_count(instance),
            'blockedByIds': self.get_blockedByIds(instance),
            'startDate': instance.start_date.isoformat() if instance.start_date else None,
            'targetDate': instance.target_date.isoformat() if instance.target_date else None,
            'effort': instance.effort,
            'parentId': instance.parent_id,
            'parentTitle': instance.parent.title if instance.parent_id and instance.parent else '',
            'closedAt': instance.closed_at.strftime(DATETIME_FMT) if instance.closed_at else None,
            'subIssues': self._sub_issues(instance),
            'fields': self._field_values(instance),
        }


class WorkSubmissionSerializer(serializers.ModelSerializer):
    employee = serializers.CharField(source='employee_name', required=False, allow_blank=True, default='')
    fileName = serializers.CharField(source='file_name', required=False, allow_blank=True, default='')
    fileMime = serializers.CharField(source='file_mime', required=False, allow_blank=True, default='')
    fileSize = serializers.IntegerField(source='file_size', required=False, default=0)
    # Write-only: the base64 payload is accepted on submit but never echoed
    # back in a list, which would otherwise carry every attachment in the
    # queue over the wire on each page load.
    fileData = serializers.CharField(source='file_data', required=False,
                                     allow_blank=True, allow_null=True,
                                     write_only=True, default='')
    reviewerNote = serializers.CharField(source='reviewer_note', required=False,
                                         allow_blank=True, allow_null=True, default='')
    reviewerNoteBy = serializers.CharField(source='reviewer_note_by', required=False,
                                           allow_blank=True, default='')
    reviewFileName = serializers.CharField(source='review_file_name', required=False,
                                           allow_blank=True, default='')
    reviewFileMime = serializers.CharField(source='review_file_mime', required=False,
                                           allow_blank=True, default='')
    reviewFileSize = serializers.IntegerField(source='review_file_size', required=False, default=0)
    # Write-only for the same reason as fileData: the queue would otherwise
    # carry every marked-up file on every page load.
    reviewFileData = serializers.CharField(source='review_file_data', required=False,
                                           allow_blank=True, allow_null=True,
                                           write_only=True, default='')
    aiScore = serializers.IntegerField(source='ai_score', required=False, default=0)

    class Meta:
        model = WorkSubmission
        fields = [
            'id', 'email', 'employee', 'title', 'type', 'date', 'summary',
            'link', 'fileName', 'fileMime', 'fileSize', 'fileData',
            'status', 'reviewer', 'reviewerNote', 'reviewerNoteBy',
            'reviewFileName', 'reviewFileMime', 'reviewFileSize', 'reviewFileData',
            'aiScore',
        ]
        read_only_fields = ['id']
        extra_kwargs = {
            'type': {'required': False, 'allow_blank': True, 'default': 'Document'},
            'summary': {'required': False, 'allow_blank': True, 'allow_null': True, 'default': ''},
            'link': {'required': False, 'allow_blank': True, 'default': ''},
            'status': {'required': False, 'default': 'Pending'},
            'reviewer': {'required': False, 'allow_blank': True, 'default': ''},
        }

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'email': instance.email,
            'employee': instance.employee_name or '',
            'title': instance.title,
            'type': instance.type or 'Document',
            'date': instance.date.strftime(DATE_FMT) if instance.date else None,
            'submitted': instance.date.strftime(DATE_FMT) if instance.date else (
                instance.created_at.strftime(DATE_FMT) if instance.created_at else ''),
            'summary': instance.summary or '',
            'link': instance.link or '',
            'fileName': instance.file_name or '',
            'fileMime': instance.file_mime or '',
            'fileSize': instance.file_size or 0,
            # The bytes are fetched on demand from /submissions/<id>/file;
            # the list only says whether there is anything to fetch.
            'hasFile': bool(instance.has_file),
            'status': instance.status,
            'reviewer': instance.reviewer or '',
            'reviewerEmail': instance.reviewer_email or '',
            'teamId': instance.team_id,
            'teamName': instance.team.name if instance.team_id and instance.team else '',
            'collaborators': [c.email for c in instance.collaborators.all()],
            'commentCount': (instance.comment_count if hasattr(instance, 'comment_count')
                             else instance.comments.count()),
            'reviewerNote': instance.reviewer_note or '',
            'reviewerNoteBy': instance.reviewer_note_by or '',
            'reviewerNoteAt': (instance.reviewer_note_at.strftime(DATETIME_FMT)
                               if instance.reviewer_note_at else ''),
            'reviewFileName': instance.review_file_name or '',
            'reviewFileMime': instance.review_file_mime or '',
            'reviewFileSize': instance.review_file_size or 0,
            # Fetched on demand from /submissions/<id>/review-file.
            'hasReviewFile': bool(instance.has_review_file),
            'aiScore': instance.ai_score or 0,
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }

    def create(self, validated_data):
        # Stamp the submission date server-side when the client didn't send one.
        if not validated_data.get('date'):
            from datetime import date as _date
            validated_data['date'] = _date.today()
        return super().create(validated_data)


def _validate_optional_email(value, label):
    """Blank is allowed (the fields are optional server-side); anything else
    must look like name@example.com."""
    value = (value or '').strip()
    if not value:
        return value
    try:
        EmailValidator()(value)
    except DjangoValidationError:
        raise serializers.ValidationError(
            f'{label} must be a valid email address (e.g. name@example.com).')
    return value


class BenchSubmissionSerializer(serializers.ModelSerializer):
    clientName = serializers.CharField(source='client_name', required=False, allow_blank=True, default='')
    vendorPrimeVendor = serializers.CharField(source='vendor_prime_vendor', required=False, allow_blank=True, default='')
    vendorPersonName = serializers.CharField(source='vendor_person_name', required=False, allow_blank=True, default='')
    vendorEmail = serializers.CharField(source='vendor_email', required=False, allow_blank=True, default='')
    vendorContact = serializers.CharField(source='vendor_contact', required=False, allow_blank=True, default='')
    implementationPartner = serializers.CharField(source='implementation_partner', required=False, allow_blank=True, default='')
    candidateContact = serializers.CharField(source='candidate_contact', required=False, allow_blank=True, default='')
    candidateEmail = serializers.CharField(source='candidate_email', required=False, allow_blank=True, default='')
    workType = serializers.CharField(source='work_type', required=False, allow_blank=True, default='')
    visa = serializers.CharField(required=False, allow_blank=True, default='')
    technology = serializers.CharField(required=False, allow_blank=True, default='')
    submissionDate = serializers.DateField(source='submission_date', required=False, allow_null=True, default=None)
    roleResponsibilities = serializers.CharField(source='role_responsibilities', required=False, allow_blank=True, default='')
    followUpVendor = serializers.DateField(source='follow_up_vendor', required=False, allow_null=True, default=None)
    interviewSchedule = serializers.DateTimeField(source='interview_schedule', required=False, allow_null=True, default=None)
    createdBy = serializers.CharField(source='created_by', required=False, allow_blank=True, default='')
    location = serializers.CharField(required=False, allow_blank=True, default='')
    recruiterName = serializers.CharField(source='recruiter_name', required=False, allow_blank=True, default='')

    def validate_vendorEmail(self, value):
        return _validate_optional_email(value, 'Vendor Email')

    def validate_candidateEmail(self, value):
        return _validate_optional_email(value, 'Candidate Email')

    def _recruiter_name(self, email):
        """Display name of the recruiter who created the row (their login email is
        stored in created_by). Cached per serializer so a list costs one query per
        distinct recruiter, not one per row. Falls back to the email itself."""
        email = (email or '').strip()
        if not email:
            return ''
        cache = self.context.setdefault('_recruiter_names', {})
        key = email.lower()
        if key not in cache:
            from api.models import AppUser
            u = AppUser.objects.filter(email__iexact=email).only('full_name').first()
            cache[key] = (u.full_name if u and u.full_name else email)
        return cache[key]

    class Meta:
        model = BenchSubmission
        fields = [
            'id', 'name', 'clientName', 'vendorPrimeVendor', 'vendorPersonName',
            'vendorEmail', 'vendorContact', 'implementationPartner', 'rate',
            'candidateContact', 'candidateEmail', 'workType', 'visa', 'technology', 'submissionDate',
            'roleResponsibilities', 'status', 'followUpVendor', 'interviewSchedule',
            'createdBy', 'location', 'recruiterName',
        ]
        read_only_fields = ['id']
        extra_kwargs = {
            'rate': {'required': False, 'allow_blank': True, 'default': ''},
            'status': {'required': False, 'default': 'Submitted'},
        }

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'name': instance.name,
            'clientName': instance.client_name or '',
            'vendorPrimeVendor': instance.vendor_prime_vendor or '',
            'vendorPersonName': instance.vendor_person_name or '',
            'vendorEmail': instance.vendor_email or '',
            'vendorContact': instance.vendor_contact or '',
            'implementationPartner': instance.implementation_partner or '',
            'candidateContact': instance.candidate_contact or '',
            'candidateEmail': instance.candidate_email or '',
            'workType': instance.work_type or '',
            'visa': instance.visa or '',
            'technology': instance.technology or '',
            # Rows saved before the field existed show the day they were created.
            'submissionDate': (instance.submission_date or (instance.created_at.date() if instance.created_at else None)).strftime(DATE_FMT)
                              if (instance.submission_date or instance.created_at) else None,
            'rate': instance.rate or '',
            'roleResponsibilities': instance.role_responsibilities or '',
            'status': instance.status or 'Submitted',
            'followUpVendor': instance.follow_up_vendor.strftime(DATE_FMT) if instance.follow_up_vendor else None,
            'interviewSchedule': instance.interview_schedule.strftime('%Y-%m-%dT%H:%M') if instance.interview_schedule else None,
            'createdBy': instance.created_by or '',
            # Editable stored name; rows saved before it existed fall back to the creator's name.
            'recruiterName': instance.recruiter_name or self._recruiter_name(instance.created_by),
            'location': instance.location or '',
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
            'updatedAt': instance.updated_at.strftime(DATETIME_FMT) if instance.updated_at else None,
        }


class BenchSalesProfileSerializer(serializers.ModelSerializer):
    techStack = serializers.CharField(source='tech_stack', required=False, allow_blank=True, default='')
    experience = serializers.CharField(required=False, allow_blank=True, default='')
    email = serializers.CharField(required=False, allow_blank=True, default='')
    contactNo = serializers.CharField(source='contact_no', required=False, allow_blank=True, default='')
    dateOfBirth = serializers.DateField(source='date_of_birth', required=False, allow_null=True, default=None)
    passportNo = serializers.CharField(source='passport_no', required=False, allow_blank=True, default='')
    workAuthorization = serializers.CharField(source='work_authorization', required=False, allow_blank=True, default='')

    resumeFileName = serializers.CharField(source='resume_file_name', required=False, allow_blank=True, default='')
    resumeFileMime = serializers.CharField(source='resume_file_mime', required=False, allow_blank=True, default='', write_only=True)
    resumeFileData = serializers.CharField(source='resume_file_data', required=False, allow_blank=True, default='', write_only=True)

    dlStateIdFileName = serializers.CharField(source='dl_state_id_file_name', required=False, allow_blank=True, default='')
    dlStateIdFileMime = serializers.CharField(source='dl_state_id_file_mime', required=False, allow_blank=True, default='', write_only=True)
    dlStateIdFileData = serializers.CharField(source='dl_state_id_file_data', required=False, allow_blank=True, default='', write_only=True)

    i94FileName = serializers.CharField(source='i94_file_name', required=False, allow_blank=True, default='')
    i94FileMime = serializers.CharField(source='i94_file_mime', required=False, allow_blank=True, default='', write_only=True)
    i94FileData = serializers.CharField(source='i94_file_data', required=False, allow_blank=True, default='', write_only=True)

    location = serializers.CharField(required=False, allow_blank=True, default='')
    priority = serializers.CharField(required=False, allow_blank=True, default='Medium')
    createdBy = serializers.CharField(source='created_by', required=False, allow_blank=True, default='')
    recruiterName = serializers.CharField(source='recruiter_name', required=False, allow_blank=False, default='')

    def _recruiter_name(self, email):
        email = (email or '').strip()
        if not email:
            return ''
        cache = self.context.setdefault('_recruiter_names', {})
        key = email.lower()
        if key not in cache:
            from api.models import AppUser
            user = AppUser.objects.filter(email__iexact=email).only('full_name').first()
            cache[key] = (user.full_name if user and user.full_name else email)
        return cache[key]

    def validate_priority(self, value):
        value = (value or '').strip().title()
        if value and value not in ('High', 'Medium', 'Low'):
            raise serializers.ValidationError('Priority must be High, Medium or Low.')
        return value or 'Medium'

    def validate_email(self, value):
        return _validate_optional_email(value, 'Mail Id')

    def validate_dateOfBirth(self, value):
        if value and value > date.today():
            raise serializers.ValidationError('Date of Birth cannot be in the future.')
        return value

    def validate(self, attrs):
        # The roster shows the passport number masked. An edit form that saves
        # that mask back must not overwrite the stored number with it.
        attrs = super().validate(attrs)
        if 'passport_no' in attrs:
            if is_masked_input(attrs['passport_no']):
                attrs.pop('passport_no')
            else:
                from .sensitive import check_input
                attrs['passport_no'] = check_input(attrs['passport_no'], 40, 'Passport No')
        return attrs

    class Meta:
        model = BenchSalesProfile
        fields = [
            'id', 'name', 'techStack', 'experience', 'email', 'contactNo',
            'dateOfBirth', 'passportNo', 'workAuthorization',
            'resumeFileName', 'resumeFileMime', 'resumeFileData',
            'dlStateIdFileName', 'dlStateIdFileMime', 'dlStateIdFileData',
            'i94FileName', 'i94FileMime', 'i94FileData',
            'location', 'priority', 'createdBy', 'recruiterName',
        ]
        read_only_fields = ['id']

    @staticmethod
    def _has_file(instance, col):
        """The small '<name>_has_file' column, kept in step wherever the file
        is written or cleared (views._store_bench_sales_file_data and the
        file DELETE), so the flag never reads a ~45 MB blob."""
        return bool(getattr(instance, col[:-len('_file_data')] + '_has_file'))

    def to_representation(self, instance):
        # only(): never pull each file's base64 body just to list names. The
        # roster prefetches these (views._bench_sales_profile_qs) so listing N
        # profiles is one query, not N.
        if 'certificate_files' in getattr(instance, '_prefetched_objects_cache', {}):
            certificate_rows = list(instance.certificate_files.all())
        else:
            certificate_rows = list(instance.certificate_files.only('id', 'file_name', 'kind', 'profile_id'))
        return {
            'id': instance.id,
            'name': instance.name,
            'techStack': instance.tech_stack or '',
            'experience': instance.experience or '',
            'email': instance.email or '',
            'contactNo': instance.contact_no or '',
            'dateOfBirth': instance.date_of_birth.isoformat() if instance.date_of_birth else '',
            # Masked on the server; the full number only via the audited
            # reveal endpoint (api/sensitive.py).
            'passportNo': mask_identifier(instance.passport_no, 'passport'),
            'hasPassportNo': bool(instance.passport_no),
            'workAuthorization': instance.work_authorization or '',
            'certificates': [
                {'id': c.id, 'fileName': c.file_name}
                for c in certificate_rows if c.kind != 'certification'
            ],
            'certificationFiles': [
                {'id': c.id, 'fileName': c.file_name}
                for c in certificate_rows if c.kind == 'certification'
            ],
            'resumeFileName': instance.resume_file_name or '',
            'resumeHasFile': self._has_file(instance, 'resume_file_data'),
            'dlStateIdFileName': instance.dl_state_id_file_name or '',
            'dlStateIdHasFile': self._has_file(instance, 'dl_state_id_file_data'),
            'i94FileName': instance.i94_file_name or '',
            'i94HasFile': self._has_file(instance, 'i94_file_data'),
            'location': instance.location or '',
            'priority': instance.priority or 'Medium',
            'createdBy': instance.created_by or '',
            'recruiterName': instance.recruiter_name or self._recruiter_name(instance.created_by),
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
            'updatedAt': instance.updated_at.strftime(DATETIME_FMT) if instance.updated_at else None,
        }


# Display label + dot colour for each activity-log event type. Colours map to
# the React app's CSS vars (--success / --warn / --accent / --danger) so the
# frontend can render the timeline dots without any client-side lookup.
ATTENDANCE_EVENT_LABELS = {
    'check-in': 'Check In',
    'check-out': 'Check Out',
    'break-start': 'Break Start',
    'break-end': 'Break End',
    'remote-switch': 'Remote Switch',
    'office-switch': 'Office Switch',
    'auto-checkout-departure': 'Auto Check Out',
    'hr-edit': 'HR Edit',
}
ATTENDANCE_EVENT_COLORS = {
    'check-in': 'success',
    'check-out': 'danger',
    'break-start': 'warn',
    'break-end': 'success',
    'remote-switch': 'accent',
    'office-switch': 'success',
    'auto-checkout-departure': 'danger',
    'hr-edit': 'gray',
}


def attendance_location_label(event, location, geo_fence_id):
    """Uniform location label for the activity log and attendance popups.
    Never surfaces a raw geofence name (which may be a person's name) — every
    row reads the same way: Office / Home / Remote / Outside office."""
    e = event or ''
    low = (location or '').strip().lower()
    if e == 'remote-switch' or 'remote' in low:
        return 'Remote'
    if 'outside office' in low or 'off-site' in low or 'offsite' in low:
        return 'Outside office'
    if 'home' in low:
        return 'Home'
    if (location or '').strip() or geo_fence_id or e in (
            'check-in', 'check-out', 'office-switch', 'break-start',
            'break-end', 'auto-checkout-departure'):
        return 'Office'
    return ''



class AttendanceEventSerializer(serializers.ModelSerializer):
    """Serialises an activity-log event into exactly the shape the check-in
    page renders: ``{ time, event, location, color }`` plus raw fields."""

    class Meta:
        model = AttendanceEvent
        fields = ['id', 'email', 'employee_name', 'date', 'event', 'location', 'at']
        read_only_fields = ['id']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'email': instance.email,
            'employee': instance.employee_name or '',
            'type': instance.event,
            'event': (ATTENDANCE_EVENT_LABELS.get(instance.event)
                      or (str(instance.event or '').replace('-', ' ').replace('_', ' ').title() or '—')),
            'location': attendance_location_label(instance.event, instance.location, instance.geo_fence_id),
            'time': instance.at.strftime('%I:%M %p') if instance.at else '',
            'color': ATTENDANCE_EVENT_COLORS.get(instance.event, 'gray'),
            'at': instance.at.strftime(DATETIME_FMT) if instance.at else None,
            'latitude': instance.latitude,
            'longitude': instance.longitude,
            'geoFenceId': instance.geo_fence_id,
        }


# ===========================================================================
# RBAC serializers
# ---------------------------------------------------------------------------
# These read only fields already loaded by the view (annotated counts +
# select_related FKs), so serialising a list never fires a per-row query.
# ===========================================================================
class CompanySerializer(serializers.ModelSerializer):
    class Meta:
        model = Company
        fields = ['id', 'name', 'is_active']

    def to_representation(self, i):
        return {
            'id': i.id, 'name': i.name, 'isActive': i.is_active,
            'createdAt': i.created_at.strftime(DATETIME_FMT) if i.created_at else None,
        }


class ModuleSerializer(serializers.ModelSerializer):
    class Meta:
        model = Module
        fields = ['id', 'name', 'icon', 'order', 'is_active']

    def to_representation(self, i):
        return {
            'id': i.id, 'name': i.name, 'icon': i.icon or '',
            'order': i.order, 'isActive': i.is_active,
        }


class RoleSerializer(serializers.ModelSerializer):
    class Meta:
        model = Role
        fields = ['id', 'name', 'description', 'is_active']
        extra_kwargs = {
            'description': {'required': False, 'allow_blank': True, 'default': ''},
            'is_active': {'required': False, 'default': True},
        }

    def to_representation(self, i):
        return {
            'id': i.id,
            'name': i.name,
            'description': i.description or '',
            'isActive': i.is_active,
            'status': 'Active' if i.is_active else 'Inactive',
            # ``permission_count`` / ``user_count`` come from the view's annotate();
            # fall back to a query only when unannotated (detail views).
            'permissionCount': getattr(i, 'permission_count', None)
                if getattr(i, 'permission_count', None) is not None
                else i.role_permissions.count(),
            'userCount': getattr(i, 'user_count', 0) or 0,
            'createdBy': (i.created_by.full_name if i.created_by_id and i.created_by else ''),
            'createdAt': i.created_at.strftime(DATETIME_FMT) if i.created_at else None,
        }


class PermissionGroupSerializer(serializers.ModelSerializer):
    module = serializers.PrimaryKeyRelatedField(
        queryset=Module.objects.all(), required=False, allow_null=True)

    class Meta:
        model = PermissionGroup
        fields = ['id', 'name', 'description', 'module', 'is_active']
        extra_kwargs = {
            'description': {'required': False, 'allow_blank': True, 'default': ''},
            'is_active': {'required': False, 'default': True},
        }

    def to_representation(self, i):
        return {
            'id': i.id,
            'name': i.name,
            'description': i.description or '',
            'moduleId': i.module_id,
            'module': (i.module.name if i.module_id and i.module else ''),
            'isActive': i.is_active,
            'permissionCount': getattr(i, 'permission_count', None)
                if getattr(i, 'permission_count', None) is not None
                else i.permissions.count(),
            'createdAt': i.created_at.strftime(DATETIME_FMT) if i.created_at else None,
        }


class PermissionSerializer(serializers.ModelSerializer):
    group = serializers.PrimaryKeyRelatedField(
        queryset=PermissionGroup.objects.all(), required=False, allow_null=True)

    class Meta:
        model = Permission
        fields = ['id', 'name', 'code', 'description', 'group', 'is_active']
        extra_kwargs = {
            'description': {'required': False, 'allow_blank': True, 'default': ''},
            'is_active': {'required': False, 'default': True},
        }

    def to_representation(self, i):
        return {
            'id': i.id,
            'name': i.name,
            'code': i.code,
            'description': i.description or '',
            'isActive': i.is_active,
            'groupId': i.group_id,
            'group': (i.group.name if i.group_id and i.group else ''),
            'module': (i.group.module.name if i.group_id and i.group and i.group.module_id and i.group.module else ''),
        }


# ===========================================================================
# Advanced Attendance Management — Serializers
# ===========================================================================

class ShiftSerializer(serializers.ModelSerializer):
    startTime = serializers.TimeField(source='start_time')
    endTime = serializers.TimeField(source='end_time')
    breakMinutes = serializers.IntegerField(source='break_minutes', required=False, default=60)
    graceMinutes = serializers.IntegerField(source='grace_minutes', required=False, default=15)
    isFlexible = serializers.BooleanField(source='is_flexible', required=False, default=False)
    flexHoursPerDay = serializers.FloatField(source='flex_hours_per_day', required=False, default=8.0)
    overtimeAfterMinutes = serializers.IntegerField(source='overtime_after_minutes', required=False, default=540)
    isNightShift = serializers.BooleanField(source='is_night_shift', required=False, default=False)
    isActive = serializers.BooleanField(source='is_active', required=False, default=True)
    createdBy = serializers.CharField(source='created_by', required=False, allow_blank=True, default='')

    class Meta:
        model = Shift
        fields = [
            'id', 'name', 'startTime', 'endTime', 'breakMinutes', 'graceMinutes',
            'isFlexible', 'flexHoursPerDay', 'overtimeAfterMinutes', 'isNightShift',
            'isActive', 'createdBy'
        ]
        read_only_fields = ['id']

    def validate(self, attrs):
        grace = attrs.get('grace_minutes')
        if grace is not None:
            if grace < 0 or grace > 240:
                raise serializers.ValidationError({'graceMinutes': 'Grace must be between 0 and 240 minutes.'})
        return attrs

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'name': instance.name,
            'startTime': instance.start_time.strftime('%H:%M') if instance.start_time else '09:00',
            'endTime': instance.end_time.strftime('%H:%M') if instance.end_time else '18:00',
            'breakMinutes': instance.break_minutes,
            'graceMinutes': instance.grace_minutes,
            'isFlexible': bool(instance.is_flexible),
            'flexHoursPerDay': instance.flex_hours_per_day,
            'overtimeAfterMinutes': instance.overtime_after_minutes,
            'isNightShift': bool(instance.is_night_shift),
            'isActive': bool(instance.is_active),
            'createdBy': instance.created_by or '',
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }


class ShiftAssignmentSerializer(serializers.ModelSerializer):
    effectiveFrom = serializers.DateField(source='effective_from')
    effectiveTo = serializers.DateField(source='effective_to', required=False, allow_null=True)
    createdBy = serializers.CharField(source='created_by', required=False, allow_blank=True, default='')
    shiftName = serializers.SerializerMethodField()
    timezone = serializers.CharField(required=False, default='IST')

    class Meta:
        model = ShiftAssignment
        fields = ['id', 'email', 'shift', 'effectiveFrom', 'effectiveTo', 'createdBy', 'shiftName', 'timezone']
        read_only_fields = ['id']

    def get_shiftName(self, obj):
        return obj.shift.name if obj.shift else ''

    def to_representation(self, instance):
        ret = super().to_representation(instance)
        if instance.effective_from:
            ret['effectiveFrom'] = instance.effective_from.strftime(DATE_FMT)
        if instance.effective_to:
            ret['effectiveTo'] = instance.effective_to.strftime(DATE_FMT)
        else:
            ret['effectiveTo'] = None
        ret['createdAt'] = instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None
        return ret


class AttendanceCorrectionSerializer(serializers.ModelSerializer):
    employee = serializers.CharField(source='employee_name', required=False, allow_blank=True, default='')
    attendanceDate = serializers.DateField(source='attendance_date')
    requestedCheckIn = serializers.DateTimeField(source='requested_check_in', required=False, allow_null=True)
    requestedCheckOut = serializers.DateTimeField(source='requested_check_out', required=False, allow_null=True)
    reviewerNote = serializers.CharField(source='reviewer_note', required=False, allow_blank=True, allow_null=True, default='')
    reviewedAt = serializers.DateTimeField(source='reviewed_at', read_only=True)

    class Meta:
        model = AttendanceCorrection
        fields = [
            'id', 'email', 'employee', 'attendanceDate', 'requestedCheckIn',
            'requestedCheckOut', 'reason', 'status', 'reviewer', 'reviewerNote',
            'reviewedAt'
        ]
        read_only_fields = ['id']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'email': instance.email,
            'employee': instance.employee_name or '',
            'attendanceDate': instance.attendance_date.strftime(DATE_FMT) if instance.attendance_date else None,
            'requestedCheckIn': instance.requested_check_in.strftime(DATETIME_FMT) if instance.requested_check_in else None,
            'requestedCheckOut': instance.requested_check_out.strftime(DATETIME_FMT) if instance.requested_check_out else None,
            'reason': instance.reason or '',
            'status': instance.status,
            'reviewer': instance.reviewer or '',
            'reviewerEmail': instance.reviewer_email or '',
            'reviewerNote': instance.reviewer_note or '',
            'reviewedAt': instance.reviewed_at.strftime(DATETIME_FMT) if instance.reviewed_at else None,
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
            'preview': self._preview(instance),
        }

    @staticmethod
    def _preview(instance):
        # Hours the requested clock-out would give (gross, worked, overtime) —
        # shown on the request and in the history while it waits for approval.
        try:
            from .views import _correction_preview
            return _correction_preview(instance)
        except Exception:
            return None


class GeoFenceSerializer(serializers.ModelSerializer):
    radiusMeters = serializers.IntegerField(source='radius_meters', required=False, default=200)
    isActive = serializers.BooleanField(source='is_active', required=False, default=True)
    createdBy = serializers.CharField(source='created_by', required=False, allow_blank=True, default='')

    class Meta:
        model = GeoFence
        fields = ['id', 'name', 'latitude', 'longitude', 'radiusMeters', 'isActive', 'createdBy']
        read_only_fields = ['id']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'name': instance.name,
            'latitude': instance.latitude,
            'longitude': instance.longitude,
            'radiusMeters': instance.radius_meters,
            'isActive': bool(instance.is_active),
            'createdBy': instance.created_by or '',
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
            # Only the count: the addresses themselves are managed (and shown)
            # through /api/attendance/networks, which needs attendance.edit.
            'networkCount': len([n for n in (getattr(instance, 'office_networks', None) or [])
                                 if isinstance(n, dict) and n.get('cidr')]),
        }


class WfhRequestSerializer(serializers.ModelSerializer):
    employee = serializers.CharField(source='employee_name', required=False, allow_blank=True, default='')
    fromDate = serializers.DateField(source='from_date')
    toDate = serializers.DateField(source='to_date')

    class Meta:
        model = WfhRequest
        fields = ['id', 'email', 'employee', 'fromDate', 'toDate', 'days', 'reason', 'status', 'approver']
        read_only_fields = ['id']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'email': instance.email,
            'employee': instance.employee_name or '',
            'fromDate': instance.from_date.strftime(DATE_FMT) if instance.from_date else None,
            'toDate': instance.to_date.strftime(DATE_FMT) if instance.to_date else None,
            'days': instance.days,
            'reason': instance.reason or '',
            'status': instance.status,
            'approver': instance.approver or '',
            'approverEmail': instance.approver_email or '',
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }


# ===========================================================================
# Break Management Serializers
# ===========================================================================

class BreakPolicySerializer(serializers.ModelSerializer):
    maxBreakMinutesPerDay = serializers.IntegerField(source='max_break_minutes_per_day')
    minBreakMinutes = serializers.IntegerField(source='min_break_minutes')
    maxBreakMinutes = serializers.IntegerField(source='max_break_minutes')
    isPaid = serializers.BooleanField(source='is_paid')
    isActive = serializers.BooleanField(source='is_active')

    class Meta:
        model = BreakPolicy
        fields = ['id', 'name', 'maxBreakMinutesPerDay', 'minBreakMinutes', 'maxBreakMinutes', 'isPaid', 'isActive']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'name': instance.name,
            'maxBreakMinutesPerDay': instance.max_break_minutes_per_day,
            'minBreakMinutes': instance.min_break_minutes,
            'maxBreakMinutes': instance.max_break_minutes,
            'isPaid': instance.is_paid,
            'isActive': instance.is_active,
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }


class BreakSerializer(serializers.ModelSerializer):
    breakStart = serializers.DateTimeField(source='break_start')
    breakEnd = serializers.DateTimeField(source='break_end', required=False, allow_null=True)
    breakType = serializers.CharField(source='break_type')
    isPaid = serializers.BooleanField(source='is_paid')
    breakMinutes = serializers.IntegerField(source='break_minutes', required=False, default=0)

    class Meta:
        model = Break
        fields = ['id', 'email', 'employee', 'date', 'breakStart', 'breakEnd', 'breakType', 'reason', 'isPaid', 'breakMinutes', 'status']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'email': instance.email,
            'employee': instance.employee_name or '',
            'date': instance.date.strftime('%Y-%m-%d') if instance.date else None,
            'breakStart': instance.break_start.strftime(DATETIME_FMT) if instance.break_start else None,
            'breakEnd': instance.break_end.strftime(DATETIME_FMT) if instance.break_end else None,
            'breakType': instance.break_type,
            'reason': instance.reason or '',
            'isPaid': instance.is_paid,
            'breakMinutes': instance.break_minutes,
            'status': instance.status,
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }


# ===========================================================================
# Late Check-In Alert Serializers
# ===========================================================================

class LateCheckInPolicySerializer(serializers.ModelSerializer):
    lateThresholdMinutes = serializers.IntegerField(source='late_threshold_minutes')
    escalationCount = serializers.IntegerField(source='escalation_count')
    isActive = serializers.BooleanField(source='is_active')

    class Meta:
        model = LateCheckInPolicy
        fields = ['id', 'name', 'lateThresholdMinutes', 'escalationCount', 'isActive']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'name': instance.name,
            'lateThresholdMinutes': instance.late_threshold_minutes,
            'escalationCount': instance.escalation_count,
            'isActive': instance.is_active,
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }


class LateCheckInAlertSerializer(serializers.ModelSerializer):
    lateMinutes = serializers.IntegerField(source='late_minutes')
    checkInTime = serializers.DateTimeField(source='check_in_time')
    shiftStartTime = serializers.DateTimeField(source='shift_start_time')
    isExcused = serializers.BooleanField(source='is_excused')
    excusedBy = serializers.CharField(source='excused_by')
    excusedAt = serializers.DateTimeField(source='excused_at', required=False, allow_null=True)

    class Meta:
        model = LateCheckInAlert
        fields = ['id', 'email', 'employee', 'date', 'lateMinutes', 'checkInTime', 'shiftStartTime', 'reason', 'isExcused', 'excusedBy', 'excusedAt', 'escalated']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'email': instance.email,
            'employee': instance.employee_name or '',
            'date': instance.date.strftime('%Y-%m-%d') if instance.date else None,
            'lateMinutes': instance.late_minutes,
            'checkInTime': instance.check_in_time.strftime(DATETIME_FMT) if instance.check_in_time else None,
            'shiftStartTime': instance.shift_start_time.strftime(DATETIME_FMT) if instance.shift_start_time else None,
            'reason': instance.reason or '',
            'isExcused': instance.is_excused,
            'excusedBy': instance.excused_by or '',
            'excusedAt': instance.excused_at.strftime(DATETIME_FMT) if instance.excused_at else None,
            'escalated': instance.escalated,
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }


# ===========================================================================
# Overtime Management Serializers
# ===========================================================================

class OvertimePolicySerializer(serializers.ModelSerializer):
    overtimeThresholdMinutes = serializers.IntegerField(source='overtime_threshold_minutes')
    dailyMaxOvertimeMinutes = serializers.IntegerField(source='daily_max_overtime_minutes')
    weeklyMaxOvertimeMinutes = serializers.IntegerField(source='weekly_max_overtime_minutes')
    isActive = serializers.BooleanField(source='is_active')
    requiresApproval = serializers.BooleanField(source='requires_approval')

    class Meta:
        model = OvertimePolicy
        fields = ['id', 'name', 'overtimeThresholdMinutes', 'dailyMaxOvertimeMinutes', 'weeklyMaxOvertimeMinutes', 'isActive', 'requiresApproval']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'name': instance.name,
            'overtimeThresholdMinutes': instance.overtime_threshold_minutes,
            'dailyMaxOvertimeMinutes': instance.daily_max_overtime_minutes,
            'weeklyMaxOvertimeMinutes': instance.weekly_max_overtime_minutes,
            'isActive': instance.is_active,
            'requiresApproval': instance.requires_approval,
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }


class OvertimeSerializer(serializers.ModelSerializer):
    shiftHours = serializers.FloatField(source='shift_hours')
    workedHours = serializers.FloatField(source='worked_hours')
    overtimeHours = serializers.FloatField(source='overtime_hours')
    overtimeType = serializers.CharField(source='overtime_type')
    approvalNote = serializers.CharField(source='approval_note', required=False, allow_blank=True)
    approvedAt = serializers.DateTimeField(source='approved_at', required=False, allow_null=True)

    class Meta:
        model = Overtime
        fields = ['id', 'email', 'employee', 'date', 'shiftHours', 'workedHours', 'overtimeHours', 'overtimeType', 'status', 'approver', 'approvalNote', 'approvedAt']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'email': instance.email,
            'employee': instance.employee_name or '',
            'date': instance.date.strftime('%Y-%m-%d') if instance.date else None,
            'shiftHours': instance.shift_hours,
            'workedHours': instance.worked_hours,
            'overtimeHours': instance.overtime_hours,
            'overtimeType': instance.overtime_type,
            'status': instance.status,
            'approver': instance.approver or '',
            'approvalNote': instance.approval_note or '',
            'approvedAt': instance.approved_at.strftime(DATETIME_FMT) if instance.approved_at else None,
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }


class OvertimeBalanceSerializer(serializers.ModelSerializer):
    totalOvertimeHours = serializers.FloatField(source='total_overtime_hours')
    compOffHours = serializers.FloatField(source='comp_off_hours')
    cashPayoutHours = serializers.FloatField(source='cash_payout_hours')

    class Meta:
        model = OvertimeBalance
        fields = ['id', 'email', 'employee', 'period', 'totalOvertimeHours', 'compOffHours', 'cashPayoutHours']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'email': instance.email,
            'employee': instance.employee_name or '',
            'period': instance.period,
            'totalOvertimeHours': instance.total_overtime_hours,
            'compOffHours': instance.comp_off_hours,
            'cashPayoutHours': instance.cash_payout_hours,
            'updatedAt': instance.updated_at.strftime(DATETIME_FMT) if instance.updated_at else None,
        }


# ===========================================================================
# WFH Policy Serializer
# ===========================================================================

class WFHPolicySerializer(serializers.ModelSerializer):
    maxWfhDaysPerWeek = serializers.IntegerField(source='max_wfh_days_per_week')
    maxWfhDaysPerMonth = serializers.IntegerField(source='max_wfh_days_per_month')
    requiresApproval = serializers.BooleanField(source='requires_approval')
    minAdvanceNoticeDays = serializers.IntegerField(source='min_advance_notice_days')
    isActive = serializers.BooleanField(source='is_active')

    class Meta:
        model = WFHPolicy
        fields = ['id', 'name', 'maxWfhDaysPerWeek', 'maxWfhDaysPerMonth', 'requiresApproval', 'minAdvanceNoticeDays', 'isActive']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'name': instance.name,
            'maxWfhDaysPerWeek': instance.max_wfh_days_per_week,
            'maxWfhDaysPerMonth': instance.max_wfh_days_per_month,
            'requiresApproval': instance.requires_approval,
            'minAdvanceNoticeDays': instance.min_advance_notice_days,
            'isActive': instance.is_active,
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }


# ---------------------------------------------------------------------------
# Onboarding module
#
# Same contract as the rest of the API: camelCase out, snake_case columns, and a
# full ``to_representation`` so nullable columns coerce to '' rather than
# leaking None into the UI.
# ---------------------------------------------------------------------------
class OnboardingCandidateSerializer(serializers.ModelSerializer):
    firstName = serializers.CharField(source='first_name', required=False, allow_blank=True, default='')
    lastName = serializers.CharField(source='last_name', required=False, allow_blank=True, default='')
    jobTitle = serializers.CharField(source='job_title', required=False, allow_blank=True, default='')
    joiningDate = serializers.DateField(source='joining_date', required=False, allow_null=True)
    # candidate_code is server-generated (see onboarding_views.candidates) — never
    # accepted from the client, so it is declared read-only here.
    candidateCode = serializers.CharField(source='candidate_code', read_only=True)
    # dob/gender/address/manager share the model field name, so NO source= (DRF
    # forbids source equal to the field name and raises on bind otherwise).
    dob = serializers.DateField(required=False, allow_null=True)
    gender = serializers.CharField(required=False, allow_blank=True, default='')
    address = serializers.CharField(required=False, allow_blank=True, default='')
    manager = serializers.CharField(required=False, allow_blank=True, default='')
    workLocation = serializers.CharField(source='work_location', required=False, allow_blank=True, default='')
    interviewId = serializers.PrimaryKeyRelatedField(
        source='interview', queryset=InterviewLink.objects.all(),
        required=False, allow_null=True,
    )
    portalToken = serializers.CharField(source='portal_token', read_only=True)
    requestedDocs = serializers.JSONField(source='requested_docs', required=False)

    class Meta:
        model = OnboardingCandidate
        fields = [
            'id', 'candidateCode', 'firstName', 'lastName', 'email', 'phone',
            'dob', 'gender', 'address', 'client', 'vendor', 'recruiter', 'jobTitle',
            'department', 'manager', 'workLocation', 'joiningDate', 'status', 'interviewId',
            'portalToken', 'requestedDocs',
        ]
        read_only_fields = ['id', 'candidateCode']
        extra_kwargs = {
            'phone': {'required': False, 'allow_blank': True, 'default': ''},
            'client': {'required': False, 'allow_blank': True, 'default': ''},
            'vendor': {'required': False, 'allow_blank': True, 'default': ''},
            'recruiter': {'required': False, 'allow_blank': True, 'default': ''},
            'department': {'required': False, 'allow_blank': True, 'default': ''},
            'status': {'required': False, 'default': 'Draft'},
        }

    def to_representation(self, instance):
        auth = getattr(instance, 'work_authorization', None)
        verification = getattr(instance, 'hr_verification', None)
        payroll = getattr(instance, 'payroll', None)
        full_name = ' '.join(
            p for p in [instance.first_name or '', instance.last_name or ''] if p
        ).strip()
        return {
            'id': instance.id,
            'candidateCode': instance.candidate_code or '',
            'firstName': instance.first_name or '',
            'lastName': instance.last_name or '',
            'name': full_name,
            'email': instance.email or '',
            'phone': instance.phone or '',
            'dob': instance.dob.strftime(DATE_FMT) if instance.dob else None,
            'gender': instance.gender or '',
            'address': instance.address or '',
            'client': instance.client or '',
            'vendor': instance.vendor or '',
            'recruiter': instance.recruiter or '',
            'jobTitle': instance.job_title or '',
            'department': instance.department or '',
            'manager': instance.manager or '',
            'workLocation': instance.work_location or '',
            'joiningDate': instance.joining_date.strftime(DATE_FMT) if instance.joining_date else None,
            'status': instance.status or 'Draft',
            'interviewId': instance.interview_id,
            'customFields': instance.custom_fields or {},
            'requestedDocs': instance.requested_docs or [],
            # The portal link's expiry, so the Paper Forms tab can show how long
            # the candidate has left without a second call.
            'portalToken': instance.portal_token or None,
            'portalTokenExpiresAt': (
                instance.portal_token_expires_at.strftime(DATETIME_FMT)
                if instance.portal_token_expires_at else None
            ),
            # Denormalised summaries so the candidates table renders from one
            # call instead of an extra fetch per row.
            'authType': (auth.auth_type or '') if auth else '',
            'authTypeOther': (auth.auth_type_other or '') if auth else '',
            'authStatus': (auth.status or '') if auth else '',
            'authExpiryDate': auth.expiry_date.strftime(DATE_FMT) if (auth and auth.expiry_date) else None,
            'verificationStatus': (verification.status or 'Pending') if verification else 'Pending',
            'payrollStatus': (payroll.status or 'Pending') if payroll else 'Pending',
            'stages': [
                {
                    'stage': s.stage,
                    'status': s.status or 'Pending',
                    'completedAt': s.completed_at.strftime(DATETIME_FMT) if s.completed_at else None,
                }
                for s in instance.stages.all()
            ],
            'createdBy': instance.created_by or '',
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
            'updatedAt': instance.updated_at.strftime(DATETIME_FMT) if instance.updated_at else None,
        }


class WorkAuthorizationSerializer(serializers.ModelSerializer):
    """The authorization plus its type-specific ``details`` blob, flattened into
    one object. The split across two tables is a storage concern, not an API one."""
    authType = serializers.CharField(source='auth_type', required=False, allow_blank=True, default='')
    authTypeOther = serializers.CharField(source='auth_type_other', required=False, allow_blank=True,
                                          max_length=120, default='')
    expiryDate = serializers.DateField(source='expiry_date', required=False, allow_null=True)
    receiptNumber = serializers.CharField(source='receipt_number', required=False, allow_blank=True, default='')
    sponsorshipRequired = serializers.BooleanField(source='sponsorship_required', required=False, default=False)

    class Meta:
        model = WorkAuthorization
        fields = ['id', 'authType', 'authTypeOther', 'status', 'expiryDate', 'receiptNumber', 'sponsorshipRequired']
        read_only_fields = ['id']
        extra_kwargs = {'status': {'required': False, 'default': 'Pending'}}

    def to_representation(self, instance):
        detail = getattr(instance, 'detail', None)
        return {
            'id': instance.id,
            'candidateId': instance.candidate_id,
            'authType': instance.auth_type or '',
            'authTypeOther': instance.auth_type_other or '',
            'status': instance.status or 'Pending',
            'expiryDate': instance.expiry_date.strftime(DATE_FMT) if instance.expiry_date else None,
            'receiptNumber': instance.receipt_number or '',
            'sponsorshipRequired': bool(instance.sponsorship_required),
            'details': (detail.details or {}) if detail else {},
            'customFields': instance.custom_fields or {},
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
            'updatedAt': instance.updated_at.strftime(DATETIME_FMT) if instance.updated_at else None,
        }


class CandidateDocumentSerializer(serializers.ModelSerializer):
    """Mirrors UserDocumentSerializer: the heavy base64 blob is withheld from list
    output and only included when ``include_data=True`` is passed."""
    docType = serializers.CharField(source='doc_type')
    fileName = serializers.CharField(source='file_name', required=False, allow_blank=True, default='')
    fileMime = serializers.CharField(source='file_mime', required=False, allow_blank=True, default='')
    fileData = serializers.CharField(source='file_data', required=False, allow_blank=True, write_only=True)

    class Meta:
        model = CandidateDocument
        fields = ['id', 'docType', 'fileName', 'fileMime', 'fileData']
        read_only_fields = ['id']

    def __init__(self, *args, **kwargs):
        self._include_data = kwargs.pop('include_data', False)
        super().__init__(*args, **kwargs)

    def to_representation(self, instance):
        base = {
            'id': instance.id,
            'candidateId': instance.candidate_id,
            'docType': instance.doc_type,
            # Custom documents carry their own name; the fixed types are
            # labelled by the frontend from its DOC_TYPES list.
            'label': instance.label or '',
            'isCustom': bool(instance.is_custom),
            'fileName': instance.file_name or '',
            'fileMime': instance.file_mime or '',
            'fileSize': instance.file_size or 0,
            'version': instance.version or 1,
            'isActive': bool(instance.is_active),
            'uploadedBy': instance.uploaded_by or '',
            'uploadedAt': instance.uploaded_at.strftime(DATETIME_FMT) if instance.uploaded_at else None,
        }
        if self._include_data:
            base['fileData'] = instance.file_data or ''
        return base


class OnboardingActivityLogSerializer(serializers.ModelSerializer):
    """One audit row = one timeline entry; the UI renders these directly."""
    class Meta:
        model = OnboardingActivityLog
        fields = ['id', 'event', 'comments']
        read_only_fields = ['id']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'candidateId': instance.candidate_id,
            'event': instance.event or '',
            'actorEmail': instance.actor_email or '',
            'actorName': instance.actor_name or '',
            'comments': instance.comments or '',
            'oldValue': instance.old_value or {},
            'newValue': instance.new_value or {},
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }


class OnboardingStatusSerializer(serializers.ModelSerializer):
    class Meta:
        model = OnboardingStatus
        fields = ['id', 'stage', 'status']
        read_only_fields = ['id']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'candidateId': instance.candidate_id,
            'stage': instance.stage,
            'status': instance.status or 'Pending',
            'startedAt': instance.started_at.strftime(DATETIME_FMT) if instance.started_at else None,
            'completedAt': instance.completed_at.strftime(DATETIME_FMT) if instance.completed_at else None,
            'updatedBy': instance.updated_by or '',
            'updatedAt': instance.updated_at.strftime(DATETIME_FMT) if instance.updated_at else None,
        }


class HrVerificationSerializer(serializers.ModelSerializer):
    ssnVerified = serializers.BooleanField(source='ssn_verified', required=False, default=False)
    driverLicenseVerified = serializers.BooleanField(source='driver_license_verified', required=False, default=False)
    stateIdVerified = serializers.BooleanField(source='state_id_verified', required=False, default=False)
    visaVerified = serializers.BooleanField(source='visa_verified', required=False, default=False)
    i94Verified = serializers.BooleanField(source='i94_verified', required=False, default=False)
    passportVerified = serializers.BooleanField(source='passport_verified', required=False, default=False)
    identityVerified = serializers.BooleanField(source='identity_verified', required=False, default=False)
    educationVerified = serializers.BooleanField(source='education_verified', required=False, default=False)
    employmentVerified = serializers.BooleanField(source='employment_verified', required=False, default=False)
    addressVerified = serializers.BooleanField(source='address_verified', required=False, default=False)
    criminalVerified = serializers.BooleanField(source='criminal_verified', required=False, default=False)
    referenceVerified = serializers.BooleanField(source='reference_verified', required=False, default=False)
    employeeId = serializers.CharField(source='employee_id', required=False, allow_blank=True, default='')
    verificationType = serializers.CharField(source='verification_type', required=False, allow_blank=True, default='')
    vendorName = serializers.CharField(source='vendor_name', required=False, allow_blank=True, default='')
    requestedOn = serializers.DateTimeField(source='requested_on', required=False, allow_null=True)
    completedOn = serializers.DateTimeField(source='completed_on', required=False, allow_null=True)
    reportPath = serializers.CharField(source='report_path', required=False, allow_blank=True, default='')

    class Meta:
        model = HrVerification
        fields = [
            'id', 'ssnVerified', 'driverLicenseVerified', 'stateIdVerified',
            'visaVerified', 'i94Verified', 'passportVerified', 'status', 'remarks',
            'identityVerified', 'educationVerified', 'employmentVerified',
            'addressVerified', 'criminalVerified', 'referenceVerified',
            'employeeId', 'verificationType', 'vendorName', 'requestedOn',
            'completedOn', 'reportPath',
        ]
        read_only_fields = ['id']
        extra_kwargs = {
            'status': {'required': False, 'default': 'Pending'},
            'remarks': {'required': False, 'allow_blank': True, 'default': ''},
        }

    def to_representation(self, instance):
        return {
            'id': instance.id,
            # Same value as ``id``; named for the column HR reports read.
            'verificationId': instance.id,
            'candidateId': instance.candidate_id,
            'employeeId': instance.employee_id or '',
            'verificationType': instance.verification_type or '',
            'vendorName': instance.vendor_name or '',
            'requestedOn': instance.requested_on.strftime(DATETIME_FMT) if instance.requested_on else None,
            'completedOn': instance.completed_on.strftime(DATETIME_FMT) if instance.completed_on else None,
            'reportPath': instance.report_path or '',
            'ssnVerified': bool(instance.ssn_verified),
            'driverLicenseVerified': bool(instance.driver_license_verified),
            'stateIdVerified': bool(instance.state_id_verified),
            'visaVerified': bool(instance.visa_verified),
            'i94Verified': bool(instance.i94_verified),
            'passportVerified': bool(instance.passport_verified),
            'identityVerified': bool(instance.identity_verified),
            'educationVerified': bool(instance.education_verified),
            'employmentVerified': bool(instance.employment_verified),
            'addressVerified': bool(instance.address_verified),
            'criminalVerified': bool(instance.criminal_verified),
            'referenceVerified': bool(instance.reference_verified),
            'customVerified': instance.custom_verified or {},
            'status': instance.status or 'Pending',
            'remarks': instance.remarks or '',
            'verifiedBy': instance.verified_by or '',
            'verifiedAt': instance.verified_at.strftime(DATETIME_FMT) if instance.verified_at else None,
            'updatedAt': instance.updated_at.strftime(DATETIME_FMT) if instance.updated_at else None,
        }


class ManagerApprovalSerializer(serializers.ModelSerializer):
    """Append-only: an approval history, not a single mutable verdict."""
    class Meta:
        model = ManagerApproval
        fields = ['id', 'action', 'comments']
        read_only_fields = ['id']

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'candidateId': instance.candidate_id,
            'action': instance.action or '',
            'comments': instance.comments or '',
            'approver': instance.approver or '',
            'actedAt': instance.acted_at.strftime(DATETIME_FMT) if instance.acted_at else None,
        }


class ItAssetAllocationSerializer(serializers.ModelSerializer):
    assetSource = serializers.CharField(source='asset_source', required=False, default='Eversoft')
    clientName = serializers.CharField(source='client_name', required=False, allow_blank=True, default='')
    assetId = serializers.CharField(source='asset_id', required=False, allow_blank=True, default='')
    issuedDate = serializers.DateField(source='issued_date', required=False, allow_null=True)
    assets = serializers.JSONField(required=False, default=list)

    class Meta:
        model = ItAssetAllocation
        fields = ['id', 'assetSource', 'clientName', 'assets', 'assetId', 'issuedDate', 'status']
        read_only_fields = ['id']
        extra_kwargs = {'status': {'required': False, 'default': 'Assigned'}}

    def to_representation(self, instance):
        return {
            'id': instance.id,
            'candidateId': instance.candidate_id,
            'assetSource': instance.asset_source or 'Eversoft',
            'clientName': instance.client_name or '',
            'assets': instance.assets or [],
            'assetId': instance.asset_id or '',
            'issuedDate': instance.issued_date.strftime(DATE_FMT) if instance.issued_date else None,
            'status': instance.status or 'Assigned',
            'allocatedBy': instance.allocated_by or '',
            'createdAt': instance.created_at.strftime(DATETIME_FMT) if instance.created_at else None,
        }


class PayrollInformationSerializer(serializers.ModelSerializer):
    """Bank details.

    ``accountNumber`` is **masked to its last 4 digits on read**. The full value
    is writeable but never round-trips back out, so an account number cannot leak
    through a screenshot, a browser cache, or the audit log. Callers that need to
    change it send a new one; there is no reason to ever read it back in full.
    """
    bankName = serializers.CharField(source='bank_name', required=False, allow_blank=True, default='')
    accountNumber = serializers.CharField(source='account_number', required=False, allow_blank=True, default='', write_only=True)
    routingNumber = serializers.CharField(source='routing_number', required=False, allow_blank=True, default='')
    taxState = serializers.CharField(source='tax_state', required=False, allow_blank=True, default='')
    directDeposit = serializers.BooleanField(source='direct_deposit', required=False, default=False)

    class Meta:
        model = PayrollInformation
        fields = [
            'id', 'bankName', 'accountNumber', 'routingNumber', 'taxState',
            'directDeposit', 'status',
        ]
        read_only_fields = ['id']
        extra_kwargs = {'status': {'required': False, 'default': 'Pending'}}

    def validate_accountNumber(self, value):
        from .sensitive import check_input
        return check_input(value, 64, 'Account number')

    def validate(self, attrs):
        attrs = super().validate(attrs)
        # Never store a mask that a form sent back.
        if 'account_number' in attrs and is_masked_input(attrs['account_number']):
            attrs.pop('account_number')
        return attrs

    def to_representation(self, instance):
        acct = instance.account_number or ''
        masked = mask_identifier(acct, 'account')
        return {
            'id': instance.id,
            'candidateId': instance.candidate_id,
            'bankName': instance.bank_name or '',
            'accountNumberMasked': masked,
            'hasAccountNumber': bool(acct),
            'routingNumber': instance.routing_number or '',
            'taxState': instance.tax_state or '',
            'directDeposit': bool(instance.direct_deposit),
            'status': instance.status or 'Pending',
            'completedBy': instance.completed_by or '',
            'updatedAt': instance.updated_at.strftime(DATETIME_FMT) if instance.updated_at else None,
        }


class PayrollFormSerializer(serializers.ModelSerializer):
    fileName = serializers.CharField(source='file_name', required=False, allow_blank=True, default='')
    fileMime = serializers.CharField(source='file_mime', required=False, allow_blank=True, default='')
    fileData = serializers.CharField(source='file_data', required=False, allow_blank=True, default='', write_only=True)
    isActive = serializers.BooleanField(source='is_active', required=False, default=True)
    createdBy = serializers.CharField(source='created_by', read_only=True)
    createdAt = serializers.DateTimeField(source='created_at', read_only=True, format=DATETIME_FMT)

    class Meta:
        model = PayrollForm
        fields = ['id', 'name', 'fileName', 'fileMime', 'fileData', 'schema', 'isActive', 'createdBy', 'createdAt']


class CandidateFormSubmissionSerializer(serializers.ModelSerializer):
    candidateId = serializers.PrimaryKeyRelatedField(source='candidate', queryset=OnboardingCandidate.objects.all())
    formId = serializers.PrimaryKeyRelatedField(source='form', queryset=PayrollForm.objects.all())
    filledData = serializers.JSONField(source='filled_data', required=False, default=dict)
    signatureData = serializers.CharField(source='signature_data', required=False, allow_blank=True, default='')
    signedAt = serializers.DateTimeField(source='signed_at', required=False, allow_null=True, format=DATETIME_FMT)
    fileName = serializers.CharField(source='file_name', required=False, allow_blank=True, default='')
    fileMime = serializers.CharField(source='file_mime', required=False, allow_blank=True, default='application/pdf')
    fileSize = serializers.IntegerField(source='file_size', read_only=True)
    fileData = serializers.CharField(source='file_data', required=False, allow_blank=True, default='', write_only=True)
    createdAt = serializers.DateTimeField(source='created_at', read_only=True, format=DATETIME_FMT)

    class Meta:
        model = CandidateFormSubmission
        fields = [
            'id', 'candidateId', 'formId', 'filledData', 'signatureData', 'signedAt',
            'fileName', 'fileMime', 'fileSize', 'fileData', 'mode', 'createdAt'
        ]

    def to_representation(self, instance):
        ret = super().to_representation(instance)
        # Convert foreign keys to simple ints in camelCase output
        ret['candidateId'] = instance.candidate_id
        ret['formId'] = instance.form_id
        return ret


# ===========================================================================
# Core Payroll Serializers
# ===========================================================================

class PayComponentSerializer(serializers.ModelSerializer):
    class Meta:
        model = PayComponent
        fields = '__all__'


class SalaryStructureComponentSerializer(serializers.ModelSerializer):
    component_details = PayComponentSerializer(source='component', read_only=True)

    class Meta:
        model = SalaryStructureComponent
        fields = '__all__'


class SalaryStructureSerializer(serializers.ModelSerializer):
    components = SalaryStructureComponentSerializer(source='salarystructurecomponent_set', many=True, read_only=True)
    employee_count = serializers.SerializerMethodField()

    class Meta:
        model = SalaryStructure
        fields = '__all__'

    def get_employee_count(self, obj):
        try:
            return EmployeeCompensation.objects.filter(salary_structure=obj, is_active=True).count()
        except Exception:
            return 0


class EmployeeCompensationSerializer(MaskedFieldsMixin, serializers.ModelSerializer):
    # PAN / UAN / PF / bank account are masked on read (full value: audited
    # POST /api/sensitive/compensation/<id>/reveal); a mask sent back is ignored.
    masked_fields = ('pan_number', 'uan_number', 'pf_account_number', 'bank_account_number')
    structure_name = serializers.CharField(source='salary_structure.name', read_only=True)
    structure_code = serializers.CharField(source='salary_structure.code', read_only=True)
    employee_name = serializers.SerializerMethodField()
    department = serializers.SerializerMethodField()
    designation = serializers.SerializerMethodField()

    class Meta:
        model = EmployeeCompensation
        fields = '__all__'

    def get_employee_name(self, obj):
        try:
            up = UserProfile.objects.filter(email__iexact=obj.email).first()
            if up:
                fn = (up.first_name or '').strip()
                ln = (up.last_name or '').strip()
                name = f"{fn} {ln}".strip()
                if name:
                    return name
            user = AppUser.objects.filter(email__iexact=obj.email).first()
            if user:
                return user.name or user.email.split('@')[0]
        except Exception:
            pass
        return obj.email.split('@')[0] if obj.email else ''

    def get_department(self, obj):
        try:
            up = UserProfile.objects.filter(email__iexact=obj.email).first()
            return up.department if up else ''
        except Exception:
            return ''

    def get_designation(self, obj):
        try:
            up = UserProfile.objects.filter(email__iexact=obj.email).first()
            return up.designation if up else ''
        except Exception:
            return ''


class EmployeePayComponentSerializer(serializers.ModelSerializer):
    componentDetails = PayComponentSerializer(source='component', read_only=True)

    class Meta:
        model = EmployeePayComponent
        fields = '__all__'


class PayrollPeriodSerializer(serializers.ModelSerializer):
    runs_count = serializers.SerializerMethodField()

    class Meta:
        model = PayrollPeriod
        fields = '__all__'

    def get_runs_count(self, obj):
        try:
            return obj.payrollrun_set.count()
        except Exception:
            return 0


class PayrollAdjustmentSerializer(serializers.ModelSerializer):
    class Meta:
        model = PayrollAdjustment
        fields = '__all__'


class PayrollApprovalSerializer(serializers.ModelSerializer):
    class Meta:
        model = PayrollApproval
        fields = '__all__'


class PayrollPaymentSerializer(MaskedFieldsMixin, serializers.ModelSerializer):
    masked_fields = ('account_number',)
    employee_name = serializers.CharField(source='entry.employee_name', read_only=True)
    employee_email = serializers.CharField(source='entry.email', read_only=True)
    department = serializers.CharField(source='entry.department', read_only=True)

    class Meta:
        model = PayrollPayment
        fields = '__all__'


class PayrollEntrySerializer(serializers.ModelSerializer):
    adjustments = serializers.SerializerMethodField()
    payment_info = serializers.SerializerMethodField()

    class Meta:
        model = PayrollEntry
        fields = '__all__'

    def get_adjustments(self, obj):
        try:
            items = PayrollAdjustment.objects.filter(run=obj.run, email__iexact=obj.email)
            return PayrollAdjustmentSerializer(items, many=True).data
        except Exception:
            return []

    def get_payment_info(self, obj):
        try:
            pm = PayrollPayment.objects.filter(entry=obj).first()
            if pm:
                return {
                    'id': pm.id,
                    'status': pm.status,
                    'reference_number': pm.reference_number,
                    'failure_reason': pm.failure_reason,
                    'disbursed_at': pm.disbursed_at.isoformat() if pm.disbursed_at else None,
                }
        except Exception:
            pass
        return None


class PayslipSerializer(MaskedFieldsMixin, serializers.ModelSerializer):
    masked_fields = ('pan_number', 'uan_number', 'pf_account_number', 'bank_account_number')
    # Period label for the employee's own payslip list (hrms-hris.js), which
    # cannot read /api/payroll/runs without payroll.view.
    run_period = serializers.CharField(source='run.period_label', read_only=True, default='')

    class Meta:
        model = Payslip
        fields = '__all__'
        # The stored payslip document is served by /payslips/<id>/pdf to its
        # owner; listing it here would also leak the full identifiers it holds.
        extra_kwargs = {'file_data': {'write_only': True}}


class PayrollRunSerializer(serializers.ModelSerializer):
    payslips = PayslipSerializer(many=True, read_only=True)
    period_details = PayrollPeriodSerializer(source='period', read_only=True)
    # No source=: the field name already is the relation (DRF asserts on a redundant source).
    approvals = PayrollApprovalSerializer(many=True, read_only=True)
    entries_count = serializers.SerializerMethodField()
    payments_count = serializers.SerializerMethodField()

    class Meta:
        model = PayrollRun
        fields = '__all__'

    def get_entries_count(self, obj):
        try:
            return obj.entries.count()
        except Exception:
            return 0

    def get_payments_count(self, obj):
        try:
            return obj.payments.count()
        except Exception:
            return 0


class PayrollAuditLogSerializer(serializers.ModelSerializer):
    class Meta:
        model = PayrollAuditLog
        fields = '__all__'

    def to_representation(self, instance):
        data = super().to_representation(instance)
        # Rows written before identifiers were masked may still hold them.
        data['changes'] = scrub_identifiers(data.get('changes'))
        return data


class PayrollSettingSerializer(serializers.ModelSerializer):
    class Meta:
        model = PayrollSetting
        fields = '__all__'


# ==========================================================================
# Employee Chat serializers (appended by chat-module integration)
# ==========================================================================
from .models import ChatRoom, ChatMember, ChatMessage, ChatMeeting  # noqa: E402

class ChatRoomSerializer(serializers.ModelSerializer):
    class Meta:
        model = ChatRoom
        fields = "__all__"


class ChatMemberSerializer(serializers.ModelSerializer):
    class Meta:
        model = ChatMember
        fields = "__all__"


class ChatMessageSerializer(serializers.ModelSerializer):
    room_name = serializers.CharField(
        source="room.name",
        read_only=True,
    )
    message = serializers.SerializerMethodField()
    attachment_url = serializers.SerializerMethodField()
    age_seconds = serializers.SerializerMethodField()
    # True only while a pin is still within its 30-day window. The frontend
    # shows the pinned strip based on this, so an expired pin disappears from
    # the UI even if the raw ``is_pinned`` flag hasn't been cleared yet.
    is_pin_active = serializers.SerializerMethodField()

    class Meta:
        model = ChatMessage
        fields = [
            "id",
            "sender_email",
            "sender_name",
            "message",
            "is_read",
            "created_at",
            "age_seconds",
            "room",
            "room_name",
            "edited",
            "edited_at",
            "is_deleted",
            "attachment_name",
            "attachment_type",
            "attachment_url",
            "is_pinned",
            "is_pin_active",
            "pinned_by",
            "pinned_at",
            "pin_expires_at",
            "reply_to_id",
            "reply_to_sender",
            "reply_to_text",
        ]

    def get_is_pin_active(self, obj):
        # A pin counts as active while it's flagged and not past its expiry.
        if not getattr(obj, "is_pinned", False):
            return False
        exp = getattr(obj, "pin_expires_at", None)
        if not exp:
            # Legacy pins created before expiry tracking never expire.
            return True
        try:
            from datetime import datetime as _dt
            return exp > _dt.now()
        except Exception:
            return True
    def get_message(self, obj):
        # Hide the original text once a message is deleted.
        return "" if getattr(obj, "is_deleted", False) else obj.message

    def get_age_seconds(self, obj):
        # How long ago the message was sent, computed entirely server-side so
        # it's immune to timezone differences between server and browser. The
        # frontend uses this for correct time display and the edit window.
        if not obj.created_at:
            return None
        try:
            from datetime import datetime as _dt
            return max(0, int((_dt.now() - obj.created_at).total_seconds()))
        except Exception:
            return None

    def get_attachment_url(self, obj):
        # Serve the file bytes on demand rather than shipping them in every
        # message list. Empty when deleted or when there's no attachment.
        if getattr(obj, "is_deleted", False):
            return ""
        from .chat_extras import attachment_url
        if getattr(obj, "attachment_path", None):
            return attachment_url(obj.id)
        # The message list defers the attachment_data blob and annotates
        # has_attachment_blob instead; touching obj.attachment_data there would
        # load the blob back, one query per message.
        has_blob = getattr(obj, "has_attachment_blob", None)
        if has_blob is None:
            has_blob = bool(obj.attachment_data)
        if has_blob:
            return attachment_url(obj.id)
        return ""


class ChatMeetingSerializer(serializers.ModelSerializer):
    room_name = serializers.CharField(source="room.name", read_only=True)
    attendees_list = serializers.SerializerMethodField()

    class Meta:
        model = ChatMeeting
        fields = [
            "id",
            "room",
            "room_name",
            "title",
            "description",
            "scheduled_at",
            "duration_minutes",
            "created_by",
            "created_by_name",
            "join_url",
            "attendees",
            "attendees_list",
            "created_at",
        ]

    def get_attendees_list(self, obj):
        raw = obj.attendees or ""
        return [e.strip() for e in raw.split(",") if e.strip()]
