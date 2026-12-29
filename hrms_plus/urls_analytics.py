"""Recruitment analytics routes (mounted under /api/ by hrms_plus/urls.py)."""
from django.urls import path

from . import analytics

urlpatterns = [
    path('recruit/analytics/funnel', analytics.recruit_funnel),
    path('recruit/analytics/time-to-hire', analytics.recruit_time_to_hire),
]
