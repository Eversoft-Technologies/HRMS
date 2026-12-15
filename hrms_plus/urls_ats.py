"""ATS routes (mounted under /api/ by hrms_plus/urls.py)."""
from django.urls import path

from . import ats_views

urlpatterns = [
    path('recruit/my-interviews', ats_views.my_interviews),
    path('recruit/ats/setup', ats_views.ats_setup),
    path('recruit/applications/<int:pk>/ats', ats_views.application_ats),
    path('recruit/applications/<int:pk>/interviews', ats_views.schedule_interview),
    path('recruit/applications/<int:pk>/decision', ats_views.save_decision),
    path('recruit/ats/interviews/<int:pk>', ats_views.update_interview),
    path('recruit/ats/interviews/<int:pk>/scorecard', ats_views.submit_scorecard),
    path('recruit/applications/<int:pk>/offer', ats_views.application_offer),
    path('recruit/applications/<int:pk>/offer/preview', ats_views.preview_offer),
    path('recruit/applications/<int:pk>/offer/submit', ats_views.submit_offer),
    path('recruit/applications/<int:pk>/offer/approve', ats_views.approve_offer),
    path('recruit/applications/<int:pk>/offer/reject', ats_views.reject_offer),
    path('recruit/applications/<int:pk>/offer/send', ats_views.send_offer),
]
