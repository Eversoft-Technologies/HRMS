from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0137_userprofile_remove_education_branch_and_add_technical_skills'),
    ]

    operations = [
        migrations.AddField(
            model_name='userprofile',
            name='alt_phone',
            field=models.CharField(blank=True, default='', max_length=40),
        ),
        migrations.AddField(
            model_name='userprofile',
            name='experience',
            field=models.CharField(blank=True, default='', max_length=80),
        ),
    ]
