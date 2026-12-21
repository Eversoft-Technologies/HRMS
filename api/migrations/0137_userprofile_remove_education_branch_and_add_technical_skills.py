from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0136_userprofile_education_branch_and_more'),
    ]

    operations = [
        migrations.RemoveField(
            model_name='userprofile',
            name='education_branch',
        ),
        migrations.AddField(
            model_name='userprofile',
            name='technical_skills',
            field=models.TextField(blank=True, default=''),
        ),
    ]
