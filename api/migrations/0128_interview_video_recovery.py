from django.db import migrations, models


def classify_existing(apps, schema_editor):
    recordings = apps.get_model('api', 'InterviewRecording').objects.using(schema_editor.connection.alias)
    recordings.filter(has_video=True).update(video_status='ready', video_error='')
    recordings.filter(has_video=False).update(
        video_status='failed', video_error='No video stored for this interview.',
    )


class Migration(migrations.Migration):
    dependencies = [
        ('api', '0127_chat_reminders'),
    ]

    operations = [
        migrations.AddField(
            model_name='interviewrecording', name='client_upload_id',
            field=models.UUIDField(null=True, blank=True, unique=True),
        ),
        migrations.AddField(
            model_name='interviewrecording', name='video_status',
            field=models.CharField(max_length=16, default='pending', choices=[
                ('pending', 'Pending upload'), ('ready', 'Ready'), ('failed', 'Upload failed'),
            ]),
        ),
        migrations.AddField(
            model_name='interviewrecording', name='video_error',
            field=models.CharField(max_length=255, default='', blank=True),
        ),
        migrations.AddField(
            model_name='interviewrecording', name='upload_bytes',
            field=models.PositiveBigIntegerField(null=True, blank=True),
        ),
        migrations.RunPython(classify_existing, migrations.RunPython.noop),
    ]
